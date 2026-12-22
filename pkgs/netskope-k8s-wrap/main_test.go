package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/pem"
	"math/big"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

func makeCA(t *testing.T, cn string) (*x509.Certificate, *ecdsa.PrivateKey, []byte) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber:          big.NewInt(time.Now().UnixNano()),
		Subject:               pkix.Name{CommonName: cn},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().Add(24 * time.Hour),
		IsCA:                  true,
		BasicConstraintsValid: true,
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	cert, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	pemBytes := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	return cert, key, pemBytes
}

func makeLeafCert(t *testing.T, ca *x509.Certificate, caKey *ecdsa.PrivateKey, ip net.IP) tls.Certificate {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(time.Now().UnixNano() + 1),
		Subject:      pkix.Name{CommonName: ip.String()},
		IPAddresses:  []net.IP{ip},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(24 * time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, ca, &key.PublicKey, caKey)
	if err != nil {
		t.Fatal(err)
	}
	keyDER, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	certPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	keyPEM := pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER})
	tlsCert, err := tls.X509KeyPair(certPEM, keyPEM)
	if err != nil {
		t.Fatal(err)
	}
	return tlsCert
}

func TestEnsureBypassLifecycle(t *testing.T) {
	ip := net.ParseIP("127.0.0.1")
	clusterCA, clusterKey, clusterPEM := makeCA(t, "gke-cluster-ca")
	netskopeCA, netskopeKey, netskopePEM := makeCA(t, "*.fra2.goskope.com")
	rogueCA, rogueKey, _ := makeCA(t, "rogue-ca")

	clusterLeaf := makeLeafCert(t, clusterCA, clusterKey, ip)
	netskopeLeaf := makeLeafCert(t, netskopeCA, netskopeKey, ip)
	rogueLeaf := makeLeafCert(t, rogueCA, rogueKey, ip)

	var bypassed atomic.Bool
	var healthzHits atomic.Int32

	ln, err := tls.Listen("tcp", "127.0.0.1:0", &tls.Config{
		GetCertificate: func(*tls.ClientHelloInfo) (*tls.Certificate, error) {
			if bypassed.Load() {
				return &clusterLeaf, nil
			}
			return &netskopeLeaf, nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()

	srv := &http.Server{
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/healthz" {
				healthzHits.Add(1)
				bypassed.Store(true)
			}
			w.WriteHeader(http.StatusBadGateway)
		}),
	}
	go func() { _ = srv.Serve(ln) }()
	defer srv.Close()

	u, _ := url.Parse("https://" + ln.Addr().String())
	target := kubeTarget{
		server:    u.String(),
		hostPort:  u.Host,
		host:      u.Hostname(),
		clusterCA: clusterPEM,
	}

	// 1. Initially serves Netskope CA -> triggers GET /healthz -> polls -> switches to cluster CA.
	if !ensureBypass(target, netskopePEM, 2*time.Second, 3*time.Second, 25*time.Millisecond) {
		t.Fatalf("expected ensureBypass to succeed")
	}
	if healthzHits.Load() != 1 {
		t.Fatalf("expected 1 /healthz hit, got %d", healthzHits.Load())
	}

	// 2. Subsequent call sees cluster CA directly and sends no /healthz.
	if !ensureBypass(target, netskopePEM, 2*time.Second, 3*time.Second, 25*time.Millisecond) {
		t.Fatalf("expected ensureBypass to succeed when already bypassed")
	}
	if healthzHits.Load() != 1 {
		t.Fatalf("expected no additional /healthz hit, got %d", healthzHits.Load())
	}

	// 3. Untrusted/rogue CA must be rejected without sending any request.
	rogueLn, err := tls.Listen("tcp", "127.0.0.1:0", &tls.Config{
		Certificates: []tls.Certificate{rogueLeaf},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer rogueLn.Close()
	go func() {
		conn, err := rogueLn.Accept()
		if err == nil {
			_ = conn.Close()
		}
	}()
	ru, _ := url.Parse("https://" + rogueLn.Addr().String())
	rogueTarget := kubeTarget{
		server:    ru.String(),
		hostPort:  ru.Host,
		host:      ru.Hostname(),
		clusterCA: clusterPEM,
	}
	if got := probeEndpoint(rogueTarget, netskopePEM, time.Second); got != probeUntrustedOrError {
		t.Fatalf("expected rogue CA to be untrusted, got %v", got)
	}
}

func TestShouldSkipArgs(t *testing.T) {
	tests := []struct {
		args []string
		want bool
	}{
		{[]string{"get", "pods"}, false},
		{[]string{"--context", "lab6", "get", "ns"}, false},
		{[]string{"help"}, true},
		{[]string{"--help"}, true},
		{[]string{"completion", "fish"}, true},
		{[]string{"config", "get-contexts"}, true},
		{[]string{"version", "--client"}, true},
		{[]string{"version"}, false},
		{nil, false},
	}
	for _, tc := range tests {
		if got := shouldSkipArgs(tc.args); got != tc.want {
			t.Errorf("shouldSkipArgs(%v) = %v, want %v", tc.args, got, tc.want)
		}
	}
}

func TestParseKubeconfigYAML(t *testing.T) {
	caData := base64.StdEncoding.EncodeToString([]byte("FAKE-CA-PEM"))
	raw := `apiVersion: v1
current-context: lab6
clusters:
- cluster:
    certificate-authority-data: ` + caData + `
    server: https://136.71.232.247
  name: gke-lab6
contexts:
- context:
    cluster: gke-lab6
    user: gke-lab6
  name: lab6
`
	kc := parseKubeconfigYAML([]byte(raw), "")
	if kc.currentContext != "lab6" {
		t.Fatalf("currentContext = %q, want lab6", kc.currentContext)
	}
	if kc.contexts["lab6"] != "gke-lab6" {
		t.Fatalf("context cluster = %q, want gke-lab6", kc.contexts["lab6"])
	}
	c := kc.clusters["gke-lab6"]
	if c.server != "https://136.71.232.247" {
		t.Fatalf("server = %q", c.server)
	}
	if string(c.caData) != "FAKE-CA-PEM" {
		t.Fatalf("caData = %q", string(c.caData))
	}
}

func TestBypassCacheTTL(t *testing.T) {
	dir := t.TempDir()
	key := "136.71.232.247:443"
	if isBypassCached(dir, key, 100*time.Millisecond) {
		t.Fatal("expected cold cache miss")
	}
	writeBypassCache(dir, key)
	if !isBypassCached(dir, key, time.Second) {
		t.Fatal("expected warm cache hit")
	}
	old := time.Now().Add(-5 * time.Second)
	if err := os.Chtimes(filepath.Join(dir, "136.71.232.247_443"), old, old); err != nil {
		t.Fatal(err)
	}
	if isBypassCached(dir, key, time.Second) {
		t.Fatal("expected expired cache miss")
	}
}

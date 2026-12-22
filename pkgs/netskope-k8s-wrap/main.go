package main

import (
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

const (
	defaultCacheTTL     = 30 * time.Second
	defaultProbeTimeout = 3 * time.Second
	defaultPollTimeout  = 8 * time.Second
	defaultPollInterval = 250 * time.Millisecond
)

type wrapperConfig struct {
	realBin      string
	netskopeCA   string
	childArgs    []string
	cacheDir     string
	cacheTTL     time.Duration
	probeTimeout time.Duration
	pollTimeout  time.Duration
	pollInterval time.Duration
}

type kubeTarget struct {
	server    string
	hostPort  string
	host      string
	clusterCA []byte
}

func main() {
	cfg, err := parseWrapperArgs(os.Args[1:])
	if err != nil {
		fmt.Fprintf(os.Stderr, "netskope-k8s-wrap: %v\n", err)
		os.Exit(2)
	}
	if os.Getenv("NETSKOPE_K8S_WRAP_DISABLE") != "1" && cfg.netskopeCA != "" {
		maybeBypassNetskope(cfg)
	}
	argv := append([]string{cfg.realBin}, cfg.childArgs...)
	if err := syscall.Exec(cfg.realBin, argv, os.Environ()); err != nil {
		fmt.Fprintf(os.Stderr, "netskope-k8s-wrap: exec %s: %v\n", cfg.realBin, err)
		os.Exit(127)
	}
}

func parseWrapperArgs(args []string) (wrapperConfig, error) {
	cfg := wrapperConfig{
		cacheTTL:     defaultCacheTTL,
		probeTimeout: defaultProbeTimeout,
		pollTimeout:  defaultPollTimeout,
		pollInterval: defaultPollInterval,
	}
	i := 0
	for i < len(args) {
		a := args[i]
		if a == "--" {
			i++
			break
		}
		switch {
		case a == "--real" && i+1 < len(args):
			cfg.realBin = args[i+1]
			i += 2
		case strings.HasPrefix(a, "--real="):
			cfg.realBin = strings.TrimPrefix(a, "--real=")
			i++
		case a == "--netskope-ca" && i+1 < len(args):
			cfg.netskopeCA = args[i+1]
			i += 2
		case strings.HasPrefix(a, "--netskope-ca="):
			cfg.netskopeCA = strings.TrimPrefix(a, "--netskope-ca=")
			i++
		default:
			goto done
		}
	}
done:
	if cfg.realBin == "" {
		return cfg, errors.New("missing --real <binary>")
	}
	cfg.childArgs = args[i:]
	cfg.cacheDir = defaultCacheDir()
	return cfg, nil
}

func defaultCacheDir() string {
	if xdg := os.Getenv("XDG_RUNTIME_DIR"); xdg != "" {
		return filepath.Join(xdg, "netskope-k8s-bypass")
	}
	return filepath.Join(os.TempDir(), fmt.Sprintf("netskope-k8s-bypass-%d", os.Getuid()))
}

func maybeBypassNetskope(cfg wrapperConfig) {
	if shouldSkipArgs(cfg.childArgs) {
		return
	}
	target, ok := resolveKubeTarget(cfg.childArgs)
	if !ok || len(target.clusterCA) == 0 {
		return
	}
	if isBypassCached(cfg.cacheDir, target.hostPort, cfg.cacheTTL) {
		return
	}
	nsPEM, err := os.ReadFile(cfg.netskopeCA)
	if err != nil {
		return
	}
	if ensureBypass(target, nsPEM, cfg.probeTimeout, cfg.pollTimeout, cfg.pollInterval) {
		writeBypassCache(cfg.cacheDir, target.hostPort)
	}
}

func shouldSkipArgs(args []string) bool {
	if len(args) == 0 {
		return false
	}
	hasClient := false
	firstPos := ""
	for i := 0; i < len(args); i++ {
		a := args[i]
		if a == "--" {
			break
		}
		switch a {
		case "-h", "--help":
			return true
		case "--client":
			hasClient = true
		}
		if strings.HasPrefix(a, "--kubeconfig") || strings.HasPrefix(a, "--context") ||
			strings.HasPrefix(a, "--server") || strings.HasPrefix(a, "-s") ||
			strings.HasPrefix(a, "--namespace") || strings.HasPrefix(a, "-n") ||
			strings.HasPrefix(a, "--kube-context") {
			if !strings.Contains(a, "=") && i+1 < len(args) {
				i++
			}
			continue
		}
		if strings.HasPrefix(a, "-") {
			continue
		}
		if firstPos == "" {
			firstPos = a
		}
	}
	switch firstPos {
	case "help", "completion", "__complete", "__completeNoDesc", "config", "plugin":
		return true
	case "version":
		return hasClient
	}
	return false
}

func isSkippedHost(host string) bool {
	if host == "" {
		return true
	}
	if strings.EqualFold(host, "localhost") || strings.HasSuffix(strings.ToLower(host), ".localhost") {
		return true
	}
	ip := net.ParseIP(host)
	if ip == nil {
		return false
	}
	return ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() || ip.IsUnspecified()
}

func resolveKubeTarget(args []string) (kubeTarget, bool) {
	var flagServer, flagKubeconfig, flagContext string
	for i := 0; i < len(args); i++ {
		a := args[i]
		if a == "--" {
			break
		}
		switch {
		case (a == "--server" || a == "-s") && i+1 < len(args):
			flagServer = args[i+1]
			i++
		case strings.HasPrefix(a, "--server="):
			flagServer = strings.TrimPrefix(a, "--server=")
		case a == "--kubeconfig" && i+1 < len(args):
			flagKubeconfig = args[i+1]
			i++
		case strings.HasPrefix(a, "--kubeconfig="):
			flagKubeconfig = strings.TrimPrefix(a, "--kubeconfig=")
		case (a == "--context" || a == "--kube-context") && i+1 < len(args):
			flagContext = args[i+1]
			i++
		case strings.HasPrefix(a, "--context="):
			flagContext = strings.TrimPrefix(a, "--context=")
		case strings.HasPrefix(a, "--kube-context="):
			flagContext = strings.TrimPrefix(a, "--kube-context=")
		}
	}

	paths := kubeconfigPaths(flagKubeconfig)
	kc := loadMergedKubeconfig(paths)

	ctxName := flagContext
	if ctxName == "" {
		ctxName = kc.currentContext
	}
	clusterName := kc.contexts[ctxName]
	cluster := kc.clusters[clusterName]

	server := flagServer
	if server == "" {
		server = cluster.server
	}
	if server == "" {
		return kubeTarget{}, false
	}
	u, err := url.Parse(server)
	if err != nil || !strings.EqualFold(u.Scheme, "https") {
		return kubeTarget{}, false
	}
	host := u.Hostname()
	if isSkippedHost(host) {
		return kubeTarget{}, false
	}
	port := u.Port()
	if port == "" {
		port = "443"
	}
	return kubeTarget{
		server:    strings.TrimRight(server, "/"),
		hostPort:  net.JoinHostPort(host, port),
		host:      host,
		clusterCA: cluster.caData,
	}, true
}

func kubeconfigPaths(flagPath string) []string {
	if flagPath != "" {
		return []string{flagPath}
	}
	if env := os.Getenv("KUBECONFIG"); env != "" {
		var out []string
		for _, p := range filepath.SplitList(env) {
			if p != "" {
				out = append(out, p)
			}
		}
		if len(out) > 0 {
			return out
		}
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return nil
	}
	return []string{filepath.Join(home, ".kube", "config")}
}

type kubeCluster struct {
	server string
	caData []byte
}

type parsedKubeconfig struct {
	currentContext string
	contexts       map[string]string
	clusters       map[string]kubeCluster
}

func loadMergedKubeconfig(paths []string) parsedKubeconfig {
	out := parsedKubeconfig{
		contexts: map[string]string{},
		clusters: map[string]kubeCluster{},
	}
	for _, p := range paths {
		data, err := os.ReadFile(p)
		if err != nil {
			continue
		}
		kc := parseKubeconfigYAML(data, filepath.Dir(p))
		if out.currentContext == "" && kc.currentContext != "" {
			out.currentContext = kc.currentContext
		}
		for k, v := range kc.contexts {
			if _, exists := out.contexts[k]; !exists {
				out.contexts[k] = v
			}
		}
		for k, v := range kc.clusters {
			if _, exists := out.clusters[k]; !exists {
				out.clusters[k] = v
			}
		}
	}
	return out
}

// parseKubeconfigYAML extracts current-context, contexts[*].context.cluster,
// and clusters[*].cluster.{server,certificate-authority,certificate-authority-data}
// without external YAML dependencies.
func parseKubeconfigYAML(data []byte, baseDir string) parsedKubeconfig {
	out := parsedKubeconfig{
		contexts: map[string]string{},
		clusters: map[string]kubeCluster{},
	}

	section := ""
	var curClusterName string
	var curCluster kubeCluster
	var curCtxName, curCtxCluster string

	flushCluster := func() {
		if curClusterName != "" {
			out.clusters[curClusterName] = curCluster
		}
		curClusterName = ""
		curCluster = kubeCluster{}
	}
	flushContext := func() {
		if curCtxName != "" && curCtxCluster != "" {
			out.contexts[curCtxName] = curCtxCluster
		}
		curCtxName = ""
		curCtxCluster = ""
	}

	for _, rawLine := range strings.Split(string(data), "\n") {
		line := strings.TrimRight(rawLine, "\r")
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		indent := len(line) - len(strings.TrimLeft(line, " "))
		if indent == 0 && !strings.HasPrefix(trimmed, "- ") {
			flushCluster()
			flushContext()
			if k, v, ok := splitYAMLKV(trimmed); ok {
				switch k {
				case "current-context":
					out.currentContext = v
					section = ""
				case "clusters":
					section = "clusters"
				case "contexts":
					section = "contexts"
				default:
					section = k
				}
			}
			continue
		}

		// Handle YAML sequence entries (e.g. "- context:" / "- cluster:")
		// where the child keys follow at a deeper indent.
		if trimmed == "- context:" || trimmed == "- cluster:" {
			if section == "clusters" {
				flushCluster()
			} else if section == "contexts" {
				flushContext()
			}
			continue
		}

		if strings.HasPrefix(trimmed, "- ") {
			item := strings.TrimSpace(strings.TrimPrefix(trimmed, "- "))
			switch section {
			case "clusters":
				flushCluster()
				if k, v, ok := splitYAMLKV(item); ok && k == "name" {
					curClusterName = v
				}
			case "contexts":
				flushContext()
				if k, v, ok := splitYAMLKV(item); ok && k == "name" {
					curCtxName = v
				}
			}
			continue
		}

		k, v, ok := splitYAMLKV(trimmed)
		if !ok {
			continue
		}
		switch section {
		case "clusters":
			switch k {
			case "name":
				if curClusterName == "" {
					curClusterName = v
				}
			case "server":
				curCluster.server = v
			case "certificate-authority-data":
				if decoded, err := base64.StdEncoding.DecodeString(v); err == nil {
					curCluster.caData = decoded
				}
			case "certificate-authority":
				caPath := v
				if !filepath.IsAbs(caPath) && baseDir != "" {
					caPath = filepath.Join(baseDir, caPath)
				}
				if b, err := os.ReadFile(caPath); err == nil {
					curCluster.caData = b
				}
			}
		case "contexts":
			switch k {
			case "name":
				if curCtxName == "" {
					curCtxName = v
				}
			case "cluster":
				curCtxCluster = v
			}
		}
	}
	flushCluster()
	flushContext()
	return out
}

func splitYAMLKV(s string) (string, string, bool) {
	idx := strings.IndexByte(s, ':')
	if idx <= 0 {
		return "", "", false
	}
	k := strings.TrimSpace(s[:idx])
	v := strings.TrimSpace(s[idx+1:])
	if len(v) >= 2 && ((v[0] == '"' && v[len(v)-1] == '"') || (v[0] == '\'' && v[len(v)-1] == '\'')) {
		v = v[1 : len(v)-1]
	}
	return k, v, true
}

func isBypassCached(cacheDir, key string, ttl time.Duration) bool {
	path := cacheFilePath(cacheDir, key)
	info, err := os.Stat(path)
	if err != nil {
		return false
	}
	return time.Since(info.ModTime()) < ttl
}

func writeBypassCache(cacheDir, key string) {
	if err := os.MkdirAll(cacheDir, 0o700); err != nil {
		return
	}
	path := cacheFilePath(cacheDir, key)
	now := time.Now()
	if f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY, 0o600); err == nil {
		_ = f.Close()
		_ = os.Chtimes(path, now, now)
	}
}

func cacheFilePath(cacheDir, key string) string {
	safe := strings.NewReplacer(":", "_", "/", "_", "\\", "_").Replace(key)
	return filepath.Join(cacheDir, safe)
}

type probeResult int

const (
	probeUntrustedOrError probeResult = iota
	probeClusterCA
	probeNetskopeCA
)

// probeEndpoint dials target.hostPort with strict TLS verification against
// RootCAs = clusterCA + netskopeCA (never InsecureSkipVerify) and reports which
// trust anchor validated the peer certificate chain.
func probeEndpoint(target kubeTarget, netskopeCAPEM []byte, timeout time.Duration) probeResult {
	clusterPool := x509.NewCertPool()
	if !clusterPool.AppendCertsFromPEM(target.clusterCA) {
		return probeUntrustedOrError
	}
	netskopePool := x509.NewCertPool()
	if !netskopePool.AppendCertsFromPEM(netskopeCAPEM) {
		return probeUntrustedOrError
	}
	combinedPool := x509.NewCertPool()
	combinedPool.AppendCertsFromPEM(target.clusterCA)
	combinedPool.AppendCertsFromPEM(netskopeCAPEM)

	dialer := &net.Dialer{Timeout: timeout}
	conn, err := tls.DialWithDialer(dialer, "tcp", target.hostPort, &tls.Config{
		RootCAs:    combinedPool,
		ServerName: target.host,
		MinVersion: tls.VersionTLS12,
	})
	if err != nil {
		return probeUntrustedOrError
	}
	defer conn.Close()

	state := conn.ConnectionState()
	if len(state.VerifiedChains) == 0 || len(state.PeerCertificates) == 0 {
		return probeUntrustedOrError
	}
	leaf := state.PeerCertificates[0]
	intermediates := x509.NewCertPool()
	for _, c := range state.PeerCertificates[1:] {
		intermediates.AddCert(c)
	}

	if _, err := leaf.Verify(x509.VerifyOptions{
		DNSName:       target.host,
		Roots:         clusterPool,
		Intermediates: intermediates,
	}); err == nil {
		return probeClusterCA
	}
	if _, err := leaf.Verify(x509.VerifyOptions{
		DNSName:       target.host,
		Roots:         netskopePool,
		Intermediates: intermediates,
	}); err == nil {
		return probeNetskopeCA
	}
	return probeUntrustedOrError
}

func triggerBypassRequest(target kubeTarget, netskopeCAPEM []byte, timeout time.Duration) {
	nsPool := x509.NewCertPool()
	if !nsPool.AppendCertsFromPEM(netskopeCAPEM) {
		return
	}
	client := &http.Client{
		Timeout: timeout,
		Transport: &http.Transport{
			DisableKeepAlives: true,
			TLSClientConfig: &tls.Config{
				RootCAs:    nsPool,
				ServerName: target.host,
				MinVersion: tls.VersionTLS12,
			},
		},
	}
	resp, err := client.Get(target.server + "/healthz")
	if err != nil {
		return
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64*1024))
	_ = resp.Body.Close()
}

func ensureBypass(target kubeTarget, netskopeCAPEM []byte, probeTimeout, pollTimeout, pollInterval time.Duration) bool {
	switch probeEndpoint(target, netskopeCAPEM, probeTimeout) {
	case probeClusterCA:
		return true
	case probeNetskopeCA:
		// One strictly-verified GET /healthz triggers Netskope's bypassHost.
		triggerBypassRequest(target, netskopeCAPEM, probeTimeout)
	default:
		return false
	}

	deadline := time.Now().Add(pollTimeout)
	for time.Now().Before(deadline) {
		time.Sleep(pollInterval)
		if probeEndpointClusterOnly(target, probeTimeout) {
			return true
		}
	}
	return false
}

func probeEndpointClusterOnly(target kubeTarget, timeout time.Duration) bool {
	clusterPool := x509.NewCertPool()
	if !clusterPool.AppendCertsFromPEM(target.clusterCA) {
		return false
	}
	dialer := &net.Dialer{Timeout: timeout}
	conn, err := tls.DialWithDialer(dialer, "tcp", target.hostPort, &tls.Config{
		RootCAs:    clusterPool,
		ServerName: target.host,
		MinVersion: tls.VersionTLS12,
	})
	if err != nil {
		return false
	}
	_ = conn.Close()
	return true
}

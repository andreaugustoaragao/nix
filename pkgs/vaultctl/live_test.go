package main

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hkdf"
	"crypto/hmac"
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	neturl "net/url"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

// This opt-in test creates the server, account and CLI profile itself. It
// accepts executable paths only, never a vault URL, session or existing profile.
func disposableVault(t *testing.T) (bitwarden, string, string) {
	t.Helper()
	bwPath, vwPath := os.Getenv("VAULTCTL_TEST_BW"), os.Getenv("VAULTCTL_TEST_VAULTWARDEN")
	if bwPath == "" || vwPath == "" {
		t.Skip("set test executable paths to run the disposable Vaultwarden integration")
	}
	dir := t.TempDir()
	for _, sub := range []string{"server", "client"} {
		if err := os.Mkdir(filepath.Join(dir, sub), 0700); err != nil {
			t.Fatal(err)
		}
	}
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := listener.Addr().(*net.TCPAddr)
	url := "http://" + addr.String()
	upstream, _ := neturl.Parse(url)
	tlsServer := httptest.NewTLSServer(httputil.NewSingleHostReverseProxy(upstream))
	t.Cleanup(tlsServer.Close)
	if err = os.WriteFile(filepath.Join(dir, "ca.pem"), pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: tlsServer.Certificate().Raw}), 0600); err != nil {
		t.Fatal(err)
	}
	listener.Close()
	_, port, _ := net.SplitHostPort(addr.String())
	cmd := exec.Command(vwPath)
	cmd.Dir = dir
	cmd.Env = []string{"HOME=" + dir, "DATA_FOLDER=" + filepath.Join(dir, "server"), "ROCKET_ADDRESS=127.0.0.1", "ROCKET_PORT=" + port, "DOMAIN=" + tlsServer.URL, "WEB_VAULT_ENABLED=false", "PUSH_ENABLED=false", "ICON_SERVICE=internal", "LOG_LEVEL=error", "ROCKET_WORKERS=2", "DB_CONNECTION_RETRIES=2"}
	if err = cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { cmd.Process.Kill(); cmd.Wait() })
	httpClient := http.Client{Timeout: 2 * time.Second, Transport: &http.Transport{Proxy: nil}}
	ready := false
	for range 100 {
		resp, e := httpClient.Get(url + "/alive")
		if e == nil {
			resp.Body.Close()
			ready = resp.StatusCode == 200
			if ready {
				break
			}
		}
		time.Sleep(100 * time.Millisecond)
	}
	if !ready {
		t.Fatal("test server did not start")
	}
	post := func(route string, m object) []byte {
		t.Helper()
		buf, e := json.Marshal(m)
		if e != nil {
			t.Fatal(e)
		}
		req, e := http.NewRequest("POST", url+"/identity/accounts/register/"+route, bytes.NewReader(buf))
		if e != nil {
			t.Fatal(e)
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json")
		resp, e := httpClient.Do(req)
		if e != nil {
			t.Fatal(e)
		}
		defer resp.Body.Close()
		if resp.StatusCode/100 != 2 {
			t.Fatalf("test registration %s: HTTP %d", route, resp.StatusCode)
		}
		data, e := io.ReadAll(resp.Body)
		if e != nil {
			t.Fatal(e)
		}
		return data
	}
	const email = "fixture@example.invalid"
	password := rand.Text()
	var token string
	if json.Unmarshal(post("send-verification-email", object{"email": email}), &token) != nil {
		t.Fatal("registration token unavailable")
	}
	master, e := pbkdf2.Key(sha256.New, password, []byte(email), 600000, 32)
	if e != nil {
		t.Fatal(e)
	}
	hash, e := pbkdf2.Key(sha256.New, string(master), []byte(password), 1, 32)
	if e != nil {
		t.Fatal(e)
	}
	enc, e := hkdf.Expand(sha256.New, master, "enc", 32)
	if e != nil {
		t.Fatal(e)
	}
	mac, e := hkdf.Expand(sha256.New, master, "mac", 32)
	if e != nil {
		t.Fatal(e)
	}
	userKey := make([]byte, 64)
	rand.Read(userKey)
	b64 := base64.StdEncoding.EncodeToString
	wrap := func(plain, enc, mac []byte) string {
		block, e := aes.NewCipher(enc)
		if e != nil {
			t.Fatal(e)
		}
		iv := make([]byte, 16)
		rand.Read(iv)
		pad := 16 - len(plain)%16
		encrypted := append(bytes.Clone(plain), bytes.Repeat([]byte{byte(pad)}, pad)...)
		cipher.NewCBCEncrypter(block, iv).CryptBlocks(encrypted, encrypted)
		tag := hmac.New(sha256.New, mac)
		tag.Write(iv)
		tag.Write(encrypted)
		return "2." + b64(iv) + "|" + b64(encrypted) + "|" + b64(tag.Sum(nil))
	}
	rsaKey, e := rsa.GenerateKey(rand.Reader, 2048)
	if e != nil {
		t.Fatal(e)
	}
	pub, e := x509.MarshalPKIXPublicKey(&rsaKey.PublicKey)
	if e != nil {
		t.Fatal(e)
	}
	priv, e := x509.MarshalPKCS8PrivateKey(rsaKey)
	if e != nil {
		t.Fatal(e)
	}
	post("finish", object{"email": email, "emailVerificationToken": token, "masterPasswordHash": b64(hash), "userSymmetricKey": wrap(userKey, enc, mac), "kdf": 0, "kdfIterations": 600000, "userAsymmetricKeys": object{"publicKey": b64(pub), "encryptedPrivateKey": wrap(priv, userKey[:32], userKey[32:])}})
	bw := bitwarden{caCert: filepath.Join(dir, "ca.pem"), path: bwPath, home: dir, data: filepath.Join(dir, "client")}
	if _, e = bw.run(nil, "config", "server", tlsServer.URL); e != nil {
		t.Fatal("test server config", e)
	}
	session, e := bw.run([]byte(password+"\n"), "login", email, "--passwordfile", "/dev/stdin", "--raw")
	if e != nil {
		t.Fatal("test login", e)
	}
	bw.session = string(bytes.TrimSpace(session))
	if len(bw.session) < 16 {
		t.Fatal("test session unavailable")
	}
	raw, e := bw.run([]byte(b64([]byte(`{"name":"maintenance"}`))), "create", "folder")
	if e != nil {
		t.Fatal("test folder", e)
	}
	var folder struct{ ID string }
	if json.Unmarshal(raw, &folder) != nil || !uuid.MatchString(folder.ID) {
		t.Fatal("test folder ID unavailable")
	}
	return bw, folder.ID, password
}

func TestDisposableVault(t *testing.T) {
	bw, folder, _ := disposableVault(t)
	secret := rand.Text()
	v := vault{folder: folder, run: bw.run, confirm: func(string) bool { return true }, prompt: func(string) (string, error) { return secret, nil }}
	call := func(r request) receipt {
		t.Helper()
		result, e := v.handle(r, nil)
		if e != nil || !result.OK {
			t.Fatalf("%s: %v", r.Op, e)
		}
		data, _ := json.Marshal(result)
		if bytes.Contains(data, []byte(secret)) {
			t.Fatal("credential in receipt")
		}
		return result
	}
	id := call(request{Op: "create", Name: "fixture", PasswordMode: "private"}).ID
	// Simulate fields created by another Bitwarden client before maintenance.
	raw, e := bw.run(nil, "get", "item", id)
	if e != nil {
		t.Fatal(e)
	}
	var seeded object
	if json.Unmarshal(raw, &seeded) != nil {
		t.Fatal("invalid fixture login")
	}
	seeded["notes"] = secret
	seeded["fields"] = []object{{"name": "maintenance canary", "type": 1, "value": secret}}
	payload, e := json.Marshal(seeded)
	if e != nil {
		t.Fatal(e)
	}
	if _, e = bw.run([]byte(base64.StdEncoding.EncodeToString(payload)), "edit", "item", id); e != nil {
		t.Fatal("seed hidden field", e)
	}
	if len(call(request{Op: "search", Name: "fixture"}).Items) != 1 {
		t.Fatal("search missed login")
	}
	call(request{Op: "update", ID: id, Name: "renamed"})
	getPassword := func() string {
		t.Helper()
		data, e := bw.run(nil, "get", "item", id)
		if e != nil {
			t.Fatal(e)
		}
		var saved struct {
			Login  struct{ Password string }
			Notes  string
			Fields []struct{ Value string }
		}
		if json.Unmarshal(data, &saved) != nil {
			t.Fatal("invalid stored item")
		}
		if saved.Notes != secret || len(saved.Fields) != 1 || saved.Fields[0].Value != secret {
			t.Fatal("unrelated private fields changed")
		}
		return saved.Login.Password
	}
	if getPassword() != secret {
		t.Fatal("rename altered credential")
	}
	call(request{Op: "update", ID: id, PasswordMode: "generate"})
	generated := getPassword()
	if len(generated) != 40 || generated == secret {
		t.Fatal("generation failed")
	}
	exerciseSSH(t, v, id, generated)
	call(request{Op: "trash", ID: id})
	if len(call(request{Op: "search"}).Items) != 0 || len(call(request{Op: "trash-list"}).Items) != 1 {
		t.Fatal("incorrect trash visibility")
	}
	call(request{Op: "restore", ID: id})
	if getPassword() != generated {
		t.Fatal("restore changed generated password")
	}
}

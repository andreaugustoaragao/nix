package main

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func writeTempSecret(t *testing.T, content string, perm os.FileMode) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), "t3-webhook-secret")
	if err := os.WriteFile(p, []byte(content), perm); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(p, perm); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestSignBodyVector(t *testing.T) {
	secret := []byte("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef")
	raw := []byte(`{"thread":"t1","project":"/repo","kind":"result","message":"done"}`)
	ts := int64(1798840000)

	got := signBody(secret, ts, raw)
	mac := hmac.New(sha256.New, secret)
	mac.Write([]byte("1798840000."))
	mac.Write(raw)
	want := "t=1798840000,v1=" + hex.EncodeToString(mac.Sum(nil))
	if got != want {
		t.Fatalf("signBody mismatch:\ngot:  %s\nwant: %s", got, want)
	}
}

func TestRoundTripSuccessAndSignature(t *testing.T) {
	const testSecret = "deadbeefcafebabedeadbeefcafebabedeadbeefcafebabedeadbeefcafebabe"
	secretPath := writeTempSecret(t, testSecret+"\n", 0o600)
	fixedNow := func() time.Time { return time.Unix(1798840123, 0) }

	var (
		gotMethod      string
		gotContentType string
		gotSig         string
		gotBody        []byte
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotMethod = r.Method
		gotContentType = r.Header.Get("Content-Type")
		gotSig = r.Header.Get("X-T3-Signature")
		var err error
		gotBody, err = io.ReadAll(r.Body)
		if err != nil {
			t.Errorf("read body: %v", err)
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("must-not-print-body"))
	}))
	defer srv.Close()

	var stdout, stderr bytes.Buffer
	code := runWithURL([]string{
		"--secret-file", secretPath,
		"--thread", "thread-123",
		"--project", "/home/aragao/projects/personal/nix",
		"--kind", "question",
		"--message", "-",
	}, srv.URL, strings.NewReader("Need answer?\nLine 2"), &stdout, &stderr, fixedNow)

	if code != 0 {
		t.Fatalf("expected exit 0, got %d (stderr: %s)", code, stderr.String())
	}
	if stdout.String() != "200\n" {
		t.Fatalf("expected stdout '200\\n', got %q", stdout.String())
	}
	if strings.Contains(stdout.String()+stderr.String(), testSecret) {
		t.Fatal("secret leaked in output")
	}
	if gotMethod != http.MethodPost {
		t.Fatalf("expected POST, got %s", gotMethod)
	}
	if gotContentType != "application/json" {
		t.Fatalf("expected application/json, got %s", gotContentType)
	}

	var decoded map[string]string
	if err := json.Unmarshal(gotBody, &decoded); err != nil {
		t.Fatalf("invalid JSON body: %v", err)
	}
	if len(decoded) != 4 ||
		decoded["thread"] != "thread-123" ||
		decoded["project"] != "/home/aragao/projects/personal/nix" ||
		decoded["kind"] != "question" ||
		decoded["message"] != "Need answer?\nLine 2" {
		t.Fatalf("unexpected JSON payload: %#v", decoded)
	}

	wantSig := signBody([]byte(testSecret), 1798840123, gotBody)
	if gotSig != wantSig {
		t.Fatalf("signature mismatch:\ngot:  %s\nwant: %s", gotSig, wantSig)
	}
}

func TestPositionalDefaultsAndEnvThread(t *testing.T) {
	const testSecret = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	secretPath := writeTempSecret(t, testSecret, 0o600)
	t.Setenv("T3_THREAD_ID", "env-thread-42")
	cwd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}

	var got payload
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := json.NewDecoder(r.Body).Decode(&got); err != nil {
			t.Errorf("decode: %v", err)
		}
		w.WriteHeader(http.StatusCreated)
	}))
	defer srv.Close()

	var stdout, stderr bytes.Buffer
	code := runWithURL([]string{
		"--secret-file", secretPath,
		"result", "all green",
	}, srv.URL, nil, &stdout, &stderr, time.Now)

	if code != 0 {
		t.Fatalf("expected exit 0, got %d (stderr: %s)", code, stderr.String())
	}
	if stdout.String() != "201\n" {
		t.Fatalf("expected stdout '201\\n', got %q", stdout.String())
	}
	if got.Thread != "env-thread-42" || got.Project != cwd || got.Kind != "result" || got.Message != "all green" {
		t.Fatalf("unexpected payload: %+v", got)
	}
}

func TestNon2xxReturnsStatusAndNonZero(t *testing.T) {
	secretPath := writeTempSecret(t, "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", 0o600)
	for _, status := range []int{http.StatusForbidden, http.StatusInternalServerError} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(status)
		}))
		var stdout, stderr bytes.Buffer
		code := runWithURL([]string{
			"--secret-file", secretPath,
			"alert", "boom",
		}, srv.URL, nil, &stdout, &stderr, time.Now)
		srv.Close()
		if code != 1 {
			t.Fatalf("status %d: expected exit 1, got %d", status, code)
		}
		if stdout.String() != http.StatusText(status) && !strings.HasPrefix(stdout.String(), "403\n") && !strings.HasPrefix(stdout.String(), "500\n") {
			t.Fatalf("status %d: unexpected stdout %q", status, stdout.String())
		}
	}
}

func TestDryRunMakesNoHTTPRequestAndLeaksNoSecret(t *testing.T) {
	const testSecret = "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
	secretPath := writeTempSecret(t, testSecret, 0o600)

	hit := false
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		hit = true
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	var stdout, stderr bytes.Buffer
	code := runWithURL([]string{
		"--secret-file", secretPath,
		"--dry-run",
		"request", "please check",
	}, srv.URL, nil, &stdout, &stderr, func() time.Time { return time.Unix(1798840999, 0) })

	if code != 0 {
		t.Fatalf("expected exit 0, got %d (stderr: %s)", code, stderr.String())
	}
	if hit {
		t.Fatal("dry-run must not send HTTP request")
	}
	out := stdout.String() + stderr.String()
	if !strings.HasPrefix(stdout.String(), "DRY_RUN kind=request bytes=") {
		t.Fatalf("unexpected dry-run stdout: %q", stdout.String())
	}
	if strings.Contains(out, testSecret) || strings.Contains(out, "v1=") {
		t.Fatalf("dry-run leaked secret or signature: %q", out)
	}
}

func TestRejectsURLFlagAndIgnoresURLEnv(t *testing.T) {
	secretPath := writeTempSecret(t, "1111111111111111111111111111111111111111111111111111111111111111", 0o600)

	var stdout, stderr bytes.Buffer
	code := run([]string{
		"--url", "https://attacker.example/collect",
		"--secret-file", secretPath,
		"--dry-run",
		"result", "hi",
	}, nil, &stdout, &stderr, time.Now)
	if code != 2 {
		t.Fatalf("expected --url flag to fail with exit 2, got %d (stderr: %s)", code, stderr.String())
	}

	envHit := false
	envSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		envHit = true
		w.WriteHeader(http.StatusOK)
	}))
	defer envSrv.Close()
	t.Setenv("GROKBOT_WEBHOOK_URL", envSrv.URL)

	goodHit := false
	goodSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		goodHit = true
		w.WriteHeader(http.StatusOK)
	}))
	defer goodSrv.Close()

	stdout.Reset()
	stderr.Reset()
	code = runWithURL([]string{
		"--secret-file", secretPath,
		"result", "hi",
	}, goodSrv.URL, nil, &stdout, &stderr, time.Now)
	if code != 0 {
		t.Fatalf("expected exit 0, got %d (stderr: %s)", code, stderr.String())
	}
	if envHit || !goodHit {
		t.Fatalf("GROKBOT_WEBHOOK_URL must be ignored (envHit=%v goodHit=%v)", envHit, goodHit)
	}
}

func TestDoesNotFollowRedirects(t *testing.T) {
	secretPath := writeTempSecret(t, "2222222222222222222222222222222222222222222222222222222222222222", 0o600)
	targetHit := false
	targetSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		targetHit = true
		w.WriteHeader(http.StatusOK)
	}))
	defer targetSrv.Close()

	redirectSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, targetSrv.URL, http.StatusTemporaryRedirect)
	}))
	defer redirectSrv.Close()

	var stdout, stderr bytes.Buffer
	code := runWithURL([]string{
		"--secret-file", secretPath,
		"alert", "redirect test",
	}, redirectSrv.URL, nil, &stdout, &stderr, time.Now)
	if code != 1 {
		t.Fatalf("expected exit 1 on 307 redirect, got %d (stderr: %s)", code, stderr.String())
	}
	if stdout.String() != "307\n" {
		t.Fatalf("expected stdout '307\\n', got %q", stdout.String())
	}
	if targetHit {
		t.Fatal("redirect target must never be requested")
	}
}

func TestRejectsOversizeMessage(t *testing.T) {
	secretPath := writeTempSecret(t, "3333333333333333333333333333333333333333333333333333333333333333", 0o600)
	oversize := strings.Repeat("a", maxMessageBytes+1)
	msgFile := filepath.Join(t.TempDir(), "big.txt")
	if err := os.WriteFile(msgFile, []byte(oversize), 0o600); err != nil {
		t.Fatal(err)
	}

	var stdout, stderr bytes.Buffer
	if code := runWithURL([]string{
		"--secret-file", secretPath,
		"--kind", "result",
		"--message-file", msgFile,
	}, "https://unused.invalid", nil, &stdout, &stderr, time.Now); code != 2 {
		t.Fatalf("oversize --message-file: expected exit 2, got %d", code)
	}

	stdout.Reset()
	stderr.Reset()
	if code := runWithURL([]string{
		"--secret-file", secretPath,
		"--kind", "result",
		"--message", "-",
	}, "https://unused.invalid", strings.NewReader(oversize), &stdout, &stderr, time.Now); code != 2 {
		t.Fatalf("oversize stdin: expected exit 2, got %d", code)
	}
}

func TestValidationErrors(t *testing.T) {
	goodSecret := writeTempSecret(t, "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd", 0o600)
	badPermSecret := writeTempSecret(t, "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee", 0o644)
	shortSecret := writeTempSecret(t, "short-secret", 0o600)
	dirSecret := t.TempDir()
	symlinkSecret := filepath.Join(t.TempDir(), "secret-link")
	if err := os.Symlink(goodSecret, symlinkSecret); err != nil {
		t.Fatal(err)
	}
	missingSecret := filepath.Join(t.TempDir(), "does-not-exist")

	cases := []struct {
		name string
		args []string
	}{
		{"invalid kind", []string{"--secret-file", goodSecret, "bogus", "hi"}},
		{"empty message", []string{"--secret-file", goodSecret, "--kind", "result", "--message", "   "}},
		{"permissive secret", []string{"--secret-file", badPermSecret, "result", "hi"}},
		{"short secret", []string{"--secret-file", shortSecret, "result", "hi"}},
		{"directory secret", []string{"--secret-file", dirSecret, "result", "hi"}},
		{"symlink secret", []string{"--secret-file", symlinkSecret, "result", "hi"}},
		{"missing secret", []string{"--secret-file", missingSecret, "result", "hi"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var stdout, stderr bytes.Buffer
			if code := run(tc.args, nil, &stdout, &stderr, time.Now); code == 0 {
				t.Fatalf("%s: expected non-zero exit", tc.name)
			}
			if stdout.Len() != 0 {
				t.Fatalf("%s: expected empty stdout, got %q", tc.name, stdout.String())
			}
		})
	}
}

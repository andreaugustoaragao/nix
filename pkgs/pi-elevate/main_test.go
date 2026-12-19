package main

import (
	"bufio"
	"bytes"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestParseSessionID(t *testing.T) {
	valid := "0123456789abcdef"
	got, err := parseSessionID("pi-elevate:" + valid)
	if err != nil || got != valid {
		t.Fatalf("expected %q, got %q, err=%v", valid, got, err)
	}
	for _, bad := range []string{
		"",
		"other:" + valid,
		"pi-elevate:../" + valid,
		"pi-elevate:" + strings.ToUpper(valid),
		"pi-elevate:short",
	} {
		if _, err := parseSessionID(bad); err == nil {
			t.Fatalf("expected error for %q", bad)
		}
	}
}

func TestRunRoundTripAndOneShotRejection(t *testing.T) {
	base, err := os.MkdirTemp("", "pie-")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(base)
	t.Setenv("XDG_RUNTIME_DIR", base)

	id := "0123456789abcdef"
	nonce := "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210"
	sessionDir := filepath.Join(base, "pi-e-"+id)
	if err := os.Mkdir(sessionDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sessionDir, "n"), []byte(nonce), 0o600); err != nil {
		t.Fatal(err)
	}

	sockPath := filepath.Join(sessionDir, "s")
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	if err := os.Chmod(sockPath, 0o600); err != nil {
		t.Fatal(err)
	}

	consumed := false
	done := make(chan struct{})
	go func() {
		defer close(done)
		for i := 0; i < 2; i++ {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			line, _ := bufio.NewReader(c).ReadString('\n')
			if strings.TrimSpace(line) == nonce && !consumed {
				consumed = true
				_, _ = c.Write([]byte("s3cr3t-pass"))
			}
			_ = c.Close()
		}
	}()

	var out bytes.Buffer
	if err := run([]string{"pi-elevate-askpass", "pi-elevate:" + id}, &out); err != nil {
		t.Fatalf("first run failed: %v", err)
	}
	if out.String() != "s3cr3t-pass\n" {
		t.Fatalf("unexpected stdout %q", out.String())
	}

	// Second invocation (simulating PAM retry) must fail cleanly when server closes empty.
	out.Reset()
	if err := run([]string{"pi-elevate-askpass", "pi-elevate:" + id}, &out); err == nil {
		t.Fatalf("expected second run to fail")
	}
	if out.Len() != 0 {
		t.Fatalf("expected empty stdout on rejection, got %q", out.String())
	}
	<-done
}

func TestRunRejectsLoosePermissions(t *testing.T) {
	base := t.TempDir()
	t.Setenv("XDG_RUNTIME_DIR", base)

	id := "aaaaaaaaaaaaaaaa"
	sessionDir := filepath.Join(base, "pi-e-"+id)
	if err := os.Mkdir(sessionDir, 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.Chmod(sessionDir, 0o755)
	var out bytes.Buffer
	if err := run([]string{"pi-elevate-askpass", "pi-elevate:" + id}, &out); err == nil {
		t.Fatalf("expected error for 0755 session dir")
	}
}

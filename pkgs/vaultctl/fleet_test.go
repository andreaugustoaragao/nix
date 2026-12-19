package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
)

func TestNetworkFolder(t *testing.T) {
	folders := []struct{ ID, Name string }{{testID, "network"}, {testFolder, "Personal"}}
	if id, e := networkFolder(folders, ""); id != testID || e != nil {
		t.Fatal("unique Network")
	}
	if _, e := networkFolder(folders, testFolder); e == nil {
		t.Fatal("wrong folder accepted")
	}
	folders[1].Name = "Network"
	if _, e := networkFolder(folders, ""); e == nil {
		t.Fatal("duplicate")
	}
	if id, e := networkFolder(folders, testFolder); e != nil || id != testFolder {
		t.Fatal("pin")
	}
}
func TestFleetActions(t *testing.T) {
	d := device{Actions: []string{"activate", "firmware", "check"}}
	closure := "/nix/store/" + strings.Repeat("a", 32) + "-nixos-system-workstation-26.11"
	if !d.allows(fleetRequest{"activate", "workstation", closure}) || !d.allows(fleetRequest{"firmware", "chief-tui-opn", "pre-26.7-20261213T1200"}) {
		t.Fatal("expected permitted request")
	}
	for _, r := range []fleetRequest{{"ssh", "workstation", ""}, {"upgrade", "tala", ""}, {"activate", "workstation", closure + ";id"}, {"activate", "prl-dev-vm", closure}, {"firmware", "chief-tui-opn", "pre-x;id"}, {"check", "maui", "id"}} {
		if d.allows(r) {
			t.Fatal("accepted invalid request", r)
		}
	}
}
func TestWindowAndRevocation(t *testing.T) {
	ctx, stop := context.WithCancel(context.Background())
	f := &fleet{session: "test", until: time.Now().Add(window), ctx: ctx, stop: stop, bw: bitwarden{path: "/nonexistent", home: t.TempDir()}}
	before := f.status(false)
	if window != 12*time.Hour || before.State != "ready" || before != f.status(false) {
		t.Fatal("sliding lease")
	}
	f.until = time.Now().Add(-time.Second)
	if f.status(false).State != "locked" {
		t.Fatal("expired")
	}
	done := make(chan bool, 1)
	go func() { done <- f.confirm(ctx, "pending") }()
	f.lock()
	if <-done || ctx.Err() == nil || f.status(true).Pending != "" {
		t.Fatal("revocation")
	}
	if f.unlock(context.Background(), 0, []byte("fixture")) == nil {
		t.Fatal("stale unlock")
	}
}
func TestAuditRetention(t *testing.T) {
	f := &fleet{bw: bitwarden{home: t.TempDir()}}
	if e := f.audit(1000, "check", "maui", "requested"); e != nil {
		t.Fatal(e)
	}
	path := filepath.Join(f.bw.home, "fleet-audit", "2001-01-01")
	if e := os.WriteFile(path, nil, 0600); e != nil {
		t.Fatal(e)
	}
	if e := f.audit(0, "", "", ""); e != nil {
		t.Fatal(e)
	}
	if _, e := os.Stat(path); !os.IsNotExist(e) {
		t.Fatal("retention")
	}
}

func TestFleetPinnedLogin(t *testing.T) {
	secret := rand.Text()
	var attempts atomic.Int32
	cfg := &ssh.ServerConfig{PasswordCallback: func(m ssh.ConnMetadata, p []byte) (*ssh.Permissions, error) {
		attempts.Add(1)
		if m.User() != "fixture" || string(p) != secret {
			return nil, denied
		}
		return nil, nil
	}}
	key := func() ssh.Signer {
		_, k, _ := ed25519.GenerateKey(rand.Reader)
		s, _ := ssh.NewSignerFromKey(k)
		return s
	}
	signer := key()
	cfg.AddHostKey(signer)
	l, e := net.Listen("tcp", "127.0.0.1:0")
	if e != nil {
		t.Fatal(e)
	}
	defer l.Close()
	go func() {
		for {
			c, e := l.Accept()
			if e != nil {
				return
			}
			go func() { defer c.Close(); ssh.NewServerConn(c, cfg) }()
		}
	}()
	d := device{User: "fixture", Address: l.Addr().String(), ItemID: testID, Actions: []string{"check"}, HostKey: string(ssh.MarshalAuthorizedKey(key().PublicKey()))}
	r := fleetRequest{Op: "check", Host: "test"}
	if !d.valid("test") || d.execute(context.Background(), r, secret) == nil || attempts.Load() != 0 {
		t.Fatal("wrong host key")
	}
	d.HostKey = string(ssh.MarshalAuthorizedKey(signer.PublicKey()))
	if e = d.execute(context.Background(), r, secret); e != nil || attempts.Load() != 1 {
		t.Fatal("pinned fixture", e)
	}
}

func TestFleetDisposableUnlock(t *testing.T) {
	bw, _, password := disposableVault(t)
	raw, e := bw.run(nil, "status")
	var s struct{ UserID, ServerURL string }
	if e != nil || json.Unmarshal(raw, &s) != nil {
		t.Fatal("status")
	}
	raw, e = bw.run([]byte(base64.StdEncoding.EncodeToString([]byte(`{"name":"Network"}`))), "create", "folder")
	var folder struct{ ID string }
	if e != nil || json.Unmarshal(raw, &folder) != nil {
		t.Fatal("fixture folder")
	}
	if _, e = bw.run(nil, "lock"); e != nil {
		t.Fatal("lock")
	}
	bw.session = ""
	f := &fleet{bw: bw, policy: policy{AccountID: s.UserID, ServerURL: s.ServerURL}}
	pw := []byte(password + "\n")
	if f.unlock(context.Background(), 0, pw) != nil {
		t.Fatal("unlock")
	}
	defer f.lock()
	if !bytes.Equal(pw, make([]byte, len(pw))) || f.registry.FolderID != folder.ID || f.status(false).State != "ready" {
		t.Fatal("bad window")
	}
	f.lock()
	if f.status(true).State != "locked" {
		t.Fatal("lock")
	}
}

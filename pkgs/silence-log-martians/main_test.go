package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestSilenceConfGlob(t *testing.T) {
	dir := t.TempDir()
	for _, iface := range []string{"all", "default", "eth0"} {
		sub := filepath.Join(dir, iface)
		if err := os.MkdirAll(sub, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(sub, "log_martians"), []byte("1\n"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	silenceConfGlob(filepath.Join(dir, "*", "log_martians"))
	for _, iface := range []string{"all", "default", "eth0"} {
		b, err := os.ReadFile(filepath.Join(dir, iface, "log_martians"))
		if err != nil {
			t.Fatal(err)
		}
		if string(b) != "0\n" {
			t.Fatalf("%s/log_martians = %q, want %q", iface, string(b), "0\n")
		}
	}
}

func TestDiscoverOtherNetnsDeduplicatesAndSkipsHost(t *testing.T) {
	proc := t.TempDir()
	hostFile := filepath.Join(proc, "hostns")
	netA := filepath.Join(proc, "nsA")
	netB := filepath.Join(proc, "nsB")
	for _, p := range []string{hostFile, netA, netB} {
		if err := os.WriteFile(p, nil, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	hostID, ok := statNetns(hostFile)
	if !ok {
		t.Fatal("statNetns(hostFile) failed")
	}

	link := func(pid, target string) {
		nsDir := filepath.Join(proc, pid, "ns")
		if err := os.MkdirAll(nsDir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(target, filepath.Join(nsDir, "net")); err != nil {
			t.Fatal(err)
		}
	}
	link("1", hostFile)
	link("10", netA)
	link("11", netA) // duplicate netns
	link("12", netB)
	link("self", netB) // non-numeric dir must be ignored

	got := discoverOtherNetns(proc, hostID)
	if len(got) != 2 {
		t.Fatalf("got %d unique namespaces %v, want 2", len(got), got)
	}
}

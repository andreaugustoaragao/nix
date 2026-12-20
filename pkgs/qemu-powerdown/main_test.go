package main

import (
	"bufio"
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestWaitsForGuestDisconnectAfterAcceptingPowerdown(t *testing.T) {
	dir, err := os.MkdirTemp("/tmp", "qmp-*")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	sockPath := filepath.Join(dir, "socket")

	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()

	done := make(chan error, 1)
	go func() {
		done <- powerdown(sockPath, 5*time.Second)
	}()

	conn, err := ln.Accept()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := conn.Write([]byte("{\"QMP\":{}}\n")); err != nil {
		t.Fatal(err)
	}
	r := bufio.NewReader(conn)
	for _, name := range []string{"qmp_capabilities", "system_powerdown"} {
		line, err := r.ReadBytes('\n')
		if err != nil {
			t.Fatal(err)
		}
		var req map[string]string
		if err := json.Unmarshal(line, &req); err != nil {
			t.Fatal(err)
		}
		if req["execute"] != name {
			t.Fatalf("expected execute=%q, got %q", name, req["execute"])
		}
		resp, _ := json.Marshal(map[string]any{"return": map[string]any{}, "id": name})
		if _, err := conn.Write(append(resp, '\n')); err != nil {
			t.Fatal(err)
		}
	}

	select {
	case err := <-done:
		t.Fatalf("expected powerdown to wait for guest disconnect, returned early: %v", err)
	case <-time.After(100 * time.Millisecond):
	}

	_ = conn.Close()
	if err := <-done; err != nil {
		t.Fatalf("powerdown failed: %v", err)
	}
}

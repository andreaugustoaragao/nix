package main

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

func writeMockScript(t *testing.T, body string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "mock-agent")
	if err := os.WriteFile(path, []byte("#!/bin/sh\n"+body), 0o755); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestRecoversAfterInitialFailure(t *testing.T) {
	dir := t.TempDir()
	attemptsFile := filepath.Join(dir, "attempts")
	agent := writeMockScript(t, fmt.Sprintf(`
echo x >> %q
n=$(wc -l < %q)
if [ "$n" -lt 3 ]; then
  exit 1
fi
exit 0
`, attemptsFile, attemptsFile))

	var sleeps []time.Duration
	var stderr bytes.Buffer
	rc := supervise(context.Background(), config{
		AgentBin:     agent,
		InitialDelay: time.Second,
		MaxDelay:     30 * time.Second,
		MaxAttempts:  10,
		ResetAfter:   5 * time.Second,
	}, &bytes.Buffer{}, &stderr, func(_ context.Context, d time.Duration) bool {
		sleeps = append(sleeps, d)
		return true
	})

	if rc != 0 {
		t.Fatalf("expected exit 0, got %d (stderr=%s)", rc, stderr.String())
	}
	raw, err := os.ReadFile(attemptsFile)
	if err != nil {
		t.Fatal(err)
	}
	if got := len(strings.Split(strings.TrimSpace(string(raw)), "\n")); got != 3 {
		t.Fatalf("expected 3 attempts, got %d", got)
	}
	wantSleeps := []time.Duration{time.Second, 2 * time.Second}
	if !slices.Equal(sleeps, wantSleeps) {
		t.Fatalf("expected sleeps %v, got %v", wantSleeps, sleeps)
	}
}

func TestCapsBackoffAndGivesUpAfterMaxAttempts(t *testing.T) {
	dir := t.TempDir()
	attemptsFile := filepath.Join(dir, "attempts")
	agent := writeMockScript(t, fmt.Sprintf("echo x >> %q\nexit 7\n", attemptsFile))

	var sleeps []time.Duration
	var stderr bytes.Buffer
	rc := supervise(context.Background(), config{
		AgentBin:     agent,
		InitialDelay: time.Second,
		MaxDelay:     30 * time.Second,
		MaxAttempts:  10,
		ResetAfter:   5 * time.Second,
	}, &bytes.Buffer{}, &stderr, func(_ context.Context, d time.Duration) bool {
		sleeps = append(sleeps, d)
		return true
	})

	if rc != 7 {
		t.Fatalf("expected exit 7, got %d", rc)
	}
	raw, err := os.ReadFile(attemptsFile)
	if err != nil {
		t.Fatal(err)
	}
	if got := len(strings.Split(strings.TrimSpace(string(raw)), "\n")); got != 10 {
		t.Fatalf("expected 10 attempts, got %d", got)
	}
	wantSleeps := []time.Duration{
		1 * time.Second,
		2 * time.Second,
		4 * time.Second,
		8 * time.Second,
		16 * time.Second,
		30 * time.Second,
		30 * time.Second,
		30 * time.Second,
		30 * time.Second,
	}
	if !slices.Equal(sleeps, wantSleeps) {
		t.Fatalf("expected sleeps %v, got %v", wantSleeps, sleeps)
	}
}

func TestResetsBackoffAfterHealthyRun(t *testing.T) {
	dir := t.TempDir()
	attemptsFile := filepath.Join(dir, "attempts")
	// Attempt 1 fails immediately (delay 10ms -> 20ms).
	// Attempt 2 runs past ResetAfter (40ms > 20ms) then fails (resets delay to 10ms).
	// Attempt 3 exits 0.
	agent := writeMockScript(t, fmt.Sprintf(`
echo x >> %q
n=$(wc -l < %q)
if [ "$n" -eq 1 ]; then
  exit 1
fi
if [ "$n" -eq 2 ]; then
  sleep 0.05
  exit 1
fi
exit 0
`, attemptsFile, attemptsFile))

	var sleeps []time.Duration
	rc := supervise(context.Background(), config{
		AgentBin:     agent,
		InitialDelay: 10 * time.Millisecond,
		MaxDelay:     100 * time.Millisecond,
		MaxAttempts:  3,
		ResetAfter:   20 * time.Millisecond,
	}, &bytes.Buffer{}, &bytes.Buffer{}, func(_ context.Context, d time.Duration) bool {
		sleeps = append(sleeps, d)
		return true
	})

	if rc != 0 {
		t.Fatalf("expected exit 0, got %d", rc)
	}
	wantSleeps := []time.Duration{10 * time.Millisecond, 10 * time.Millisecond}
	if !slices.Equal(sleeps, wantSleeps) {
		t.Fatalf("expected reset sleeps %v, got %v", wantSleeps, sleeps)
	}
}

func TestStopsCleanlyOnContextCancel(t *testing.T) {
	dir := t.TempDir()
	startedFile := filepath.Join(dir, "started")
	agent := writeMockScript(t, fmt.Sprintf("echo x >> %q\nsleep 30\n", startedFile))

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	done := make(chan int, 1)
	go func() {
		done <- supervise(ctx, config{
			AgentBin:     agent,
			InitialDelay: time.Second,
			MaxDelay:     30 * time.Second,
			MaxAttempts:  10,
			ResetAfter:   5 * time.Second,
		}, &bytes.Buffer{}, &bytes.Buffer{}, defaultSleep)
	}()

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(startedFile); err == nil {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if _, err := os.Stat(startedFile); err != nil {
		t.Fatal("mock agent did not start in time")
	}

	cancel()

	select {
	case rc := <-done:
		if rc != 0 {
			t.Fatalf("expected exit 0 on cancel, got %d", rc)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("supervise did not exit promptly after context cancel")
	}
}

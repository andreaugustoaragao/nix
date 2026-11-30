package gmail

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestOperationStoreLifecycle(t *testing.T) {
	store := &OperationStore{Dir: t.TempDir()}

	// First reservation succeeds.
	prev, err := store.Reserve("op-1")
	if err != nil || prev != nil {
		t.Fatalf("first Reserve: prev=%v err=%v", prev, err)
	}

	// Concurrent/duplicate reservation while unresolved must fail closed.
	if _, err := store.Reserve("op-1"); err == nil || !strings.Contains(err.Error(), "unresolved") {
		t.Fatalf("expected unresolved error on concurrent Reserve, got %v", err)
	}

	// Transition to dispatching -> uncertain must still refuse retry.
	if err := store.Transition("op-1", "dispatching", nil, nil); err != nil {
		t.Fatalf("Transition(dispatching): %v", err)
	}
	if err := store.Transition("op-1", "uncertain", nil, errors.New("timeout waiting for Sent")); err != nil {
		t.Fatalf("Transition(uncertain): %v", err)
	}
	if _, err := store.Reserve("op-1"); err == nil || !strings.Contains(err.Error(), "status=uncertain") {
		t.Fatalf("expected uncertain refusal on Reserve, got %v", err)
	}

	// Completed send returns idempotent replay without resending.
	want := &Receipt{Status: "sent", OperationID: "op-2", Subject: "Hi", VerifiedInSent: true}
	if _, err := store.Reserve("op-2"); err != nil {
		t.Fatalf("Reserve(op-2): %v", err)
	}
	if err := store.Transition("op-2", "sent", want, nil); err != nil {
		t.Fatalf("Transition(sent): %v", err)
	}
	got, err := store.Reserve("op-2")
	if err != nil || got == nil || got.Subject != "Hi" || got.Status != "sent" {
		t.Fatalf("expected idempotent replay, got receipt=%+v err=%v", got, err)
	}

	// Pre-send failure releases reservation cleanly.
	if _, err := store.Reserve("op-3"); err != nil {
		t.Fatalf("Reserve(op-3): %v", err)
	}
	store.ReleasePreSend("op-3")
	if _, err := store.Reserve("op-3"); err != nil {
		t.Fatalf("Reserve(op-3) after ReleasePreSend should succeed, got %v", err)
	}
}

func TestValidateDigest(t *testing.T) {
	valid := "a" + strings.Repeat("b", 63)
	if err := ValidateDigest(valid); err != nil {
		t.Fatalf("valid digest: %v", err)
	}
	if err := ValidateDigest(""); err != nil {
		t.Fatalf("empty digest allowed: %v", err)
	}
	for _, bad := range []string{"ABC" + strings.Repeat("a", 61), strings.Repeat("g", 64), strings.Repeat("a", 63)} {
		if err := ValidateDigest(bad); err == nil {
			t.Fatalf("expected error for digest %q", bad)
		}
	}
}

func TestOperationStoreDigestBinding(t *testing.T) {
	store := &OperationStore{Dir: t.TempDir()}
	digest := strings.Repeat("c", 64)
	if _, err := store.ReserveWithDigest("dig-op", digest); err != nil {
		t.Fatalf("ReserveWithDigest: %v", err)
	}
	want := &Receipt{Status: "sent", OperationID: "dig-op", Digest: digest, VerifiedInSent: true}
	if err := store.Transition("dig-op", "sent", want, nil); err != nil {
		t.Fatalf("Transition(sent): %v", err)
	}
	got, err := store.ReserveWithDigest("dig-op", digest)
	if err != nil || got == nil || got.Digest != digest {
		t.Fatalf("idempotent replay with matching digest: got=%+v err=%v", got, err)
	}
	if _, err := store.ReserveWithDigest("dig-op", strings.Repeat("d", 64)); err == nil || !strings.Contains(err.Error(), "digest mismatch") {
		t.Fatalf("expected digest mismatch on replay, got %v", err)
	}
	if _, err := store.ReserveWithDigest("dig-op", ""); err == nil || !strings.Contains(err.Error(), "digest mismatch") {
		t.Fatalf("expected digest mismatch when omitting digest on bound op, got %v", err)
	}
}

func TestWithAccountsLock(t *testing.T) {
	dir := t.TempDir()
	var wg sync.WaitGroup
	held := make(chan struct{})
	release := make(chan struct{})
	wg.Add(1)
	go func() {
		defer wg.Done()
		_ = WithAccountsLock(context.Background(), dir, func() error {
			close(held)
			<-release
			return nil
		})
	}()
	select {
	case <-held:
	case <-time.After(3 * time.Second):
		t.Fatal("timeout waiting for lock holder")
	}
	done := make(chan error, 1)
	go func() {
		done <- WithAccountsLock(context.Background(), dir, func() error { return nil })
	}()
	select {
	case <-done:
		t.Fatal("second lock acquired while first held")
	case <-time.After(150 * time.Millisecond):
	}
	close(release)
	wg.Wait()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("second lock after release: %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timeout waiting for second lock")
	}

	home := t.TempDir()
	t.Setenv("HOME", home)
	lockPath, err := defaultAccountsLockPath()
	if err != nil {
		t.Fatal(err)
	}
	want := filepath.Join(home, ".local", "share", "fulcrum-v2", "work-intake", "accounts-browser.lock")
	if lockPath != want {
		t.Fatalf("default lock path: got %q want %q", lockPath, want)
	}
	if err := WithAccountsLock(context.Background(), "", func() error {
		st, err := os.Stat(lockPath)
		if err != nil {
			return err
		}
		if st.Mode().Perm() != 0o600 {
			t.Errorf("lock file mode: %o", st.Mode().Perm())
		}
		return nil
	}); err != nil {
		t.Fatalf("WithAccountsLock default dir: %v", err)
	}
}

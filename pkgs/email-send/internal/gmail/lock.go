package gmail

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"syscall"
	"time"
)

func defaultAccountsLockPath() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("resolve accounts lock path: %w", err)
	}
	return filepath.Join(home, ".local", "share", "fulcrum-v2", "work-intake", "accounts-browser.lock"), nil
}

// WithAccountsLock acquires the shared accounts-browser profile lock, then runs fn.
// lockDir empty uses ~/.local/share/fulcrum-v2/work-intake/accounts-browser.lock;
// otherwise filepath.Join(lockDir, "accounts-browser.lock").
// It polls for LOCK_EX when contended and returns ctx.Err() if the context is canceled while waiting.
func WithAccountsLock(ctx context.Context, lockDir string, fn func() error) error {
	var lockPath string
	if lockDir == "" {
		p, err := defaultAccountsLockPath()
		if err != nil {
			return err
		}
		lockPath = p
	} else {
		lockPath = filepath.Join(lockDir, "accounts-browser.lock")
	}
	if err := os.MkdirAll(filepath.Dir(lockPath), 0o700); err != nil {
		return fmt.Errorf("create lock dir: %w", err)
	}
	fd, err := syscall.Open(lockPath, syscall.O_RDWR|syscall.O_CREAT|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0o600)
	if err != nil {
		return fmt.Errorf("open accounts lock %s: %w", lockPath, err)
	}
	defer syscall.Close(fd)
	if err := syscall.Fchmod(fd, 0o600); err != nil {
		return fmt.Errorf("chmod accounts lock: %w", err)
	}

	ticker := time.NewTicker(25 * time.Millisecond)
	defer ticker.Stop()
	for {
		flockErr := syscall.Flock(fd, syscall.LOCK_EX|syscall.LOCK_NB)
		if flockErr == nil {
			break
		}
		if flockErr != syscall.EWOULDBLOCK {
			return fmt.Errorf("flock accounts lock: %w", flockErr)
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-ticker.C:
		}
	}
	defer func() { _ = syscall.Flock(fd, syscall.LOCK_UN) }()
	return fn()
}
package chatsend

import (
	"os"
	"path/filepath"
	"syscall"
)

func defaultLockDir() string {
	home, err := os.UserHomeDir()
	if err != nil {
		return filepath.Join(".", ".local", "share", "fulcrum-v2", "work-intake")
	}
	return filepath.Join(home, ".local", "share", "fulcrum-v2", "work-intake")
}

// WithAccountsLock runs fn while holding an exclusive cross-process flock on
// <lockDir>/accounts-browser.lock. lockDir defaults to ~/.local/share/fulcrum-v2/work-intake.
func WithAccountsLock(lockDir string, fn func() error) error {
	if lockDir == "" {
		lockDir = defaultLockDir()
	}
	if err := os.MkdirAll(lockDir, 0o700); err != nil {
		return err
	}
	lockPath := filepath.Join(lockDir, "accounts-browser.lock")
	fd, err := syscall.Open(lockPath, syscall.O_RDWR|syscall.O_CREAT|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0o600)
	if err != nil {
		return err
	}
	defer syscall.Close(fd)
	if err := syscall.Fchmod(fd, 0o600); err != nil {
		return err
	}
	if err := syscall.Flock(fd, syscall.LOCK_EX); err != nil {
		return err
	}
	defer func() { _ = syscall.Flock(fd, syscall.LOCK_UN) }()
	return fn()
}
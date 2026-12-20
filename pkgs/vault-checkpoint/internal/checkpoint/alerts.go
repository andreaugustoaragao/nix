package checkpoint

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"sync"
	"syscall"
	"time"
)

type AlertState struct {
	Fingerprint string `json:"fingerprint"`
	NotifiedAt  string `json:"notifiedAt"`
}

type AlertStore struct {
	Operations map[string]AlertState `json:"operations"`
}

type Notifier func(title, message string)

// AlertDeduplicator persists per-operation failure fingerprints so an uneventful
// commit sweep never clears a persistent push failure alert.
type AlertDeduplicator struct {
	StateDir string
	Reminder time.Duration
	Notify   Notifier
	Now      func() time.Time
	mu       sync.Mutex
}

func (a *AlertDeduplicator) withFileLock(fn func()) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if err := os.MkdirAll(a.StateDir, 0o700); err != nil {
		fn()
		return
	}
	lockPath := filepath.Join(a.StateDir, "last-alert.lock")
	f, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		fn()
		return
	}
	defer f.Close()
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX); err == nil {
		defer syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
	}
	fn()
}

func (a *AlertDeduplicator) statePath() string {
	return filepath.Join(a.StateDir, "last-alert.json")
}

func (a *AlertDeduplicator) now() time.Time {
	if a.Now != nil {
		return a.Now()
	}
	return time.Now().UTC()
}

func (a *AlertDeduplicator) load() AlertStore {
	store := AlertStore{Operations: map[string]AlertState{}}
	raw, err := os.ReadFile(a.statePath())
	if err != nil {
		return store
	}
	if err := json.Unmarshal(raw, &store); err != nil || store.Operations == nil {
		store.Operations = map[string]AlertState{}
	}
	return store
}

func (a *AlertDeduplicator) save(store AlertStore) {
	if err := os.MkdirAll(a.StateDir, 0o700); err != nil {
		return
	}
	raw, err := json.MarshalIndent(store, "", "  ")
	if err != nil {
		return
	}
	raw = append(raw, '\n')
	tmp, err := os.CreateTemp(a.StateDir, "last-alert-*.tmp")
	if err != nil {
		return
	}
	tmpPath := tmp.Name()
	_ = tmp.Chmod(0o600)
	_, wErr := tmp.Write(raw)
	cErr := tmp.Close()
	if wErr != nil || cErr != nil {
		_ = os.Remove(tmpPath)
		return
	}
	_ = os.Rename(tmpPath, a.statePath())
}

func (a *AlertDeduplicator) ClearOperation(operation string) {
	if a == nil || a.StateDir == "" {
		return
	}
	a.withFileLock(func() {
		store := a.load()
		if _, ok := store.Operations[operation]; !ok {
			return
		}
		delete(store.Operations, operation)
		a.save(store)
	})
}

// ReportFailure sends a path-free desktop notification only if the operation's
// failure category changed or the reminder interval (default 24h) has elapsed.
func (a *AlertDeduplicator) ReportFailure(operation, categoryKey, title, safeMessage string) bool {
	if a == nil || a.StateDir == "" {
		return false
	}
	sum := sha256.Sum256([]byte(operation + ":" + categoryKey))
	fp := hex.EncodeToString(sum[:16])

	reminder := a.Reminder
	if reminder <= 0 {
		reminder = 24 * time.Hour
	}
	now := a.now().UTC()

	var notified bool
	a.withFileLock(func() {
		store := a.load()
		if prev, ok := store.Operations[operation]; ok && prev.Fingerprint == fp {
			if prevTime, pErr := time.Parse(time.RFC3339, prev.NotifiedAt); pErr == nil {
				if now.Sub(prevTime) < reminder {
					return
				}
			}
		}

		if a.Notify != nil {
			a.Notify(title, safeMessage)
		}
		store.Operations[operation] = AlertState{
			Fingerprint: fp,
			NotifiedAt:  now.Format(time.RFC3339),
		}
		a.save(store)
		notified = true
	})
	return notified
}

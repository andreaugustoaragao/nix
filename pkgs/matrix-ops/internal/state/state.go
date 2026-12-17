// Package state provides atomic JSON persistence for sync tokens, Loki cursors, and thread roots.
package state

import (
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"sort"
	"sync"
	"time"
)

const (
	maxThreadAge  = 7 * 24 * time.Hour
	maxThreadKeep = 500
)

// ThreadRef stores the root Matrix event ID for an incident card so resolutions reply in-thread.
type ThreadRef struct {
	EventID   string    `json:"event_id"`
	UpdatedAt time.Time `json:"updated_at"`
}

// Data holds persisted runtime state across restarts.
type Data struct {
	NextBatch       string               `json:"next_batch,omitempty"`
	LastChangeNS    int64                `json:"last_change_ns,omitempty"`
	ChangeReceipts  map[string]int64     `json:"change_receipts,omitempty"`
	IncidentThreads map[string]ThreadRef `json:"incident_threads,omitempty"`
}

// Store protects concurrent reads/writes and performs atomic 0600 temp-file saves.
type Store struct {
	mu   sync.RWMutex
	path string
	data Data
}

// Load opens an existing state file or initializes an empty Store if absent.
func Load(path string) (*Store, error) {
	s := &Store{
		path: path,
		data: Data{
			IncidentThreads: make(map[string]ThreadRef),
		},
	}
	if path == "" {
		return s, nil
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return s, nil
		}
		return nil, fmt.Errorf("read state %s: %w", path, err)
	}
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &s.data); err != nil {
			return nil, fmt.Errorf("parse state %s: %w", path, err)
		}
	}
	if s.data.IncidentThreads == nil {
		s.data.IncidentThreads = make(map[string]ThreadRef)
	}
	return s, nil
}

// NextBatch returns the persisted Matrix /sync batch token.
func (s *Store) NextBatch() string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.data.NextBatch
}

// SetNextBatch updates and persists the Matrix /sync token if changed.
func (s *Store) SetNextBatch(tok string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.data.NextBatch == tok {
		return nil
	}
	s.data.NextBatch = tok
	return s.saveLocked()
}

// LastChangeNS returns the persisted Loki nanosecond watermark for change polling.
func (s *Store) LastChangeNS() int64 {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.data.LastChangeNS
}

func (s *Store) ChangeReceipts(now time.Time) map[string]int64 {
	s.mu.RLock()
	defer s.mu.RUnlock()
	live := make(map[string]int64)
	for k, expires := range s.data.ChangeReceipts {
		if expires >= now.UnixNano() {
			live[k] = expires
		}
	}
	return live
}

func (s *Store) CommitChanges(cursor int64, receipts map[string]int64) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	before := s.data
	if cursor < before.LastChangeNS {
		return fmt.Errorf("stale Loki checkpoint")
	}
	s.data.LastChangeNS = cursor
	s.data.ChangeReceipts = maps.Clone(receipts)
	if err := s.saveLocked(); err != nil {
		s.data = before
		return err
	}
	return nil
}

// ThreadEvent returns the Matrix root event ID for key if recorded and fresh.
func (s *Store) ThreadEvent(key string) string {
	if key == "" {
		return ""
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	ref, ok := s.data.IncidentThreads[key]
	if !ok {
		return ""
	}
	return ref.EventID
}

// SetThread records or removes an incident thread mapping and prunes stale entries.
func (s *Store) SetThread(key, eventID string, now time.Time) error {
	if key == "" {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.data.IncidentThreads == nil {
		s.data.IncidentThreads = make(map[string]ThreadRef)
	}
	if eventID == "" {
		delete(s.data.IncidentThreads, key)
	} else {
		s.data.IncidentThreads[key] = ThreadRef{
			EventID:   eventID,
			UpdatedAt: now.UTC(),
		}
	}
	s.pruneThreadsLocked(now.UTC())
	return s.saveLocked()
}

func (s *Store) pruneThreadsLocked(now time.Time) {
	cutoff := now.Add(-maxThreadAge)
	for k, ref := range s.data.IncidentThreads {
		if !ref.UpdatedAt.IsZero() && ref.UpdatedAt.Before(cutoff) {
			delete(s.data.IncidentThreads, k)
		}
	}
	if len(s.data.IncidentThreads) <= maxThreadKeep {
		return
	}
	type kv struct {
		key string
		ts  time.Time
	}
	all := make([]kv, 0, len(s.data.IncidentThreads))
	for k, ref := range s.data.IncidentThreads {
		all = append(all, kv{key: k, ts: ref.UpdatedAt})
	}
	sort.Slice(all, func(i, j int) bool { return all[i].ts.Before(all[j].ts) })
	for i := 0; i < len(all)-maxThreadKeep; i++ {
		delete(s.data.IncidentThreads, all[i].key)
	}
}

func (s *Store) saveLocked() error {
	if s.path == "" {
		return nil
	}
	dir := filepath.Dir(s.path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	raw, err := json.MarshalIndent(s.data, "", "  ")
	if err != nil {
		return err
	}
	raw = append(raw, '\n')
	tmp, err := os.CreateTemp(dir, ".state-*.json")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpName)
		}
	}()
	if _, err := tmp.Write(raw); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpName, s.path); err != nil {
		return err
	}
	cleanup = false
	return nil
}

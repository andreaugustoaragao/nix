package gmail

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

var digestPattern = regexp.MustCompile(`^[0-9a-f]{64}$`)

// ValidateDigest rejects non-empty digests that are not exactly 64 lowercase hex chars.
func ValidateDigest(d string) error {
	d = trimDigest(d)
	if d == "" {
		return nil
	}
	if !digestPattern.MatchString(d) {
		return fmt.Errorf("invalid digest %q: want 64-char lowercase hex SHA-256", d)
	}
	return nil
}

func trimDigest(d string) string {
	return strings.TrimSpace(d)
}

// OperationStore provides atomic reservation and crash-safe state transitions for --operation IDs.
// States:
//   - "reserved":    acquired atomically before browser launch (pre-click)
//   - "dispatching": persisted immediately before clicking Gmail Send
//   - "uncertain":   click was attempted, but post-click confirmation/Sent check failed or timed out
//   - "sent":        verified delivered in Gmail Sent
type OperationStore struct {
	Dir string
}

type OperationRecord struct {
	OperationID string   `json:"operation_id"`
	Status      string   `json:"status"`
	Digest      string   `json:"digest,omitempty"`
	UpdatedUTC  string   `json:"updated_utc"`
	Error       string   `json:"error,omitempty"`
	Receipt     *Receipt `json:"receipt,omitempty"`
}

func (s *OperationStore) path(opID string) string {
	return filepath.Join(s.Dir, opID+".json")
}

func (s *OperationStore) readRecord(opID string) (OperationRecord, error) {
	raw, err := os.ReadFile(s.path(opID))
	if err != nil {
		return OperationRecord{}, err
	}
	var existing OperationRecord
	if err := json.Unmarshal(raw, &existing); err != nil {
		return OperationRecord{}, err
	}
	return existing, nil
}

func digestMismatch(existingDigest, want string) bool {
	return existingDigest != want
}

// Reserve atomically claims opID before any send attempt (no digest binding).
func (s *OperationStore) Reserve(opID string) (*Receipt, error) {
	return s.ReserveWithDigest(opID, "")
}

// ReserveWithDigest atomically claims opID, optionally binding a 64-hex content digest.
func (s *OperationStore) ReserveWithDigest(opID, digest string) (*Receipt, error) {
	digest = trimDigest(digest)
	if err := ValidateDigest(digest); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(s.Dir, 0o700); err != nil {
		return nil, fmt.Errorf("create operation state dir %s: %w", s.Dir, err)
	}
	p := s.path(opID)
	rec := OperationRecord{
		OperationID: opID,
		Status:      "reserved",
		Digest:      digest,
		UpdatedUTC:  time.Now().UTC().Format(time.RFC3339),
	}
	data, err := json.MarshalIndent(rec, "", "  ")
	if err != nil {
		return nil, err
	}
	data = append(data, '\n')

	f, err := os.OpenFile(p, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err == nil {
		_, werr := f.Write(data)
		cerr := f.Close()
		if werr != nil {
			_ = os.Remove(p)
			return nil, fmt.Errorf("write reservation %s: %w", p, werr)
		}
		if cerr != nil {
			_ = os.Remove(p)
			return nil, fmt.Errorf("close reservation %s: %w", p, cerr)
		}
		return nil, nil
	}
	if !errors.Is(err, os.ErrExist) {
		return nil, fmt.Errorf("reserve operation %s: %w", opID, err)
	}

	raw, rerr := os.ReadFile(p)
	if rerr != nil {
		return nil, fmt.Errorf("operation %q already reserved (%s) but unreadable: %w", opID, p, rerr)
	}
	var existing OperationRecord
	if uerr := json.Unmarshal(raw, &existing); uerr == nil && existing.Status != "" {
		if existing.Status == "sent" && existing.Receipt != nil {
			if digestMismatch(existing.Digest, digest) {
				return nil, fmt.Errorf("operation %q digest mismatch: stored digest %q does not match request digest %q",
					opID, existing.Digest, digest)
			}
			return existing.Receipt, nil
		}
		return nil, fmt.Errorf("operation %q is unresolved (status=%s, updated=%s, path=%s); verify Gmail Sent manually instead of retrying this operation ID",
			opID, existing.Status, existing.UpdatedUTC, p)
	}
	var legacy Receipt
	if uerr := json.Unmarshal(raw, &legacy); uerr == nil && legacy.Status == "sent" {
		legacyDigest := trimDigest(legacy.Digest)
		if digestMismatch(legacyDigest, digest) {
			return nil, fmt.Errorf("operation %q digest mismatch: stored digest %q does not match request digest %q",
				opID, legacyDigest, digest)
		}
		return &legacy, nil
	}
	return nil, fmt.Errorf("operation %q already exists at %s in unknown state; refusing to resend", opID, p)
}

// Transition atomically replaces the operation record via temp-file + fsync + rename + parent dir fsync.
func (s *OperationStore) Transition(opID, status string, receipt *Receipt, opErr error) error {
	digest := ""
	if existing, err := s.readRecord(opID); err == nil && existing.Digest != "" {
		digest = existing.Digest
	}
	if receipt != nil && trimDigest(receipt.Digest) != "" {
		digest = trimDigest(receipt.Digest)
	}
	if receipt != nil && trimDigest(receipt.Digest) == "" && digest != "" {
		receipt.Digest = digest
	}

	rec := OperationRecord{
		OperationID: opID,
		Status:      status,
		Digest:      digest,
		UpdatedUTC:  time.Now().UTC().Format(time.RFC3339),
		Receipt:     receipt,
	}
	if opErr != nil {
		rec.Error = opErr.Error()
	}
	data, err := json.MarshalIndent(rec, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')

	tmp, err := os.CreateTemp(s.Dir, opID+".*.tmp")
	if err != nil {
		return fmt.Errorf("create temp operation file: %w", err)
	}
	tmpPath := tmp.Name()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	if err := os.Rename(tmpPath, s.path(opID)); err != nil {
		_ = os.Remove(tmpPath)
		return fmt.Errorf("commit operation state %s: %w", status, err)
	}
	dir, err := os.Open(s.Dir)
	if err != nil {
		return fmt.Errorf("fsync operation state dir: %w", err)
	}
	defer dir.Close()
	if err := dir.Sync(); err != nil {
		return fmt.Errorf("fsync operation state dir: %w", err)
	}
	return nil
}

// ReleasePreSend removes an un-dispatched reservation when validation/compose failed BEFORE Send was clicked.
func (s *OperationStore) ReleasePreSend(opID string) {
	_ = os.Remove(s.path(opID))
}
package checkpoint

import (
	"bufio"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"syscall"
	"time"
)

const (
	WriteEventSchema     = "fulcrum.vault-write-event.v1"
	maxEventLineBytes    = 1024 * 1024      // 1 MiB max per JSONL event line
	maxHashableFileBytes = 64 * 1024 * 1024 // 64 MiB max for hashing
)

type WriteEventFile struct {
	Path   string  `json:"path"`
	Op     string  `json:"op"`
	SHA256 *string `json:"sha256"`
	Kind   string  `json:"kind"`
}

type WriteEventRecord struct {
	Schema    string           `json:"schema"`
	EventID   string           `json:"eventId"`
	TS        string           `json:"ts"`
	Writer    string           `json:"writer"`
	Phase     string           `json:"phase"`
	RunID     string           `json:"runId,omitempty"`
	BatchKind string           `json:"batchKind"`
	Files     []WriteEventFile `json:"files"`
}

type PendingWriter struct {
	Writer string `json:"writer"`
	SHA256 string `json:"sha256,omitempty"`
}

type EventCursor struct {
	Offsets         map[string]int64         `json:"offsets"`
	PendingWriters  map[string]PendingWriter `json:"pendingWriters,omitempty"`
	PendingBriefs   map[string]PendingWriter `json:"pendingBriefs,omitempty"`
	PendingRunFiles map[string]string        `json:"pendingRunFiles,omitempty"`
	MixedPaths      map[string]bool          `json:"mixedPaths,omitempty"`
	FirstDirtyAt    map[string]string        `json:"firstDirtyAt,omitempty"`
	LastBrief       string                   `json:"lastBriefRollover,omitempty"`
}

func LoadCursor(stateDir string) EventCursor {
	cur := EventCursor{
		Offsets:         map[string]int64{},
		PendingWriters:  map[string]PendingWriter{},
		PendingBriefs:   map[string]PendingWriter{},
		PendingRunFiles: map[string]string{},
		MixedPaths:      map[string]bool{},
		FirstDirtyAt:    map[string]string{},
	}
	raw, err := os.ReadFile(filepath.Join(stateDir, "cursor.json"))
	if err != nil {
		return cur
	}
	_ = json.Unmarshal(raw, &cur)
	if cur.Offsets == nil {
		cur.Offsets = map[string]int64{}
	}
	if cur.PendingWriters == nil {
		cur.PendingWriters = map[string]PendingWriter{}
	}
	if cur.PendingBriefs == nil {
		cur.PendingBriefs = map[string]PendingWriter{}
	}
	if cur.PendingRunFiles == nil {
		cur.PendingRunFiles = map[string]string{}
	}
	if cur.MixedPaths == nil {
		cur.MixedPaths = map[string]bool{}
	}
	if cur.FirstDirtyAt == nil {
		cur.FirstDirtyAt = map[string]string{}
	}
	return cur
}

func SaveCursor(stateDir string, cur EventCursor) error {
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		return err
	}
	raw, err := json.MarshalIndent(cur, "", "  ")
	if err != nil {
		return err
	}
	raw = append(raw, '\n')
	tmp, err := os.CreateTemp(stateDir, "cursor-*.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	_ = tmp.Chmod(0o600)
	_, wErr := tmp.Write(raw)
	cErr := tmp.Close()
	if wErr != nil || cErr != nil {
		_ = os.Remove(tmpPath)
		if wErr != nil {
			return wErr
		}
		return cErr
	}
	return os.Rename(tmpPath, filepath.Join(stateDir, "cursor.json"))
}

// ReadNewEvents reads unconsumed JSONL records from daily event files in eventsDir
// using O_NOFOLLOW|O_NONBLOCK and bounded line reads.
func ReadNewEvents(eventsDir string, cur EventCursor) ([]WriteEventRecord, map[string]int64) {
	nextOffsets := make(map[string]int64, len(cur.Offsets))
	for k, v := range cur.Offsets {
		nextOffsets[k] = v
	}
	if strings.TrimSpace(eventsDir) == "" {
		return nil, nextOffsets
	}
	entries, err := os.ReadDir(eventsDir)
	if err != nil {
		return nil, nextOffsets
	}
	var names []string
	for _, e := range entries {
		if !e.IsDir() && strings.HasSuffix(e.Name(), ".jsonl") {
			names = append(names, e.Name())
		}
	}
	sort.Strings(names)

	var records []WriteEventRecord
	for _, name := range names {
		full := filepath.Join(eventsDir, name)
		fd, err := syscall.Open(full, syscall.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK|syscall.O_CLOEXEC, 0)
		if err != nil {
			continue
		}
		f := os.NewFile(uintptr(fd), full)
		info, statErr := f.Stat()
		if statErr != nil || !info.Mode().IsRegular() {
			_ = f.Close()
			continue
		}
		offset := nextOffsets[name]
		if info.Size() <= offset {
			_ = f.Close()
			continue
		}
		if offset > 0 {
			if _, err := f.Seek(offset, io.SeekStart); err != nil {
				_ = f.Close()
				continue
			}
		}
		reader := bufio.NewReaderSize(f, 64*1024)
		pos := offset
		for {
			line, bytesRead, endedNL, tooLong, rErr := readBoundedLine(reader, maxEventLineBytes)
			if endedNL {
				pos += bytesRead
				if !tooLong {
					trimmed := strings.TrimSpace(string(line))
					if trimmed != "" {
						var rec WriteEventRecord
						if jErr := json.Unmarshal([]byte(trimmed), &rec); jErr == nil && rec.Schema == WriteEventSchema {
							records = append(records, rec)
						}
					}
				}
			}
			if rErr != nil {
				break
			}
		}
		_ = f.Close()
		nextOffsets[name] = pos
	}
	return records, nextOffsets
}

func readBoundedLine(br *bufio.Reader, limit int) ([]byte, int64, bool, bool, error) {
	var buf []byte
	var bytesRead int64
	tooLong := false
	for {
		chunk, err := br.ReadSlice('\n')
		bytesRead += int64(len(chunk))
		if !tooLong {
			if len(buf)+len(chunk) > limit {
				tooLong = true
				buf = nil
			} else {
				buf = append(buf, chunk...)
			}
		}
		if errors.Is(err, bufio.ErrBufferFull) {
			continue
		}
		endedNL := len(chunk) > 0 && chunk[len(chunk)-1] == '\n'
		return buf, bytesRead, endedNL, tooLong, err
	}
}

// PruneOldEventLogs deletes fully consumed daily JSONL files older than maxAge.
func PruneOldEventLogs(eventsDir string, offsets map[string]int64, now time.Time, maxAge time.Duration) {
	if strings.TrimSpace(eventsDir) == "" {
		return
	}
	entries, err := os.ReadDir(eventsDir)
	if err != nil {
		return
	}
	cutoff := now.UTC().Add(-maxAge)
	for _, e := range entries {
		name := e.Name()
		if e.IsDir() || !strings.HasSuffix(name, ".jsonl") {
			continue
		}
		dayStr := strings.TrimSuffix(name, ".jsonl")
		day, err := time.Parse("2006-01-02", dayStr)
		if err != nil || !day.Before(cutoff) {
			continue
		}
		full := filepath.Join(eventsDir, name)
		info, err := os.Lstat(full)
		if err != nil || !info.Mode().IsRegular() {
			continue
		}
		if offsets[name] >= info.Size() {
			if os.Remove(full) == nil {
				delete(offsets, name)
			}
		}
	}
}

// ReadRegularFileInRootNoFollow opens relPath strictly confined inside rootDir
// (using os.OpenRoot so symlinks in ANY ancestor or final component are rejected),
// checks regular-file mode and maxBytes, and returns raw bytes, mode, and SHA-256.
func ReadRegularFileInRootNoFollow(rootDir, relPath string, maxBytes int64) (data []byte, mode os.FileMode, shaHex string, err error) {
	root, err := os.OpenRoot(rootDir)
	if err != nil {
		return nil, 0, "", err
	}
	defer root.Close()
	linfo, err := root.Lstat(relPath)
	if err != nil {
		return nil, 0, "", err
	}
	if linfo.Mode()&os.ModeSymlink != 0 || !linfo.Mode().IsRegular() {
		return nil, linfo.Mode(), "", os.ErrInvalid
	}
	f, err := root.OpenFile(relPath, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, 0, "", err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, 0, "", err
	}
	if !info.Mode().IsRegular() {
		return nil, info.Mode(), "", os.ErrInvalid
	}
	if maxBytes > 0 && info.Size() > maxBytes {
		return nil, info.Mode(), "", ErrFileTooLarge
	}
	var reader io.Reader = f
	if maxBytes > 0 {
		reader = io.LimitReader(f, maxBytes+1)
	}
	data, err = io.ReadAll(reader)
	if err != nil {
		return nil, info.Mode(), "", err
	}
	if maxBytes > 0 && int64(len(data)) > maxBytes {
		return nil, info.Mode(), "", ErrFileTooLarge
	}
	sum := sha256.Sum256(data)
	return data, info.Mode(), hex.EncodeToString(sum[:]), nil
}

// StreamFileSHA256InRootNoFollow streams a regular file's SHA-256 digest and size
// confined to rootDir (no symlink traversal in any component, no RAM buffering, no 64 MiB cap).
func StreamFileSHA256InRootNoFollow(rootDir, relPath string) (mode os.FileMode, size int64, shaHex string, err error) {
	root, err := os.OpenRoot(rootDir)
	if err != nil {
		return 0, 0, "", err
	}
	defer root.Close()
	linfo, err := root.Lstat(relPath)
	if err != nil {
		return 0, 0, "", err
	}
	if linfo.Mode()&os.ModeSymlink != 0 || !linfo.Mode().IsRegular() {
		return linfo.Mode(), 0, "", os.ErrInvalid
	}
	f, err := root.OpenFile(relPath, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return 0, 0, "", err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return 0, 0, "", err
	}
	if !info.Mode().IsRegular() {
		return info.Mode(), 0, "", os.ErrInvalid
	}
	h := sha256.New()
	n, err := io.Copy(h, f)
	if err != nil {
		return info.Mode(), 0, "", err
	}
	return info.Mode(), n, hex.EncodeToString(h.Sum(nil)), nil
}

var ErrFileTooLarge = errors.New("file exceeds allowed size limit")

// FileSHA256NoFollow computes the SHA-256 hex digest of a regular file without following symlinks.
func FileSHA256NoFollow(absPath string) (string, error) {
	fd, err := syscall.Open(absPath, syscall.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK|syscall.O_CLOEXEC, 0)
	if err != nil {
		return "", err
	}
	f := os.NewFile(uintptr(fd), absPath)
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return "", err
	}
	if !info.Mode().IsRegular() {
		return "", os.ErrInvalid
	}
	if info.Size() > maxHashableFileBytes {
		return "", ErrFileTooLarge
	}
	h := sha256.New()
	n, err := io.Copy(h, io.LimitReader(f, maxHashableFileBytes+1))
	if err != nil {
		return "", err
	}
	if n > maxHashableFileBytes {
		return "", ErrFileTooLarge
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

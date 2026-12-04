package chatsend

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
)

const (
	Signature             = "- sent by Fulcrum"
	Marker                = "\u200b"
	MaxAttachment         = 26_214_400
	MaxJSONBytes          = 131_072
	MaxReceiptBytes       = 512 * 1024
	MaxBrowserOutputBytes = 4 * 1024 * 1024
	MaxScreenshotSize     = 16 * 1024 * 1024
)

var (
	TokenRe        = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$`)
	ChatURLRe         = regexp.MustCompile(`^https://chat\.google\.com/(?:u/[0-9]+/)?app/(?:chat|space)/[a-zA-Z0-9_-]+$`)
	ChatURLStripRe    = regexp.MustCompile(`^https://chat\.google\.com/(?:u/[0-9]+/)?`)
	chatURLIDRe       = regexp.MustCompile(`^[a-zA-Z0-9_-]+$`)
	chatURLUserIdxRe  = regexp.MustCompile(`^[0-9]+$`)
	ExternalDigestRe  = regexp.MustCompile(`^[0-9a-f]{64}$`)
	EmailRe        = regexp.MustCompile(`^[^\s()@]+@[^\s()@]+$`)
	StrictEmailRe  = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$`)
	LangRe         = regexp.MustCompile(`^[a-zA-Z0-9_+.-]{0,24}$`)
	QueryRe        = regexp.MustCompile(`^[a-zA-Z0-9]{2,24}$`)
	WhitespaceRe   = regexp.MustCompile(`\s+`)
	MultiNewlineRe = regexp.MustCompile(`\n{3,}`)
)

var EditorTarget = map[string]any{
	"role":  "textbox",
	"name":  "History is on",
	"exact": true,
}

// StopError carries a bounded outcome and machine-readable reason.
type StopError struct {
	Reason  string
	Outcome string
}

func (e *StopError) Error() string { return e.Reason }

func Stop(reason string, outcomes ...string) *StopError {
	outcome := "needs_attention"
	if len(outcomes) > 0 && outcomes[0] != "" {
		outcome = outcomes[0]
	}
	return &StopError{Reason: reason, Outcome: outcome}
}

func ExitCode(outcome string) int {
	switch outcome {
	case "ok", "preview", "sent":
		return 0
	case "needs_attention":
		return 2
	case "uncertain":
		return 3
	default:
		return 1
	}
}

func NewUUIDHex() (string, error) {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	return hex.EncodeToString(b[:]), nil
}

// Encode produces compact canonical JSON with sorted map keys and unescaped HTML/UTF-8.
func Encode(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(buf.Bytes(), []byte("\n")), nil
}

// Digest returns the lowercase SHA-256 hex digest of Encode(v).
func Digest(v any) (string, error) {
	raw, err := Encode(v)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:]), nil
}

func RouteKey(rawURL string) (string, error) {
	if canon, ok := CanonicalChatURL(rawURL); ok {
		if id, idOK := ChatURLConversationID(canon); idOK {
			return Digest("app/chat/" + id)
		}
	}
	stripped := ChatURLStripRe.ReplaceAllString(rawURL, "")
	return Digest(stripped)
}

// LegacyRouteAliasKey preserves exact persisted alias generation for unaliased previews across upgrades.
func LegacyRouteAliasKey(rawURL string) (string, error) {
	stripped := ChatURLStripRe.ReplaceAllString(rawURL, "")
	return Digest(stripped)
}

// AudienceMatchesLandingURL verifies that landingCanon belongs to the same conversation as expectedCanon
// and does not cross from a DM target into a /app/space/ landing URL.
func AudienceMatchesLandingURL(targetKind, expectedCanon, landingCanon string) bool {
	if !SameChatConversation(expectedCanon, landingCanon) {
		return false
	}
	effectiveKind := targetKind
	if effectiveKind == "" {
		if strings.HasPrefix(expectedCanon, "https://chat.google.com/app/space/") {
			effectiveKind = "space"
		} else {
			effectiveKind = "dm"
		}
	}
	if (effectiveKind == "dm" || effectiveKind == "chat") &&
		strings.HasPrefix(landingCanon, "https://chat.google.com/app/space/") {
		return false
	}
	return true
}

// CanonicalChatURL normalizes chat.google.com conversation URLs.
func CanonicalChatURL(raw string) (string, bool) {
	raw = strings.TrimSpace(raw)
	if raw == "" || strings.Contains(raw, "..") {
		return "", false
	}
	if !strings.HasPrefix(raw, "http") {
		if strings.HasPrefix(raw, "/") {
			raw = "https://chat.google.com" + raw
		} else {
			return "", false
		}
	}
	u, err := url.Parse(raw)
	if err != nil || u == nil {
		return "", false
	}
	if u.Scheme != "https" || strings.ToLower(u.Hostname()) != "chat.google.com" {
		return "", false
	}
	if u.Port() != "" || u.User != nil {
		return "", false
	}
	if u.RawQuery != "" || u.Fragment != "" {
		return "", false
	}
	path := strings.TrimSuffix(u.EscapedPath(), "/")
	if path == "" {
		path = strings.TrimSuffix(u.Path, "/")
	}
	trimmed := strings.Trim(path, "/")
	if trimmed == "" {
		return "", false
	}
	segs := strings.Split(trimmed, "/")
	var kind, id string
	switch len(segs) {
	case 3:
		if segs[0] != "app" {
			return "", false
		}
		kind, id = segs[1], segs[2]
	case 5:
		if segs[0] != "u" || !chatURLUserIdxRe.MatchString(segs[1]) || segs[2] != "app" {
			return "", false
		}
		kind, id = segs[3], segs[4]
	default:
		return "", false
	}
	if !chatURLIDRe.MatchString(id) {
		return "", false
	}
	switch kind {
	case "chat", "dm":
		kind = "chat"
	case "space", "room":
		kind = "space"
	default:
		return "", false
	}
	canon := "https://chat.google.com/app/" + kind + "/" + id
	if !regexp.MustCompile(`^https://chat\.google\.com/app/(?:chat|space)/[a-zA-Z0-9_-]+$`).MatchString(canon) {
		return "", false
	}
	return canon, true
}

// ChatURLConversationID extracts the conversation ID from a canonical chat.google.com URL.
func ChatURLConversationID(canon string) (string, bool) {
	for _, prefix := range []string{"https://chat.google.com/app/chat/", "https://chat.google.com/app/space/"} {
		if strings.HasPrefix(canon, prefix) {
			id := strings.TrimPrefix(canon, prefix)
			if id != "" && !strings.Contains(id, "/") && chatURLIDRe.MatchString(id) {
				return id, true
			}
		}
	}
	return "", false
}

// SameChatConversation returns true when two canonical chat URLs point to the same conversation ID,
// allowing Google Chat's /app/space/<id> <-> /app/chat/<id> route canonicalization.
func SameChatConversation(a, b string) bool {
	if a == b {
		return true
	}
	idA, okA := ChatURLConversationID(a)
	idB, okB := ChatURLConversationID(b)
	return okA && okB && idA == idB
}

func NormalizeSpace(s string) string {
	return strings.TrimSpace(WhitespaceRe.ReplaceAllString(s, " "))
}

func PrivateDir(path string) (string, error) {
	if err := os.MkdirAll(path, 0o700); err != nil {
		return "", Stop("unsafe_state_directory", "failed")
	}
	info, err := os.Lstat(path)
	if err != nil {
		return "", Stop("unsafe_state_directory", "failed")
	}
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok || !info.IsDir() || int(st.Uid) != os.Getuid() {
		return "", Stop("unsafe_state_directory", "failed")
	}
	if err := os.Chmod(path, 0o700); err != nil {
		return "", Stop("unsafe_state_directory", "failed")
	}
	return path, nil
}

func syncDir(dir string) error {
	f, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer f.Close()
	return f.Sync()
}

func AtomicWriteJSON(path string, v any) error {
	data, err := Encode(v)
	if err != nil {
		return err
	}
	dir := filepath.Dir(path)
	tmp, err := os.CreateTemp(dir, ".write-*")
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
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpName, path); err != nil {
		return err
	}
	cleanup = false
	return syncDir(dir)
}

func ReadJSON(path string, private bool) (map[string]any, error) {
	return ReadJSONBounded(path, private, MaxJSONBytes)
}

func ReadReceiptJSON(path string) (map[string]any, error) {
	return ReadJSONBounded(path, true, MaxReceiptBytes)
}

func ReadJSONBounded(path string, private bool, maxBytes int64) (map[string]any, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return nil, Stop("unreadable_or_invalid_json")
	}
	if !info.Mode().IsRegular() || info.Size() > maxBytes {
		return nil, Stop("invalid_input_file")
	}
	if private {
		st, ok := info.Sys().(*syscall.Stat_t)
		if !ok || int(st.Uid) != os.Getuid() || info.Mode().Perm()&0o077 != 0 {
			return nil, Stop("input_file_must_be_private")
		}
	}
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
	if err != nil {
		return nil, Stop("unreadable_or_invalid_json")
	}
	defer f.Close()
	raw, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if err != nil || int64(len(raw)) > maxBytes {
		return nil, Stop("unreadable_or_invalid_json")
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var out map[string]any
	if err := dec.Decode(&out); err != nil || out == nil {
		return nil, Stop("unreadable_or_invalid_json")
	}
	// Ensure no trailing garbage tokens.
	var extra any
	if err := dec.Decode(&extra); err != io.EOF {
		return nil, Stop("unreadable_or_invalid_json")
	}
	return out, nil
}

func WithLock(path string, fn func() error) error {
	fd, err := syscall.Open(path, syscall.O_RDWR|syscall.O_CREAT|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0o600)
	if err != nil {
		return err
	}
	defer syscall.Close(fd)
	if err := syscall.Fchmod(fd, 0o600); err != nil {
		return err
	}
	if err := syscall.Flock(fd, syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		if errors.Is(err, syscall.EWOULDBLOCK) || errors.Is(err, syscall.EAGAIN) {
			return Stop("operation_or_route_busy")
		}
		return err
	}
	return fn()
}

func asString(v any) (string, bool) {
	s, ok := v.(string)
	return s, ok
}

func asMap(v any) (map[string]any, bool) {
	m, ok := v.(map[string]any)
	return m, ok
}

func asSlice(v any) ([]any, bool) {
	s, ok := v.([]any)
	return s, ok
}

func asBool(v any) (bool, bool) {
	b, ok := v.(bool)
	return b, ok
}

func asInt64(v any) (int64, bool) {
	switch n := v.(type) {
	case int:
		return int64(n), true
	case int64:
		return n, true
	case json.Number:
		i, err := n.Int64()
		return i, err == nil
	case float64:
		if float64(int64(n)) == n {
			return int64(n), true
		}
		return 0, false
	default:
		return 0, false
	}
}

func jsonEqual(a, b any) bool {
	ea, err1 := Encode(a)
	eb, err2 := Encode(b)
	return err1 == nil && err2 == nil && bytes.Equal(ea, eb)
}

func fmtErr(err error) (outcome, reason string) {
	var se *StopError
	if errors.As(err, &se) {
		return se.Outcome, se.Reason
	}
	return "failed", fmt.Sprintf("internal_or_storage_error")
}

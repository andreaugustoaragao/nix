package checkpoint

import (
	"bufio"
	"bytes"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"
)

const LFSPointerPrefix = "version https://git-lfs.github.com/spec/v1\n"

var (
	ErrInvalidFrontmatter = errors.New("malformed or unclosed YAML frontmatter")

	deniedSegments = map[string]bool{
		".git":            true,
		".audit":          true,
		".fulcrum":        true,
		".loop":           true,
		".playwright-mcp": true,
	}

	deniedDBSuffixes = []string{
		".db", ".db-wal", ".db-shm", ".db-journal",
		".sqlite", ".sqlite3", ".sqlite-wal", ".sqlite-shm", ".sqlite-journal",
	}

	lfsExtensions = map[string]bool{
		".mp4":  true,
		".mov":  true,
		".mp3":  true,
		".wav":  true,
		".zip":  true,
		".pdf":  true,
		".pptx": true,
		".docx": true,
		".png":  true,
		".jpg":  true,
		".jpeg": true,
	}

	textExtensions = map[string]bool{
		".md":       true,
		".markdown": true,
		".txt":      true,
		".json":     true,
		".yaml":     true,
		".yml":      true,
		".html":     true,
		".htm":      true,
		".css":      true,
		".js":       true,
		".ts":       true,
		".toml":     true,
	}

	allowedTopAreas = map[string]bool{
		"actions":       true,
		"architecture":  true,
		"archive":       true,
		"attachments":   true,
		"guides":        true,
		"inbox":         true,
		"leadership":    true,
		"meetings":      true,
		"organizations": true,
		"people":        true,
		"presentations": true,
		"projects":      true,
		"topics":        true,
		"weekly":        true,
	}

	allowedKinds = map[string]bool{
		"action-item": true,
		"brief":       true,
		"companion":   true,
		"dashboard":   true,
		"decision":    true,
		"meeting":     true,
		"note":        true,
		"person":      true,
		"project":     true,
		"topic":       true,
		"weekly":      true,
		"binary":      true,
		"other":       true,
	}

	allowedWriters = map[string]bool{
		"fulcrum:work-intake":     true,
		"fulcrum:call-processing": true,
		"fulcrum:dashboard":       true,
		"fulcrum:actions":         true,
		"fulcrum:assistant":       true,
		"fulcrum:upload":          true,
		"fulcrum:companion":       true,
		"human":                   true,
		"mixed":                   true,
		"manual":                  true,
	}

	allowedTriggers = map[string]bool{
		"batch-complete":  true,
		"brief-rollover":  true,
		"idle-debounce":   true,
		"max-age-ceiling": true,
		"manual":          true,
	}

	safeCommitMsgRe = regexp.MustCompile(`^[a-zA-Z0-9_.,:()/+~ \[\]\-=\n]+$`)
	safeHostRe      = regexp.MustCompile(`^[a-zA-Z0-9._-]{1,64}$`)
	safeRunIDRe     = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$`)
)

// ValidateGitRelPath validates a raw Git-reported relative path without mutating
// spaces or backslashes so Lstat and literal-pathspec Git calls target the exact file.
func ValidateGitRelPath(raw string) bool {
	if raw == "" || strings.ContainsRune(raw, 0) || strings.HasPrefix(raw, "/") || filepath.IsAbs(raw) {
		return false
	}
	for _, seg := range strings.Split(raw, "/") {
		if seg == "" || seg == "." || seg == ".." {
			return false
		}
	}
	return true
}

// NormalizeRelPath cleans a path strictly for policy/denylist classification.
func NormalizeRelPath(raw string) string {
	trimmed := strings.TrimSpace(strings.ReplaceAll(raw, "\\", "/"))
	if trimmed == "" || strings.ContainsRune(trimmed, 0) || strings.HasPrefix(trimmed, "/") || filepath.IsAbs(trimmed) {
		return ""
	}
	cleaned := strings.TrimPrefix(path.Clean(trimmed), "./")
	cleaned = strings.TrimRight(cleaned, "/")
	if cleaned == "" || cleaned == "." || cleaned == ".." || strings.HasPrefix(cleaned, "../") {
		return ""
	}
	for _, seg := range strings.Split(cleaned, "/") {
		if seg == "" || seg == "." || seg == ".." {
			return ""
		}
	}
	return cleaned
}

// IsMetaMdPath reports whether a path ends with `.meta.md` (case-insensitive).
func IsMetaMdPath(relPath string) bool {
	return strings.HasSuffix(strings.ToLower(relPath), ".meta.md")
}

// StripMetaMdSuffix strips `.meta.md` case-insensitively while preserving original case.
func StripMetaMdSuffix(relPath string) (string, bool) {
	if !IsMetaMdPath(relPath) {
		return relPath, false
	}
	return relPath[:len(relPath)-len(".meta.md")], true
}

func isDeniedNormalized(lower string) bool {
	for _, seg := range strings.Split(lower, "/") {
		if deniedSegments[seg] {
			return true
		}
	}
	if lower == "inbox/calls" || strings.HasPrefix(lower, "inbox/calls/") {
		return true
	}
	if lower == "attachments/transcripts" || strings.HasPrefix(lower, "attachments/transcripts/") {
		return true
	}
	base := path.Base(lower)
	if base == "core" || strings.HasPrefix(base, "core.") {
		return true
	}
	for _, suf := range deniedDBSuffixes {
		if strings.HasSuffix(base, suf) {
			return true
		}
	}
	return false
}

// IsDeniedPath enforces the ADR-0024 hard denylist independent of .gitignore,
// checking BOTH raw `/`-split segments (never allowing backslash-to-slash `..`
// collapsing to hide a restricted directory on Linux) AND normalized segments,
// plus case-insensitive `.meta.md` companions of denied files.
func IsDeniedPath(raw string) bool {
	if raw == "" || strings.ContainsRune(raw, 0) || strings.HasPrefix(raw, "/") || filepath.IsAbs(raw) {
		return true
	}
	// Check raw `/`-split path first (exact Linux path semantics).
	rawLower := strings.ToLower(strings.TrimRight(raw, "/"))
	if rawLower == "" || isDeniedNormalized(rawLower) {
		return true
	}
	if sibling, ok := StripMetaMdSuffix(rawLower); ok {
		if sibling == "" || isDeniedNormalized(sibling) {
			return true
		}
	}
	// Also reject backslash-containing paths if normalized form is invalid or denied.
	norm := NormalizeRelPath(raw)
	if norm == "" {
		return true
	}
	lower := strings.ToLower(norm)
	if isDeniedNormalized(lower) {
		return true
	}
	if sibling, ok := StripMetaMdSuffix(lower); ok {
		if sibling == "" || isDeniedNormalized(sibling) {
			return true
		}
	}
	return false
}

// IsBriefPath returns true for high-churn Work Intake daily brief files.
func IsBriefPath(relPath string) bool {
	norm := strings.ToLower(NormalizeRelPath(relPath))
	return strings.HasPrefix(norm, "inbox/briefs/")
}

// IsLFSPath returns true if the path extension is tracked by Git LFS per ADR-0024.
func IsLFSPath(relPath string) bool {
	ext := strings.ToLower(path.Ext(relPath))
	return lfsExtensions[ext]
}

// IsTextPath returns true for files scanned for Git conflict markers.
func IsTextPath(relPath string) bool {
	ext := strings.ToLower(path.Ext(relPath))
	return textExtensions[ext]
}

// IsMarkdownPath returns true for Markdown files inspected for frontmatter policy.
func IsMarkdownPath(relPath string) bool {
	ext := strings.ToLower(path.Ext(relPath))
	return ext == ".md" || ext == ".markdown"
}

// ParseLFSPointer strictly validates a Git LFS v1 pointer blob line-by-line
// (version, oid sha256:<64-lower-hex>, size <uint>) and returns its SHA-256 hex digest and size.
func ParseLFSPointer(blob []byte) (oidHex string, size int64, ok bool) {
	if len(blob) == 0 || len(blob) > 1024 {
		return "", 0, false
	}
	text := string(blob)
	if strings.ContainsRune(text, '\r') || !strings.HasSuffix(text, "\n") {
		return "", 0, false
	}
	lines := strings.Split(strings.TrimSuffix(text, "\n"), "\n")
	if len(lines) != 3 {
		return "", 0, false
	}
	if lines[0] != "version https://git-lfs.github.com/spec/v1" {
		return "", 0, false
	}
	if !strings.HasPrefix(lines[1], "oid sha256:") {
		return "", 0, false
	}
	oid := strings.TrimPrefix(lines[1], "oid sha256:")
	if len(oid) != 64 {
		return "", 0, false
	}
	for i := 0; i < len(oid); i++ {
		c := oid[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return "", 0, false
		}
	}
	if !strings.HasPrefix(lines[2], "size ") {
		return "", 0, false
	}
	szStr := strings.TrimPrefix(lines[2], "size ")
	if szStr == "" {
		return "", 0, false
	}
	sz, err := strconv.ParseInt(szStr, 10, 64)
	if err != nil || sz < 0 {
		return "", 0, false
	}
	return oid, sz, true
}

// IsValidLFSPointer checks whether blob bytes are a strict Git LFS v1 pointer file.
func IsValidLFSPointer(blob []byte) bool {
	_, _, ok := ParseLFSPointer(blob)
	return ok
}

// HasConflictMarkersReader streams arbitrary-length lines without scanner truncation
// and reports whether unresolved Git conflict markers appear outside code fences.
func HasConflictMarkersReader(r io.Reader) (bool, error) {
	br := bufio.NewReaderSize(r, 64*1024)
	inFence := false
	for {
		line, err := br.ReadString('\n')
		if err != nil && !errors.Is(err, io.EOF) {
			return false, err
		}
		if len(line) > 0 {
			line = strings.TrimRight(line, "\r\n")
			trimmed := strings.TrimSpace(line)
			if strings.HasPrefix(trimmed, "```") || strings.HasPrefix(trimmed, "~~~") {
				inFence = !inFence
			} else if !inFence {
				if strings.HasPrefix(line, "<<<<<<< ") || line == "=======" || strings.HasPrefix(line, ">>>>>>> ") {
					return true, nil
				}
			}
		}
		if errors.Is(err, io.EOF) {
			return false, nil
		}
	}
}

// HasConflictMarkers is a convenience wrapper for string inputs.
func HasConflictMarkers(content string) bool {
	found, err := HasConflictMarkersReader(strings.NewReader(content))
	if err != nil {
		return true // fail closed
	}
	return found
}

// FrontmatterValue represents a parsed top-level YAML frontmatter field.
type FrontmatterValue struct {
	Scalar   bool
	Value    string
	RawEmpty bool
}

// Frontmatter holds top-level fields parsed from a YAML frontmatter block.
type Frontmatter struct {
	HasFrontmatter bool
	Fields         map[string]FrontmatterValue
}

func decodeYAMLDoubleQuoted(raw string) (string, error) {
	if len(raw) < 2 || raw[0] != '"' {
		return "", ErrInvalidFrontmatter
	}
	var out strings.Builder
	i := 1
	for i < len(raw) {
		ch := raw[i]
		if ch == '"' {
			rest := strings.TrimSpace(raw[i+1:])
			if rest != "" && !strings.HasPrefix(rest, "#") {
				return "", ErrInvalidFrontmatter
			}
			return out.String(), nil
		}
		if ch != '\\' {
			out.WriteByte(ch)
			i++
			continue
		}
		i++
		if i >= len(raw) {
			return "", ErrInvalidFrontmatter
		}
		esc := raw[i]
		i++
		switch esc {
		case '"', '\\', '/':
			out.WriteByte(esc)
		case 'n':
			out.WriteByte('\n')
		case 'r':
			out.WriteByte('\r')
		case 't':
			out.WriteByte('\t')
		case '0':
			out.WriteByte(0)
		case 'x':
			if i+2 > len(raw) {
				return "", ErrInvalidFrontmatter
			}
			v, err := strconv.ParseUint(raw[i:i+2], 16, 8)
			if err != nil {
				return "", ErrInvalidFrontmatter
			}
			out.WriteByte(byte(v))
			i += 2
		case 'u':
			if i+4 > len(raw) {
				return "", ErrInvalidFrontmatter
			}
			v, err := strconv.ParseUint(raw[i:i+4], 16, 32)
			if err != nil || !utf8.ValidRune(rune(v)) {
				return "", ErrInvalidFrontmatter
			}
			out.WriteRune(rune(v))
			i += 4
		case 'U':
			if i+8 > len(raw) {
				return "", ErrInvalidFrontmatter
			}
			v, err := strconv.ParseUint(raw[i:i+8], 16, 32)
			if err != nil || !utf8.ValidRune(rune(v)) {
				return "", ErrInvalidFrontmatter
			}
			out.WriteRune(rune(v))
			i += 8
		default:
			out.WriteByte(esc)
		}
	}
	return "", ErrInvalidFrontmatter
}

func decodeYAMLSingleQuoted(raw string) (string, error) {
	if len(raw) < 2 || raw[0] != '\'' {
		return "", ErrInvalidFrontmatter
	}
	var out strings.Builder
	i := 1
	for i < len(raw) {
		if raw[i] == '\'' {
			if i+1 < len(raw) && raw[i+1] == '\'' {
				out.WriteByte('\'')
				i += 2
				continue
			}
			rest := strings.TrimSpace(raw[i+1:])
			if rest != "" && !strings.HasPrefix(rest, "#") {
				return "", ErrInvalidFrontmatter
			}
			return out.String(), nil
		}
		out.WriteByte(raw[i])
		i++
	}
	return "", ErrInvalidFrontmatter
}

func stripYAMLInlineComment(s string) string {
	for i := 0; i < len(s); i++ {
		if s[i] == '#' && (i == 0 || s[i-1] == ' ' || s[i-1] == '\t') {
			return strings.TrimSpace(s[:i])
		}
	}
	return strings.TrimSpace(s)
}

func isBlockScalarHeader(val string) (folded bool, ok bool) {
	s := stripYAMLInlineComment(val)
	if len(s) == 0 {
		return false, false
	}
	if s[0] != '>' && s[0] != '|' {
		return false, false
	}
	rest := s[1:]
	for _, r := range rest {
		if r != '-' && r != '+' && (r < '1' || r > '9') {
			return false, false
		}
	}
	return s[0] == '>', true
}

// ParseFrontmatterBytes parses top-level YAML frontmatter safely, supporting UTF-8 BOM,
// quoted escapes, block/folded scalars, inline comments, whitespace before `:`, and
// full frontmatter length. Fails closed on unclosed or malformed frontmatter.
func ParseFrontmatterBytes(raw []byte) (Frontmatter, error) {
	raw = bytes.TrimPrefix(raw, []byte{0xEF, 0xBB, 0xBF})
	text := strings.ReplaceAll(string(raw), "\r\n", "\n")
	lines := strings.Split(text, "\n")
	if len(lines) == 0 || strings.TrimRight(lines[0], " \t") != "---" {
		return Frontmatter{HasFrontmatter: false, Fields: map[string]FrontmatterValue{}}, nil
	}

	// Document end markers are valid ONLY at column 0 (never indented inside block scalars).
	endIdx := -1
	for i := 1; i < len(lines); i++ {
		if strings.HasPrefix(lines[i], " ") || strings.HasPrefix(lines[i], "\t") {
			continue
		}
		t := strings.TrimRight(lines[i], " \t")
		if t == "---" || t == "..." {
			endIdx = i
			break
		}
	}
	if endIdx < 0 {
		return Frontmatter{}, ErrInvalidFrontmatter
	}

	fm := Frontmatter{HasFrontmatter: true, Fields: map[string]FrontmatterValue{}}
	for i := 1; i < endIdx; i++ {
		line := lines[i]
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		if strings.HasPrefix(line, " ") || strings.HasPrefix(line, "\t") {
			continue
		}
		// Reject top-level flow mappings/sequences and explicit `?` mapping keys.
		if strings.HasPrefix(trimmed, "{") || strings.HasPrefix(trimmed, "[") || strings.HasPrefix(trimmed, "?") {
			return Frontmatter{}, ErrInvalidFrontmatter
		}
		colon := findYAMLKeyColon(line)
		if colon <= 0 {
			return Frontmatter{}, ErrInvalidFrontmatter
		}
		rawKey := strings.TrimSpace(line[:colon])
		key, kErr := parseYAMLKey(rawKey)
		if kErr != nil || key == "" {
			return Frontmatter{}, ErrInvalidFrontmatter
		}
		valPart := strings.TrimSpace(line[colon+1:])

		// Check block/folded scalar (> / |)
		if folded, isBlock := isBlockScalarHeader(valPart); isBlock {
			var blockLines []string
			minIndent := -1
			for j := i + 1; j < endIdx; j++ {
				sub := lines[j]
				if strings.TrimSpace(sub) == "" {
					blockLines = append(blockLines, "")
					i = j
					continue
				}
				indent := len(sub) - len(strings.TrimLeft(sub, " \t"))
				if indent == 0 {
					break
				}
				if minIndent < 0 || indent < minIndent {
					minIndent = indent
				}
				blockLines = append(blockLines, sub)
				i = j
			}
			var cleaned []string
			for _, bl := range blockLines {
				if strings.TrimSpace(bl) == "" {
					cleaned = append(cleaned, "")
				} else if minIndent > 0 && len(bl) >= minIndent {
					cleaned = append(cleaned, bl[minIndent:])
				} else {
					cleaned = append(cleaned, strings.TrimSpace(bl))
				}
			}
			var joined string
			if folded {
				joined = strings.TrimSpace(strings.Join(cleaned, " "))
			} else {
				joined = strings.TrimSpace(strings.Join(cleaned, "\n"))
			}
			fm.Fields[key] = FrontmatterValue{Scalar: true, Value: joined}
			continue
		}

		// Empty value might precede an indented sequence/mapping or null
		if valPart == "" || strings.HasPrefix(valPart, "#") {
			isComplex := false
			for j := i + 1; j < endIdx; j++ {
				sub := lines[j]
				if strings.TrimSpace(sub) == "" || strings.HasPrefix(strings.TrimSpace(sub), "#") {
					continue
				}
				if strings.HasPrefix(sub, " ") || strings.HasPrefix(sub, "\t") || strings.HasPrefix(strings.TrimSpace(sub), "-") {
					isComplex = true
					i = j
					for k := j + 1; k < endIdx; k++ {
						if strings.TrimSpace(lines[k]) == "" || strings.HasPrefix(lines[k], " ") || strings.HasPrefix(lines[k], "\t") || strings.HasPrefix(strings.TrimSpace(lines[k]), "-") {
							i = k
						} else {
							break
						}
					}
				}
				break
			}
			if isComplex {
				fm.Fields[key] = FrontmatterValue{Scalar: false}
			} else {
				fm.Fields[key] = FrontmatterValue{Scalar: true, Value: "", RawEmpty: true}
			}
			continue
		}

		if strings.HasPrefix(valPart, "[") || strings.HasPrefix(valPart, "{") {
			fm.Fields[key] = FrontmatterValue{Scalar: false}
			continue
		}
		if strings.HasPrefix(valPart, `"`) {
			decoded, err := decodeYAMLDoubleQuoted(valPart)
			if err != nil {
				// YAML allows double-quoted scalars to wrap across indented continuation lines.
				combined := valPart
				for j := i + 1; j < endIdx; j++ {
					sub := lines[j]
					trimmedSub := strings.TrimSpace(sub)
					if trimmedSub == "" {
						combined += "\n"
					} else if strings.HasPrefix(sub, " ") || strings.HasPrefix(sub, "\t") {
						bs := 0
						for k := len(combined) - 1; k >= 0 && combined[k] == '\\'; k-- {
							bs++
						}
						if bs%2 == 1 {
							combined = combined[:len(combined)-1] + trimmedSub
						} else {
							combined += " " + trimmedSub
						}
					} else {
						break
					}
					if d, dErr := decodeYAMLDoubleQuoted(combined); dErr == nil {
						decoded = d
						err = nil
						i = j
						break
					}
				}
			}
			if err != nil {
				return Frontmatter{}, err
			}
			fm.Fields[key] = FrontmatterValue{Scalar: true, Value: decoded}
			continue
		}
		if strings.HasPrefix(valPart, `'`) {
			decoded, err := decodeYAMLSingleQuoted(valPart)
			if err != nil {
				// YAML allows single-quoted scalars to wrap across indented continuation lines.
				combined := valPart
				for j := i + 1; j < endIdx; j++ {
					sub := lines[j]
					trimmedSub := strings.TrimSpace(sub)
					if trimmedSub == "" {
						combined += "\n"
					} else if strings.HasPrefix(sub, " ") || strings.HasPrefix(sub, "\t") {
						combined += " " + trimmedSub
					} else {
						break
					}
					if d, dErr := decodeYAMLSingleQuoted(combined); dErr == nil {
						decoded = d
						err = nil
						i = j
						break
					}
				}
			}
			if err != nil {
				return Frontmatter{}, err
			}
			fm.Fields[key] = FrontmatterValue{Scalar: true, Value: decoded}
			continue
		}
		plain := stripYAMLInlineComment(valPart)
		// Reject YAML tags/anchors/aliases on plain scalars as non-scalar for safety
		if strings.HasPrefix(plain, "&") || strings.HasPrefix(plain, "*") || strings.HasPrefix(plain, "!") {
			fm.Fields[key] = FrontmatterValue{Scalar: false}
			continue
		}
		// Fold indented continuation lines of a multi-line plain scalar (YAML spec §7.3.3).
		var plainParts []string
		plainParts = append(plainParts, plain)
		for j := i + 1; j < endIdx; j++ {
			sub := lines[j]
			trimmedSub := strings.TrimSpace(sub)
			if trimmedSub == "" {
				continue
			}
			if strings.HasPrefix(sub, " ") || strings.HasPrefix(sub, "\t") {
				if !strings.HasPrefix(trimmedSub, "#") {
					plainParts = append(plainParts, stripYAMLInlineComment(trimmedSub))
				}
				i = j
			} else {
				break
			}
		}
		fm.Fields[key] = FrontmatterValue{Scalar: true, Value: strings.TrimSpace(strings.Join(plainParts, " "))}
	}
	return fm, nil
}

// InspectMarkdownPolicy enforces ADR-0024 confidentiality rules on any Markdown or
// `.meta.md` companion bytes (both in preflight and in RunPush outgoing commit audits).
func InspectMarkdownPolicy(repoDir, relPath string, raw []byte) error {
	if !IsMarkdownPath(relPath) {
		return nil
	}
	isMeta := IsMetaMdPath(relPath)

	// Always check the case-insensitively stripped sibling path on companions.
	if sibling, ok := StripMetaMdSuffix(relPath); ok {
		if sibling == "" || IsDeniedPath(sibling) {
			return fmt.Errorf("companion sibling path is denied")
		}
		if repoDir != "" {
			if err := checkSourcePathOnDisk(repoDir, sibling); err != nil {
				return err
			}
		}
	}

	fm, err := ParseFrontmatterBytes(raw)
	if err != nil {
		// Fail closed on malformed/unclosed/flow-mapping frontmatter for ANY Markdown file.
		return fmt.Errorf("markdown frontmatter is malformed")
	}
	if !fm.HasFrontmatter {
		if isMeta {
			return fmt.Errorf("companion is missing YAML frontmatter")
		}
		return nil
	}

	if kindField, ok := fm.Fields["kind"]; ok {
		if !kindField.Scalar {
			return fmt.Errorf("frontmatter kind field must be a YAML scalar")
		}
		if strings.EqualFold(strings.TrimSpace(kindField.Value), "call-transcript") {
			return fmt.Errorf("restricted call-transcript frontmatter detected")
		}
	}
	if srcField, ok := fm.Fields["source"]; ok {
		if !srcField.Scalar {
			return fmt.Errorf("frontmatter source field must be a YAML scalar")
		}
		srcVal := strings.TrimSpace(srcField.Value)
		if strings.EqualFold(srcVal, "record-call") {
			return fmt.Errorf("restricted record-call source frontmatter detected")
		}
		if isMeta && srcVal != "" {
			if err := validateCompanionDeclaredSource(repoDir, relPath, srcVal); err != nil {
				return err
			}
		}
	}
	return nil
}

// InspectCompanionTreePairing enforces ADR-0002 companion pairing against the exact
// committed or outgoing Git tree: every `.meta.md` companion MUST have its paired
// source present in treePaths (preventing Orphaned Companions in remote clones).
func InspectCompanionTreePairing(relPath string, raw []byte, treePaths map[string]bool) error {
	if !IsMetaMdPath(relPath) {
		return nil
	}
	sibling, _ := StripMetaMdSuffix(relPath)
	if fm, err := ParseFrontmatterBytes(raw); err == nil && fm.HasFrontmatter {
		if srcField, ok := fm.Fields["source"]; ok && srcField.Scalar {
			srcVal := strings.TrimSpace(strings.ReplaceAll(srcField.Value, "\\", "/"))
			if srcVal != "" {
				asVaultRel := path.Clean(srcVal)
				if treePaths[asVaultRel] {
					return nil
				}
				metaDir := path.Dir(strings.ReplaceAll(relPath, "\\", "/"))
				joinedRel := path.Clean(path.Join(metaDir, srcVal))
				if treePaths[joinedRel] {
					return nil
				}
				return fmt.Errorf("orphaned companion %q: declared source missing from commit tree", relPath)
			}
		}
	}
	if sibling != "" && treePaths[sibling] {
		return nil
	}
	return fmt.Errorf("orphaned companion %q: paired sibling missing from commit tree", relPath)
}

func findYAMLKeyColon(line string) int {
	if strings.HasPrefix(line, `"`) {
		for i := 1; i < len(line); i++ {
			if line[i] == '\\' {
				i++
				continue
			}
			if line[i] == '"' {
				rest := line[i+1:]
				colon := strings.IndexByte(rest, ':')
				if colon < 0 || strings.TrimSpace(rest[:colon]) != "" {
					return -1
				}
				return i + 1 + colon
			}
		}
		return -1
	}
	if strings.HasPrefix(line, `'`) {
		for i := 1; i < len(line); i++ {
			if line[i] == '\'' {
				if i+1 < len(line) && line[i+1] == '\'' {
					i++
					continue
				}
				rest := line[i+1:]
				colon := strings.IndexByte(rest, ':')
				if colon < 0 || strings.TrimSpace(rest[:colon]) != "" {
					return -1
				}
				return i + 1 + colon
			}
		}
		return -1
	}
	return strings.IndexByte(line, ':')
}

func parseYAMLKey(raw string) (string, error) {
	if strings.HasPrefix(raw, `"`) {
		k, err := decodeYAMLDoubleQuoted(raw)
		if err != nil {
			return "", err
		}
		return strings.ToLower(strings.TrimSpace(k)), nil
	}
	if strings.HasPrefix(raw, `'`) {
		k, err := decodeYAMLSingleQuoted(raw)
		if err != nil {
			return "", err
		}
		return strings.ToLower(strings.TrimSpace(k)), nil
	}
	return strings.ToLower(strings.TrimSpace(raw)), nil
}

func validateCompanionDeclaredSource(repoDir, metaRelPath, rawSource string) error {
	cleaned := strings.ReplaceAll(strings.TrimSpace(rawSource), "\\", "/")
	if cleaned == "" || strings.ContainsRune(cleaned, 0) || strings.HasPrefix(cleaned, "/") || filepath.IsAbs(cleaned) {
		return fmt.Errorf("companion source path is invalid or absolute")
	}
	// Reject explicit traversal before checking vault-relative or sibling-relative resolution.
	asVaultRel := path.Clean(cleaned)
	if asVaultRel == "." || asVaultRel == ".." || strings.HasPrefix(asVaultRel, "../") {
		return fmt.Errorf("companion source path escapes vault")
	}
	if IsDeniedPath(asVaultRel) {
		return fmt.Errorf("companion source path is denied")
	}
	// Also check resolution relative to companion's directory (catches ../transcripts/...).
	metaDir := path.Dir(strings.ReplaceAll(metaRelPath, "\\", "/"))
	joinedRel := path.Clean(path.Join(metaDir, cleaned))
	if joinedRel == ".." || strings.HasPrefix(joinedRel, "../") || IsDeniedPath(joinedRel) {
		return fmt.Errorf("companion relative source path is denied")
	}
	if repoDir != "" {
		if err := checkSourcePathOnDisk(repoDir, asVaultRel); err != nil {
			return err
		}
		if joinedRel != asVaultRel {
			if err := checkSourcePathOnDisk(repoDir, joinedRel); err != nil {
				return err
			}
		}
	}
	return nil
}

func checkSourcePathOnDisk(repoDir, relPath string) error {
	abs := filepath.Join(repoDir, filepath.FromSlash(relPath))
	info, err := os.Lstat(abs)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return fmt.Errorf("companion source path cannot be inspected")
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("companion source path is a symlink")
	}
	repoReal, err1 := filepath.EvalSymlinks(repoDir)
	absReal, err2 := filepath.EvalSymlinks(abs)
	if err1 != nil || err2 != nil {
		return fmt.Errorf("companion source path cannot be canonicalized")
	}
	relReal, err := filepath.Rel(repoReal, absReal)
	if err != nil || relReal == ".." || strings.HasPrefix(relReal, ".."+string(filepath.Separator)) {
		return fmt.Errorf("companion source resolves outside vault")
	}
	if IsDeniedPath(filepath.ToSlash(relReal)) {
		return fmt.Errorf("companion source resolves to denied path")
	}
	return nil
}

// ClassifyArea maps any vault-relative path to its closed allowlist taxonomy area.
// Never returns unknown directory names, slugs, or filenames.
func ClassifyArea(relPath string) string {
	norm := NormalizeRelPath(relPath)
	if norm == "" {
		return "other"
	}
	lower := strings.ToLower(norm)
	if strings.HasPrefix(lower, "inbox/briefs/") {
		return "inbox/briefs"
	}
	parts := strings.Split(lower, "/")
	if len(parts) == 1 {
		return "root"
	}
	if allowedTopAreas[parts[0]] {
		return parts[0]
	}
	return "other"
}

// ClassifyKindFromBytes determines a closed allowlist kind enum using already-read bytes.
func ClassifyKindFromBytes(relPath string, raw []byte) string {
	norm := NormalizeRelPath(relPath)
	if norm == "" {
		return "other"
	}
	lower := strings.ToLower(norm)
	if strings.HasSuffix(lower, ".meta.md") {
		return "companion"
	}
	if IsLFSPath(lower) {
		return "binary"
	}
	if len(raw) > 0 && IsMarkdownPath(lower) {
		if fm, err := ParseFrontmatterBytes(raw); err == nil && fm.HasFrontmatter {
			if kf, ok := fm.Fields["kind"]; ok && kf.Scalar {
				k := strings.ToLower(strings.TrimSpace(kf.Value))
				if allowedKinds[k] {
					return k
				}
			}
		}
	}
	switch {
	case strings.HasPrefix(lower, "actions/"):
		return "action-item"
	case strings.HasPrefix(lower, "inbox/briefs/"):
		return "brief"
	case strings.HasPrefix(lower, "presentations/dashboards/"):
		return "dashboard"
	case strings.HasPrefix(lower, "weekly/"):
		return "weekly"
	case strings.HasPrefix(lower, "meetings/"):
		return "meeting"
	case strings.HasPrefix(lower, "people/"):
		return "person"
	case strings.HasPrefix(lower, "projects/"):
		return "project"
	case strings.HasPrefix(lower, "topics/"):
		return "topic"
	case strings.HasSuffix(lower, ".md"), strings.HasSuffix(lower, ".markdown"), strings.HasSuffix(lower, ".txt"):
		return "note"
	default:
		return "other"
	}
}

type ChangeCounts struct {
	Added    int
	Modified int
	Deleted  int
}

func (c ChangeCounts) formatParts() string {
	var parts []string
	if c.Added > 0 {
		parts = append(parts, fmt.Sprintf("+%d", c.Added))
	}
	if c.Modified > 0 {
		parts = append(parts, fmt.Sprintf("~%d", c.Modified))
	}
	if c.Deleted > 0 {
		parts = append(parts, fmt.Sprintf("-%d", c.Deleted))
	}
	if len(parts) == 0 {
		return "~0"
	}
	return strings.Join(parts, " ")
}

type StagedFileChange struct {
	Path   string
	Status string // "A", "M", "D"
	Area   string
	Kind   string
}

type CommitMetadata struct {
	Writer  string
	Trigger string
	Host    string
	RunID   string
	Changes []StagedFileChange
}

// FormatCommitMessage renders a strictly allowlist-only structural commit message
// containing zero note body text, slugs, or filenames.
func FormatCommitMessage(meta CommitMetadata) (string, error) {
	if len(meta.Changes) == 0 {
		return "", fmt.Errorf("cannot format commit message with zero changes")
	}
	writer := meta.Writer
	if !allowedWriters[writer] {
		writer = "human"
	}
	trigger := meta.Trigger
	if !allowedTriggers[trigger] {
		trigger = "manual"
	}
	host := strings.TrimSpace(meta.Host)
	if !safeHostRe.MatchString(host) {
		host = "unknown"
	}
	runID := strings.TrimSpace(meta.RunID)
	if runID != "" && !safeRunIDRe.MatchString(runID) {
		runID = ""
	}

	var total ChangeCounts
	areas := map[string]ChangeCounts{}
	kinds := map[string]ChangeCounts{}
	for _, ch := range meta.Changes {
		area := ch.Area
		if area == "" {
			area = ClassifyArea(ch.Path)
		}
		if area != "root" && area != "other" && area != "inbox/briefs" && !allowedTopAreas[area] {
			area = "other"
		}
		kind := ch.Kind
		if !allowedKinds[kind] {
			kind = "other"
		}
		ac := areas[area]
		kc := kinds[kind]
		switch ch.Status {
		case "A":
			total.Added++
			ac.Added++
			kc.Added++
		case "D":
			total.Deleted++
			ac.Deleted++
			kc.Deleted++
		default:
			total.Modified++
			ac.Modified++
			kc.Modified++
		}
		areas[area] = ac
		kinds[kind] = kc
	}

	areaNames := make([]string, 0, len(areas))
	for a := range areas {
		areaNames = append(areaNames, a)
	}
	sort.Strings(areaNames)

	kindNames := make([]string, 0, len(kinds))
	for k := range kinds {
		kindNames = append(kindNames, k)
	}
	sort.Strings(kindNames)

	headerAreas := areaNames
	extraAreas := ""
	if len(headerAreas) > 3 {
		extraAreas = fmt.Sprintf(",+%d", len(headerAreas)-3)
		headerAreas = headerAreas[:3]
	}
	subject := fmt.Sprintf(
		"vault(%s%s): +%d ~%d -%d [writer=%s, host=%s]",
		strings.Join(headerAreas, ","),
		extraAreas,
		total.Added,
		total.Modified,
		total.Deleted,
		writer,
		host,
	)

	var areaDetails []string
	for _, a := range areaNames {
		areaDetails = append(areaDetails, fmt.Sprintf("%s (%s)", a, areas[a].formatParts()))
	}
	var kindDetails []string
	for _, k := range kindNames {
		kindDetails = append(kindDetails, fmt.Sprintf("%s (%s)", k, kinds[k].formatParts()))
	}

	var b strings.Builder
	b.WriteString(subject)
	b.WriteString("\n\n")
	b.WriteString("Trigger: ")
	b.WriteString(trigger)
	b.WriteString("\n")
	if runID != "" {
		b.WriteString("Run-Id: ")
		b.WriteString(runID)
		b.WriteString("\n")
	}
	b.WriteString("Areas: ")
	b.WriteString(strings.Join(areaDetails, ", "))
	b.WriteString("\n")
	b.WriteString("Kinds: ")
	b.WriteString(strings.Join(kindDetails, ", "))
	b.WriteString("\n")

	msg := b.String()
	if !safeCommitMsgRe.MatchString(msg) {
		return "", fmt.Errorf("generated commit message failed allowlist regex check")
	}
	scrubbed := strings.ReplaceAll(msg, "inbox/briefs", "")
	if strings.Contains(scrubbed, "/") {
		return "", fmt.Errorf("generated commit message contains unexpected path separator")
	}
	return msg, nil
}

package chatsend

import (
	"io"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"syscall"
)

const (
	maxPersonNoteBytes = 4 * 1024 * 1024
)

var (
	rePersonYAMLName      = regexp.MustCompile(`(?i)^name:\s*(.+?)\s*$`)
	rePersonYAMLTitle     = regexp.MustCompile(`(?i)^title:\s*(.+?)\s*$`)
	rePersonYAMLEmail     = regexp.MustCompile(`(?i)^email:\s*(.+?)\s*$`)
	rePersonYAMLEmails    = regexp.MustCompile(`(?i)^emails:\s*(.*?)\s*$`)
	rePersonYAMLAliases   = regexp.MustCompile(`(?i)^aliases:\s*(.*?)\s*$`)
	rePersonBodyEmail     = regexp.MustCompile(`(?i)^(?:[-*]\s+)?\*\*Email:\*\*\s*(.+?)\s*$`)
	rePersonH1Heading     = regexp.MustCompile(`^#\s+(.+?)\s*$`)
	reEmailBracketWrapped = regexp.MustCompile(`^<([^<>]+)>$`)
)

type personRecord struct {
	emails  []string
	name    string
	aliases []string
	stem    string
}

func personEmailsValid(emails []string) []string {
	out := make([]string, 0, len(emails))
	seen := make(map[string]struct{})
	for _, raw := range emails {
		e := strings.ToLower(strings.TrimSpace(raw))
		if e == "" || !StrictEmailRe.MatchString(e) {
			continue
		}
		if _, dup := seen[e]; dup {
			continue
		}
		seen[e] = struct{}{}
		out = append(out, e)
	}
	return out
}

// ResolvePerson maps a Vault people name/alias or literal email to exactly one email.
func ResolvePerson(input, vaultRoot string) (string, error) {
	q := strings.TrimSpace(input)
	if q == "" {
		return "", Stop("person_not_found")
	}
	if StrictEmailRe.MatchString(q) {
		return strings.ToLower(q), nil
	}
	vaultRoot = strings.TrimSpace(vaultRoot)
	if vaultRoot == "" {
		return "", Stop("person_not_found")
	}
	peopleDir := filepath.Join(vaultRoot, "people")
	records, err := loadPersonRecords(peopleDir)
	if err != nil {
		return "", err
	}
	if len(records) == 0 {
		return "", Stop("person_not_found")
	}
	nq := strings.ToLower(q)
	var nameHits []personRecord
	for _, rec := range records {
		cands := append([]string{rec.name, rec.stem}, rec.aliases...)
		for _, c := range cands {
			c = strings.TrimSpace(c)
			if c == "" {
				continue
			}
			if strings.EqualFold(c, q) || strings.ToLower(c) == nq {
				nameHits = append(nameHits, rec)
				break
			}
		}
	}
	if len(nameHits) >= 2 {
		return "", Stop("person_ambiguous")
	}
	if len(nameHits) == 0 {
		return "", Stop("person_not_found")
	}
	emails := personEmailsValid(nameHits[0].emails)
	if len(emails) != 1 {
		return "", Stop("person_ambiguous")
	}
	return emails[0], nil
}

func uniqueStrings(in []string) []string {
	seen := make(map[string]struct{}, len(in))
	out := make([]string, 0, len(in))
	for _, s := range in {
		if _, ok := seen[s]; ok {
			continue
		}
		seen[s] = struct{}{}
		out = append(out, s)
	}
	sort.Strings(out)
	return out
}

func loadPersonRecords(peopleDir string) ([]personRecord, error) {
	fis, err := os.ReadDir(peopleDir)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}
	var out []personRecord
	for _, fi := range fis {
		lowerName := strings.ToLower(fi.Name())
		if fi.IsDir() || !strings.HasSuffix(lowerName, ".md") || strings.HasSuffix(lowerName, ".meta.md") {
			continue
		}
		path := filepath.Join(peopleDir, fi.Name())
		rec, ok, err := parsePersonMarkdown(path)
		if err != nil {
			return nil, err
		}
		if ok {
			out = append(out, rec)
		}
	}
	return out, nil
}

func openPersonNote(path string) (*os.File, error) {
	fi, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if fi.Mode()&os.ModeSymlink != 0 || !fi.Mode().IsRegular() {
		return nil, nil
	}
	if fi.Size() > maxPersonNoteBytes {
		return nil, nil
	}
	return os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW, 0)
}

func yamlUnquote(val string) string {
	val = strings.TrimSpace(val)
	if len(val) >= 2 && val[0] == '"' && val[len(val)-1] == '"' {
		if u, err := strconv.Unquote(val); err == nil {
			return u
		}
	}
	if len(val) >= 2 && val[0] == '\'' && val[len(val)-1] == '\'' {
		return strings.ReplaceAll(val[1:len(val)-1], "''", "'")
	}
	return val
}

func normalizeBodyEmail(raw string) string {
	raw = strings.TrimSpace(raw)
	if m := reEmailBracketWrapped.FindStringSubmatch(raw); m != nil {
		candidate := strings.ToLower(strings.TrimSpace(m[1]))
		if StrictEmailRe.MatchString(candidate) {
			return candidate
		}
		return ""
	}
	em := strings.ToLower(raw)
	if StrictEmailRe.MatchString(em) {
		return em
	}
	return ""
}

func parsePersonMarkdown(path string) (personRecord, bool, error) {
	f, err := openPersonNote(path)
	if err != nil {
		return personRecord{}, false, err
	}
	if f == nil {
		return personRecord{}, false, nil
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, maxPersonNoteBytes+1))
	if err != nil {
		return personRecord{}, false, err
	}
	if len(data) > maxPersonNoteBytes {
		return personRecord{}, false, nil
	}
	lines := strings.Split(string(data), "\n")
	if len(lines) == 0 {
		return personRecord{}, false, nil
	}
	var (
		name           string
		title          string
		emails         []string
		aliases        []string
		inAliases      bool
		inEmails       bool
		inBody         bool
		fenceChar      byte
		fenceLen       int
		inProfileScope = true
		sawClose       bool
		sawH1          bool
	)
	hasFrontmatter := strings.TrimSpace(lines[0]) == "---"
	startIdx := 0
	if hasFrontmatter {
		startIdx = 1
	} else {
		inBody = true
	}
	for _, line := range lines[startIdx:] {
		trim := strings.TrimSpace(line)
		if hasFrontmatter && !inBody && (line == "---" || line == "---\r") {
			inBody = true
			sawClose = true
			continue
		}
		if !inBody {
			if m := rePersonYAMLEmail.FindStringSubmatch(line); m != nil {
				inAliases, inEmails = false, false
				em := strings.ToLower(yamlUnquote(m[1]))
				if StrictEmailRe.MatchString(em) {
					emails = append(emails, em)
				}
				continue
			}
			if m := rePersonYAMLEmails.FindStringSubmatch(line); m != nil {
				inAliases = false
				val := yamlUnquote(m[1])
				if val == "" {
					inEmails = true
					continue
				}
				inEmails = false
				for _, part := range splitYAMLList(val) {
					em := strings.ToLower(yamlUnquote(part))
					if StrictEmailRe.MatchString(em) {
						emails = append(emails, em)
					}
				}
				continue
			}
			if m := rePersonYAMLName.FindStringSubmatch(line); m != nil && name == "" {
				inAliases, inEmails = false, false
				name = yamlUnquote(m[1])
				continue
			}
			if m := rePersonYAMLTitle.FindStringSubmatch(line); m != nil && title == "" {
				inAliases, inEmails = false, false
				title = yamlUnquote(m[1])
				continue
			}
			if m := rePersonYAMLAliases.FindStringSubmatch(line); m != nil {
				inEmails = false
				val := yamlUnquote(m[1])
				if val == "" {
					inAliases = true
					continue
				}
				inAliases = false
				for _, part := range splitYAMLList(val) {
					part = yamlUnquote(part)
					if part != "" {
						aliases = append(aliases, part)
					}
				}
				continue
			}
			if inEmails && strings.HasPrefix(trim, "-") {
				part := yamlUnquote(strings.TrimSpace(strings.TrimPrefix(trim, "-")))
				em := strings.ToLower(part)
				if StrictEmailRe.MatchString(em) {
					emails = append(emails, em)
				}
				continue
			}
			if inAliases && strings.HasPrefix(trim, "-") {
				part := yamlUnquote(strings.TrimSpace(strings.TrimPrefix(trim, "-")))
				if part != "" {
					aliases = append(aliases, part)
				}
				continue
			}
			if trim != "" && !strings.HasPrefix(trim, "-") {
				inAliases, inEmails = false, false
			}
			continue
		}
		if ch, flen, rest, ok := parseFenceMarker(line); ok {
			if fenceLen == 0 {
				fenceChar, fenceLen = ch, flen
				continue
			}
			if ch == fenceChar && flen >= fenceLen && strings.TrimSpace(rest) == "" {
				fenceChar, fenceLen = 0, 0
				continue
			}
		}
		if fenceLen > 0 {
			continue
		}
		if strings.HasPrefix(trim, "## ") {
			heading := strings.ToLower(strings.TrimSpace(strings.TrimPrefix(trim, "## ")))
			inProfileScope = heading == "profile"
			continue
		}
		if !sawH1 && name == "" && title == "" {
			if m := rePersonH1Heading.FindStringSubmatch(trim); m != nil {
				sawH1 = true
				name = strings.TrimSpace(m[1])
				continue
			}
		}
		if inProfileScope {
			if m := rePersonBodyEmail.FindStringSubmatch(trim); m != nil {
				if em := normalizeBodyEmail(m[1]); em != "" {
					emails = append(emails, em)
				}
			}
		}
	}
	if hasFrontmatter && !sawClose {
		return personRecord{}, false, nil
	}
	emails = personEmailsValid(emails)
	if !hasFrontmatter && (!sawH1 || len(emails) == 0) {
		return personRecord{}, false, nil
	}
	if name == "" && title != "" {
		name = title
	}
	stem := strings.TrimSuffix(filepath.Base(path), ".md")
	if name == "" {
		name = strings.ReplaceAll(stem, "_", " ")
	}
	return personRecord{emails: emails, name: name, aliases: aliases, stem: stem}, true, nil
}

func parseFenceMarker(line string) (byte, int, string, bool) {
	s := strings.TrimRight(line, "\r")
	indent := 0
	for indent < len(s) && s[indent] == ' ' {
		indent++
	}
	if indent > 3 || indent >= len(s) {
		return 0, 0, "", false
	}
	s = s[indent:]
	if len(s) < 3 {
		return 0, 0, "", false
	}
	ch := s[0]
	if ch != '`' && ch != '~' {
		return 0, 0, "", false
	}
	n := 0
	for n < len(s) && s[n] == ch {
		n++
	}
	if n < 3 {
		return 0, 0, "", false
	}
	rest := s[n:]
	if ch == '`' && strings.ContainsRune(rest, '`') {
		return 0, 0, "", false
	}
	return ch, n, rest, true
}

func splitYAMLList(val string) []string {
	val = strings.TrimSpace(val)
	if val == "" {
		return nil
	}
	val = yamlUnquote(val)
	if strings.HasPrefix(val, "[") && strings.HasSuffix(val, "]") {
		inner := strings.TrimSuffix(strings.TrimPrefix(val, "["), "]")
		parts := strings.Split(inner, ",")
		out := make([]string, 0, len(parts))
		for _, part := range parts {
			part = yamlUnquote(strings.TrimSpace(part))
			if part != "" {
				out = append(out, part)
			}
		}
		return out
	}
	part := yamlUnquote(val)
	if part == "" {
		return nil
	}
	return []string{part}
}
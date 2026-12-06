package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

const shellcheckBaselineRelPath = "pkgs/nix-hygiene/legacy-shellcheck-baseline.txt"

var nixReadFileRe = regexp.MustCompile(`^builtins\.readFile\s+(\./[^\s}]+)$`)

type extractedShellScript struct {
	rel       string
	name      string
	startLine int
	body      string
}

type shellcheckOutput struct {
	Comments []shellcheckComment `json:"comments"`
}

type shellcheckComment struct {
	File    string `json:"file"`
	Line    int    `json:"line"`
	Column  int    `json:"column"`
	Level   string `json:"level"`
	Code    int    `json:"code"`
	Message string `json:"message"`
}

func isASCIIIdentByte(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9') || b == '_' || b == '-'
}

func skipNixWS(text string, i int) int {
	for i < len(text) {
		switch text[i] {
		case ' ', '\t', '\r', '\n':
			i++
		case '#':
			for i < len(text) && text[i] != '\n' {
				i++
			}
		default:
			return i
		}
	}
	return i
}

// skipNixInterpolation advances past "${" ... "}" respecting nested strings
// and returns the inner Nix expression and the index after "}".
func skipNixInterpolation(text string, start int) (string, int) {
	n := len(text)
	j := start + 2 // skip "${"
	innerStart := j
	depth := 1
	for j < n && depth > 0 {
		if j+1 < n && text[j] == '\'' && text[j+1] == '\'' {
			j += 2
			for j < n {
				if j+2 < n && text[j] == '\'' && text[j+1] == '\'' && (text[j+2] == '\'' || text[j+2] == '$' || text[j+2] == '\\') {
					j += 3
				} else if j+1 < n && text[j] == '\'' && text[j+1] == '\'' {
					j += 2
					break
				} else {
					j++
				}
			}
			continue
		}
		if text[j] == '"' {
			j++
			for j < n && text[j] != '"' {
				if text[j] == '\\' && j+1 < n {
					j += 2
				} else {
					j++
				}
			}
			if j < n {
				j++
			}
			continue
		}
		switch text[j] {
		case '{':
			depth++
			j++
		case '}':
			depth--
			j++
		default:
			j++
		}
	}
	innerEnd := j - 1
	if innerEnd < innerStart {
		innerEnd = innerStart
	}
	return text[innerStart:innerEnd], j
}

func expandNixInterpolation(root, rel, expr string) string {
	trimmed := strings.TrimSpace(expr)
	if m := nixReadFileRe.FindStringSubmatch(trimmed); m != nil {
		target := filepath.Join(filepath.Dir(filepath.Join(root, filepath.FromSlash(rel))), filepath.FromSlash(m[1]))
		if data, err := os.ReadFile(target); err == nil {
			return string(data)
		}
	}
	return "/nix/store/placeholder"
}

func parseNixIndentedString(root, rel, text string, start int) (body string, startLine int, next int) {
	n := len(text)
	j := start + 2 // skip opening ''
	startLine = strings.Count(text[:j], "\n") + 1
	var b strings.Builder
	for j < n {
		if j+2 < n && text[j] == '\'' && text[j+1] == '\'' && text[j+2] == '\'' {
			b.WriteString("''")
			j += 3
			continue
		}
		if j+2 < n && text[j] == '\'' && text[j+1] == '\'' && text[j+2] == '$' {
			b.WriteByte('$')
			j += 3
			continue
		}
		if j+2 < n && text[j] == '\'' && text[j+1] == '\'' && text[j+2] == '\\' {
			if j+3 < n {
				switch text[j+3] {
				case 'n':
					b.WriteByte('\n')
				case 'r':
					b.WriteByte('\r')
				case 't':
					b.WriteByte('\t')
				default:
					b.WriteByte(text[j+3])
				}
				j += 4
			} else {
				j += 3
			}
			continue
		}
		if j+1 < n && text[j] == '\'' && text[j+1] == '\'' {
			j += 2
			break
		}
		if j+1 < n && text[j] == '$' && text[j+1] == '{' {
			expr, after := skipNixInterpolation(text, j)
			b.WriteString(expandNixInterpolation(root, rel, expr))
			j = after
			continue
		}
		b.WriteByte(text[j])
		j++
	}

	raw := b.String()
	lines := strings.Split(raw, "\n")
	if len(lines) > 0 && strings.TrimSpace(lines[0]) == "" {
		lines = lines[1:]
		startLine++
	}
	minIndent := -1
	for _, l := range lines {
		if strings.TrimSpace(l) == "" {
			continue
		}
		indent := 0
		for indent < len(l) && l[indent] == ' ' {
			indent++
		}
		if minIndent == -1 || indent < minIndent {
			minIndent = indent
		}
	}
	if minIndent > 0 {
		for idx, l := range lines {
			if len(l) >= minIndent {
				lines[idx] = l[minIndent:]
			} else {
				lines[idx] = ""
			}
		}
	}
	return strings.Join(lines, "\n") + "\n", startLine, j
}

func parseNixQuotedString(root, rel, text string, start int) (body string, startLine int, next int) {
	n := len(text)
	j := start + 1 // skip opening "
	startLine = strings.Count(text[:j], "\n") + 1
	var b strings.Builder
	for j < n && text[j] != '"' {
		if text[j] == '\\' && j+1 < n {
			switch text[j+1] {
			case 'n':
				b.WriteByte('\n')
			case 'r':
				b.WriteByte('\r')
			case 't':
				b.WriteByte('\t')
			default:
				b.WriteByte(text[j+1])
			}
			j += 2
			continue
		}
		if j+1 < n && text[j] == '$' && text[j+1] == '{' {
			expr, after := skipNixInterpolation(text, j)
			b.WriteString(expandNixInterpolation(root, rel, expr))
			j = after
			continue
		}
		b.WriteByte(text[j])
		j++
	}
	if j < n {
		j++
	}
	return b.String() + "\n", startLine, j
}

func extractWriteShellScriptBins(root, rel, text string) []extractedShellScript {
	var out []extractedShellScript
	n := len(text)
	locs := writeShellScriptBinRe.FindAllStringIndex(text, -1)
	for _, loc := range locs {
		// Ignore occurrences inside comments on the same line.
		lineStart := strings.LastIndexByte(text[:loc[0]], '\n') + 1
		if stripNixLineComment(text[lineStart:loc[1]]) != text[lineStart:loc[1]] {
			continue
		}
		j := skipNixWS(text, loc[1])
		if j >= n {
			continue
		}
		// Skip formal parameter / attribute declarations like `{ writeShellScriptBin, ... }:`.
		var name string
		if text[j] == '"' {
			rawName, _, afterName := parseNixQuotedString(root, rel, text, j)
			name = strings.TrimSpace(rawName)
			j = afterName
		} else if isASCIIIdentByte(text[j]) {
			ns := j
			for j < n && isASCIIIdentByte(text[j]) {
				j++
			}
			name = text[ns:j]
		} else {
			continue
		}
		j = skipNixWS(text, j)
		if j >= n {
			continue
		}

		if j+1 < n && text[j] == '\'' && text[j+1] == '\'' {
			body, startLine, _ := parseNixIndentedString(root, rel, text, j)
			out = append(out, extractedShellScript{
				rel:       rel,
				name:      name,
				startLine: startLine,
				body:      body,
			})
		} else if text[j] == '"' {
			body, startLine, _ := parseNixQuotedString(root, rel, text, j)
			out = append(out, extractedShellScript{
				rel:       rel,
				name:      name,
				startLine: startLine,
				body:      body,
			})
		} else if text[j] == '(' {
			// Parenthesized Nix expression (e.g. `if cond then ''...'' else ''...''`).
			// Extract every top-level indented string branch inside the parens.
			depth := 1
			k := j + 1
			var branches []extractedShellScript
			for k < n && depth > 0 {
				if k+1 < n && text[k] == '\'' && text[k+1] == '\'' {
					body, startLine, after := parseNixIndentedString(root, rel, text, k)
					branches = append(branches, extractedShellScript{
						rel:       rel,
						name:      name,
						startLine: startLine,
						body:      body,
					})
					k = after
					continue
				}
				if text[k] == '"' {
					_, _, after := parseNixQuotedString(root, rel, text, k)
					k = after
					continue
				}
				if text[k] == '#' {
					for k < n && text[k] != '\n' {
						k++
					}
					continue
				}
				switch text[k] {
				case '(':
					depth++
				case ')':
					depth--
				}
				k++
			}
			for idx := range branches {
				if len(branches) > 1 {
					branches[idx].name = fmt.Sprintf("%s#%d", name, idx+1)
				}
				out = append(out, branches[idx])
			}
		}
	}
	return out
}

func checkWriteShellScriptBinShellcheck(root string) []string {
	baselinePath := filepath.Join(root, shellcheckBaselineRelPath)
	allowed := map[string]int{}
	if data, err := os.ReadFile(baselinePath); err == nil {
		for _, raw := range strings.Split(string(data), "\n") {
			line := strings.TrimSpace(raw)
			if line == "" || strings.HasPrefix(line, "#") {
				continue
			}
			if sep := strings.LastIndex(line, ":"); sep > 0 {
				if count, err := strconv.Atoi(strings.TrimSpace(line[sep+1:])); err == nil && count > 0 {
					allowed[line[:sep]] = count
				}
			}
		}
	} else if !os.IsNotExist(err) {
		return []string{fmt.Sprintf("%s: unreadable (%v)", shellcheckBaselineRelPath, err)}
	}

	var scripts []extractedShellScript
	_ = walkRepoFiles(root, func(rel, full string) error {
		if filepath.Ext(rel) != ".nix" {
			return nil
		}
		data, err := os.ReadFile(full)
		if err != nil {
			return nil
		}
		text := string(data)
		if !strings.Contains(text, "writeShellScriptBin") {
			return nil
		}
		scripts = append(scripts, extractWriteShellScriptBins(root, rel, text)...)
		return nil
	})

	seen := map[string]int{}
	var errs []string

	if len(scripts) > 0 {
		scPath, err := exec.LookPath("shellcheck")
		if err != nil {
			return []string{"[shellcheck] `shellcheck` binary not found in PATH."}
		}

		tmpDir, err := os.MkdirTemp("", "nix-hygiene-shellcheck-*")
		if err != nil {
			return []string{fmt.Sprintf("[shellcheck] mkdtemp failed: %v", err)}
		}
		defer os.RemoveAll(tmpDir)

		fileToScript := make(map[string]extractedShellScript, len(scripts))
		args := make([]string, 0, len(scripts)+4)
		args = append(args, "-s", "bash", "-f", "json1")
		for idx, sc := range scripts {
			p := filepath.Join(tmpDir, fmt.Sprintf("%04d.sh", idx))
			if err := os.WriteFile(p, []byte(sc.body), 0o600); err != nil {
				return []string{fmt.Sprintf("[shellcheck] write temp script: %v", err)}
			}
			fileToScript[p] = sc
			args = append(args, p)
		}

		cmd := exec.Command(scPath, args...)
		var stdout, stderr bytes.Buffer
		cmd.Stdout = &stdout
		cmd.Stderr = &stderr
		if err := cmd.Run(); err != nil {
			var exitErr *exec.ExitError
			if !errors.As(err, &exitErr) || exitErr.ExitCode() > 1 {
				return []string{fmt.Sprintf("[shellcheck] execution failed (%v): %s", err, strings.TrimSpace(stderr.String()))}
			}
		}

		var parsed shellcheckOutput
		if stdout.Len() > 0 {
			if err := json.Unmarshal(stdout.Bytes(), &parsed); err != nil {
				return []string{fmt.Sprintf("[shellcheck] invalid json1 output: %v", err)}
			}
		}

		grouped := map[string][]shellcheckComment{}
		for _, c := range parsed.Comments {
			sc, ok := fileToScript[c.File]
			if !ok {
				continue
			}
			key := fmt.Sprintf("%s|%s|SC%d", sc.rel, sc.name, c.Code)
			seen[key]++
			grouped[key] = append(grouped[key], c)
		}

		var failKeys []string
		for key, comments := range grouped {
			if len(comments) > allowed[key] {
				failKeys = append(failKeys, key)
			}
		}
		slices.Sort(failKeys)
		for _, key := range failKeys {
			comments := grouped[key]
			for _, c := range comments {
				sc := fileToScript[c.File]
				nixLine := sc.startLine + c.Line - 1
				errs = append(errs, fmt.Sprintf(
					"%s:%d: [shellcheck] (%s) SC%d (%s): %s (baseline allows %d, found %d)",
					sc.rel, nixLine, sc.name, c.Code, c.Level, c.Message, allowed[key], len(comments),
				))
			}
		}
	}

	var stale []string
	for key, maxCount := range allowed {
		if seen[key] < maxCount {
			stale = append(stale, key)
		}
	}
	slices.Sort(stale)
	for _, key := range stale {
		errs = append(errs, fmt.Sprintf(
			"%s: [stale-shellcheck-baseline] Ratchet down `%s:%d` to %d (or remove if 0).",
			shellcheckBaselineRelPath, key, allowed[key], seen[key],
		))
	}
	return errs
}

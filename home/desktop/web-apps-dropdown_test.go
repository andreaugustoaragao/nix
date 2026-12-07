package main

import (
	"encoding/json"
	"fmt"
	"os"
	"regexp"
	"strings"
	"testing"
)
type webAppCheckSpec struct {
	Key              string `json:"key"`
	DropdownKey      string `json:"dropdownKey"`
	SeparateDropdown bool   `json:"separateDropdown"`
	StartupWMClass   string `json:"startupWMClass"`
	Exec             string `json:"exec"`
}

type hyprRule struct {
	Name       string
	MatchClass string
	Float      bool
	Workspace  string
}

type niriRule struct {
	MatchAppIDs  []string
	OpenFloating bool
}

func loadSpecs(t *testing.T) []webAppCheckSpec {
	t.Helper()
	raw := os.Getenv("WEB_APPS_JSON")
	if raw == "" {
		t.Fatal("WEB_APPS_JSON must be set")
	}
	var specs []webAppCheckSpec
	if err := json.Unmarshal([]byte(raw), &specs); err != nil {
		t.Fatalf("parse WEB_APPS_JSON: %v", err)
	}
	if len(specs) == 0 {
		t.Fatal("WEB_APPS_JSON contained no dropdown apps")
	}
	return specs
}

func readEnvFile(t *testing.T, key string) string {
	t.Helper()
	p := os.Getenv(key)
	if p == "" {
		t.Fatalf("%s must be set", key)
	}
	data, err := os.ReadFile(p)
	if err != nil {
		t.Fatalf("read %s (%s): %v", key, p, err)
	}
	return string(data)
}

func parseHyprRules(conf string) []hyprRule {
	var rules []hyprRule
	lines := strings.Split(conf, "\n")
	var cur *hyprRule
	depth := 0
	for _, raw := range lines {
		line := strings.TrimSpace(raw)
		if cur == nil {
			if strings.HasPrefix(line, "hl.window_rule(") && strings.Contains(line, "{") {
				cur = &hyprRule{}
				depth = strings.Count(line, "{") - strings.Count(line, "}")
				if depth <= 0 {
					rules = append(rules, *cur)
					cur = nil
				}
			}
			continue
		}
		depth += strings.Count(line, "{") - strings.Count(line, "}")
		if k, v, ok := strings.Cut(line, "="); ok {
			k = strings.Trim(strings.TrimSpace(k), `[]"`)
			v = strings.TrimRight(strings.TrimSpace(v), ",")
			v = strings.Trim(v, `"`)
			switch k {
			case "name":
				cur.Name = v
			case "class":
				cur.MatchClass = v
			case "float":
				cur.Float = v == "true"
			case "workspace":
				cur.Workspace = v
			}
		}
		if depth <= 0 {
			rules = append(rules, *cur)
			cur = nil
		}
	}
	return rules
}

var deprecatedWorkspaceOnCreatedEmptyRe = regexp.MustCompile(`(?:\[\s*["']on_created_empty["']\s*\]|\bon_created_empty\b)\s*=`)

func stripLuaComments(src string) string {
	var out strings.Builder
	out.Grow(len(src))
	inQuote := byte(0)
	for i := 0; i < len(src); i++ {
		ch := src[i]
		if inQuote != 0 {
			out.WriteByte(ch)
			if ch == '\\' && i+1 < len(src) {
				i++
				out.WriteByte(src[i])
			} else if ch == inQuote {
				inQuote = 0
			}
			continue
		}
		if ch == '"' || ch == '\'' {
			inQuote = ch
			out.WriteByte(ch)
			continue
		}
		if ch == '-' && i+1 < len(src) && src[i+1] == '-' {
			// Check for Lua long comment --[=*[
			if i+2 < len(src) && src[i+2] == '[' {
				j := i + 3
				for j < len(src) && src[j] == '=' {
					j++
				}
				if j < len(src) && src[j] == '[' {
					eqCount := j - (i + 3)
					closeSeq := "]" + strings.Repeat("=", eqCount) + "]"
					if end := strings.Index(src[j+1:], closeSeq); end >= 0 {
						for k := i; k < j+1+end+len(closeSeq); k++ {
							if src[k] == '\n' {
								out.WriteByte('\n')
							}
						}
						i = j + end + len(closeSeq)
						continue
					}
				}
			}
			for i < len(src) && src[i] != '\n' {
				i++
			}
			if i < len(src) {
				out.WriteByte('\n')
			}
			continue
		}
		out.WriteByte(ch)
	}
	return out.String()
}

func findDeprecatedWorkspaceOnCreatedEmpty(hyprConf string) []string {
	cleaned := stripLuaComments(hyprConf)
	var errs []string
	for pos := 0; pos < len(cleaned); {
		idx := strings.Index(cleaned[pos:], "hl.workspace_rule")
		if idx < 0 {
			break
		}
		cur := pos + idx + len("hl.workspace_rule")
		if cur < len(cleaned) && (cleaned[cur] == '_' || (cleaned[cur] >= 'a' && cleaned[cur] <= 'z') || (cleaned[cur] >= 'A' && cleaned[cur] <= 'Z') || (cleaned[cur] >= '0' && cleaned[cur] <= '9')) {
			pos = cur
			continue
		}
		for cur < len(cleaned) && (cleaned[cur] == ' ' || cleaned[cur] == '\t' || cleaned[cur] == '\n' || cleaned[cur] == '\r') {
			cur++
		}
		if cur < len(cleaned) && cleaned[cur] == '(' {
			cur++
			for cur < len(cleaned) && (cleaned[cur] == ' ' || cleaned[cur] == '\t' || cleaned[cur] == '\n' || cleaned[cur] == '\r') {
				cur++
			}
		}
		if cur >= len(cleaned) || cleaned[cur] != '{' {
			pos = cur
			continue
		}
		start := cur
		depth := 0
		inQuote := byte(0)
		for cur < len(cleaned) {
			c := cleaned[cur]
			if inQuote != 0 {
				if c == '\\' && cur+1 < len(cleaned) {
					cur += 2
					continue
				}
				if c == inQuote {
					inQuote = 0
				}
			} else {
				switch c {
				case '"', '\'':
					inQuote = c
				case '{':
					depth++
				case '}':
					depth--
					if depth == 0 {
						body := cleaned[start : cur+1]
						if deprecatedWorkspaceOnCreatedEmptyRe.MatchString(body) {
							errs = append(errs, fmt.Sprintf("deprecated on_created_empty in hl.workspace_rule: %s", strings.TrimSpace(body)))
						}
						cur++
						goto nextRule
					}
				}
			}
			cur++
		}
	nextRule:
		pos = cur
	}
	return errs
}

func parseNiriRules(conf string) []niriRule {
	var rules []niriRule
	lines := strings.Split(conf, "\n")
	matchRe := regexp.MustCompile(`match\b.*\bapp-id="([^"]+)"`)
	var cur *niriRule
	depth := 0
	for _, raw := range lines {
		line := strings.TrimSpace(raw)
		if cur == nil {
			if strings.HasPrefix(line, "window-rule") && strings.Contains(line, "{") {
				cur = &niriRule{}
				depth = strings.Count(line, "{") - strings.Count(line, "}")
				if depth <= 0 {
					rules = append(rules, *cur)
					cur = nil
				}
			}
			continue
		}
		depth += strings.Count(line, "{") - strings.Count(line, "}")
		if m := matchRe.FindStringSubmatch(line); m != nil {
			cur.MatchAppIDs = append(cur.MatchAppIDs, m[1])
		}
		if line == "open-floating true" {
			cur.OpenFloating = true
		}
		if depth <= 0 {
			rules = append(rules, *cur)
			cur = nil
		}
	}
	return rules
}

func matchesRegex(pattern, candidate string) (bool, error) {
	// Hyprland uses PCRE; strip inline (?i) if needed, Go RE2 supports (?i).
	re, err := regexp.Compile(pattern)
	if err != nil {
		return false, err
	}
	return re.MatchString(candidate), nil
}

var execClassRe = regexp.MustCompile(`(?:^|\s)"?--class=([^\s"]+)"?(?:\s|$)`)

func extractExecClass(execLine string) (string, bool) {
	m := execClassRe.FindStringSubmatch(execLine)
	if m == nil {
		return "", false
	}
	return m[1], true
}

func hasLineContainingAll(conf string, needles ...string) bool {
	for _, line := range strings.Split(conf, "\n") {
		ok := true
		for _, n := range needles {
			if !strings.Contains(line, n) {
				ok = false
				break
			}
		}
		if ok {
			return true
		}
	}
	return false
}

func validateDropdownSpecs(specs []webAppCheckSpec, hyprConf, niriConf string) []string {
	var errs []string
	hyprRules := parseHyprRules(hyprConf)
	niriRules := parseNiriRules(niriConf)

	sawSeparate := false
	for _, app := range specs {
		if app.StartupWMClass == "" {
			errs = append(errs, fmt.Sprintf("%s: expected non-empty StartupWMClass on desktop entry", app.Key))
			continue
		}
		gotClass, ok := extractExecClass(app.Exec)
		if !ok || gotClass != app.StartupWMClass {
			errs = append(errs, fmt.Sprintf("%s: desktop entry Exec %q has --class=%q (ok=%v), want exact %q",
				app.Key, app.Exec, gotClass, ok, app.StartupWMClass))
		}

		expectedDropdownClass := app.StartupWMClass
		if app.SeparateDropdown {
			sawSeparate = true
			expectedDropdownClass = app.StartupWMClass + "-dropdown"
		}
		expectedPattern := "^" + expectedDropdownClass + "$"

		// Hyprland checks
		if app.SeparateDropdown {
			for _, r := range hyprRules {
				if r.MatchClass == "" || (!r.Float && !strings.HasPrefix(r.Workspace, "special:")) {
					continue
				}
				matched, err := matchesRegex(r.MatchClass, app.StartupWMClass)
				if err != nil {
					continue
				}
				if matched {
					errs = append(errs, fmt.Sprintf("%s: Hyprland rule %q (match:class=%q, float=%v, workspace=%q) collides with tiled StartupWMClass %q",
						app.Key, r.Name, r.MatchClass, r.Float, r.Workspace, app.StartupWMClass))
				}
			}
		}

		foundHyprRule := false
		for _, r := range hyprRules {
			if r.MatchClass == expectedPattern && r.Float && r.Workspace == "special:"+app.Key {
				foundHyprRule = true
				break
			}
		}
		if !foundHyprRule {
			errs = append(errs, fmt.Sprintf("%s: missing Hyprland dropdown windowrule for match:class=%q workspace=special:%s",
				app.Key, expectedPattern, app.Key))
		}

		if !hasLineContainingAll(hyprConf, `mainMod .. " + `+app.DropdownKey+`"`, "--special "+app.Key+" --class '"+expectedPattern+"'") {
			errs = append(errs, fmt.Sprintf("%s: Hyprland bind for %s missing --special %s --class %q",
				app.Key, app.DropdownKey, app.Key, expectedPattern))
		}
		if !strings.Contains(hyprConf, `hl.on("workspace.created"`) ||
			!strings.Contains(hyprConf, `ws.is_empty`) ||
			!hasLineContainingAll(hyprConf, `["special:`+app.Key+`"] = "browser-app --class=`+expectedDropdownClass+` `) {
			errs = append(errs, fmt.Sprintf("%s: Hyprland workspace.created handler missing special:%s -> browser-app --class=%s",
				app.Key, app.Key, expectedDropdownClass))
		}

		// Niri checks
		if app.SeparateDropdown {
			for _, r := range niriRules {
				if !r.OpenFloating {
					continue
				}
				for _, pat := range r.MatchAppIDs {
					matched, err := matchesRegex(pat, app.StartupWMClass)
					if err != nil {
						continue
					}
					if matched {
						errs = append(errs, fmt.Sprintf("%s: Niri floating window-rule (app-id=%q) collides with tiled StartupWMClass %q",
							app.Key, pat, app.StartupWMClass))
					}
				}
			}
		}

		foundNiriRule := false
		for _, r := range niriRules {
			if !r.OpenFloating {
				continue
			}
			for _, pat := range r.MatchAppIDs {
				if pat == expectedPattern {
					foundNiriRule = true
					break
				}
			}
		}
		if !foundNiriRule {
			errs = append(errs, fmt.Sprintf("%s: missing Niri floating window-rule for app-id=%q", app.Key, expectedPattern))
		}

		niriBindNeedle := `Mod+` + app.DropdownKey + ` `
		niriSpawnNeedle := `"--app-id" "` + expectedPattern + `" "--" "browser-app" "--class=` + expectedDropdownClass + `"`
		if !hasLineContainingAll(niriConf, niriBindNeedle, niriSpawnNeedle) {
			errs = append(errs, fmt.Sprintf("%s: Niri bind for Mod+%s missing %q", app.Key, app.DropdownKey, niriSpawnNeedle))
		}
	}

	errs = append(errs, findDeprecatedWorkspaceOnCreatedEmpty(hyprConf)...)
	if !sawSeparate {
		errs = append(errs, "expected at least one separateDropdown=true app in WEB_APPS_JSON")
	}
	return errs
}

func TestSeparateDropdownWindowClasses(t *testing.T) {
	specs := loadSpecs(t)
	hyprConf := readEnvFile(t, "HYPRLAND_CONF")
	niriConf := readEnvFile(t, "NIRI_CONF")

	for _, errMsg := range validateDropdownSpecs(specs, hyprConf, niriConf) {
		t.Error(errMsg)
	}
}

func TestRejectsDropdownClassInLauncherExec(t *testing.T) {
	specs := loadSpecs(t)
	hyprConf := readEnvFile(t, "HYPRLAND_CONF")
	niriConf := readEnvFile(t, "NIRI_CONF")

	mutated := make([]webAppCheckSpec, len(specs))
	copy(mutated, specs)
	changed := false
	for i := range mutated {
		if mutated[i].SeparateDropdown {
			mutated[i].Exec = strings.Replace(
				mutated[i].Exec,
				"--class="+mutated[i].StartupWMClass,
				"--class="+mutated[i].StartupWMClass+"-dropdown",
				1,
			)
			changed = true
			break
		}
	}
	if !changed {
		t.Fatal("no separateDropdown app found to mutate")
	}

	errs := validateDropdownSpecs(mutated, hyprConf, niriConf)
	if len(errs) == 0 {
		t.Fatal("expected mutated launcher Exec with -dropdown --class to fail validation")
	}
}

func TestRejectsDeprecatedWorkspaceOnCreatedEmpty(t *testing.T) {
	// ExtraConfig / builtins.readFile style rule in generated hyprland.lua must fail.
	badLua := `
hl.workspace_rule({ workspace = "special:extra", on_created_empty = "foot" })
hl.workspace_rule({
  ["workspace"] = "special:quoted",
  ["on_created_empty"] = "kitty",
})
`
	if errs := findDeprecatedWorkspaceOnCreatedEmpty(badLua); len(errs) != 2 {
		t.Fatalf("expected 2 deprecated on_created_empty errors, got %d: %v", len(errs), errs)
	}

	// Lua line/block comments and string mentions outside workspace_rule must pass.
	goodLua := `
-- hl.workspace_rule({ workspace = "special:commented", on_created_empty = "foot" })
--[[
hl.workspace_rule({
  ["workspace"] = "special:block",
  ["on_created_empty"] = "kitty",
})
]]
hl.workspace_rule({
  ["default"] = true,
  ["monitor"] = "DP-1",
  ["persistent"] = true,
  ["workspace"] = "1",
})
`
	if errs := findDeprecatedWorkspaceOnCreatedEmpty(goodLua); len(errs) != 0 {
		t.Fatalf("expected commented/clean Lua to pass, got: %v", errs)
	}
}

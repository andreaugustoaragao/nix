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
		if !hasLineContainingAll(hyprConf, `["workspace"] = "special:`+app.Key+`"`) ||
			!hasLineContainingAll(hyprConf, `["on_created_empty"] = "browser-app --class=`+expectedDropdownClass+` `) {
			errs = append(errs, fmt.Sprintf("%s: Hyprland special workspace rule missing special:%s -> browser-app --class=%s",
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

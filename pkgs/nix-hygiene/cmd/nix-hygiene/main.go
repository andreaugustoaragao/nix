package main

import (
	"encoding/json"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	"gopkg.in/yaml.v3"
)

var (
	pemKeyRe                      = regexp.MustCompile(`-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----`)
	impureNixRe                   = regexp.MustCompile(`(<nixpkgs>|\bbuiltins\.getEnv\b|\bbuiltins\.currentSystem\b)`)
	unstableImportRe              = regexp.MustCompile(`\bimport\s+inputs\.nixpkgs-unstable\b`)
	topLevelWithRe                = regexp.MustCompile(`^with\s+(pkgs|lib)\s*;`)
	mdLinkRe                      = regexp.MustCompile(`\[[^\]]+\]\(([^)#]+)(?:#[^)]*)?\)`)
	pythonShebangRe               = regexp.MustCompile(`^#!.*\bpython[0-9.]*\b`)
	inlinePythonRe                = regexp.MustCompile(`(?:\bpython3?(?:\.[0-9]+)?\b|getExe'?\s+[^\n]*python[^\n]*)\s[^\n]*<<`)
	xdphCustomPickerLineRe        = regexp.MustCompile(`^\s*custom_picker_binary\s*=\s*(.+?)\s*;?\s*$`)
	xdphStablePickerPathRe        = regexp.MustCompile(`^(/etc/profiles/per-user/[^/\s]+/bin/[^/\s]+|/run/current-system/sw/bin/[^/\s]+)$`)
	writeShellScriptBinRe         = regexp.MustCompile(`\bwriteShellScriptBin\b`)
	inlineUserscriptHeaderRe      = regexp.MustCompile(`//\s*==UserScript==`)
	directPiSingleTsExtRe         = regexp.MustCompile(`home\.file\."\.pi/agent/extensions/[^"/]+\.ts"`)
	sudoNixosRebuildRe            = regexp.MustCompile(`\bsudo\s+nixos-rebuild\b`)
	deprecatedHyprctlKeywordRe    = regexp.MustCompile(`\bhyprctl\s+keyword\b`)
	hyprctlDispatchRe             = regexp.MustCompile(`\bhyprctl\s+dispatch\s+(\S+)`)
	mpvVoWlshmRe                  = regexp.MustCompile(`--vo(?:=|\s+)wlshm\b`)
	userManagedOomPressureRe      = regexp.MustCompile(`\bManagedOOMMemoryPressure(?:Limit)?\b`)
	crossChannelUnwrappedRe       = regexp.MustCompile(`programs\.[A-Za-z0-9_-]+\.package\s*=\s*unstable-pkgs\.[A-Za-z0-9_-]+-unwrapped\b`)
	buildGoModuleCallRe           = regexp.MustCompile(`\bbuildGoModule\s*(?:\(\s*finalAttrs:\s*)?\{`)
	goModuleSrcPathRe             = regexp.MustCompile(`\b(?:src|path)\s*=\s*(\.\.?/[A-Za-z0-9_./-]+)\s*;`)
	goModuleSubPackagesRe         = regexp.MustCompile(`\bsubPackages\s*=`)
	placeholderHashRe             = regexp.MustCompile(`sha256-(?:A{43}|0{43})=|\b0{52}\b|\blib\.fake(?:Hash|Sha256)\b`)
	deprecatedPkgsSystemRe        = regexp.MustCompile(`\bpkgs\.system\b`)
	hardcodedWorkstationDisplayRe = regexp.MustCompile(`"DP-[345]"|\bvideo=DP-[345]\b|--output\s+DP-[345]\b`)
	displaysDefaultBlockRe        = regexp.MustCompile(`\bdisplays\s*\?\s*\{`)
	displayOptionExampleRe        = regexp.MustCompile(`^\s*example\s*=`)
	displaysFallbackElseRe        = regexp.MustCompile(`\bdisplays\.dp[123]\b.*\belse\s+"DP-[345]"`)
	homePkgsClangRe               = regexp.MustCompile(`(?:^|[\s(\[])pkgs\.clang(?:[\s)\]]|$)`)
	homePackagesWithPkgsRe        = regexp.MustCompile(`\b(?:home\.)?packages\s*=\s*with\s+pkgs\s*;\s*\[`)
	bareClangItemRe               = regexp.MustCompile(`(?:^|[\s(\[])clang(?:[\s)\]]|$)`)

	skipDirs = map[string]bool{
		".git":         true,
		".scratch":     true,
		".worktrees":   true,
		"node_modules": true,
		"target":       true,
		"result":       true,
	}

	binaryExts = map[string]bool{
		".png":  true,
		".jpg":  true,
		".jpeg": true,
		".webp": true,
		".gif":  true,
		".otf":  true,
		".ttf":  true,
		".gz":   true,
		".crx":  true,
		".ico":  true,
		".pdf":  true,
	}
)

const baselineRelPath = "pkgs/nix-hygiene/legacy-python-baseline.txt"
const shellScriptBaselineRelPath = "pkgs/nix-hygiene/legacy-shell-script-baseline.txt"

func stripNixLineComment(line string) string {
	inQuotes := false
	escaped := false
	for i := range len(line) {
		ch := line[i]
		if escaped {
			escaped = false
			continue
		}
		if ch == '\\' && inQuotes {
			escaped = true
			continue
		}
		if ch == '"' {
			inQuotes = !inQuotes
		} else if ch == '#' && !inQuotes {
			return line[:i]
		}
	}
	return line
}

func walkRepoFiles(root string, fn func(rel, full string) error) error {
	return filepath.WalkDir(root, func(full string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if full == root {
			return nil
		}
		name := d.Name()
		if d.IsDir() {
			if skipDirs[name] || strings.HasPrefix(name, "result-") {
				return filepath.SkipDir
			}
			return nil
		}
		rel, err := filepath.Rel(root, full)
		if err != nil {
			return err
		}
		return fn(filepath.ToSlash(rel), full)
	})
}

func checkNixFiles(root string) []string {
	var errs []string
	_ = walkRepoFiles(root, func(rel, full string) error {
		if filepath.Ext(rel) != ".nix" {
			return nil
		}
		data, err := os.ReadFile(full)
		if err != nil {
			errs = append(errs, fmt.Sprintf("%s: unreadable (%v)", rel, err))
			return nil
		}
		lines := strings.Split(string(data), "\n")
		for i, raw := range lines {
			lineno := i + 1
			code := stripNixLineComment(raw)
			if rel != "flake.nix" && unstableImportRe.MatchString(code) {
				errs = append(errs, fmt.Sprintf(
					"%s:%d: [no-local-unstable-import] Take `unstable-pkgs` as a module argument instead of importing `inputs.nixpkgs-unstable`.",
					rel, lineno,
				))
			}
			if topLevelWithRe.MatchString(code) {
				errs = append(errs, fmt.Sprintf(
					"%s:%d: [no-top-level-with] Remove top-level `with`; qualify references explicitly or scope `with` inside `home.packages`/`buildInputs`.",
					rel, lineno,
				))
			}
			if m := impureNixRe.FindString(code); m != "" {
				errs = append(errs, fmt.Sprintf(
					"%s:%d: [no-impure-nix] Found `%s`; use explicit flake inputs (`inputs.nixpkgs`) and host `system` from `machines.toml`.",
					rel, lineno, m,
				))
			}
			if m := xdphCustomPickerLineRe.FindStringSubmatch(code); m != nil {
				val := strings.Trim(strings.TrimSpace(m[1]), `"'`)
				if !xdphStablePickerPathRe.MatchString(val) {
					errs = append(errs, fmt.Sprintf(
						"%s:%d: [xdph-stable-picker-path] `custom_picker_binary` must point at a stable profile path (`/etc/profiles/per-user/<user>/bin/<bin>` or `/run/current-system/sw/bin/<bin>`), not `%s`; `xdg-desktop-portal-hyprland` reads `xdph.conf` once at startup and leaves store paths stale across upgrades.",
						rel, lineno, val,
					))
				}
			}
			if rel == "home/desktop/tyler.nix" && inlineUserscriptHeaderRe.MatchString(raw) {
				errs = append(errs, fmt.Sprintf(
					"%s:%d: [no-inline-tyler-userscript] Source Tyler userscripts from `inputs.tyler.packages.<system>.userscripts` (or an external file) instead of inlining `// ==UserScript==` inside `home/desktop/tyler.nix`.",
					rel, lineno,
				))
			}
			if rel == "home/cli/pi.nix" && directPiSingleTsExtRe.MatchString(code) {
				errs = append(errs, fmt.Sprintf(
					"%s:%d: [pi-extension-managed-sources] Deploy single-file Pi `.ts` extensions via `managedSources` (`piManagedExtensions`) instead of direct `home.file.\".pi/agent/extensions/*.ts\"` so they are `tsc`-checked and binary-pinned.",
					rel, lineno,
				))
			}
			if sudoNixosRebuildRe.MatchString(code) {
				errs = append(errs, fmt.Sprintf(
					"%s:%d: [no-sudo-nixos-rebuild] Use `nixos-rebuild --sudo` instead of `sudo nixos-rebuild` so user SSH config and agent sockets are preserved.",
					rel, lineno,
				))
			}
			if deprecatedHyprctlKeywordRe.MatchString(code) {
				errs = append(errs, fmt.Sprintf(
					"%s:%d: [no-deprecated-hyprctl-keyword] Use `hyprctl eval hl...` (Hyprland 0.57 Lua IPC) instead of `hyprctl keyword`.",
					rel, lineno,
				))
			}
			if hasLegacyHyprctlDispatch(code) {
				errs = append(errs, fmt.Sprintf(
					"%s:%d: [no-legacy-hyprctl-dispatch] Use Hyprland 0.57 Lua IPC (`hyprctl dispatch 'hl.dsp....'`) instead of legacy `hyprctl dispatch <name> <args>`.",
					rel, lineno,
				))
			}
			if mpvVoWlshmRe.MatchString(code) {
				errs = append(errs, fmt.Sprintf(
					"%s:%d: [no-mpv-vo-wlshm] Do not pass `--vo=wlshm` to mpv; `vo_wlshm` allocates unbounded memfd/shmem buffers when `wl_buffer.release` stalls. Use `--vo=gpu --gpu-context=wayland` instead.",
					rel, lineno,
				))
			}
			if crossChannelUnwrappedRe.MatchString(code) {
				errs = append(errs, fmt.Sprintf(
					"%s:%d: [no-cross-channel-unwrapped] Do not pass `unstable-pkgs.*-unwrapped` into a stable `programs.<name>.package` wrapper; use the same nixpkgs channel for both.",
					rel, lineno,
				))
			}
			if deprecatedPkgsSystemRe.MatchString(code) {
				errs = append(errs, fmt.Sprintf(
					"%s:%d: [no-deprecated-pkgs-system] Use `pkgs.stdenv.hostPlatform.system` instead of deprecated `pkgs.system`.",
					rel, lineno,
				))
			}
			if m := placeholderHashRe.FindString(code); m != "" {
				errs = append(errs, fmt.Sprintf(
					"%s:%d: [no-placeholder-hash] Found placeholder Nix hash `%s`; prefetch and commit the real SRI hash instead.",
					rel, lineno, m,
				))
			}
			if strings.HasPrefix(rel, "home/") && homePkgsClangRe.MatchString(code) && !strings.Contains(code, "lib.getExe") {
				errs = append(errs, fmt.Sprintf(
					"%s:%d: [no-home-pkgs-clang] Do not add full `pkgs.clang` (even with `lib.lowPrio`) to Home Manager packages; its `bin/c++` collides with `gcc-wrapper` in `home-manager-path`. Expose only `bin/clang` and `bin/clang++` via `pkgs.runCommand` (see `clangOnly` in `home/cli/rust.nix`).",
					rel, lineno,
				))
			}
		}
		// Check systemd.user blocks for ManagedOOMMemoryPressure*, which fail to load in systemd 262 user managers.
		src := string(data)
		userBlockRe := regexp.MustCompile(`\buser\s*=\s*\{`)
		for _, loc := range userBlockRe.FindAllStringIndex(src, -1) {
			openIdx := strings.IndexByte(src[loc[0]:], '{')
			if openIdx < 0 {
				continue
			}
			block, ok := extractBraceBlock(src, loc[0]+openIdx)
			if !ok {
				continue
			}
			baseLine := strings.Count(src[:loc[0]+openIdx], "\n") + 1
			for off, rawLine := range strings.Split(block, "\n") {
				code := stripNixLineComment(rawLine)
				if userManagedOomPressureRe.MatchString(code) {
					errs = append(errs, fmt.Sprintf(
						"%s:%d: [no-user-managed-oom-pressure] Do not set `ManagedOOMMemoryPressure*` inside `systemd.user`; it fails to load in systemd 262 user managers. Set it on system `systemd.slices.user.sliceConfig` instead.",
						rel, baseLine+off,
					))
				}
			}
		}
		if strings.HasPrefix(rel, "home/") {
			for _, loc := range homePackagesWithPkgsRe.FindAllStringIndex(src, -1) {
				openIdx := strings.LastIndexByte(src[:loc[1]], '[')
				if openIdx < 0 {
					continue
				}
				block, ok := extractBracketBlock(src, openIdx)
				if !ok {
					continue
				}
				baseLine := strings.Count(src[:openIdx], "\n") + 1
				for off, rawLine := range strings.Split(block, "\n") {
					code := stripNixLineComment(rawLine)
					if bareClangItemRe.MatchString(code) {
						errs = append(errs, fmt.Sprintf(
							"%s:%d: [no-home-pkgs-clang] Do not add full `pkgs.clang` (even with `lib.lowPrio`) to Home Manager packages; its `bin/c++` collides with `gcc-wrapper` in `home-manager-path`. Expose only `bin/clang` and `bin/clang++` via `pkgs.runCommand` (see `clangOnly` in `home/cli/rust.nix`).",
							rel, baseLine+off,
						))
					}
				}
			}
		}
		return nil
	})
	_ = walkRepoFiles(root, func(rel, full string) error {
		if rel == "pkgs/nix-hygiene/cmd/nix-hygiene/main.go" {
			return nil
		}
		ext := filepath.Ext(rel)
		if ext != ".py" && ext != ".go" && ext != ".sh" {
			return nil
		}
		if strings.HasSuffix(rel, "_test.go") || strings.HasSuffix(rel, ".test.py") {
			return nil
		}
		data, err := os.ReadFile(full)
		if err != nil {
			return nil
		}
		for i, raw := range strings.Split(string(data), "\n") {
			trimmed := strings.TrimSpace(raw)
			if strings.HasPrefix(trimmed, "#") || strings.HasPrefix(trimmed, "//") {
				continue
			}
			if deprecatedHyprctlKeywordRe.MatchString(raw) {
				errs = append(errs, fmt.Sprintf(
					"%s:%d: [no-deprecated-hyprctl-keyword] Use `hyprctl eval hl...` (Hyprland 0.57 Lua IPC) instead of `hyprctl keyword`.",
					rel, i+1,
				))
			}
			if hasLegacyHyprctlDispatch(raw) {
				errs = append(errs, fmt.Sprintf(
					"%s:%d: [no-legacy-hyprctl-dispatch] Use Hyprland 0.57 Lua IPC (`hyprctl dispatch 'hl.dsp....'`) instead of legacy `hyprctl dispatch <name> <args>`.",
					rel, i+1,
				))
			}
			if mpvVoWlshmRe.MatchString(raw) {
				errs = append(errs, fmt.Sprintf(
					"%s:%d: [no-mpv-vo-wlshm] Do not pass `--vo=wlshm` to mpv; `vo_wlshm` allocates unbounded memfd/shmem buffers when `wl_buffer.release` stalls. Use `--vo=gpu --gpu-context=wayland` instead.",
					rel, i+1,
				))
			}
		}
		return nil
	})
	return errs
}

func hasLegacyHyprctlDispatch(line string) bool {
	for _, m := range hyprctlDispatchRe.FindAllStringSubmatch(line, -1) {
		arg := strings.TrimLeft(m[1], `\"'`)
		if !strings.HasPrefix(arg, "hl.") {
			return true
		}
	}
	return false
}

func extractBraceBlock(text string, openBraceIdx int) (string, bool) {
	depth := 0
	inString := false
	escaped := false
	for i := openBraceIdx; i < len(text); i++ {
		c := text[i]
		if inString {
			if escaped {
				escaped = false
				continue
			}
			if c == '\\' {
				escaped = true
				continue
			}
			if c == '"' {
				inString = false
			}
			continue
		}
		switch c {
		case '"':
			inString = true
		case '{':
			depth++
		case '}':
			depth--
			if depth == 0 {
				return text[openBraceIdx : i+1], true
			}
		}
	}
	return "", false
}

func extractBracketBlock(text string, openIdx int) (string, bool) {
	depth := 0
	inString := false
	escaped := false
	inComment := false
	for i := openIdx; i < len(text); i++ {
		c := text[i]
		if inComment {
			if c == '\n' {
				inComment = false
			}
			continue
		}
		if inString {
			if escaped {
				escaped = false
				continue
			}
			if c == '\\' {
				escaped = true
				continue
			}
			if c == '"' {
				inString = false
			}
			continue
		}
		switch c {
		case '#':
			inComment = true
		case '"':
			inString = true
		case '[':
			depth++
		case ']':
			depth--
			if depth == 0 {
				return text[openIdx : i+1], true
			}
		}
	}
	return "", false
}

func findNestedGoMods(srcDir string) []string {
	if _, err := os.Stat(filepath.Join(srcDir, "go.mod")); err != nil {
		return nil
	}
	var nested []string
	_ = filepath.WalkDir(srcDir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if d.IsDir() {
			if path != srcDir && (d.Name() == "vendor" || skipDirs[d.Name()]) {
				return filepath.SkipDir
			}
			return nil
		}
		if d.Name() == "go.mod" && filepath.Dir(path) != srcDir {
			rel, rerr := filepath.Rel(srcDir, path)
			if rerr == nil {
				nested = append(nested, filepath.ToSlash(rel))
			}
		}
		return nil
	})
	slices.Sort(nested)
	return nested
}

func checkGoModuleNestedSubPackages(root string) []string {
	var errs []string
	cleanRoot := filepath.Clean(root)
	_ = walkRepoFiles(root, func(rel, full string) error {
		if filepath.Ext(rel) != ".nix" {
			return nil
		}
		data, err := os.ReadFile(full)
		if err != nil {
			return nil
		}
		rawLines := strings.Split(string(data), "\n")
		strippedLines := make([]string, len(rawLines))
		for i, line := range rawLines {
			strippedLines[i] = stripNixLineComment(line)
		}
		stripped := strings.Join(strippedLines, "\n")
		matches := buildGoModuleCallRe.FindAllStringIndex(stripped, -1)
		if len(matches) == 0 {
			return nil
		}
		nixDir := filepath.Dir(full)
		for _, loc := range matches {
			openIdx := loc[1] - 1
			block, ok := extractBraceBlock(stripped, openIdx)
			if !ok {
				continue
			}
			if goModuleSubPackagesRe.MatchString(block) {
				continue
			}
			lineno := strings.Count(stripped[:loc[0]], "\n") + 1
			seenSrc := map[string]bool{}
			for _, sm := range goModuleSrcPathRe.FindAllStringSubmatch(block, -1) {
				relSrc := sm[1]
				srcDir := filepath.Clean(filepath.Join(nixDir, filepath.FromSlash(relSrc)))
				if seenSrc[srcDir] {
					continue
				}
				seenSrc[srcDir] = true
				if srcDir != cleanRoot && !strings.HasPrefix(srcDir, cleanRoot+string(filepath.Separator)) {
					continue
				}
				nested := findNestedGoMods(srcDir)
				if len(nested) > 0 {
					srcRel, rerr := filepath.Rel(cleanRoot, srcDir)
					if rerr != nil {
						srcRel = relSrc
					}
					errs = append(errs, fmt.Sprintf(
						"%s:%d: [go-module-nested-subpackages] buildGoModule source `%s` contains nested go.mod (%s) without explicit `subPackages`; set `subPackages` (e.g. `subPackages = [ \".\" ];`) so Go does not fail building the nested module.",
						rel, lineno, filepath.ToSlash(srcRel), strings.Join(nested, ", "),
					))
				}
			}
		}
		return nil
	})
	return errs
}

type flakeLock struct {
	Nodes map[string]struct {
		Inputs map[string]any `json:"inputs"`
	} `json:"nodes"`
}

func resolveFlakeInput(lock *flakeLock, ref any) (string, bool) {
	switch v := ref.(type) {
	case string:
		return v, true
	case []any:
		cur := "root"
		for _, stepRaw := range v {
			step, ok := stepRaw.(string)
			if !ok {
				return "", false
			}
			node, exists := lock.Nodes[cur]
			if !exists {
				return "", false
			}
			next, ok := node.Inputs[step]
			if !ok {
				return "", false
			}
			resolved, ok := resolveFlakeInput(lock, next)
			if !ok {
				return "", false
			}
			cur = resolved
		}
		return cur, true
	default:
		return "", false
	}
}

func checkFlakeLockFollows(root string) []string {
	lockPath := filepath.Join(root, "flake.lock")
	data, err := os.ReadFile(lockPath)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return []string{fmt.Sprintf("flake.lock: unreadable (%v)", err)}
	}
	var lock flakeLock
	if err := json.Unmarshal(data, &lock); err != nil {
		return []string{fmt.Sprintf("flake.lock: [flake-nixpkgs-follows] invalid JSON (%v)", err)}
	}
	rootNode, ok := lock.Nodes["root"]
	if !ok {
		return []string{"flake.lock: [flake-nixpkgs-follows] Missing root node."}
	}
	rootNixpkgs, ok := rootNode.Inputs["nixpkgs"].(string)
	if !ok || rootNixpkgs == "" {
		return []string{"flake.lock: [flake-nixpkgs-follows] Missing root `nixpkgs` input."}
	}

	names := make([]string, 0, len(lock.Nodes))
	for name := range lock.Nodes {
		if name != "root" {
			names = append(names, name)
		}
	}
	slices.Sort(names)

	var errs []string
	for _, name := range names {
		ref, has := lock.Nodes[name].Inputs["nixpkgs"]
		if !has {
			continue
		}
		target, ok := resolveFlakeInput(&lock, ref)
		if !ok || target != rootNixpkgs {
			errs = append(errs, fmt.Sprintf(
				"flake.lock: [flake-nixpkgs-follows] Input `%s` resolves `nixpkgs` to `%s` instead of `%s`. Add `inputs.nixpkgs.follows = \"nixpkgs\";` in `flake.nix` and relock.",
				name, target, rootNixpkgs,
			))
		}
	}
	return errs
}

func checkSecrets(root string) []string {
	var errs []string
	secretsDir := filepath.Join(root, "secrets")
	if info, err := os.Stat(secretsDir); err == nil && info.IsDir() {
		_ = filepath.WalkDir(secretsDir, func(full string, d fs.DirEntry, err error) error {
			if err != nil || d.IsDir() || filepath.Ext(d.Name()) != ".yaml" {
				return nil
			}
			rel, _ := filepath.Rel(root, full)
			rel = filepath.ToSlash(rel)
			data, err := os.ReadFile(full)
			if err != nil {
				errs = append(errs, fmt.Sprintf("%s: [sops-encrypted-secrets] unreadable (%v)", rel, err))
				return nil
			}
			var doc map[string]any
			if err := yaml.Unmarshal(data, &doc); err != nil {
				errs = append(errs, fmt.Sprintf("%s: [sops-encrypted-secrets] invalid YAML (%v).", rel, err))
				return nil
			}
			if _, hasSops := doc["sops"]; !hasSops {
				errs = append(errs, fmt.Sprintf(
					"%s: [sops-encrypted-secrets] Missing top-level `sops:` metadata; encrypt this file with `sops -e -i %s` before staging.",
					rel, rel,
				))
			}
			return nil
		})
	}

	_ = walkRepoFiles(root, func(rel, full string) error {
		if strings.HasPrefix(rel, "pkgs/nix-hygiene/cmd/nix-hygiene/") {
			return nil
		}
		if binaryExts[strings.ToLower(filepath.Ext(rel))] {
			return nil
		}
		data, err := os.ReadFile(full)
		if err != nil {
			return nil
		}
		if pemKeyRe.Match(data) {
			errs = append(errs, fmt.Sprintf(
				"%s: [no-plaintext-private-key] Found unencrypted PEM private key header; encrypt with sops-nix and remove plaintext.",
				rel,
			))
		}
		return nil
	})
	return errs
}

func parseFrontmatter(text string) (map[string]any, error) {
	if !strings.HasPrefix(text, "---\n") {
		return nil, fmt.Errorf("missing YAML frontmatter (`--- ... ---`)")
	}
	rest := text[4:]
	end := strings.Index(rest, "\n---")
	if end < 0 {
		return nil, fmt.Errorf("unterminated YAML frontmatter")
	}
	after := rest[end+4:]
	if after != "" && !strings.HasPrefix(after, "\n") {
		return nil, fmt.Errorf("malformed YAML frontmatter delimiter")
	}
	var fields map[string]any
	if err := yaml.Unmarshal([]byte(rest[:end]), &fields); err != nil {
		return nil, fmt.Errorf("invalid YAML frontmatter (%v)", err)
	}
	if fields == nil {
		return nil, fmt.Errorf("frontmatter must be a YAML mapping")
	}
	return fields, nil
}

func checkPortableSkills(root string) []string {
	skillsDir := filepath.Join(root, "home", "cli", "portable-skills")
	entries, err := os.ReadDir(skillsDir)
	if err != nil {
		return nil
	}
	var errs []string
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		skillPath := filepath.Join(skillsDir, entry.Name(), "SKILL.md")
		rel := filepath.ToSlash(filepath.Join("home", "cli", "portable-skills", entry.Name(), "SKILL.md"))
		data, err := os.ReadFile(skillPath)
		if err != nil {
			errs = append(errs, fmt.Sprintf("%s: [portable-skill-frontmatter] Missing `SKILL.md` in portable skill directory `%s`.", rel, entry.Name()))
			continue
		}
		fields, err := parseFrontmatter(string(data))
		if err != nil {
			errs = append(errs, fmt.Sprintf("%s: [portable-skill-frontmatter] %v.", rel, err))
			continue
		}
		name, _ := fields["name"].(string)
		desc, _ := fields["description"].(string)
		if strings.TrimSpace(name) == "" || strings.TrimSpace(desc) == "" {
			errs = append(errs, fmt.Sprintf("%s: [portable-skill-frontmatter] Frontmatter must define non-empty `name` and `description`.", rel))
		}
	}
	return errs
}

func checkDomainDocsAndScratch(root string) []string {
	var errs []string
	gitignorePath := filepath.Join(root, ".gitignore")
	if data, err := os.ReadFile(gitignorePath); err == nil {
		foundScratch := false
		foundWorktrees := false
		for _, line := range strings.Split(string(data), "\n") {
			trimmed := strings.TrimSpace(line)
			if trimmed == "/.scratch/" {
				foundScratch = true
			}
			if trimmed == ".worktrees/" || trimmed == "/.worktrees/" {
				foundWorktrees = true
			}
		}
		if !foundScratch {
			errs = append(errs, ".gitignore: [scratch-gitignored] Add `/.scratch/` to `.gitignore` so private local tickets are never staged.")
		}
		if !foundWorktrees {
			errs = append(errs, ".gitignore: [worktrees-gitignored] Add `.worktrees/` to `.gitignore` so temporary linked worktrees are never staged.")
		}
	}

	var docFiles []string
	for _, top := range []string{"GLOSSARY-MAP.md", "AGENTS.md"} {
		p := filepath.Join(root, top)
		if _, err := os.Stat(p); err == nil {
			docFiles = append(docFiles, p)
		}
	}
	if matches, err := filepath.Glob(filepath.Join(root, "docs", "agents", "*.md")); err == nil {
		slices.Sort(matches)
		docFiles = append(docFiles, matches...)
	}
	if matches, err := filepath.Glob(filepath.Join(root, ".agents", "skills", "*", "SKILL.md")); err == nil {
		slices.Sort(matches)
		docFiles = append(docFiles, matches...)
	}
	if matches, err := filepath.Glob(filepath.Join(root, "home", "cli", "portable-skills", "*", "SKILL.md")); err == nil {
		slices.Sort(matches)
		docFiles = append(docFiles, matches...)
	}

	for _, doc := range docFiles {
		rel, _ := filepath.Rel(root, doc)
		rel = filepath.ToSlash(rel)
		data, err := os.ReadFile(doc)
		if err != nil {
			continue
		}
		for _, m := range mdLinkRe.FindAllStringSubmatch(string(data), -1) {
			target := m[1]
			if strings.HasPrefix(target, "http://") || strings.HasPrefix(target, "https://") || strings.HasPrefix(target, "mailto:") {
				continue
			}
			resolved := filepath.Join(filepath.Dir(doc), target)
			if _, err := os.Stat(resolved); err != nil {
				errs = append(errs, fmt.Sprintf(
					"%s: [domain-doc-links] Broken relative link `%s`; fix path or create target file.",
					rel, target,
				))
			}
		}
	}
	return errs
}

func hasPythonShebang(full string) bool {
	f, err := os.Open(full)
	if err != nil {
		return false
	}
	defer f.Close()
	buf := make([]byte, 128)
	n, _ := f.Read(buf)
	if n == 0 {
		return false
	}
	firstLine := string(buf[:n])
	if idx := strings.IndexByte(firstLine, '\n'); idx >= 0 {
		firstLine = firstLine[:idx]
	}
	return pythonShebangRe.MatchString(firstLine)
}

func countInlinePythonHeredocs(full string) int {
	data, err := os.ReadFile(full)
	if err != nil {
		return 0
	}
	count := 0
	for _, raw := range strings.Split(string(data), "\n") {
		code := stripNixLineComment(raw)
		if inlinePythonRe.MatchString(code) {
			count++
		}
	}
	return count
}

func checkNoNewPythonScripts(root string) []string {
	baselinePath := filepath.Join(root, baselineRelPath)
	allowedFiles := map[string]bool{}
	allowedInline := map[string]int{}
	if data, err := os.ReadFile(baselinePath); err == nil {
		for _, raw := range strings.Split(string(data), "\n") {
			line := strings.TrimSpace(raw)
			if line == "" || strings.HasPrefix(line, "#") {
				continue
			}
			if rest, ok := strings.CutPrefix(line, "inline:"); ok {
				if sep := strings.LastIndex(rest, ":"); sep > 0 {
					var count int
					if _, err := fmt.Sscanf(rest[sep+1:], "%d", &count); err == nil && count > 0 {
						allowedInline[rest[:sep]] = count
						continue
					}
				}
			}
			allowedFiles[line] = true
		}
	} else if !os.IsNotExist(err) {
		return []string{fmt.Sprintf("%s: unreadable (%v)", baselineRelPath, err)}
	}

	seenFiles := map[string]bool{}
	seenInline := map[string]int{}
	var errs []string
	_ = walkRepoFiles(root, func(rel, full string) error {
		if strings.HasPrefix(rel, "pkgs/nix-hygiene/") {
			return nil
		}
		ext := strings.ToLower(filepath.Ext(rel))
		if binaryExts[ext] {
			return nil
		}
		if ext == ".py" || hasPythonShebang(full) {
			seenFiles[rel] = true
			if !allowedFiles[rel] {
				errs = append(errs, fmt.Sprintf(
					"%s: [no-new-python-scripts] New Python script is not allowed (ADR-0012). Write automation and helper scripts in Go instead.",
					rel,
				))
			}
			return nil
		}
		if ext == ".nix" || ext == ".sh" {
			if n := countInlinePythonHeredocs(full); n > 0 {
				seenInline[rel] = n
				allowed := allowedInline[rel]
				if n > allowed {
					errs = append(errs, fmt.Sprintf(
						"%s: [no-new-python-scripts] Found %d inline Python heredoc(s) (baseline allows %d, ADR-0012). Write automation and helper scripts in Go instead.",
						rel, n, allowed,
					))
				}
			}
		}
		return nil
	})

	var staleFiles []string
	for path := range allowedFiles {
		if !seenFiles[path] {
			staleFiles = append(staleFiles, path)
		}
	}
	slices.Sort(staleFiles)
	for _, path := range staleFiles {
		errs = append(errs, fmt.Sprintf(
			"%s: [stale-python-baseline] Remove retired Python file `%s` from the baseline (ratchet down).",
			baselineRelPath, path,
		))
	}

	var staleInline []string
	for path, allowed := range allowedInline {
		if seenInline[path] < allowed {
			staleInline = append(staleInline, path)
		}
	}
	slices.Sort(staleInline)
	for _, path := range staleInline {
		errs = append(errs, fmt.Sprintf(
			"%s: [stale-python-baseline] Ratchet down `inline:%s:%d` to %d in the baseline.",
			baselineRelPath, path, allowedInline[path], seenInline[path],
		))
	}
	return errs
}

func checkNoNewWriteShellScriptBin(root string) []string {
	baselinePath := filepath.Join(root, shellScriptBaselineRelPath)
	allowed := map[string]int{}
	if data, err := os.ReadFile(baselinePath); err == nil {
		for _, raw := range strings.Split(string(data), "\n") {
			line := strings.TrimSpace(raw)
			if line == "" || strings.HasPrefix(line, "#") {
				continue
			}
			if sep := strings.LastIndex(line, ":"); sep > 0 {
				var count int
				if _, err := fmt.Sscanf(line[sep+1:], "%d", &count); err == nil && count > 0 {
					allowed[line[:sep]] = count
				}
			}
		}
	} else if !os.IsNotExist(err) {
		return []string{fmt.Sprintf("%s: unreadable (%v)", shellScriptBaselineRelPath, err)}
	}

	seen := map[string]int{}
	var errs []string
	_ = walkRepoFiles(root, func(rel, full string) error {
		if filepath.Ext(rel) != ".nix" {
			return nil
		}
		data, err := os.ReadFile(full)
		if err != nil {
			return nil
		}
		count := 0
		for _, raw := range strings.Split(string(data), "\n") {
			code := stripNixLineComment(raw)
			count += len(writeShellScriptBinRe.FindAllStringIndex(code, -1))
		}
		if count > 0 {
			seen[rel] = count
			if count > allowed[rel] {
				errs = append(errs, fmt.Sprintf(
					"%s: [no-new-write-shell-script-bin] Found %d `writeShellScriptBin` call(s) (baseline allows %d). Use `pkgs.writeShellApplication` so `shellcheck` and `bash -n` run at build time.",
					rel, count, allowed[rel],
				))
			}
		}
		return nil
	})

	var stale []string
	for path, maxCount := range allowed {
		if seen[path] < maxCount {
			stale = append(stale, path)
		}
	}
	slices.Sort(stale)
	for _, path := range stale {
		errs = append(errs, fmt.Sprintf(
			"%s: [stale-shell-script-baseline] Ratchet down `%s:%d` to %d in the baseline (or remove the entry if 0).",
			shellScriptBaselineRelPath, path, allowed[path], seen[path],
		))
	}
	return errs
}

var (
	nextCmdAssignRe = regexp.MustCompile(`\b(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*await\s+nextCommand\s*\(\s*\)`)
	herdrBuiltins   = map[string]bool{
		"agent.focus":          true,
		"agent.next":           true,
		"agent.prev":           true,
		"app.check_updates":    true,
		"app.feedback":         true,
		"app.help":             true,
		"app.hide":             true,
		"app.hide_others":      true,
		"app.palette":          true,
		"app.quit":             true,
		"app.reset":            true,
		"app.settings":         true,
		"app.show_all":         true,
		"app.theme":            true,
		"app.update":           true,
		"app.update_core":      true,
		"app.welcome":          true,
		"app.whats_new":        true,
		"app.zoom_in":          true,
		"app.zoom_out":         true,
		"app.zoom_reset":       true,
		"layout.clone":         true,
		"layout.hide":          true,
		"layout.reset":         true,
		"layout.resize":        true,
		"layout.select":        true,
		"layout.set":           true,
		"layout.show":          true,
		"layout.switch":        true,
		"layout.toggle":        true,
		"mod.clone":            true,
		"mod.open":             true,
		"overlay.close":        true,
		"pane.close":           true,
		"pane.focus":           true,
		"pane.go":              true,
		"pane.split":           true,
		"pane.swap":            true,
		"pane.zoom":            true,
		"space.close":          true,
		"space.move":           true,
		"space.new":            true,
		"space.next":           true,
		"space.prev":           true,
		"space.rename":         true,
		"space.select":         true,
		"tab.close":            true,
		"tab.move":             true,
		"tab.new":              true,
		"tab.next":             true,
		"tab.prev":             true,
		"tab.rename":           true,
		"tab.select":           true,
		"tab.settle":           true,
		"tab.unsettle":         true,
		"terminal.copy":        true,
		"terminal.keep":        true,
		"terminal.kill":        true,
		"terminal.open":        true,
		"terminal.park":        true,
		"terminal.paste":       true,
		"terminal.paste_image": true,
		"terminal.peek":        true,
		"terminal.pin":         true,
		"terminal.right_click": true,
		"terminal.scroll":      true,
		"terminal.search":      true,
		"terminal.show":        true,
		"window.close":         true,
		"window.maximize":      true,
		"window.minimize":      true,
	}
)

func discoverModCommands(modDir string) map[string]bool {
	cmds := map[string]bool{}
	if raw, err := os.ReadFile(filepath.Join(modDir, "mod.json")); err == nil {
		var meta struct {
			Focusable bool `json:"focusable"`
		}
		if json.Unmarshal(raw, &meta) == nil && meta.Focusable {
			cmds["focus"] = true
		}
	}
	raw, err := os.ReadFile(filepath.Join(modDir, "main.js"))
	if err != nil {
		return cmds
	}
	src := string(raw)
	for _, m := range nextCmdAssignRe.FindAllStringSubmatch(src, -1) {
		ident := regexp.QuoteMeta(m[1])
		eqRe := regexp.MustCompile(`\b` + ident + `\s*===?\s*["']([A-Za-z0-9._-]+)["']`)
		for _, cm := range eqRe.FindAllStringSubmatch(src, -1) {
			cmds[cm[1]] = true
		}
		swRe := regexp.MustCompile(`switch\s*\(\s*` + ident + `\s*\)\s*\{([^}]*)\}`)
		caseRe := regexp.MustCompile(`\bcase\s+["']([A-Za-z0-9._-]+)["']\s*:`)
		for _, sw := range swRe.FindAllStringSubmatch(src, -1) {
			for _, cm := range caseRe.FindAllStringSubmatch(sw[1], -1) {
				cmds[cm[1]] = true
			}
		}
	}
	return cmds
}

func validateHerdrCommand(sec, key, cmd string, customMods map[string]bool, modCommands map[string]map[string]bool) string {
	if herdrBuiltins[cmd] {
		return ""
	}
	if modName, subCmd, hasDot := strings.Cut(cmd, "."); hasDot && customMods[modName] {
		if modCommands[modName][subCmd] {
			return ""
		}
		return fmt.Sprintf(
			"home/desktop/herdr/keys.json: [herdr-keys-mod-command] Binding %s[%q] references unsupported command %q for custom mod %q.",
			sec, key, subCmd, modName,
		)
	}
	return fmt.Sprintf(
		"home/desktop/herdr/keys.json: [herdr-keys-unknown-command] Binding %s[%q] references unknown Herdr command %q.",
		sec, key, cmd,
	)
}

func checkHerdrDesktop(root string) []string {
	herdrRoot := filepath.Join(root, "home", "desktop", "herdr")
	fi, err := os.Stat(herdrRoot)
	if err != nil || !fi.IsDir() {
		return nil
	}

	var errs []string
	customMods := map[string]bool{}
	modCommands := map[string]map[string]bool{}
	modsDir := filepath.Join(herdrRoot, "mods")
	if entries, err := os.ReadDir(modsDir); err == nil {
		for _, e := range entries {
			if !e.IsDir() {
				continue
			}
			name := e.Name()
			customMods[name] = true
			modDir := filepath.Join(modsDir, name)
			mainPath := filepath.Join(modDir, "main.js")
			if st, err := os.Stat(mainPath); err != nil || st.IsDir() {
				errs = append(errs, fmt.Sprintf(
					"home/desktop/herdr/mods/%s: [herdr-mod-entrypoint] Custom mod directory is missing `main.js`.",
					name,
				))
			} else {
				modCommands[name] = discoverModCommands(modDir)
			}
		}
	}

	keysPath := filepath.Join(herdrRoot, "keys.json")
	if data, err := os.ReadFile(keysPath); err == nil {
		var sections map[string]map[string]any
		if err := json.Unmarshal(data, &sections); err != nil {
			errs = append(errs, fmt.Sprintf("home/desktop/herdr/keys.json: [herdr-keys-json] Invalid JSON (%v).", err))
		} else {
			sectionNames := make([]string, 0, len(sections))
			for sec := range sections {
				sectionNames = append(sectionNames, sec)
			}
			slices.Sort(sectionNames)
			for _, sec := range sectionNames {
				if sec != "global" && sec != "terminal" && !strings.HasPrefix(sec, "layout:") && !strings.HasPrefix(sec, "mod:") {
					errs = append(errs, fmt.Sprintf(
						"home/desktop/herdr/keys.json: [herdr-keys-section] Unknown key section %q (expected global, terminal, layout:<name>, or mod:<name>).",
						sec,
					))
				}
				bindings := sections[sec]
				keys := make([]string, 0, len(bindings))
				for k := range bindings {
					keys = append(keys, k)
				}
				slices.Sort(keys)
				for _, k := range keys {
					val := bindings[k]
					switch action := val.(type) {
					case string:
						trimmed := strings.TrimSpace(action)
						if trimmed == "" {
							errs = append(errs, fmt.Sprintf(
								"home/desktop/herdr/keys.json: [herdr-keys-action] Empty action for %s[%q].",
								sec, k,
							))
							continue
						}
						if trimmed == "terminal" {
							continue
						}
						if payload, isSend := strings.CutPrefix(action, "send:"); isSend {
							if payload == "" {
								errs = append(errs, fmt.Sprintf(
									"home/desktop/herdr/keys.json: [herdr-keys-action] Empty `send:` payload for %s[%q].",
									sec, k,
								))
							}
							continue
						}
						cmdName, argVal, hasColon := strings.Cut(trimmed, ":")
						if hasColon && customMods[cmdName] {
							errs = append(errs, fmt.Sprintf(
								"home/desktop/herdr/keys.json: [herdr-keys-mod-separator] Binding %s[%q] uses %q; mod commands must use dot syntax %q.",
								sec, k, trimmed, cmdName+"."+argVal,
							))
							continue
						}
						if msg := validateHerdrCommand(sec, k, cmdName, customMods, modCommands); msg != "" {
							errs = append(errs, msg)
						}
					case map[string]any:
						cmd, _ := action["command"].(string)
						cmd = strings.TrimSpace(cmd)
						if cmd == "" {
							errs = append(errs, fmt.Sprintf(
								"home/desktop/herdr/keys.json: [herdr-keys-action] Object binding %s[%q] must define a non-empty string `command`.",
								sec, k,
							))
							continue
						}
						if rawArgs, hasArgs := action["args"]; hasArgs {
							if _, ok := rawArgs.(map[string]any); !ok {
								errs = append(errs, fmt.Sprintf(
									"home/desktop/herdr/keys.json: [herdr-keys-action] Object binding %s[%q] `args` must be a JSON object.",
									sec, k,
								))
							}
						}
						if msg := validateHerdrCommand(sec, k, cmd, customMods, modCommands); msg != "" {
							errs = append(errs, msg)
						}
					default:
						errs = append(errs, fmt.Sprintf(
							"home/desktop/herdr/keys.json: [herdr-keys-action] Invalid binding value type for %s[%q].",
							sec, k,
						))
					}
				}
			}
		}
	}

	layoutsNixContent := ""
	if b, err := os.ReadFile(filepath.Join(root, "home/desktop/herdr-layouts.nix")); err == nil {
		layoutsNixContent = string(b)
	}
	layoutsDir := filepath.Join(herdrRoot, "layouts")
	if entries, err := os.ReadDir(layoutsDir); err == nil {
		for _, e := range entries {
			if e.IsDir() || filepath.Ext(e.Name()) != ".json" {
				continue
			}
			p := filepath.Join(layoutsDir, e.Name())
			data, err := os.ReadFile(p)
			if err != nil {
				errs = append(errs, fmt.Sprintf("home/desktop/herdr/layouts/%s: [herdr-layout-json] Unreadable (%v).", e.Name(), err))
				continue
			}
			var parsed any
			if err := json.Unmarshal(data, &parsed); err != nil {
				errs = append(errs, fmt.Sprintf("home/desktop/herdr/layouts/%s: [herdr-layout-json] Invalid JSON (%v).", e.Name(), err))
				continue
			}
			errs = append(errs, validateHerdrLayoutTree(root, "home/desktop/herdr/layouts/"+e.Name(), layoutsNixContent, parsed)...)
		}
	}
	return errs
}

func validateHerdrLayoutTree(root, relPath, layoutsNix string, node any) []string {
	var errs []string
	var walk func(v any)
	walk = func(v any) {
		switch m := v.(type) {
		case map[string]any:
			if img, ok := m["image"].(string); ok && strings.HasPrefix(img, "backgrounds/") {
				file := strings.TrimPrefix(img, "backgrounds/")
				if file == "" || strings.Contains(file, "/") {
					errs = append(errs, fmt.Sprintf("%s: [herdr-layout-background] Invalid background image path %q.", relPath, img))
				} else {
					assetPath := filepath.Join(root, "assets/wallpapers", file)
					if _, err := os.Stat(assetPath); err != nil {
						errs = append(errs, fmt.Sprintf("%s: [herdr-layout-background] Referenced %q does not exist at assets/wallpapers/%s.", relPath, img, file))
					}
					if layoutsNix != "" && !strings.Contains(layoutsNix, file) {
						errs = append(errs, fmt.Sprintf("%s: [herdr-layout-background] Referenced %q is not wired in home/desktop/herdr-layouts.nix.", relPath, img))
					}
				}
			}
			if _, hasCorners := m["corners"]; hasCorners && m["corners"] != nil {
				if r, hasRadius := m["radius"]; hasRadius && r != nil {
					if rv, ok := r.(float64); !ok || rv > 0 {
						errs = append(errs, fmt.Sprintf("%s: [herdr-layout-corners] Object combines `corners` with `radius`, which disables herdr-app's corner mask.", relPath))
					}
				}
				if s, hasShadow := m["shadow"]; hasShadow && s != nil {
					if sv, ok := s.(string); ok && (sv == "sm" || sv == "md" || sv == "lg") {
						errs = append(errs, fmt.Sprintf("%s: [herdr-layout-corners] Object combines `corners` with `shadow` (%q), which disables herdr-app's corner mask.", relPath, sv))
					}
				}
			}
			for _, child := range m {
				walk(child)
			}
		case []any:
			for _, item := range m {
				walk(item)
			}
		}
	}
	walk(node)
	return errs
}

func runAllChecks(root string) []string {
	var errs []string
	errs = append(errs, checkNixFiles(root)...)
	errs = append(errs, checkFlakeLockFollows(root)...)
	errs = append(errs, checkSecrets(root)...)
	errs = append(errs, checkPortableSkills(root)...)
	errs = append(errs, checkDomainDocsAndScratch(root)...)
	errs = append(errs, checkNoNewPythonScripts(root)...)
	errs = append(errs, checkNoNewWriteShellScriptBin(root)...)
	errs = append(errs, checkWriteShellScriptBinShellcheck(root)...)
	errs = append(errs, checkHerdrDesktop(root)...)
	errs = append(errs, checkGoModuleNestedSubPackages(root)...)
	errs = append(errs, checkPiExtensionRegistry(root)...)
	errs = append(errs, checkOmpExtensionRegistry(root)...)
	errs = append(errs, checkWiredTestFiles(root)...)
	errs = append(errs, checkVaultV2WorkIntakeEnvAllowlist(root)...)
	errs = append(errs, checkFlakeCrossSystemRefs(root)...)
	errs = append(errs, checkPlaceholderHashPinJSON(root)...)
	errs = append(errs, checkWiredGoPkgTests(root)...)
	errs = append(errs, checkNoctaliaLuauNoStateJson(root)...)
	errs = append(errs, checkRuleTableConsistency(root)...)
	errs = append(errs, checkInstructionConflicts(root)...)
	errs = append(errs, checkTylerBrowserAgentParity(root)...)
	errs = append(errs, checkPiToolCallNoBlockingAsync(root)...)
	errs = append(errs, checkNoHardcodedWorkstationDisplay(root)...)
	errs = append(errs, checkNoClaudeAnthropic(root)...)
	errs = append(errs, checkWorkSecretsIsolation(root)...)
	return errs
}

var (
	hygieneRuleIDEmitRe  = regexp.MustCompile(`: \[([a-z][a-z0-9-]+)\] `)
	backtickRuleIDRe     = regexp.MustCompile("`\\[([a-z][a-z0-9-]+)\\]`")
	checksAttrRefInDocRe = regexp.MustCompile(`checks\.(?:<system>|x86_64-linux|aarch64-linux|aarch64-darwin)\.([a-z0-9-]+)`)
	instructionNegateRe  = regexp.MustCompile(`(?i)\b(never|do not|don't|avoid|forbid|forbidden|instead of|no|no-|not|deprecated|rather than|blocks|rejects|without|zero|drop|replace|warning|rule|ban|bans|banned|disallow|disallowed|prohibit|prohibited|retire|retired|unless)\b`)
	forbiddenDocPatterns = []struct {
		re          *regexp.Regexp
		replacement string
	}{
		{regexp.MustCompile(`\bsudo\s+nixos-rebuild\b`), "`nixos-rebuild --sudo` (or in-Pi `elevate`)"},
		{regexp.MustCompile(`\bhyprctl\s+keyword\b`), "`hyprctl eval hl...` (Hyprland 0.57 Lua IPC)"},
		{regexp.MustCompile(`--vo(?:=|\s+)wlshm\b`), "`--vo=gpu --gpu-context=wayland`"},
		{regexp.MustCompile(`\bimport\s+inputs\.nixpkgs-unstable\b`), "`unstable-pkgs` module argument"},
		{regexp.MustCompile(`\bpkgs\.system\b`), "`pkgs.stdenv.hostPlatform.system`"},
		{regexp.MustCompile(`\bwriteShellScriptBin\b`), "`pkgs.writeShellApplication`"},
		{regexp.MustCompile(`\bpi\s+-p\b`), "built-in `subagent` tool"},
	}
)

func checkNoClaudeAnthropic(root string) []string {
	var errs []string

	// 1. Disallow Anthropic web-search provider file and active provider tokens.
	anthropicSearchProvider := filepath.Join(root, "home", "cli", "pi-extensions", "web-search", "providers", "anthropic.ts")
	if _, err := os.Stat(anthropicSearchProvider); err == nil {
		errs = append(errs, "home/cli/pi-extensions/web-search/providers/anthropic.ts: [no-claude-anthropic] Remove Anthropic web-search provider.")
	}
	for _, rel := range []string{
		"home/cli/pi-extensions/web-search/provider.ts",
		"home/cli/pi-extensions/web-search/types.ts",
		"home/cli/pi-extensions/web-search/index.ts",
	} {
		if data, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(rel))); err == nil {
			text := string(data)
			if strings.Contains(text, "ANTHROPIC_API_KEY") || strings.Contains(text, `"anthropic"`) {
				errs = append(errs, fmt.Sprintf("%s: [no-claude-anthropic] Remove Anthropic provider/key reference.", rel))
			}
		}
	}

	// 2. Disallow Claude/Anthropic keys in worker credential allowlist.
	credPath := filepath.Join(root, "secrets", "workers", "credential-names.json")
	if data, err := os.ReadFile(credPath); err == nil {
		var names []string
		if err := json.Unmarshal(data, &names); err == nil {
			for _, name := range names {
				lower := strings.ToLower(name)
				if strings.Contains(lower, "anthropic") || strings.Contains(lower, "claude") {
					errs = append(errs, fmt.Sprintf("secrets/workers/credential-names.json: [no-claude-anthropic] Remove forbidden credential name %q.", name))
				}
			}
		}
	}

	// 3. Disallow Claude/Anthropic packages or api-key secret refs in .nix files.
	bannedNixRe := regexp.MustCompile(`(?i)\b(claude-code|claude-desktop|claude_code|anthropic_api_key)\b`)
	ignoreNix := map[string]bool{
		"system/sops.nix":                  true,
		"system/build-worker/identity.nix": true,
		"home/cli/agent-parity-check.nix":  true,
	}
	_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if d.IsDir() {
			name := d.Name()
			if name == ".git" || name == ".scratch" || name == ".worktrees" || name == "node_modules" {
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(p, ".nix") {
			return nil
		}
		rel, err := filepath.Rel(root, p)
		if err != nil {
			return nil
		}
		rel = filepath.ToSlash(rel)
		if ignoreNix[rel] {
			return nil
		}
		data, err := os.ReadFile(p)
		if err != nil {
			return nil
		}
		for i, line := range strings.Split(string(data), "\n") {
			if m := bannedNixRe.FindString(line); m != "" {
				errs = append(errs, fmt.Sprintf("%s:%d: [no-claude-anthropic] Forbidden Claude/Anthropic Nix reference %q.", rel, i+1, m))
			}
		}
		return nil
	})

	// 4. Disallow Claude model slugs in orchestrator & pstack harness docs.
	bannedModelRe := regexp.MustCompile(`(?i)\bclaude-(opus|sonnet|haiku|fable)-`)
	for _, pat := range []string{
		"home/desktop/t3code/*.md",
		"home/cli/pstack/harness-*.md",
	} {
		matches, _ := filepath.Glob(filepath.Join(root, filepath.FromSlash(pat)))
		for _, p := range matches {
			rel, err := filepath.Rel(root, p)
			if err != nil {
				continue
			}
			rel = filepath.ToSlash(rel)
			data, err := os.ReadFile(p)
			if err != nil {
				continue
			}
			for i, line := range strings.Split(string(data), "\n") {
				if m := bannedModelRe.FindString(line); m != "" {
					errs = append(errs, fmt.Sprintf("%s:%d: [no-claude-anthropic] Forbidden Claude model slug %q.", rel, i+1, m))
				}
			}
		}
	}

	// 5. Ensure claudeAgent is never enabled in home/desktop/t3code-providers.nix.
	providersPath := filepath.Join(root, "home", "desktop", "t3code-providers.nix")
	if data, err := os.ReadFile(providersPath); err == nil {
		lines := strings.Split(string(data), "\n")
		inClaude := false
		for i, line := range lines {
			trimmed := strings.TrimSpace(line)
			if strings.Contains(trimmed, `id = "claudeAgent"`) {
				inClaude = true
				continue
			}
			if inClaude {
				if strings.Contains(trimmed, "id = ") || trimmed == "];" {
					inClaude = false
					continue
				}
				if strings.Contains(trimmed, "enabled = true") {
					errs = append(errs, fmt.Sprintf("home/desktop/t3code-providers.nix:%d: [no-claude-anthropic] claudeAgent must stay disabled (enabled = false).", i+1))
					inClaude = false
				}
			}
		}
	}

	return errs
}

func checkWorkSecretsIsolation(root string) []string {
	var errs []string
	workKeys := []string{
		"litellm_api_key",
		"litellm_base_url",
		"open_ai_key",
		"gpg_key_work",
		"gpg_passphrase_work",
		"git_email_work",
	}

	// Optional ground-truth workstation pubkey from keys/workstation.age.pub.
	keyFilePub := ""
	if b, err := os.ReadFile(filepath.Join(root, "keys", "workstation.age.pub")); err == nil {
		keyFilePub = strings.TrimSpace(string(b))
	}

	// 1. Verify .sops.yaml first-match creation_rule for secrets/work.yaml omits *workstation_key.
	wsPubkey := ""
	hasSopsConfig := false
	sopsConfigPath := filepath.Join(root, ".sops.yaml")
	if data, err := os.ReadFile(sopsConfigPath); err == nil {
		hasSopsConfig = true
		var doc yaml.Node
		if err := yaml.Unmarshal(data, &doc); err != nil {
			errs = append(errs, fmt.Sprintf(".sops.yaml: [work-secrets-isolation] invalid YAML (%v).", err))
		} else if len(doc.Content) > 0 && doc.Content[0].Kind == yaml.MappingNode {
			rootMap := doc.Content[0]
			var rulesNode *yaml.Node
			for i := 0; i+1 < len(rootMap.Content); i += 2 {
				key := rootMap.Content[i].Value
				val := rootMap.Content[i+1]
				if key == "keys" && val.Kind == yaml.SequenceNode {
					for _, item := range val.Content {
						if item.Anchor == "workstation_key" && item.Kind == yaml.ScalarNode {
							wsPubkey = strings.TrimSpace(item.Value)
						}
					}
				} else if key == "creation_rules" && val.Kind == yaml.SequenceNode {
					rulesNode = val
				}
			}
			if wsPubkey == "" {
				if keyFilePub != "" {
					wsPubkey = keyFilePub
				}
				errs = append(errs, ".sops.yaml: [work-secrets-isolation] Missing `&workstation_key` anchor in `.sops.yaml` keys.")
			} else if keyFilePub != "" && keyFilePub != wsPubkey {
				errs = append(errs, ".sops.yaml: [work-secrets-isolation] `&workstation_key` does not match `keys/workstation.age.pub`.")
			}

			// Simulate SOPS sequential first-match rule evaluation for "secrets/work.yaml".
			matchedWorkRule := false
			if rulesNode != nil {
				for _, rule := range rulesNode.Content {
					if rule.Kind != yaml.MappingNode {
						continue
					}
					pathRegex := ""
					var keyGroups *yaml.Node
					for i := 0; i+1 < len(rule.Content); i += 2 {
						k := rule.Content[i].Value
						v := rule.Content[i+1]
						if k == "path_regex" {
							pathRegex = strings.TrimSpace(v.Value)
						} else if k == "key_groups" {
							keyGroups = v
						}
					}
					re, err := regexp.Compile(pathRegex)
					if err != nil {
						errs = append(errs, fmt.Sprintf(".sops.yaml: [work-secrets-isolation] Invalid creation_rule path_regex %q (%v).", pathRegex, err))
						continue
					}
					if !re.MatchString("secrets/work.yaml") {
						continue
					}
					matchedWorkRule = true
					if pathRegex != `(^|/)secrets/work\.yaml$` && pathRegex != `^secrets/work\.yaml$` && pathRegex != `secrets/work\.yaml$` {
						errs = append(errs, fmt.Sprintf(".sops.yaml: [work-secrets-isolation] First creation_rule matching `secrets/work.yaml` is broader rule %q; place dedicated `secrets/work.yaml` rule above it.", pathRegex))
					}
					if keyGroups != nil {
						var walk func(n *yaml.Node)
						walk = func(n *yaml.Node) {
							if n == nil {
								return
							}
							if n.Kind == yaml.AliasNode && n.Value == "workstation_key" {
								errs = append(errs, ".sops.yaml: [work-secrets-isolation] secrets/work.yaml creation_rule must omit *workstation_key.")
							}
							if n.Kind == yaml.ScalarNode && wsPubkey != "" && strings.TrimSpace(n.Value) == wsPubkey {
								errs = append(errs, ".sops.yaml: [work-secrets-isolation] secrets/work.yaml creation_rule must omit workstation age pubkey.")
							}
							for _, child := range n.Content {
								walk(child)
							}
						}
						walk(keyGroups)
					}
					break
				}
			}
			if !matchedWorkRule {
				errs = append(errs, ".sops.yaml: [work-secrets-isolation] Missing creation_rule matching `secrets/work.yaml`.")
			}
		}
	}
	if wsPubkey == "" {
		wsPubkey = keyFilePub
	}

	// 2. Verify secrets/work.yaml exists (when .sops.yaml exists), omits workstation recipient, and holds all 6 corporate keys.
	workYamlPath := filepath.Join(root, "secrets", "work.yaml")
	if data, err := os.ReadFile(workYamlPath); err == nil {
		var doc struct {
			Sops struct {
				Age []struct {
					Recipient string `yaml:"recipient"`
				} `yaml:"age"`
			} `yaml:"sops"`
		}
		var raw map[string]any
		if err := yaml.Unmarshal(data, &doc); err != nil {
			errs = append(errs, fmt.Sprintf("secrets/work.yaml: [work-secrets-isolation] invalid YAML (%v).", err))
		} else {
			if wsPubkey != "" {
				for _, entry := range doc.Sops.Age {
					if strings.TrimSpace(entry.Recipient) == wsPubkey {
						errs = append(errs, "secrets/work.yaml: [work-secrets-isolation] workstation age pubkey must not be a recipient of secrets/work.yaml.")
					}
				}
			}
			if err := yaml.Unmarshal(data, &raw); err == nil {
				for _, req := range workKeys {
					if _, ok := raw[req]; !ok {
						errs = append(errs, fmt.Sprintf("secrets/work.yaml: [work-secrets-isolation] Missing required corporate key %q.", req))
					}
				}
			}
		}
	} else if hasSopsConfig {
		errs = append(errs, fmt.Sprintf("secrets/work.yaml: [work-secrets-isolation] Missing or unreadable work SOPS bundle (%v).", err))
	}

	// 3. Verify secrets/secrets.yaml exists (when .sops.yaml exists) and no workstation-readable secrets/**/*.yaml carries any moved corporate key.
	sharedYamlPath := filepath.Join(root, "secrets", "secrets.yaml")
	if _, err := os.Stat(sharedYamlPath); err != nil && hasSopsConfig {
		errs = append(errs, fmt.Sprintf("secrets/secrets.yaml: [work-secrets-isolation] Missing or unreadable shared SOPS bundle (%v).", err))
	}
	secretsDir := filepath.Join(root, "secrets")
	if info, err := os.Stat(secretsDir); err == nil && info.IsDir() {
		_ = filepath.WalkDir(secretsDir, func(full string, d fs.DirEntry, err error) error {
			if err != nil || d.IsDir() || filepath.Ext(d.Name()) != ".yaml" {
				return nil
			}
			rel, relErr := filepath.Rel(root, full)
			if relErr != nil {
				return nil
			}
			rel = filepath.ToSlash(rel)
			if rel == "secrets/work.yaml" {
				return nil
			}
			data, readErr := os.ReadFile(full)
			if readErr != nil {
				return nil
			}
			var doc struct {
				Sops struct {
					Age []struct {
						Recipient string `yaml:"recipient"`
					} `yaml:"age"`
				} `yaml:"sops"`
			}
			_ = yaml.Unmarshal(data, &doc)
			readableByWs := rel == "secrets/secrets.yaml"
			if wsPubkey != "" {
				for _, entry := range doc.Sops.Age {
					if strings.TrimSpace(entry.Recipient) == wsPubkey {
						readableByWs = true
						break
					}
				}
			}
			if !readableByWs {
				return nil
			}
			var raw map[string]any
			if err := yaml.Unmarshal(data, &raw); err == nil {
				for _, moved := range workKeys {
					if _, ok := raw[moved]; ok {
						errs = append(errs, fmt.Sprintf("%s: [work-secrets-isolation] Corporate key %q must live in secrets/work.yaml, not workstation-readable %s.", rel, moved, rel))
					}
				}
			}
			return nil
		})
	}

	// 4. Verify docs/t3code/workstation-PROVIDERS.md table has no pi/LiteLLM/WebAI rows.
	wsProvidersDoc := filepath.Join(root, "docs", "t3code", "workstation-PROVIDERS.md")
	if data, err := os.ReadFile(wsProvidersDoc); err == nil {
		for i, line := range strings.Split(string(data), "\n") {
			trimmed := strings.TrimSpace(line)
			if !strings.HasPrefix(trimmed, "|") || strings.HasPrefix(trimmed, "| ---") || strings.HasPrefix(trimmed, "| Order |") {
				continue
			}
			lower := strings.ToLower(trimmed)
			if strings.Contains(lower, "`pi`") || strings.Contains(lower, "litellm") || strings.Contains(lower, "webai") {
				errs = append(errs, fmt.Sprintf("docs/t3code/workstation-PROVIDERS.md:%d: [work-secrets-isolation] workstation provider table must not list pi, LiteLLM, or WebAI.", i+1))
			}
		}
	}

	return errs
}

func checkTylerBrowserAgentParity(root string) []string {
	var errs []string
	checkTokens := func(rel string, tokens []string) {
		p := filepath.Join(root, filepath.FromSlash(rel))
		data, err := os.ReadFile(p)
		if err != nil {
			return
		}
		text := string(data)
		for _, tok := range tokens {
			if !strings.Contains(text, tok) {
				errs = append(errs, fmt.Sprintf(
					"%s: [tyler-browser-agent-parity] Missing required cross-agent Tyler/Vault contract token `%s`.",
					rel, tok,
				))
			}
		}
	}
	checkTokens("home/cli/tyler-browser.nix", []string{
		"rules/AGENTS.md",
		"import ./browser-instructions.nix",
	})
	checkTokens("home/cli/browser-instructions.nix", []string{
		"tyler-browser",
		"request_vault_login",
		"submit_challenge",
		"desktop_task",
		"tyler_vault_action",
		"request_secret",
	})
	checkTokens("home/cli/tyler-browser/SKILL.md", []string{
		"tyler_vault_action",
		"vault_prompt_action",
		"prepare_login",
		"tty_required",
		"tyler-oauth-login",
		"--url-from-output",
		"request_secret",
		"passwordFile",
	})
	checkTokens("home/desktop/t3code.nix", []string{
		"tyler-vault-guard",
		"agyTylerVaultPlugin",
	})
	return errs
}

func checkRuleTableConsistency(root string) []string {
	const relPath = "AGENTS.md"
	tableData, err := os.ReadFile(filepath.Join(root, relPath))
	if err != nil {
		if os.IsNotExist(err) {
			if _, ferr := os.Stat(filepath.Join(root, "flake.nix")); ferr == nil {
				return []string{"AGENTS.md: [rule-table-consistency] Missing `AGENTS.md` with `## Rule enforcement table`."}
			}
			if _, herr := os.Stat(filepath.Join(root, "pkgs", "nix-hygiene", "cmd", "nix-hygiene")); herr == nil {
				return []string{"AGENTS.md: [rule-table-consistency] Missing `AGENTS.md` with `## Rule enforcement table`."}
			}
		}
		return nil
	}
	lines := strings.Split(string(tableData), "\n")
	startIdx := slices.Index(lines, "## Rule enforcement table") + 1
	if startIdx == 0 {
		return []string{"AGENTS.md: [rule-table-consistency] Keep the rule enforcement table under `## Rule enforcement table` in `AGENTS.md`."}
	}
	endIdx := len(lines)
	for i := startIdx; i < len(lines); i++ {
		if strings.HasPrefix(lines[i], "## ") {
			endIdx = i
			break
		}
	}

	// Discover emitted rule IDs from pkgs/nix-hygiene/cmd/nix-hygiene/*.go (if present).
	knownRules := map[string]bool{}
	hygieneDir := filepath.Join(root, "pkgs", "nix-hygiene", "cmd", "nix-hygiene")
	hasHygieneSrc := false
	if goFiles, err := filepath.Glob(filepath.Join(hygieneDir, "*.go")); err == nil && len(goFiles) > 0 {
		for _, p := range goFiles {
			if strings.HasSuffix(p, "_test.go") {
				continue
			}
			hasHygieneSrc = true
			if b, err := os.ReadFile(p); err == nil {
				for _, m := range hygieneRuleIDEmitRe.FindAllStringSubmatch(string(b), -1) {
					knownRules[m[1]] = true
				}
			}
		}
	}

	// Discover flake check names from flake.nix `checks = forEachAppSystem` (if present).
	knownChecks := map[string]bool{}
	hasFlake := false
	if flakeData, err := os.ReadFile(filepath.Join(root, "flake.nix")); err == nil {
		chkSec, _ := sliceFlakeSection(string(flakeData), "checks")
		if chkSec != "" {
			hasFlake = true
			// Unconditional top-level checks at 10-space indent.
			topChkRe := regexp.MustCompile(`(?m)^          ([A-Za-z0-9_-]+)\s*=`)
			for _, m := range topChkRe.FindAllStringSubmatch(chkSec, -1) {
				knownChecks[m[1]] = true
			}
			// Any optionalAttrs block inside checks.
			anyOptRe := regexp.MustCompile(`optionalAttrs\s*\([^)]*\)\s*\{`)
			for _, loc := range anyOptRe.FindAllStringIndex(chkSec, -1) {
				if block, ok := extractBraceBlock(chkSec, loc[1]-1); ok {
					for _, name := range extractTopLevelAttrNames(block) {
						knownChecks[name] = true
					}
				}
			}
		}
	}

	var errs []string
	hasRule := false
	for i := startIdx; i < endIdx; i++ {
		line := lines[i]
		trimmed := strings.TrimSpace(line)
		if !strings.HasPrefix(trimmed, "|") || strings.HasPrefix(trimmed, "| ---") || strings.HasPrefix(trimmed, "| Rule ") {
			continue
		}
		cols := strings.Split(trimmed, "|")
		if len(cols) < 3 || strings.TrimSpace(cols[1]) == "" || strings.TrimSpace(cols[2]) == "" {
			continue
		}
		hasRule = true
		enforceCol := cols[2]
		lineno := i + 1
		if hasHygieneSrc {
			for _, m := range backtickRuleIDRe.FindAllStringSubmatch(enforceCol, -1) {
				ruleID := m[1]
				if !knownRules[ruleID] {
					errs = append(errs, fmt.Sprintf(
						"%s:%d: [rule-table-consistency] Rule enforcement table cites unknown nix-hygiene rule `[%s]`; fix the rule ID or implement it in `pkgs/nix-hygiene`.",
						relPath, lineno, ruleID,
					))
				}
			}
		}
		if hasFlake {
			for _, m := range checksAttrRefInDocRe.FindAllStringSubmatch(enforceCol, -1) {
				chkName := m[1]
				if !knownChecks[chkName] {
					errs = append(errs, fmt.Sprintf(
						"%s:%d: [rule-table-consistency] Rule enforcement table cites unknown flake check `checks.<system>.%s`; fix the name or define it in `flake.nix`.",
						relPath, lineno, chkName,
					))
				}
			}
		}
	}
	if !hasRule {
		errs = append(errs, "AGENTS.md: [rule-table-consistency] Put at least one rule and its enforcement under `## Rule enforcement table` in `AGENTS.md`.")
	}
	return errs
}

var rawFlakeUpdateRe = regexp.MustCompile(`\bnix[ \t]+flake[ \t]+update\b`)

func checkInstructionConflicts(root string) []string {
	var docFiles []string
	if p := filepath.Join(root, "AGENTS.md"); func() bool { _, err := os.Stat(p); return err == nil }() {
		docFiles = append(docFiles, p)
	}
	for _, pat := range []string{
		filepath.Join(root, "docs", "agents", "*.md"),
		filepath.Join(root, ".agents", "skills", "*", "SKILL.md"),
		filepath.Join(root, "home", "cli", "portable-skills", "*", "SKILL.md"),
	} {
		if matches, err := filepath.Glob(pat); err == nil {
			slices.Sort(matches)
			docFiles = append(docFiles, matches...)
		}
	}

	var errs []string
	for _, p := range docFiles {
		data, err := os.ReadFile(p)
		if err != nil {
			continue
		}
		rel, _ := filepath.Rel(root, p)
		rel = filepath.ToSlash(rel)
		for i, line := range strings.Split(string(data), "\n") {
			if (rel == "AGENTS.md" || rel == ".agents/skills/nix-update/SKILL.md") && rawFlakeUpdateRe.MatchString(line) {
				errs = append(errs, fmt.Sprintf("%s:%d: [instruction-conflicts] Replace the raw update command with the `flake-bump` workflow in `.agents/skills/nix-update/SKILL.md`.", rel, i+1))
			}
			if instructionNegateRe.MatchString(line) {
				continue
			}
			for _, rule := range forbiddenDocPatterns {
				if m := rule.re.FindString(line); m != "" {
					errs = append(errs, fmt.Sprintf(
						"%s:%d: [instruction-conflicts] Instruction recommends forbidden pattern `%s`; use %s instead (or explicitly forbid it).",
						rel, i+1, m, rule.replacement,
					))
				}
			}
		}
	}
	return errs
}

func checkNoctaliaLuauNoStateJson(root string) []string {
	pluginsDir := filepath.Join(root, "home", "desktop", "noctalia-plugins")
	if _, err := os.Stat(pluginsDir); err != nil {
		return nil
	}
	var errs []string
	_ = filepath.WalkDir(pluginsDir, func(full string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		name := d.Name()
		if !strings.HasSuffix(name, ".luau") || strings.HasSuffix(name, ".test.luau") {
			return nil
		}
		data, err := os.ReadFile(full)
		if err != nil {
			return nil
		}
		rel, _ := filepath.Rel(root, full)
		rel = filepath.ToSlash(rel)
		for i, raw := range strings.Split(string(data), "\n") {
			trimmed := strings.TrimSpace(raw)
			if strings.HasPrefix(trimmed, "--") {
				continue
			}
			// Strip trailing Luau line comments outside strings minimally (split on -- when not quoted).
			code := raw
			if idx := strings.Index(code, "--"); idx >= 0 {
				if strings.Count(code[:idx], `"`)%2 == 0 {
					code = code[:idx]
				}
			}
			if strings.Contains(code, "state.json") {
				errs = append(errs, fmt.Sprintf(
					"%s:%d: [no-noctalia-luau-state-json-decode] Do not read or decode `state.json` inside Noctalia Luau plugins (exceeds Luau CPU budget on large recordings). Read per-recording `recording.json` and bounded `transcript*.txt` via `readFileAsync` instead.",
					rel, i+1,
				))
			}
		}
		return nil
	})
	return errs
}

var (
	goPackageCheckRe     = regexp.MustCompile(`(?m)^ {10}[\w-]+\s*=\s*(?:(?:[\w.]+|inputs\.nixpkgs-unstable\.legacyPackages\.\$\{system\})\.callPackage\s+\./pkgs/([\w-]+?)(?:-bin\.nix|\.nix)?\s*\{|self\.packages\.\$\{system\}\.([\w-]+)\s*;)`)
	nixDoCheckFalseRe    = regexp.MustCompile(`(?m)\bdoCheck\s*=\s*false\b`)
	nixSubPackagesRe     = regexp.MustCompile(`(?s)\bsubPackages\s*=\s*\[(.*?)\]`)
	nixCheckPhaseStartRe = regexp.MustCompile(`\bcheckPhase\s*=\s*''`)
	goTestAllRe          = regexp.MustCompile(`\bgo\s+test\b[^\n]*\./\.\.\.`)
	nixListStrRe         = regexp.MustCompile(`"([^"]+)"`)
)

func findGoPkgNixRecipe(pkgsDir, name string) (string, string) {
	for _, cand := range []string{
		filepath.Join(pkgsDir, name+".nix"),
		filepath.Join(pkgsDir, name+"-bin.nix"),
		filepath.Join(pkgsDir, name, "default.nix"),
	} {
		if b, err := os.ReadFile(cand); err == nil {
			return filepath.ToSlash(filepath.Join("pkgs", strings.TrimPrefix(strings.TrimPrefix(cand, pkgsDir), string(filepath.Separator)))), string(b)
		}
	}
	return "", ""
}

func nixRecipeCheckPhase(src string) string {
	loc := nixCheckPhaseStartRe.FindStringIndex(src)
	if loc == nil {
		return ""
	}
	rest := src[loc[1]:]
	end := strings.Index(rest, "'';")
	if end < 0 {
		return rest
	}
	return rest[:end]
}

func goPkgUncoveredTestDirs(recipeSrc string, testDirs []string) (doCheckFalse bool, uncovered []string) {
	lines := strings.Split(recipeSrc, "\n")
	var stripped strings.Builder
	for _, l := range lines {
		stripped.WriteString(stripNixLineComment(l))
		stripped.WriteByte('\n')
	}
	code := stripped.String()

	if nixDoCheckFalseRe.MatchString(code) {
		return true, testDirs
	}

	m := nixSubPackagesRe.FindStringSubmatch(code)
	if m == nil {
		return false, nil
	}

	var subPkgs []string
	for _, sm := range nixListStrRe.FindAllStringSubmatch(m[1], -1) {
		p := strings.TrimPrefix(strings.TrimSpace(sm[1]), "./")
		p = strings.TrimSuffix(p, "/")
		if p == "" {
			p = "."
		}
		subPkgs = append(subPkgs, p)
	}
	if slices.Contains(subPkgs, "./...") || slices.Contains(subPkgs, "...") {
		return false, nil
	}

	checkBody := nixRecipeCheckPhase(code)
	if goTestAllRe.MatchString(checkBody) {
		return false, nil
	}

	for _, td := range testDirs {
		covered := slices.Contains(subPkgs, td)
		if !covered && checkBody != "" {
			for _, line := range strings.Split(checkBody, "\n") {
				if !strings.Contains(line, "go test") {
					continue
				}
				if strings.Contains(line, "./"+td) || strings.Contains(line, td) {
					covered = true
					break
				}
				// Handle `./internal/...` style wildcard covering `internal/foo`.
				for _, tok := range strings.Fields(line) {
					if strings.HasSuffix(tok, "/...") {
						prefix := strings.TrimSuffix(strings.TrimPrefix(tok, "./"), "/...")
						if td == prefix || strings.HasPrefix(td, prefix+"/") {
							covered = true
							break
						}
					}
				}
				if covered {
					break
				}
			}
		}
		if !covered {
			uncovered = append(uncovered, td)
		}
	}
	return false, uncovered
}

func checkWiredGoPkgTests(root string) []string {
	flakeData, err := os.ReadFile(filepath.Join(root, "flake.nix"))
	if err != nil {
		return nil
	}
	checks, _ := sliceFlakeSection(string(flakeData), "checks")
	// Accept the repository's top-level check forms, not package exports,
	// comments, or references inside unrelated check bodies.
	wired := map[string]bool{}
	for _, m := range goPackageCheckRe.FindAllStringSubmatch(checks, -1) {
		wired[m[1]+m[2]] = true
	}

	pkgsDir := filepath.Join(root, "pkgs")
	entries, err := os.ReadDir(pkgsDir)
	if err != nil {
		return nil
	}
	var errs []string
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		name := e.Name()
		dir := filepath.Join(pkgsDir, name)
		if _, err := os.Stat(filepath.Join(dir, "go.mod")); err != nil {
			continue
		}
		testDirSet := map[string]bool{}
		_ = filepath.WalkDir(dir, func(p string, d fs.DirEntry, werr error) error {
			if werr != nil {
				return nil
			}
			if d.IsDir() {
				if p != dir && (d.Name() == "verification" || d.Name() == "vendor" || skipDirs[d.Name()]) {
					return filepath.SkipDir
				}
				return nil
			}
			if strings.HasSuffix(d.Name(), "_test.go") {
				relDir, _ := filepath.Rel(dir, filepath.Dir(p))
				relDir = filepath.ToSlash(relDir)
				testDirSet[relDir] = true
			}
			return nil
		})
		if len(testDirSet) == 0 {
			continue
		}
		if !wired[name] {
			errs = append(errs, fmt.Sprintf(
				"pkgs/%s: [wired-go-pkg-tests] Go module contains `*_test.go` but has no buildable test registration in `flake.nix`. In `checks.<system>` register its test-enabled `callPackage` or alias its `self.packages.${system}` derivation for the supported systems.",
				name,
			))
			continue
		}
		testDirs := make([]string, 0, len(testDirSet))
		for td := range testDirSet {
			testDirs = append(testDirs, td)
		}
		slices.Sort(testDirs)
		recipeRel, recipeSrc := findGoPkgNixRecipe(pkgsDir, name)
		if recipeSrc == "" {
			continue
		}
		doCheckFalse, uncovered := goPkgUncoveredTestDirs(recipeSrc, testDirs)
		if doCheckFalse {
			errs = append(errs, fmt.Sprintf(
				"%s: [wired-go-pkg-tests] Go package sets `doCheck = false` despite containing `*_test.go` (%s). Enable `doCheck = true` so `flake.nix` `checks` executes its tests.",
				recipeRel, strings.Join(testDirs, ", "),
			))
		} else if len(uncovered) > 0 {
			errs = append(errs, fmt.Sprintf(
				"%s: [wired-go-pkg-tests] `subPackages` omits Go test package(s) (%s) and `checkPhase` does not run `go test ./...` (or cover them). Add `checkPhase` running `go test -v ./...`.",
				recipeRel, strings.Join(uncovered, ", "),
			))
		}
	}
	return errs
}

func checkPlaceholderHashPinJSON(root string) []string {
	var errs []string
	_ = walkRepoFiles(root, func(rel, full string) error {
		if strings.HasPrefix(rel, "pkgs/nix-hygiene/") {
			return nil
		}
		base := filepath.Base(rel)
		if !strings.HasSuffix(base, ".json") {
			return nil
		}
		if !strings.Contains(base, "hash") && !strings.Contains(base, "source") {
			return nil
		}
		if strings.Contains(base, ".test.") || strings.Contains(base, "_test.") {
			return nil
		}
		data, err := os.ReadFile(full)
		if err != nil {
			return nil
		}
		for i, line := range strings.Split(string(data), "\n") {
			if m := placeholderHashRe.FindString(line); m != "" {
				errs = append(errs, fmt.Sprintf(
					"%s:%d: [no-placeholder-hash] Found placeholder Nix hash `%s` in pin file; prefetch and commit the real SRI hash instead.",
					rel, i+1, m,
				))
			}
		}
		return nil
	})
	return errs
}

var (
	linuxOptAttrsRe   = regexp.MustCompile(`nixpkgs\.lib\.optionalAttrs\s*\(([^)]*(?:hasSuffix\s+"-linux"|x86_64-linux|aarch64-linux|isLinux)[^)]*)\)\s*\{`)
	linuxOptListRe    = regexp.MustCompile(`nixpkgs\.lib\.optionals\s*\(([^)]*(?:hasSuffix\s+"-linux"|x86_64-linux|aarch64-linux|isLinux)[^)]*)\)\s*\[`)
	topLevelAttrRe    = regexp.MustCompile(`(?m)^([ \t]+)([A-Za-z0-9_-]+)\s*=`)
	selfPkgRefRe      = regexp.MustCompile(`self\.packages\.\$\{system\}\.([A-Za-z0-9_-]+)`)
	selfCheckRefRe    = regexp.MustCompile(`self\.checks\.\$\{system\}\.([A-Za-z0-9_-]+)`)
	topFlakeSectionRe = regexp.MustCompile(`(?m)^      (packages|checks)\s*=\s*forEachAppSystem\s*\(`)
)

func extractTopLevelAttrNames(block string) []string {
	// block starts with '{'. Find indentation of first attribute line after '{'.
	lines := strings.Split(block, "\n")
	attrIndent := ""
	var names []string
	depth := 0
	for _, raw := range lines {
		code := stripNixLineComment(raw)
		if depth == 1 {
			if m := topLevelAttrRe.FindStringSubmatch(code); m != nil {
				if attrIndent == "" {
					attrIndent = m[1]
				}
				if m[1] == attrIndent {
					names = append(names, m[2])
				}
			}
		}
		// Track brace depth outside strings.
		inStr := false
		esc := false
		for i := range len(code) {
			c := code[i]
			if inStr {
				if esc {
					esc = false
				} else if c == '\\' {
					esc = true
				} else if c == '"' {
					inStr = false
				}
				continue
			}
			switch c {
			case '"':
				inStr = true
			case '{':
				depth++
			case '}':
				depth--
			}
		}
	}
	return names
}

func extractSquareBracketBlock(text string, openIdx int) (string, bool) {
	depth := 0
	inStr := false
	esc := false
	for i := openIdx; i < len(text); i++ {
		c := text[i]
		if inStr {
			if esc {
				esc = false
			} else if c == '\\' {
				esc = true
			} else if c == '"' {
				inStr = false
			}
			continue
		}
		switch c {
		case '"':
			inStr = true
		case '[':
			depth++
		case ']':
			depth--
			if depth == 0 {
				return text[openIdx : i+1], true
			}
		}
	}
	return "", false
}

func sliceFlakeSection(src, section string) (string, int) {
	locs := topFlakeSectionRe.FindAllStringSubmatchIndex(src, -1)
	for _, loc := range locs {
		name := src[loc[2]:loc[3]]
		if name != section {
			continue
		}
		start := loc[0]
		// Find next section at column 6 (`      <ident> =`) or EOF.
		end := len(src)
		nextRe := regexp.MustCompile(`(?m)^      [a-zA-Z0-9_-]+\s*=`)
		if restLoc := nextRe.FindStringIndex(src[loc[1]:]); restLoc != nil {
			end = loc[1] + restLoc[0]
		}
		return src[start:end], start
	}
	return "", 0
}

func checkFlakeCrossSystemRefs(root string) []string {
	data, err := os.ReadFile(filepath.Join(root, "flake.nix"))
	if err != nil {
		return nil
	}
	src := string(data)

	pkgSec, _ := sliceFlakeSection(src, "packages")
	chkSec, chkStart := sliceFlakeSection(src, "checks")
	if pkgSec == "" || chkSec == "" {
		return nil
	}

	linuxPkgs := map[string]bool{}
	for _, loc := range linuxOptAttrsRe.FindAllStringIndex(pkgSec, -1) {
		openIdx := loc[1] - 1
		if block, ok := extractBraceBlock(pkgSec, openIdx); ok {
			for _, name := range extractTopLevelAttrNames(block) {
				linuxPkgs[name] = true
			}
		}
	}

	linuxChecks := map[string]bool{}
	type span struct{ start, end int }
	var linuxCheckSpans []span
	for _, loc := range linuxOptAttrsRe.FindAllStringIndex(chkSec, -1) {
		openIdx := loc[1] - 1
		if block, ok := extractBraceBlock(chkSec, openIdx); ok {
			linuxCheckSpans = append(linuxCheckSpans, span{loc[0], openIdx + len(block)})
			for _, name := range extractTopLevelAttrNames(block) {
				linuxChecks[name] = true
			}
		}
	}
	// Also exclude linux optionals [...] lists (e.g., fast.checks).
	var linuxListSpans []span
	for _, loc := range linuxOptListRe.FindAllStringIndex(chkSec, -1) {
		openIdx := loc[1] - 1
		if block, ok := extractSquareBracketBlock(chkSec, openIdx); ok {
			linuxListSpans = append(linuxListSpans, span{loc[0], openIdx + len(block)})
		}
	}

	inSpans := func(pos int, spans []span) bool {
		for _, sp := range spans {
			if pos >= sp.start && pos < sp.end {
				return true
			}
		}
		return false
	}

	// Build binding ranges inside the unconditional checks attrset (before first optionalAttrs).
	firstOpt := len(chkSec)
	if len(linuxCheckSpans) > 0 {
		firstOpt = linuxCheckSpans[0].start
	}
	uncondChk := chkSec[:firstOpt]
	bindingRe := regexp.MustCompile(`(?m)^          ([A-Za-z0-9_-]+)\s*=`)
	bindingLocs := bindingRe.FindAllStringSubmatchIndex(uncondChk, -1)

	var errs []string
	for i, bloc := range bindingLocs {
		bStart := bloc[0]
		bEnd := len(uncondChk)
		if i+1 < len(bindingLocs) {
			bEnd = bindingLocs[i+1][0]
		}
		checkName := uncondChk[bloc[2]:bloc[3]]
		body := uncondChk[bStart:bEnd]
		hasLinuxGuard := strings.Contains(body, `hasSuffix "-linux"`) ||
			strings.Contains(body, "isLinux") ||
			strings.Contains(body, `system == "x86_64-linux"`) ||
			strings.Contains(body, `system == "aarch64-linux"`)

		for _, m := range selfPkgRefRe.FindAllStringSubmatchIndex(body, -1) {
			pkgName := body[m[2]:m[3]]
			if !linuxPkgs[pkgName] {
				continue
			}
			absPos := bStart + m[0]
			if inSpans(absPos, linuxListSpans) {
				continue
			}
			after := body[m[1]:]
			if strings.HasPrefix(after, " or ") {
				continue
			}
			if hasLinuxGuard || strings.Contains(body, "? "+pkgName) {
				continue
			}
			line := strings.Count(src[:chkStart+absPos], "\n") + 1
			errs = append(errs, fmt.Sprintf(
				"flake.nix:%d: [flake-cross-system-refs] Unconditional check `%s` references Linux-only package `self.packages.${system}.%s` (breaks `aarch64-darwin` eval). Move `%s` into a Linux-only `optionalAttrs` block or guard with `? %s` / `or null`.",
				line, checkName, pkgName, checkName, pkgName,
			))
		}

		for _, m := range selfCheckRefRe.FindAllStringSubmatchIndex(body, -1) {
			refName := body[m[2]:m[3]]
			if !linuxChecks[refName] {
				continue
			}
			absPos := bStart + m[0]
			if inSpans(absPos, linuxListSpans) {
				continue
			}
			line := strings.Count(src[:chkStart+absPos], "\n") + 1
			errs = append(errs, fmt.Sprintf(
				"flake.nix:%d: [flake-cross-system-refs] Unconditional check `%s` references Linux-only check `self.checks.${system}.%s` (breaks `aarch64-darwin` eval). Guard it inside `nixpkgs.lib.optionals (nixpkgs.lib.hasSuffix \"-linux\" system)`.",
				line, checkName, refName,
			))
		}
	}
	return errs
}

var (
	nixQuotedStrRe     = regexp.MustCompile(`"([A-Z0-9_]+)"`)
	shellExportVarRe   = regexp.MustCompile(`(?m)^[ \t]*export[ \t]+([A-Z0-9_]+)=`)
	fulcrumTokenEnvRe  = regexp.MustCompile(`fulcrum_token_env\s*=\s*"([A-Z0-9_]+)"`)
	workIntakeListRe   = regexp.MustCompile(`(?s)\b(?:workIntakeEnvAllowlist\s*=\s*\[|env_allowlist\s*=\s*\[)(.*?)\]`)
	internalTokensRe   = regexp.MustCompile(`(?s)\bschedulerInternalTokens\s*=\s*\[(.*?)\]`)
	schedulerStartDecl = regexp.MustCompile(`\bschedulerStart(?:Text)?\s*=\s*(?:pkgs\.writeShellScript\s+"[^"]+"\s*)?''`)
)

func checkVaultV2WorkIntakeEnvAllowlist(root string) []string {
	rel := "home/services/vault-v2.nix"
	data, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(rel)))
	if err != nil {
		return nil
	}
	src := string(data)

	allowlist := map[string]bool{}
	if m := workIntakeListRe.FindStringSubmatch(src); m != nil {
		for _, sm := range nixQuotedStrRe.FindAllStringSubmatch(m[1], -1) {
			allowlist[sm[1]] = true
		}
	} else {
		return nil
	}

	internal := map[string]bool{}
	if m := internalTokensRe.FindStringSubmatch(src); m != nil {
		for _, sm := range nixQuotedStrRe.FindAllStringSubmatch(m[1], -1) {
			internal[sm[1]] = true
		}
	}
	for _, m := range fulcrumTokenEnvRe.FindAllStringSubmatch(src, -1) {
		internal[m[1]] = true
	}

	loc := schedulerStartDecl.FindStringIndex(src)
	if loc == nil {
		return nil
	}
	rest := src[loc[1]:]
	// End at the closing indented-string delimiter `  '';` (two spaces).
	endIdx := len(rest)
	if idx := strings.Index(rest, "\n  '';"); idx >= 0 {
		endIdx = idx
	}
	scriptBody := rest[:endIdx]

	var missing []string
	seen := map[string]bool{}
	for _, m := range shellExportVarRe.FindAllStringSubmatch(scriptBody, -1) {
		name := m[1]
		if seen[name] || internal[name] || allowlist[name] {
			continue
		}
		seen[name] = true
		missing = append(missing, name)
	}
	slices.Sort(missing)
	var errs []string
	for _, name := range missing {
		errs = append(errs, fmt.Sprintf(
			"%s: [vault-v2-work-intake-env-allowlist] `schedulerStart` exports `%s` which is missing from `workIntakeEnvAllowlist` (or `schedulerInternalTokens` / `fulcrum_token_env`).",
			rel, name,
		))
	}
	return errs
}

var (
	wiredTestAllowRe = regexp.MustCompile(`nix-hygiene:allow\[wired-test-files\]([^\n]*)`)
	kvAttrRe         = regexp.MustCompile(`(\w+)="([^"]*)"`)
)

func checkWiredTestAllowHeader(rel, full string) (allowed bool, errMsg string) {
	f, err := os.Open(full)
	if err != nil {
		return false, ""
	}
	defer f.Close()
	buf := make([]byte, 1024)
	n, _ := f.Read(buf)
	if n == 0 {
		return false, ""
	}
	m := wiredTestAllowRe.FindStringSubmatch(string(buf[:n]))
	if m == nil {
		return false, ""
	}
	attrs := map[string]string{}
	for _, kv := range kvAttrRe.FindAllStringSubmatch(m[1], -1) {
		attrs[kv[1]] = strings.TrimSpace(kv[2])
	}
	if attrs["reason"] == "" || attrs["approved"] == "" || attrs["expires"] == "" {
		return false, fmt.Sprintf(
			`%s: [wired-test-files] Exception directive must specify non-empty reason="...", expires="YYYY-MM-DD", and approved="...".`,
			rel,
		)
	}
	exp, err := time.Parse("2006-01-02", attrs["expires"])
	if err != nil {
		return false, fmt.Sprintf(
			`%s: [wired-test-files] Invalid expires date %q (expected YYYY-MM-DD).`,
			rel, attrs["expires"],
		)
	}
	if time.Now().UTC().Truncate(24 * time.Hour).After(exp) {
		return false, fmt.Sprintf(
			`%s: [wired-test-files] Exception expired on %s; wire the test into flake.nix checks or remove it.`,
			rel, attrs["expires"],
		)
	}
	return true, ""
}

func checkWiredTestFiles(root string) []string {
	flakeData, err := os.ReadFile(filepath.Join(root, "flake.nix"))
	if err != nil {
		return nil
	}
	flakeText := string(flakeData)

	// Collect all runner texts: flake.nix, check/module .nix files under home/, system/, pkgs/,
	// plus GitHub workflows and .githooks/pre-commit.
	var corpusBuilder strings.Builder
	corpusBuilder.WriteString(flakeText)
	corpusBuilder.WriteByte('\n')
	for _, dir := range []string{"home", "system", "pkgs"} {
		base := filepath.Join(root, dir)
		if _, err := os.Stat(base); err != nil {
			continue
		}
		_ = filepath.WalkDir(base, func(full string, d fs.DirEntry, err error) error {
			if err != nil || d.IsDir() {
				if err == nil && d.IsDir() && (skipDirs[d.Name()] || strings.HasPrefix(d.Name(), "result-")) {
					return filepath.SkipDir
				}
				return nil
			}
			if filepath.Ext(d.Name()) == ".nix" {
				if b, err := os.ReadFile(full); err == nil {
					corpusBuilder.Write(b)
					corpusBuilder.WriteByte('\n')
				}
			}
			return nil
		})
	}
	if wfMatches, err := filepath.Glob(filepath.Join(root, ".github", "workflows", "*.yml")); err == nil {
		for _, p := range wfMatches {
			if b, err := os.ReadFile(p); err == nil {
				corpusBuilder.Write(b)
				corpusBuilder.WriteByte('\n')
			}
		}
	}
	if b, err := os.ReadFile(filepath.Join(root, ".githooks", "pre-commit")); err == nil {
		corpusBuilder.Write(b)
		corpusBuilder.WriteByte('\n')
	}
	corpus := corpusBuilder.String()

	hasPiExtAutoDiscovery := strings.Contains(flakeText, "find \"${self.outPath}/home/cli/pi-extensions\" -name '*.test.ts'") ||
		strings.Contains(flakeText, "find ${self.outPath}/home/cli/pi-extensions -name '*.test.ts'")

	var errs []string
	_ = walkRepoFiles(root, func(rel, full string) error {
		if strings.HasPrefix(rel, "benchmarks/") ||
			strings.HasPrefix(rel, "home/cli/pi-rs/") ||
			strings.HasPrefix(rel, "pkgs/nix-hygiene/") {
			return nil
		}
		isTestPy := strings.HasSuffix(rel, ".test.py")
		isTestTs := strings.HasSuffix(rel, ".test.ts")
		isNonPkgGoTest := strings.HasSuffix(rel, "_test.go") && !strings.HasPrefix(rel, "pkgs/")
		if !isTestPy && !isTestTs && !isNonPkgGoTest {
			return nil
		}
		// Pi extension TS tests are wired when flake.nix contains the auto-discovery loop.
		if isTestTs && (rel == "home/cli/pi-extensions-lifecycle.test.ts" || strings.HasPrefix(rel, "home/cli/pi-extensions/")) {
			if hasPiExtAutoDiscovery {
				return nil
			}
		}
		base := filepath.Base(rel)
		if strings.Contains(corpus, rel) || strings.Contains(corpus, base) {
			return nil
		}
		if isNonPkgGoTest {
			dir := filepath.ToSlash(filepath.Dir(rel))
			if strings.Contains(corpus, "go test -C "+dir+" ") {
				return nil
			}
		}
		if allowed, errMsg := checkWiredTestAllowHeader(rel, full); allowed {
			return nil
		} else if errMsg != "" {
			errs = append(errs, errMsg)
			return nil
		}
		errs = append(errs, fmt.Sprintf(
			"%s: [wired-test-files] Test file is not referenced in `flake.nix`, a `.nix` check module, `.github/workflows/*.yml`, or `.githooks/pre-commit`. Wire it into a check or add a reasoned `nix-hygiene:allow[wired-test-files]` header.",
			rel,
		))
		return nil
	})
	return errs
}

func checkPiExtensionRegistry(root string) []string {
	var errs []string

	tsconfigPath := filepath.Join(root, "home", "cli", "tsconfig.json")
	if data, err := os.ReadFile(tsconfigPath); err == nil {
		var doc map[string]any
		if err := json.Unmarshal(data, &doc); err != nil {
			errs = append(errs, fmt.Sprintf("home/cli/tsconfig.json: [pi-extension-registry] Invalid JSON (%v).", err))
		} else {
			if _, hasFiles := doc["files"]; hasFiles {
				errs = append(errs, "home/cli/tsconfig.json: [pi-extension-registry] Replace hand-synced `files` array with `include`/`exclude` globs so new Pi TS files are type-checked automatically.")
			}
			inc, hasInc := doc["include"].([]any)
			if !hasInc || len(inc) == 0 {
				errs = append(errs, "home/cli/tsconfig.json: [pi-extension-registry] Missing non-empty `include` globs array.")
			}
		}
	}

	piNixPath := filepath.Join(root, "home", "cli", "pi.nix")
	piNixData, err := os.ReadFile(piNixPath)
	if err != nil {
		return errs
	}
	piNix := string(piNixData)
	tylerNix := ""
	if b, err := os.ReadFile(filepath.Join(root, "home", "cli", "tyler-browser.nix")); err == nil {
		tylerNix = string(b)
	}

	managedBlock := ""
	managedRe := regexp.MustCompile(`\bmanagedSources\s*=\s*\{`)
	if loc := managedRe.FindStringIndex(piNix); loc != nil {
		openIdx := loc[1] - 1
		if block, ok := extractBraceBlock(piNix, openIdx); ok {
			managedBlock = block
		}
	}

	extDir := filepath.Join(root, "home", "cli", "pi-extensions")
	entries, err := os.ReadDir(extDir)
	if err != nil {
		return errs
	}
	for _, e := range entries {
		name := e.Name()
		if !e.IsDir() {
			if !strings.HasSuffix(name, ".ts") || strings.HasSuffix(name, ".test.ts") {
				continue
			}
			needle := fmt.Sprintf(`"%s"`, name)
			if !strings.Contains(managedBlock, needle) {
				errs = append(errs, fmt.Sprintf(
					"home/cli/pi-extensions/%s: [pi-extension-registry] Single-file Pi extension is not registered in `managedSources` in `home/cli/pi.nix`.",
					name,
				))
			}
			continue
		}
		if name == "lib" {
			continue
		}
		if _, err := os.Stat(filepath.Join(extDir, name, "index.ts")); err != nil {
			continue
		}
		needle := "./pi-extensions/" + name
		if !strings.Contains(piNix, needle) && !strings.Contains(tylerNix, needle) {
			errs = append(errs, fmt.Sprintf(
				"home/cli/pi-extensions/%s: [pi-extension-registry] Directory Pi extension (contains `index.ts`) is not wired in `home/cli/pi.nix` (`managedDirExtensions` / `home.file`) or `home/cli/tyler-browser.nix`.",
				name,
			))
		}
	}
	return errs
}

func checkOmpExtensionRegistry(root string) []string {
	var errs []string

	ompNixData, err := os.ReadFile(filepath.Join(root, "home", "cli", "omp.nix"))
	if err != nil {
		return errs
	}
	ompNix := string(ompNixData)
	tylerNix := ""
	if b, err := os.ReadFile(filepath.Join(root, "home", "cli", "tyler-browser.nix")); err == nil {
		tylerNix = string(b)
	}
	flakeNix := ""
	if b, err := os.ReadFile(filepath.Join(root, "flake.nix")); err == nil {
		flakeNix = string(b)
	}

	extDir := filepath.Join(root, "home", "cli", "omp-extensions")
	entries, err := os.ReadDir(extDir)
	if err != nil {
		return errs
	}
	for _, e := range entries {
		name := e.Name()
		if !e.IsDir() {
			if !strings.HasSuffix(name, ".ts") || strings.HasSuffix(name, ".test.ts") {
				continue
			}
			needle := "./omp-extensions/" + name
			if !strings.Contains(ompNix, needle) && !strings.Contains(tylerNix, needle) {
				errs = append(errs, fmt.Sprintf(
					"home/cli/omp-extensions/%s: [omp-extension-registry] Single-file OMP extension is not wired in `home/cli/omp.nix` or `home/cli/tyler-browser.nix`.",
					name,
				))
			}
			continue
		}
		if name == "lib" {
			continue
		}
		if _, err := os.Stat(filepath.Join(extDir, name, "index.ts")); err != nil {
			continue
		}
		nixNeedle := "./omp-extensions/" + name
		if !strings.Contains(ompNix, nixNeedle) && !strings.Contains(tylerNix, nixNeedle) {
			errs = append(errs, fmt.Sprintf(
				"home/cli/omp-extensions/%s: [omp-extension-registry] Directory OMP extension (contains `index.ts`) is not wired in `home/cli/omp.nix` or `home/cli/tyler-browser.nix`.",
				name,
			))
		}
		flakeNeedle := "home/cli/omp-extensions/" + name
		if flakeNix != "" && !strings.Contains(flakeNix, flakeNeedle) {
			errs = append(errs, fmt.Sprintf(
				"home/cli/omp-extensions/%s: [omp-extension-registry] Directory OMP extension is not wired into `flake.nix` `checks`.",
				name,
			))
		}
	}
	return errs
}

var (
	piToolCallHookRe       = regexp.MustCompile(`(?m)\.\s*on\s*\(\s*["']tool_call["']\s*,\s*(async\b)?`)
	tsAsyncFuncDeclRe      = regexp.MustCompile(`\basync\s+function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(`)
	tsAsyncVarDeclRe       = regexp.MustCompile(`\b(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*async\b`)
	tsAllowAsyncToolCallRe = regexp.MustCompile(`//\s*nix-hygiene:\s*allow-async-tool-call:\s*\S`)
	tsManualPromiseWaitRe  = regexp.MustCompile(`\bnew\s+Promise\b|\bPromise\.withResolvers\b`)
	tsSyncPromiseChainRe   = regexp.MustCompile(`\.\s*then\s*\(|\bnew\s+Promise\b|\bPromise\s*\.\s*(?:all|race|any|allSettled|resolve|reject|withResolvers)\b`)
)

func stripTSComments(src string) string {
	var b strings.Builder
	b.Grow(len(src))
	inSingle, inDouble, inTemplate := false, false, false
	escaped := false
	for i := 0; i < len(src); i++ {
		c := src[i]
		if inSingle || inDouble || inTemplate {
			b.WriteByte(c)
			if escaped {
				escaped = false
				continue
			}
			if c == '\\' {
				escaped = true
				continue
			}
			if inSingle && c == '\'' {
				inSingle = false
			} else if inDouble && c == '"' {
				inDouble = false
			} else if inTemplate && c == '`' {
				inTemplate = false
			}
			continue
		}
		if c == '/' && i+1 < len(src) && src[i+1] == '/' {
			for i < len(src) && src[i] != '\n' {
				i++
			}
			if i < len(src) {
				b.WriteByte('\n')
			}
			continue
		}
		if c == '/' && i+1 < len(src) && src[i+1] == '*' {
			i += 2
			for i+1 < len(src) && !(src[i] == '*' && src[i+1] == '/') {
				if src[i] == '\n' {
					b.WriteByte('\n')
				}
				i++
			}
			i++
			continue
		}
		switch c {
		case '\'':
			inSingle = true
		case '"':
			inDouble = true
		case '`':
			inTemplate = true
		}
		b.WriteByte(c)
	}
	return b.String()
}

func extractTSDelimited(text string, openIdx int, openCh, closeCh byte) (string, bool) {
	if openIdx < 0 || openIdx >= len(text) || text[openIdx] != openCh {
		return "", false
	}
	depth := 0
	inSingle, inDouble, inTemplate := false, false, false
	escaped := false
	for i := openIdx; i < len(text); i++ {
		c := text[i]
		if inSingle || inDouble || inTemplate {
			if escaped {
				escaped = false
				continue
			}
			if c == '\\' {
				escaped = true
				continue
			}
			if inSingle && c == '\'' {
				inSingle = false
			} else if inDouble && c == '"' {
				inDouble = false
			} else if inTemplate && c == '`' {
				inTemplate = false
			}
			continue
		}
		if c == '/' && i+1 < len(text) && text[i+1] == '/' {
			for i < len(text) && text[i] != '\n' {
				i++
			}
			continue
		}
		if c == '/' && i+1 < len(text) && text[i+1] == '*' {
			i += 2
			for i+1 < len(text) && !(text[i] == '*' && text[i+1] == '/') {
				i++
			}
			i++
			continue
		}
		switch c {
		case '\'':
			inSingle = true
		case '"':
			inDouble = true
		case '`':
			inTemplate = true
		case openCh:
			depth++
		case closeCh:
			depth--
			if depth == 0 {
				return text[openIdx : i+1], true
			}
		}
	}
	return "", false
}

func hasAllowAsyncToolCallComment(lines []string, lineno int) bool {
	if lineno < 1 || lineno > len(lines) {
		return false
	}
	if tsAllowAsyncToolCallRe.MatchString(lines[lineno-1]) {
		return true
	}
	for i := lineno - 2; i >= 0; i-- {
		trimmed := strings.TrimSpace(lines[i])
		if trimmed == "" {
			continue
		}
		if strings.HasPrefix(trimmed, "//") {
			if tsAllowAsyncToolCallRe.MatchString(trimmed) {
				return true
			}
			continue
		}
		break
	}
	return false
}

func checkPiToolCallNoBlockingAsync(root string) []string {
	scanRoots := []string{
		filepath.Join(root, "home", "cli", "pi-extensions"),
		filepath.Join(root, "home", "cli", "pi-rs", "agent-hooks"),
	}
	var errs []string
	for _, dir := range scanRoots {
		if _, err := os.Stat(dir); err != nil {
			continue
		}
		_ = filepath.WalkDir(dir, func(full string, d fs.DirEntry, err error) error {
			if err != nil {
				return nil
			}
			if d.IsDir() {
				if d.Name() == "node_modules" || d.Name() == "dist" {
					return filepath.SkipDir
				}
				return nil
			}
			name := d.Name()
			if !strings.HasSuffix(name, ".ts") || strings.HasSuffix(name, ".test.ts") {
				return nil
			}
			data, err := os.ReadFile(full)
			if err != nil {
				return nil
			}
			raw := string(data)
			if !strings.Contains(raw, "tool_call") {
				return nil
			}
			rel, _ := filepath.Rel(root, full)
			rel = filepath.ToSlash(rel)
			lines := strings.Split(raw, "\n")

			// Collect local async helper names and whether their bodies create a manual Promise.
			asyncHelpers := map[string]bool{}
			asyncHelperUsesManualPromise := map[string]bool{}
			recordAsyncHelper := func(helperName string, afterDeclIdx int) {
				asyncHelpers[helperName] = true
				if braceRel := strings.IndexByte(raw[afterDeclIdx:], '{'); braceRel >= 0 {
					if block, ok := extractTSDelimited(raw, afterDeclIdx+braceRel, '{', '}'); ok {
						if tsManualPromiseWaitRe.MatchString(stripTSComments(block)) {
							asyncHelperUsesManualPromise[helperName] = true
						}
					}
				}
			}
			for _, m := range tsAsyncFuncDeclRe.FindAllStringSubmatchIndex(raw, -1) {
				recordAsyncHelper(raw[m[2]:m[3]], m[1])
			}
			for _, m := range tsAsyncVarDeclRe.FindAllStringSubmatchIndex(raw, -1) {
				recordAsyncHelper(raw[m[2]:m[3]], m[1])
			}

			for _, m := range piToolCallHookRe.FindAllStringSubmatchIndex(raw, -1) {
				matchStart := m[0]
				lineno := 1 + strings.Count(raw[:matchStart], "\n")
				// Skip matches inside comments.
				trimmedLine := strings.TrimSpace(lines[lineno-1])
				if strings.HasPrefix(trimmedLine, "//") || strings.HasPrefix(trimmedLine, "*") {
					continue
				}
				isAsync := m[2] >= 0 && m[3] > m[2]

				openParenIdx := strings.IndexByte(raw[matchStart:], '(')
				if openParenIdx < 0 {
					continue
				}
				callBlock, ok := extractTSDelimited(raw, matchStart+openParenIdx, '(', ')')
				if !ok {
					continue
				}
				// Isolate the callback expression inside `.on("tool_call", <callback>)`.
				commaIdx := strings.IndexByte(callBlock, ',')
				if commaIdx < 0 {
					continue
				}
				callbackSrc := callBlock[commaIdx+1 : len(callBlock)-1]
				codeBody := stripTSComments(callbackSrc)

				if isAsync {
					if !hasAllowAsyncToolCallComment(lines, lineno) {
						errs = append(errs, fmt.Sprintf(
							"%s:%d: [pi-tool-call-no-blocking-async] Async `tool_call` handler without explicit justification (`// nix-hygiene: allow-async-tool-call: <reason>`). Pi runs all `tool_call` hooks before executing any parallel tool, so awaiting locks or tool completion deadlocks permanently.",
							rel, lineno,
						))
					}
					if tsManualPromiseWaitRe.MatchString(codeBody) {
						errs = append(errs, fmt.Sprintf(
							"%s:%d: [pi-tool-call-no-blocking-async] Async `tool_call` handler constructs a manual Promise (`new Promise` / `Promise.withResolvers`), risking a parallel-batch deadlock. Block synchronously or use a bounded non-lock await.",
							rel, lineno,
						))
					}
					for helper := range asyncHelperUsesManualPromise {
						callRe := regexp.MustCompile(`\b` + regexp.QuoteMeta(helper) + `\s*\(`)
						if callRe.MatchString(codeBody) {
							errs = append(errs, fmt.Sprintf(
								"%s:%d: [pi-tool-call-no-blocking-async] `tool_call` handler calls async helper `%s` that constructs a manual Promise (`new Promise` / `Promise.withResolvers`), risking a parallel-batch deadlock.",
								rel, lineno, helper,
							))
						}
					}
					continue
				}

				// Non-async `tool_call` handler: forbid returning/chaining Promises or calling local async helpers.
				if tok := tsSyncPromiseChainRe.FindString(codeBody); tok != "" {
					errs = append(errs, fmt.Sprintf(
						"%s:%d: [pi-tool-call-no-blocking-async] Synchronous `tool_call` handler uses Promise chaining/construction (`%s`), which can deadlock parallel tool batches before any tool executes. Block synchronously instead.",
						rel, lineno, strings.TrimSpace(tok),
					))
				}
				for helper := range asyncHelpers {
					callRe := regexp.MustCompile(`\b` + regexp.QuoteMeta(helper) + `\s*\(`)
					if callRe.MatchString(codeBody) {
						errs = append(errs, fmt.Sprintf(
							"%s:%d: [pi-tool-call-no-blocking-async] Synchronous `tool_call` handler calls async helper `%s(...)`; Pi prepares all parallel `tool_call` hooks before executing any tool, so returning an async lock Promise deadlocks permanently.",
							rel, lineno, helper,
						))
					}
				}
			}
			return nil
		})
	}
	return errs
}

func checkNoHardcodedWorkstationDisplay(root string) []string {
	var errs []string
	_ = walkRepoFiles(root, func(rel, full string) error {
		if filepath.Ext(rel) != ".nix" {
			return nil
		}
		if rel != "flake.nix" &&
			!strings.HasPrefix(rel, "hardware/") &&
			!strings.HasPrefix(rel, "system/") &&
			!strings.HasPrefix(rel, "home/") {
			return nil
		}
		data, err := os.ReadFile(full)
		if err != nil {
			return nil
		}
		src := string(data)
		allowedLines := map[int]bool{}
		for _, loc := range displaysDefaultBlockRe.FindAllStringIndex(src, -1) {
			openIdx := strings.IndexByte(src[loc[0]:], '{')
			if openIdx < 0 {
				continue
			}
			block, ok := extractBraceBlock(src, loc[0]+openIdx)
			if !ok {
				continue
			}
			startLine := strings.Count(src[:loc[0]+openIdx], "\n") + 1
			lineCount := strings.Count(block, "\n") + 1
			for l := startLine; l < startLine+lineCount; l++ {
				allowedLines[l] = true
			}
		}
		for i, raw := range strings.Split(src, "\n") {
			lineno := i + 1
			if allowedLines[lineno] {
				continue
			}
			code := stripNixLineComment(raw)
			if rel == "home/desktop/display-options.nix" && displayOptionExampleRe.MatchString(code) {
				continue
			}
			if displaysFallbackElseRe.MatchString(code) {
				continue
			}
			if m := hardcodedWorkstationDisplayRe.FindString(code); m != "" {
				errs = append(errs, fmt.Sprintf(
					"%s:%d: [no-hardcoded-workstation-display] Hardcoded workstation display literal `%s`; read `displays.dp1`/`dp2`/`dp3` from `machines.toml` instead.",
					rel, lineno, m,
				))
			}
		}
		return nil
	})
	return errs
}

func main() {
	root := "."
	if len(os.Args) > 1 {
		root = os.Args[1]
	}
	absRoot, err := filepath.Abs(root)
	if err != nil {
		fmt.Fprintf(os.Stderr, "nix-hygiene: %v\n", err)
		os.Exit(1)
	}
	errs := runAllChecks(absRoot)
	if len(errs) > 0 {
		for _, e := range errs {
			fmt.Fprintln(os.Stderr, e)
		}
		os.Exit(1)
	}
}

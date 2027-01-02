package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func writeFixture(t *testing.T, root, rel, content string) {
	t.Helper()
	full := filepath.Join(root, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func seedCleanRepo(t *testing.T, root string) {
	t.Helper()
	writeFixture(t, root, ".gitignore", "/.scratch/\n.worktrees/\n")
	writeFixture(t, root, "flake.nix", "{ inputs, ... }: let unstable-pkgs = import inputs.nixpkgs-unstable {}; in {}\n")
	lock, _ := json.Marshal(map[string]any{
		"nodes": map[string]any{
			"root":    map[string]any{"inputs": map[string]any{"nixpkgs": "nixpkgs", "dep": "dep"}},
			"nixpkgs": map[string]any{},
			"dep":     map[string]any{"inputs": map[string]any{"nixpkgs": []string{"nixpkgs"}}},
		},
	})
	writeFixture(t, root, "flake.lock", string(lock))
	writeFixture(t, root, "home/example.nix", "# mentions <nixpkgs> only in comment\n{ pkgs, unstable-pkgs, ... }: {}\n")
	writeFixture(t, root, "secrets/host.yaml", "key: ENC[AES256_GCM,data:abc]\nsops:\n  version: 3.9.0\n")
	writeFixture(t, root, "home/cli/portable-skills/demo/SKILL.md", "---\nname: demo\ndescription: \"A skill: with colon\"\n---\n# Demo\n")
	writeFixture(t, root, "system/GLOSSARY.md", "# System\n")
	writeFixture(t, root, "GLOSSARY-MAP.md", "- [System](./system/GLOSSARY.md)\n")
	writeFixture(t, root, "scripts/legacy.py", "print('ok')\n")
	writeFixture(t, root, baselineRelPath, "scripts/legacy.py\n")
	writeFixture(t, root, "AGENTS.md", "# Repo\n\n## Rule enforcement table\n\n| Rule | Enforcement |\n| --- | --- |\n| Demo | `judgment` |\n")
}

func TestCleanRepoPasses(t *testing.T) {
	root := t.TempDir()
	seedCleanRepo(t, root)
	if errs := runAllChecks(root); len(errs) != 0 {
		t.Fatalf("expected clean repo to pass, got:\n%s", strings.Join(errs, "\n"))
	}
}

func TestCatchesNixViolations(t *testing.T) {
	root := t.TempDir()
	seedCleanRepo(t, root)
	writeFixture(t, root, "home/bad.nix", "with pkgs;\nlet u = import inputs.nixpkgs-unstable {}; e = builtins.getEnv \"X\"; in <nixpkgs>\n")
	writeFixture(t, root, "home/rebuild.nix", "let cmd = \"sudo nixos-rebuild switch --flake .#host\"; kw = \"hyprctl keyword monitor DP-1,disable\"; in cmd\n")
	writeFixture(t, root, "home/dispatch-bad.nix", "let cmd = \"hyprctl dispatch dpms off\"; in cmd\n")
	writeFixture(t, root, "home/dispatch-exit.sh", "exec hyprctl dispatch exit\n")
	writeFixture(t, root, "home/dispatch-ok.nix", "let a = \"hyprctl dispatch 'hl.dsp.dpms({ action = \\\"off\\\" })'\"; b = \"hyprctl dispatch \\\"hl.dsp.focus({ monitor = \\\\\\\"DP-3\\\\\\\" })\\\"\"; in a + b\n")
	writeFixture(t, root, "home/mpv.nix", "let args = \"mpv --vo=wlshm video.mp4\"; in args\n")
	writeFixture(t, root, "home/oomd.nix", "{ systemd = { user = { slices.app.sliceConfig = { ManagedOOMMemoryPressure = \"kill\"; }; }; }; }\n")
	writeFixture(t, root, "home/nvim.nix", "{ unstable-pkgs, ... }: { programs.neovim.package = unstable-pkgs.neovim-unwrapped; }\n")
	writeFixture(t, root, "home/helper.py", "subprocess.run([\"hyprctl\", \"keyword\", \"monitor\", \"DP-1,disable\"])\n")
	joined := strings.Join(runAllChecks(root), "\n")
	for _, code := range []string{
		"[no-top-level-with]",
		"[no-local-unstable-import]",
		"[no-impure-nix]",
		"[no-sudo-nixos-rebuild]",
		"[no-deprecated-hyprctl-keyword]",
		"[no-legacy-hyprctl-dispatch]",
		"[no-mpv-vo-wlshm]",
		"[no-user-managed-oom-pressure]",
		"[no-cross-channel-unwrapped]",
	} {
		if !strings.Contains(joined, code) {
			t.Errorf("expected %s in errors, got:\n%s", code, joined)
		}
	}
	if strings.Contains(joined, "home/dispatch-ok.nix") {
		t.Errorf("expected Lua hl.dsp dispatch calls to pass, got:\n%s", joined)
	}
	if !strings.Contains(joined, "home/dispatch-bad.nix") || !strings.Contains(joined, "home/dispatch-exit.sh") {
		t.Errorf("expected both legacy dispatch fixtures to be flagged, got:\n%s", joined)
	}
}

func TestCatchesHomePkgsClang(t *testing.T) {
	root := t.TempDir()
	seedCleanRepo(t, root)
	writeFixture(t, root, "home/clang-direct.nix", "{ pkgs, ... }: { home.packages = [ pkgs.clang ]; }\n")
	writeFixture(t, root, "home/clang-lowprio.nix", "{ lib, pkgs, ... }: { home.packages = [ (lib.lowPrio pkgs.clang) ]; }\n")
	writeFixture(t, root, "home/clang-with-pkgs.nix", "{ pkgs, ... }: { home.packages = with pkgs; [ clang ]; }\n")
	writeFixture(t, root, "home/clang-ok.nix", "# do not use pkgs.clang\n{ lib, pkgs, ... }: let clangOnly = pkgs.runCommand \"clang-only\" {} ''ln -s ${pkgs.clang}/bin/clang \"$out/bin/clang\"''; cc = lib.getExe pkgs.clang; in { home.packages = [ clangOnly ]; }\n")
	errs := runAllChecks(root)
	joined := strings.Join(errs, "\n")
	for _, rel := range []string{
		"home/clang-direct.nix",
		"home/clang-lowprio.nix",
		"home/clang-with-pkgs.nix",
	} {
		if !strings.Contains(joined, rel) || !strings.Contains(joined, "[no-home-pkgs-clang]") {
			t.Errorf("expected [no-home-pkgs-clang] for %s, got:\n%s", rel, joined)
		}
	}
	if strings.Contains(joined, "home/clang-ok.nix") {
		t.Errorf("expected home/clang-ok.nix to pass, got:\n%s", joined)
	}
}

func TestCatchesMissingFlakeFollows(t *testing.T) {
	root := t.TempDir()
	seedCleanRepo(t, root)
	lock, _ := json.Marshal(map[string]any{
		"nodes": map[string]any{
			"root":      map[string]any{"inputs": map[string]any{"nixpkgs": "nixpkgs", "dep": "dep"}},
			"nixpkgs":   map[string]any{},
			"nixpkgs_2": map[string]any{},
			"dep":       map[string]any{"inputs": map[string]any{"nixpkgs": "nixpkgs_2"}},
		},
	})
	writeFixture(t, root, "flake.lock", string(lock))
	joined := strings.Join(runAllChecks(root), "\n")
	if !strings.Contains(joined, "[flake-nixpkgs-follows]") || !strings.Contains(joined, "dep") {
		t.Fatalf("expected [flake-nixpkgs-follows] for dep, got:\n%s", joined)
	}
}

func TestCatchesSecretsAndPrivateKeys(t *testing.T) {
	root := t.TempDir()
	seedCleanRepo(t, root)
	writeFixture(t, root, "secrets/plain.yaml", "api_key: supersecret\n")
	writeFixture(t, root, "home/leak.txt", "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n")
	joined := strings.Join(runAllChecks(root), "\n")
	for _, code := range []string{"[sops-encrypted-secrets]", "[no-plaintext-private-key]"} {
		if !strings.Contains(joined, code) {
			t.Errorf("expected %s in errors, got:\n%s", code, joined)
		}
	}
}

func TestCatchesSkillsLinksAndScratchIgnore(t *testing.T) {
	root := t.TempDir()
	seedCleanRepo(t, root)
	writeFixture(t, root, ".gitignore", "result\n")
	writeFixture(t, root, "home/cli/portable-skills/broken/SKILL.md", "---\nname: broken\ndescription: unquoted: colon breaks yaml\n---\n")
	writeFixture(t, root, "GLOSSARY-MAP.md", "- [Missing](./missing/GLOSSARY.md)\n")
	joined := strings.Join(runAllChecks(root), "\n")
	for _, code := range []string{"[scratch-gitignored]", "[portable-skill-frontmatter]", "[domain-doc-links]"} {
		if !strings.Contains(joined, code) {
			t.Errorf("expected %s in errors, got:\n%s", code, joined)
		}
	}
}

func TestFrontmatterYamlEdgeCases(t *testing.T) {
	root := t.TempDir()
	seedCleanRepo(t, root)
	// Valid YAML block scalar must pass (matching PyYAML yaml.safe_load).
	writeFixture(t, root, "home/cli/portable-skills/block/SKILL.md", "---\nname: block\ndescription: >\n  Multi-line folded description\n  with: a colon inside.\n---\n# Block\n")
	if errs := runAllChecks(root); len(errs) != 0 {
		t.Fatalf("expected block-scalar frontmatter to pass, got:\n%s", strings.Join(errs, "\n"))
	}
	// Unterminated quoted string must fail.
	writeFixture(t, root, "home/cli/portable-skills/unterminated/SKILL.md", "---\nname: unterminated\ndescription: \"unterminated\n---\n")
	joined := strings.Join(runAllChecks(root), "\n")
	if !strings.Contains(joined, "home/cli/portable-skills/unterminated/SKILL.md: [portable-skill-frontmatter]") {
		t.Fatalf("expected unterminated quote to fail [portable-skill-frontmatter], got:\n%s", joined)
	}
}

func TestCatchesNewPythonShebangInlineAndStaleBaseline(t *testing.T) {
	root := t.TempDir()
	seedCleanRepo(t, root)
	writeFixture(t, root, baselineRelPath, "scripts/legacy.py\ninline:home/existing.nix:1\ninline:home/retired.nix:1\n")
	writeFixture(t, root, "home/existing.nix", "let a = ''\n  python3 - <<'PY'\n  print(1)\n  PY\n  ${lib.getExe python3} - <<'PY'\n  print(2)\n  PY\n''; in {}\n")
	writeFixture(t, root, "home/retired.nix", "{ }: {}\n")
	writeFixture(t, root, "scripts/new_tool.py", "print('forbidden')\n")
	writeFixture(t, root, "scripts/no_ext_py", "#!/usr/bin/env python3\nprint('forbidden')\n")
	writeFixture(t, root, "home/new_inline.nix", "let a = ''\n  python3 - <<'PY'\n  print(1)\n  PY\n''; in {}\n")
	if err := os.Remove(filepath.Join(root, "scripts/legacy.py")); err != nil {
		t.Fatal(err)
	}
	joined := strings.Join(runAllChecks(root), "\n")
	for _, want := range []string{
		"scripts/new_tool.py: [no-new-python-scripts]",
		"scripts/no_ext_py: [no-new-python-scripts]",
		"home/new_inline.nix: [no-new-python-scripts]",
		"home/existing.nix: [no-new-python-scripts] Found 2 inline Python heredoc(s) (baseline allows 1",
		"Remove retired Python file `scripts/legacy.py`",
		"Ratchet down `inline:home/retired.nix:1` to 0",
	} {
		if !strings.Contains(joined, want) {
			t.Errorf("expected %q in errors, got:\n%s", want, joined)
		}
	}
}

func TestCatchesUnstableXdphCustomPickerBinary(t *testing.T) {
	root := t.TempDir()
	seedCleanRepo(t, root)
	writeFixture(t, root, "home/desktop/good.nix", "{ config, ... }: { xdg.configFile.\"hypr/xdph.conf\".text = ''\n  screencopy {\n    custom_picker_binary = /etc/profiles/per-user/${config.home.username}/bin/tyler-share-picker\n  }\n''; }\n")
	if errs := runAllChecks(root); len(errs) != 0 {
		t.Fatalf("expected stable profile picker path to pass, got:\n%s", strings.Join(errs, "\n"))
	}

	writeFixture(t, root, "home/desktop/bad_store.nix", "{ tylerPkg, ... }: { xdg.configFile.\"hypr/xdph.conf\".text = ''\n  screencopy {\n    custom_picker_binary = ${tylerPkg}/bin/tyler-share-picker\n  }\n''; }\n")
	writeFixture(t, root, "home/desktop/bad_literal.nix", "{ ... }: { xdg.configFile.\"hypr/xdph.conf\".text = ''\n  custom_picker_binary = /nix/store/abc123-tyler/bin/tyler-share-picker\n''; }\n")
	writeFixture(t, root, "home/desktop/bad_relative.nix", "{ ... }: { xdg.configFile.\"hypr/xdph.conf\".text = ''\n  custom_picker_binary = tyler-share-picker\n''; }\n")
	joined := strings.Join(runAllChecks(root), "\n")
	for _, want := range []string{
		"home/desktop/bad_store.nix:3: [xdph-stable-picker-path]",
		"home/desktop/bad_literal.nix:2: [xdph-stable-picker-path]",
		"home/desktop/bad_relative.nix:2: [xdph-stable-picker-path]",
	} {
		if !strings.Contains(joined, want) {
			t.Errorf("expected %q in errors, got:\n%s", want, joined)
		}
	}
}

func TestHerdrDesktopChecks(t *testing.T) {
	root := t.TempDir()
	seedCleanRepo(t, root)
	writeFixture(t, root, "home/desktop/herdr/mods/auto-namer/main.js", `
export default class AutoNamer {
  init(_p, cx) {
    cx.spawn(async () => {
      const cmd = await nextCommand();
      if (cmd === "retitle") {}
      else if (cmd === "toggle") {}
    });
  }
}
`)
	writeFixture(t, root, "home/desktop/herdr/keys.json", `{
  "global": {
    "ctrl-f2": "auto-namer.retitle",
    "alt-1": "space.select:1",
    "ctrl-shift-r": {"command": "layout.resize", "args": {"id": "sidebar", "px": 240}}
  },
  "terminal": {
    "ctrl-backspace": "send:\u0017",
    "ctrl-1": "terminal"
  }
}`)
	writeFixture(t, root, "home/desktop/herdr/layouts/main-flat.json", `{"id":"root"}`)
	if errs := runAllChecks(root); len(errs) != 0 {
		t.Fatalf("expected valid herdr desktop config to pass, got:\n%s", strings.Join(errs, "\n"))
	}

	writeFixture(t, root, "home/desktop/herdr/mods/broken-mod/mod.json", `{}`)
	writeFixture(t, root, "home/desktop/herdr/keys.json", `{
  "bogus": {
    "ctrl-f2": "auto-namer:retitle",
    "ctrl-a": "tab.renmae",
    "ctrl-b": "auto-namer.retitel",
    "ctrl-c": {"command": "pane.splti"},
    "ctrl-d": {"command": "auto-namer.bogus", "args": "not-an-object"},
    "ctrl-x": ""
  }
}`)
	writeFixture(t, root, "home/desktop/herdr/layouts/bad.json", `{not json`)
	joined := strings.Join(runAllChecks(root), "\n")
	for _, want := range []string{
		"[herdr-mod-entrypoint]",
		"[herdr-keys-section]",
		"[herdr-keys-mod-separator]",
		"[herdr-keys-action]",
		`[herdr-keys-unknown-command] Binding bogus["ctrl-a"]`,
		`[herdr-keys-mod-command] Binding bogus["ctrl-b"]`,
		`[herdr-keys-unknown-command] Binding bogus["ctrl-c"]`,
		`[herdr-keys-mod-command] Binding bogus["ctrl-d"]`,
		"`args` must be a JSON object",
		"[herdr-layout-json]",
	} {
		if !strings.Contains(joined, want) {
			t.Errorf("expected %q in errors, got:\n%s", want, joined)
		}
	}
}

func TestWriteShellScriptBinRatchet(t *testing.T) {
	root := t.TempDir()
	seedCleanRepo(t, root)
	writeFixture(t, root, "home/legacy.nix", "# comment mentioning writeShellScriptBin\n{ pkgs, ... }: pkgs.writeShellScriptBin \"demo\" \"echo hi\"\n")
	writeFixture(t, root, shellScriptBaselineRelPath, "home/legacy.nix:1\n")
	if errs := runAllChecks(root); len(errs) != 0 {
		t.Fatalf("expected baselined writeShellScriptBin to pass, got:\n%s", strings.Join(errs, "\n"))
	}

	// Adding a new writeShellScriptBin outside the baseline must fail.
	writeFixture(t, root, "home/new-wrapper.nix", "{ pkgs, ... }: pkgs.writeShellScriptBin \"new\" \"echo hi\"\n")
	joined := strings.Join(runAllChecks(root), "\n")
	if !strings.Contains(joined, "home/new-wrapper.nix: [no-new-write-shell-script-bin]") {
		t.Fatalf("expected [no-new-write-shell-script-bin], got:\n%s", joined)
	}

	// Migrating home/legacy.nix without ratcheting down must flag stale baseline.
	writeFixture(t, root, "home/legacy.nix", "{ pkgs, ... }: pkgs.writeShellApplication { name = \"demo\"; text = \"echo hi\"; }\n")
	joined = strings.Join(runAllChecks(root), "\n")
	if !strings.Contains(joined, "[stale-shell-script-baseline]") {
		t.Fatalf("expected [stale-shell-script-baseline], got:\n%s", joined)
	}
}

func TestWriteShellScriptBinShellcheckGate(t *testing.T) {
	root := t.TempDir()
	seedCleanRepo(t, root)
	writeFixture(t, root, shellScriptBaselineRelPath, "home/legacy.nix:1\n")
	writeFixture(t, root, "home/legacy.nix", "{ pkgs, ... }:\npkgs.writeShellScriptBin \"demo\" ''\n  msg=\"hello world\"\n  echo \"$msg\"\n''\n")
	if errs := runAllChecks(root); len(errs) != 0 {
		t.Fatalf("expected clean baselined wrapper to pass shellcheck, got:\n%s", strings.Join(errs, "\n"))
	}

	// Editing the existing baselined wrapper to introduce an unquoted expansion
	// keeps the writeShellScriptBin call count at 1, so only the ShellCheck gate catches it.
	writeFixture(t, root, "home/legacy.nix", "{ pkgs, ... }:\npkgs.writeShellScriptBin \"demo\" ''\n  msg=\"hello world\"\n  echo $msg\n''\n")
	joined := strings.Join(runAllChecks(root), "\n")
	if !strings.Contains(joined, "[shellcheck]") || !strings.Contains(joined, "SC2086") {
		t.Fatalf("expected [shellcheck] SC2086 for unquoted expansion in baselined wrapper, got:\n%s", joined)
	}

	// Parenthesized conditional wrapper branches must also be checked.
	writeFixture(t, root, "home/legacy.nix", "{ pkgs, cond ? false, ... }:\npkgs.writeShellScriptBin \"demo\" (\n  if cond then ''\n    echo \"ok\"\n  '' else ''\n    x=\"a b\"\n    echo $x\n  ''\n)\n")
	joined = strings.Join(runAllChecks(root), "\n")
	if !strings.Contains(joined, "[shellcheck]") || !strings.Contains(joined, "(demo#2)") || !strings.Contains(joined, "SC2086") {
		t.Fatalf("expected [shellcheck] on conditional else branch demo#2, got:\n%s", joined)
	}

	// Stale shellcheck baseline entries must be flagged for ratcheting down.
	writeFixture(t, root, "home/legacy.nix", "{ pkgs, ... }:\npkgs.writeShellScriptBin \"demo\" ''\n  echo \"ok\"\n''\n")
	writeFixture(t, root, shellcheckBaselineRelPath, "home/legacy.nix|demo|SC2086:1\n")
	joined = strings.Join(runAllChecks(root), "\n")
	if !strings.Contains(joined, "[stale-shellcheck-baseline]") {
		t.Fatalf("expected [stale-shellcheck-baseline], got:\n%s", joined)
	}
}

func TestCatchesInlineTylerUserscript(t *testing.T) {
	root := t.TempDir()
	seedCleanRepo(t, root)

	// Sourcing the userscript from the tyler flake package passes cleanly.
	writeFixture(t, root, "home/desktop/tyler.nix", `{ inputs, pkgs, ... }: {
  xdg.configFile."tyler/userscripts/google-chat-preview-click.user.js".source =
    "${inputs.tyler.packages.${pkgs.stdenv.hostPlatform.system}.userscripts}/share/tyler/userscripts/google-chat-preview-click.user.js";
}
`)
	if errs := runAllChecks(root); len(errs) != 0 {
		t.Fatalf("expected external userscript source in home/desktop/tyler.nix to pass, got:\n%s", strings.Join(errs, "\n"))
	}

	// Inlining a // ==UserScript== block in home/desktop/tyler.nix fails [no-inline-tyler-userscript].
	writeFixture(t, root, "home/desktop/tyler.nix", `{ ... }: {
  xdg.configFile."tyler/userscripts/google-chat-preview-click.user.js".text = ''
    // ==UserScript==
    // @name Demo
    // ==/UserScript==
  '';
}
`)
	joined := strings.Join(runAllChecks(root), "\n")
	if !strings.Contains(joined, "home/desktop/tyler.nix:3: [no-inline-tyler-userscript]") {
		t.Fatalf("expected [no-inline-tyler-userscript] in errors, got:\n%s", joined)
	}
}

func TestCatchesDirectPiSingleTsExtension(t *testing.T) {
	root := t.TempDir()
	seedCleanRepo(t, root)

	// Directory extensions and tsconfig.json remain allowed via home.file.
	writeFixture(t, root, "home/cli/pi.nix", `{ ... }: {
  home.file.".pi/agent/extensions/tsconfig.json".source = "ok";
  home.file.".pi/agent/extensions/usage-footer".source = ./pi-extensions/usage-footer;
}
`)
	if errs := runAllChecks(root); len(errs) != 0 {
		t.Fatalf("expected directory extensions and tsconfig.json to pass, got:\n%s", strings.Join(errs, "\n"))
	}

	// Deploying a single .ts extension directly bypasses managedSources and must fail.
	writeFixture(t, root, "home/cli/pi.nix", `{ ... }: {
  home.file.".pi/agent/extensions/bypass.ts".source = ./pi-extensions/bypass.ts;
}
`)
	joined := strings.Join(runAllChecks(root), "\n")
	if !strings.Contains(joined, "home/cli/pi.nix:2: [pi-extension-managed-sources]") {
		t.Fatalf("expected [pi-extension-managed-sources] in errors, got:\n%s", joined)
	}
}

func TestCatchesGoModuleNestedSubPackages(t *testing.T) {
	root := t.TempDir()
	seedCleanRepo(t, root)

	writeFixture(t, root, "pkgs/demo/go.mod", "module example.com/demo\n\ngo 1.25\n")
	writeFixture(t, root, "pkgs/demo/main.go", "package main\nfunc main() {}\n")
	writeFixture(t, root, "pkgs/demo/verification/go.mod", "module example.com/demo/verification\n\ngo 1.25\n")

	// Explicit subPackages passes.
	writeFixture(t, root, "pkgs/demo.nix", `{ buildGoModule }:
buildGoModule {
  pname = "demo";
  src = builtins.path {
    name = "demo-src";
    path = ./demo;
  };
  subPackages = [ "." ];
  vendorHash = null;
}
`)
	if errs := runAllChecks(root); len(errs) != 0 {
		t.Fatalf("expected buildGoModule with explicit subPackages to pass, got:\n%s", strings.Join(errs, "\n"))
	}

	// Missing subPackages with a nested go.mod fails [go-module-nested-subpackages].
	writeFixture(t, root, "pkgs/demo.nix", `{ buildGoModule }:
buildGoModule {
  pname = "demo";
  src = builtins.path {
    name = "demo-src";
    path = ./demo;
  };
  vendorHash = null;
}
`)
	joined := strings.Join(runAllChecks(root), "\n")
	if !strings.Contains(joined, "pkgs/demo.nix:2: [go-module-nested-subpackages]") ||
		!strings.Contains(joined, "verification/go.mod") {
		t.Fatalf("expected [go-module-nested-subpackages] mentioning verification/go.mod, got:\n%s", joined)
	}

	// Single go.mod (no nested module) without subPackages stays allowed.
	writeFixture(t, root, "pkgs/simple/go.mod", "module example.com/simple\n\ngo 1.25\n")
	writeFixture(t, root, "pkgs/simple.nix", `{ buildGoModule }:
buildGoModule {
  pname = "simple";
  src = ./simple;
  vendorHash = null;
}
`)
	if errs := checkGoModuleNestedSubPackages(root); len(errs) != 1 || !strings.Contains(errs[0], "pkgs/demo.nix") {
		t.Fatalf("expected only pkgs/demo.nix to fail, got:\n%s", strings.Join(errs, "\n"))
	}
}

func TestCatchesHerdrLayoutBackgroundAndCornerIssues(t *testing.T) {
	root := t.TempDir()
	seedCleanRepo(t, root)

	writeFixture(t, root, "assets/wallpapers/real.jpg", "jpg")
	writeFixture(t, root, "home/desktop/herdr-layouts.nix", `{}: { backgrounds = [ "real.jpg" ]; }`)
	writeFixture(t, root, "home/desktop/herdr/layouts/good.json", `{"id":"root","background":{"image":"backgrounds/real.jpg","fit":"cover"}}`)
	if errs := checkHerdrDesktop(root); len(errs) != 0 {
		t.Fatalf("expected valid layout to pass, got:\n%s", strings.Join(errs, "\n"))
	}

	writeFixture(t, root, "home/desktop/herdr/layouts/missing-bg.json", `{"id":"root","background":{"image":"backgrounds/missing.jpg","fit":"cover"}}`)
	joined := strings.Join(checkHerdrDesktop(root), "\n")
	if !strings.Contains(joined, "[herdr-layout-background]") || !strings.Contains(joined, "missing.jpg") {
		t.Fatalf("expected [herdr-layout-background] for missing.jpg, got:\n%s", joined)
	}

	writeFixture(t, root, "home/desktop/herdr/layouts/bad-corners.json", `{"id":"panel","corners":{"radii":[11,11,11,11],"outside":"canvas"},"radius":12,"shadow":"md"}`)
	joined = strings.Join(checkHerdrDesktop(root), "\n")
	if !strings.Contains(joined, "[herdr-layout-corners]") {
		t.Fatalf("expected [herdr-layout-corners], got:\n%s", joined)
	}
}

func TestCatchesPiExtensionRegistryDrift(t *testing.T) {
	root := t.TempDir()
	seedCleanRepo(t, root)

	writeFixture(t, root, "home/cli/tsconfig.json", `{"compilerOptions":{},"include":["pi-extensions/**/*.ts"],"exclude":[]}`)
	writeFixture(t, root, "home/cli/pi.nix", `{ ... }:
let
  managedSources = {
    "good.ts" = ./pi-extensions/good.ts;
  };
  managedDirExtensions = {
    "good-dir" = { src = ./pi-extensions/good-dir; };
  };
in { inherit managedSources managedDirExtensions; }
`)
	writeFixture(t, root, "home/cli/pi-extensions/good.ts", "export {}\n")
	writeFixture(t, root, "home/cli/pi-extensions/good.test.ts", "export {}\n")
	writeFixture(t, root, "home/cli/pi-extensions/good-dir/index.ts", "export {}\n")
	writeFixture(t, root, "home/cli/pi-extensions/lib/helper.ts", "export {}\n")
	if errs := checkPiExtensionRegistry(root); len(errs) != 0 {
		t.Fatalf("expected clean pi extension registry to pass, got:\n%s", strings.Join(errs, "\n"))
	}

	// Past mistake: hand-maintained `files` array in tsconfig.json, plus unregistered single and dir extensions.
	writeFixture(t, root, "home/cli/tsconfig.json", `{"compilerOptions":{},"files":["pi-extensions/good.ts"]}`)
	writeFixture(t, root, "home/cli/pi-extensions/orphan.ts", "export {}\n")
	writeFixture(t, root, "home/cli/pi-extensions/orphan-dir/index.ts", "export {}\n")
	joined := strings.Join(checkPiExtensionRegistry(root), "\n")
	for _, want := range []string{
		"home/cli/tsconfig.json: [pi-extension-registry]",
		"home/cli/pi-extensions/orphan.ts: [pi-extension-registry]",
		"home/cli/pi-extensions/orphan-dir: [pi-extension-registry]",
	} {
		if !strings.Contains(joined, want) {
			t.Fatalf("expected %q in errors, got:\n%s", want, joined)
		}
	}
}

func TestCatchesOmpExtensionRegistryDrift(t *testing.T) {
	root := t.TempDir()
	seedCleanRepo(t, root)

	writeFixture(t, root, "home/cli/omp.nix", `{ ... }: {
  home.file.".omp/agent/extensions/good-dir".source = ./omp-extensions/good-dir;
}`)
	writeFixture(t, root, "home/cli/tyler-browser.nix", `{ ... }: {
  ext = ./omp-extensions/vault-dir;
}`)
	writeFixture(t, root, "flake.nix", `{
  checks.omp-good = "home/cli/omp-extensions/good-dir/good.test.ts";
  checks.omp-vault = "home/cli/omp-extensions/vault-dir/vault.test.ts";
}`)
	writeFixture(t, root, "home/cli/omp-extensions/good-dir/index.ts", "export {}\n")
	writeFixture(t, root, "home/cli/omp-extensions/vault-dir/index.ts", "export {}\n")
	writeFixture(t, root, "home/cli/omp-extensions/lib/helper.ts", "export {}\n")
	if errs := checkOmpExtensionRegistry(root); len(errs) != 0 {
		t.Fatalf("expected clean omp extension registry to pass, got:\n%s", strings.Join(errs, "\n"))
	}

	writeFixture(t, root, "home/cli/omp-extensions/orphan.ts", "export {}\n")
	writeFixture(t, root, "home/cli/omp-extensions/orphan-dir/index.ts", "export {}\n")
	joined := strings.Join(checkOmpExtensionRegistry(root), "\n")
	for _, want := range []string{
		"home/cli/omp-extensions/orphan.ts: [omp-extension-registry]",
		"home/cli/omp-extensions/orphan-dir: [omp-extension-registry] Directory OMP extension (contains `index.ts`) is not wired",
		"home/cli/omp-extensions/orphan-dir: [omp-extension-registry] Directory OMP extension is not wired into `flake.nix`",
	} {
		if !strings.Contains(joined, want) {
			t.Fatalf("expected %q in errors, got:\n%s", want, joined)
		}
	}
}

func TestCatchesUnwiredTestFiles(t *testing.T) {
	root := t.TempDir()
	seedCleanRepo(t, root)

	// Without auto-discovery, orphaned .test.py and .test.ts and non-pkgs _test.go fail.
	writeFixture(t, root, "flake.nix", `{ outputs = _: {}; }`)
	writeFixture(t, root, "home/desktop/wired.test.py", "pass\n")
	writeFixture(t, root, "home/desktop/check.nix", `# references wired.test.py`)
	writeFixture(t, root, "home/desktop/orphan.test.py", "pass\n")
	writeFixture(t, root, "home/cli/pi-extensions/orphan.test.ts", "export {}\n")
	writeFixture(t, root, "home/desktop/orphan_test.go", "package main\n")
	writeFixture(t, root, "home/desktop/allowed.test.py", "# nix-hygiene:allow[wired-test-files] reason=\"manual hw test\" expires=\"2099-01-01\" approved=\"aragao\"\n")
	writeFixture(t, root, "home/desktop/expired.test.py", "# nix-hygiene:allow[wired-test-files] reason=\"old\" expires=\"2020-01-01\" approved=\"aragao\"\n")
	writeFixture(t, root, "benchmarks/ignored.test.py", "pass\n")

	joined := strings.Join(checkWiredTestFiles(root), "\n")
	for _, want := range []string{
		"home/desktop/orphan.test.py: [wired-test-files]",
		"home/cli/pi-extensions/orphan.test.ts: [wired-test-files]",
		"home/desktop/orphan_test.go: [wired-test-files]",
		"home/desktop/expired.test.py: [wired-test-files] Exception expired",
	} {
		if !strings.Contains(joined, want) {
			t.Fatalf("expected %q in errors, got:\n%s", want, joined)
		}
	}
	for _, unwant := range []string{"wired.test.py", "allowed.test.py", "benchmarks/ignored.test.py"} {
		if strings.Contains(joined, unwant) {
			t.Fatalf("unexpected error for %q in:\n%s", unwant, joined)
		}
	}

	// With pi-extensions auto-discovery loop in flake.nix, orphan.test.ts is covered.
	writeFixture(t, root, "flake.nix", `find "${self.outPath}/home/cli/pi-extensions" -name '*.test.ts'`)
	joined = strings.Join(checkWiredTestFiles(root), "\n")
	if strings.Contains(joined, "orphan.test.ts") {
		t.Fatalf("expected pi-extensions auto-discovery to cover orphan.test.ts, got:\n%s", joined)
	}
}

func TestCatchesVaultV2MissingEnvAllowlist(t *testing.T) {
	root := t.TempDir()
	seedCleanRepo(t, root)

	writeFixture(t, root, "home/services/vault-v2.nix", `
let
  workIntakeEnvAllowlist = [
    "PATH"
    "FULCRUM_V2_STATE_DIR"
  ];
  schedulerInternalTokens = [
    "FULCRUM_SCHEDULER_TOKEN"
  ];
  schedulerStartText = ''
    export FULCRUM_V2_STATE_DIR="$app_state"
    export FULCRUM_SCHEDULER_TOKEN="tok"
    export FULCRUM_BROWSER_TASK_SOCKET="/run/broker.sock"
  '';
  schedulerStart = pkgs.writeShellScript "ai-task-scheduler-start" schedulerStartText;
in {}
`)
	joined := strings.Join(checkVaultV2WorkIntakeEnvAllowlist(root), "\n")
	if !strings.Contains(joined, "[vault-v2-work-intake-env-allowlist]") ||
		!strings.Contains(joined, "FULCRUM_BROWSER_TASK_SOCKET") {
		t.Fatalf("expected FULCRUM_BROWSER_TASK_SOCKET violation, got:\n%s", joined)
	}
	if strings.Contains(joined, "FULCRUM_SCHEDULER_TOKEN") || strings.Contains(joined, "FULCRUM_V2_STATE_DIR") {
		t.Fatalf("unexpected violation in:\n%s", joined)
	}
}

func TestCatchesFlakeCrossSystemRefs(t *testing.T) {
	root := t.TempDir()
	seedCleanRepo(t, root)

	writeFixture(t, root, "flake.nix", `{
  outputs = _: {
      packages = forEachAppSystem (system: {
        common = 1;
      }
      // nixpkgs.lib.optionalAttrs (nixpkgs.lib.hasSuffix "-linux" system) {
        noctalia = 2;
        fulcrum-work-intake = 3;
      });
      checks = forEachAppSystem (system: {
          bad-pkg = self.packages.${system}.noctalia;
          good-guarded = if self.packages.${system} ? fulcrum-work-intake then self.packages.${system}.fulcrum-work-intake else null;
          good-or = self.packages.${system}.fulcrum-work-intake or null;
          fast = pkgs.runCommand "fast" {
            checks = [
              self.checks.${system}.linux-only
            ]
            ++ nixpkgs.lib.optionals (nixpkgs.lib.hasSuffix "-linux" system) [
              self.checks.${system}.linux-only
            ];
          } "";
      }
      // nixpkgs.lib.optionalAttrs (nixpkgs.lib.hasSuffix "-linux" system) {
          linux-only = 1;
      });
      other = 1;
  };
}
`)
	joined := strings.Join(checkFlakeCrossSystemRefs(root), "\n")
	for _, want := range []string{
		"[flake-cross-system-refs] Unconditional check `bad-pkg` references Linux-only package `self.packages.${system}.noctalia`",
		"[flake-cross-system-refs] Unconditional check `fast` references Linux-only check `self.checks.${system}.linux-only`",
	} {
		if !strings.Contains(joined, want) {
			t.Fatalf("expected %q in errors, got:\n%s", want, joined)
		}
	}
	for _, unwant := range []string{"good-guarded", "good-or"} {
		if strings.Contains(joined, unwant) {
			t.Fatalf("unexpected violation for %q in:\n%s", unwant, joined)
		}
	}
}

func TestCatchesPlaceholderHashesAndPkgsSystem(t *testing.T) {
	root := t.TempDir()
	seedCleanRepo(t, root)

	writeFixture(t, root, "pkgs/bad.nix", `{ pkgs, lib }: {
  sys = pkgs.system;
  hash = lib.fakeHash;
  sri = "sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
  # Comment mentioning lib.fakeHash and pkgs.system is ignored.
}`)
	writeFixture(t, root, "pkgs/fulcrum-node-modules-hash.json", `{"x86_64-linux":"sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="}`)
	writeFixture(t, root, "pkgs/good-source.json", `{"hash":"sha256-47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU="}`)

	joined := strings.Join(runAllChecks(root), "\n")
	for _, want := range []string{
		"pkgs/bad.nix:2: [no-deprecated-pkgs-system]",
		"pkgs/bad.nix:3: [no-placeholder-hash]",
		"pkgs/bad.nix:4: [no-placeholder-hash]",
		"pkgs/fulcrum-node-modules-hash.json:1: [no-placeholder-hash]",
	} {
		if !strings.Contains(joined, want) {
			t.Fatalf("expected %q in errors, got:\n%s", want, joined)
		}
	}
	if strings.Contains(joined, "good-source.json") {
		t.Fatalf("unexpected violation for good-source.json in:\n%s", joined)
	}
}

func TestCatchesBrokenAgentAndSkillLinksAndWorktreesGitignore(t *testing.T) {
	root := t.TempDir()
	seedCleanRepo(t, root)

	writeFixture(t, root, ".gitignore", "/.scratch/\n")
	writeFixture(t, root, "AGENTS.md", "See [missing](docs/does-not-exist.md).\n")
	writeFixture(t, root, ".agents/skills/demo/SKILL.md", "See [bad](../nope/SKILL.md).\n")

	joined := strings.Join(checkDomainDocsAndScratch(root), "\n")
	for _, want := range []string{
		".gitignore: [worktrees-gitignored]",
		"AGENTS.md: [domain-doc-links] Broken relative link `docs/does-not-exist.md`",
		".agents/skills/demo/SKILL.md: [domain-doc-links] Broken relative link `../nope/SKILL.md`",
	} {
		if !strings.Contains(joined, want) {
			t.Fatalf("expected %q in errors, got:\n%s", want, joined)
		}
	}
}

func TestCatchesUnwiredGoPkgTests(t *testing.T) {
	root := t.TempDir()
	seedCleanRepo(t, root)

	writeFixture(t, root, "flake.nix", `{
  outputs = _: {
      packages = forEachAppSystem (system: {
        wired-pkg = pkgs.callPackage ./pkgs/wired-pkg.nix { };
      });
      checks = forEachAppSystem (system: {
          wired-dir = pkgs.callPackage ./pkgs/wired-dir { };
          via-alias = self.packages.${system}.via-alias;
          # orphan-go = pkgs.callPackage ./pkgs/orphan-go { };
          orphan-go-extra = pkgs.callPackage ./pkgs/orphan-go-extra.nix { };
          unrelated = pkgs.runCommand "unrelated" {
            note = "./pkgs/orphan-go";
          } "touch $out";
      });
  };
}
`)
	writeFixture(t, root, "pkgs/wired-pkg/go.mod", "module example.com/wired-pkg\n")
	writeFixture(t, root, "pkgs/wired-pkg/main_test.go", "package main\n")
	writeFixture(t, root, "pkgs/wired-dir/go.mod", "module example.com/wired-dir\n")
	writeFixture(t, root, "pkgs/wired-dir/main_test.go", "package main\n")
	writeFixture(t, root, "pkgs/via-alias/go.mod", "module example.com/via-alias\n")
	writeFixture(t, root, "pkgs/via-alias/main_test.go", "package main\n")
	writeFixture(t, root, "pkgs/orphan-go/go.mod", "module example.com/orphan-go\n")
	writeFixture(t, root, "pkgs/orphan-go/main_test.go", "package main\n")
	writeFixture(t, root, "pkgs/no-tests/go.mod", "module example.com/no-tests\n")
	writeFixture(t, root, "pkgs/verify-only/go.mod", "module example.com/verify-only\n")
	writeFixture(t, root, "pkgs/verify-only/verification/main_test.go", "package main\n")

	joined := strings.Join(checkWiredGoPkgTests(root), "\n")
	for _, name := range []string{"orphan-go", "wired-pkg"} {
		if !strings.Contains(joined, "pkgs/"+name+": [wired-go-pkg-tests]") {
			t.Fatalf("expected %s violation, got:\n%s", name, joined)
		}
	}
	for _, okName := range []string{"wired-dir", "via-alias", "no-tests", "verify-only"} {
		if strings.Contains(joined, okName) {
			t.Fatalf("unexpected violation for %q in:\n%s", okName, joined)
		}
	}

	// doCheck = false on a wired Go module fails.
	writeFixture(t, root, "pkgs/wired-dir/default.nix", "{ buildGoModule }: buildGoModule { pname = \"wired-dir\"; doCheck = false; }\n")
	// subPackages omitting internal test dirs without checkPhase fails.
	writeFixture(t, root, "pkgs/partial/go.mod", "module example.com/partial\n")
	writeFixture(t, root, "pkgs/partial/cmd/partial/main_test.go", "package main\n")
	writeFixture(t, root, "pkgs/partial/internal/core/core_test.go", "package core\n")
	writeFixture(t, root, "pkgs/partial.nix", "{ buildGoModule }: buildGoModule {\n  subPackages = [ \"cmd/partial\" ];\n  doCheck = true;\n}\n")
	// subPackages omitting internal test dirs WITH checkPhase go test ./... passes.
	writeFixture(t, root, "pkgs/covered/go.mod", "module example.com/covered\n")
	writeFixture(t, root, "pkgs/covered/cmd/covered/main_test.go", "package main\n")
	writeFixture(t, root, "pkgs/covered/internal/core/core_test.go", "package core\n")
	writeFixture(t, root, "pkgs/covered.nix", "{ buildGoModule }: buildGoModule {\n  subPackages = [ \"cmd/covered\" ];\n  doCheck = true;\n  checkPhase = ''\n    runHook preCheck\n    go test -v ./...\n    runHook postCheck\n  '';\n}\n")
	// subPackages = [ "." ] covers root tests only, not nested internal packages.
	writeFixture(t, root, "pkgs/dotonly/go.mod", "module example.com/dotonly\n")
	writeFixture(t, root, "pkgs/dotonly/main_test.go", "package main\n")
	writeFixture(t, root, "pkgs/dotonly/internal/sub/sub_test.go", "package sub\n")
	writeFixture(t, root, "pkgs/dotonly.nix", "{ buildGoModule }: buildGoModule {\n  subPackages = [ \".\" ];\n  doCheck = true;\n}\n")
	writeFixture(t, root, "flake.nix", `{
  outputs = _: {
      packages = forEachAppSystem (system: {
        wired-pkg = pkgs.callPackage ./pkgs/wired-pkg.nix { };
      });
      checks = forEachAppSystem (system: {
          wired-dir = pkgs.callPackage ./pkgs/wired-dir { };
          via-alias = self.packages.${system}.via-alias;
          partial = pkgs.callPackage ./pkgs/partial.nix { };
          covered = pkgs.callPackage ./pkgs/covered.nix { };
          dotonly = pkgs.callPackage ./pkgs/dotonly.nix { };
          # orphan-go = pkgs.callPackage ./pkgs/orphan-go { };
          orphan-go-extra = pkgs.callPackage ./pkgs/orphan-go-extra.nix { };
          unrelated = pkgs.runCommand "unrelated" {
            note = "./pkgs/orphan-go";
          } "touch $out";
      });
  };
}
`)
	joined2 := strings.Join(checkWiredGoPkgTests(root), "\n")
	for _, want := range []string{
		"pkgs/wired-dir/default.nix: [wired-go-pkg-tests] Go package sets `doCheck = false`",
		"pkgs/partial.nix: [wired-go-pkg-tests] `subPackages` omits Go test package(s) (internal/core)",
		"pkgs/dotonly.nix: [wired-go-pkg-tests] `subPackages` omits Go test package(s) (internal/sub)",
	} {
		if !strings.Contains(joined2, want) {
			t.Fatalf("expected %q in:\n%s", want, joined2)
		}
	}
	for _, okName := range []string{"covered", "via-alias", "no-tests", "verify-only"} {
		if strings.Contains(joined2, okName) {
			t.Fatalf("unexpected violation for %q in:\n%s", okName, joined2)
		}
	}
}

func TestCatchesNoctaliaLuauStateJson(t *testing.T) {
	root := t.TempDir()
	seedCleanRepo(t, root)

	writeFixture(t, root, "home/desktop/noctalia-plugins/dms-toolbar/bad.luau", "local st = decodeJsonFile(dir .. \"/.record-call/state.json\")\n")
	writeFixture(t, root, "home/desktop/noctalia-plugins/dms-toolbar/ok.luau", "-- never read state.json here\nlocal st = decodeJsonFile(dir .. \"/recording.json\")\n")
	writeFixture(t, root, "home/desktop/noctalia-plugins/dms-toolbar/bad.test.luau", "assert(not string.find(path, \"state.json\"))\n")

	joined := strings.Join(checkNoctaliaLuauNoStateJson(root), "\n")
	if !strings.Contains(joined, "home/desktop/noctalia-plugins/dms-toolbar/bad.luau:1: [no-noctalia-luau-state-json-decode]") {
		t.Fatalf("expected bad.luau violation, got:\n%s", joined)
	}
	for _, okName := range []string{"ok.luau", "bad.test.luau"} {
		if strings.Contains(joined, okName) {
			t.Fatalf("unexpected violation for %q in:\n%s", okName, joined)
		}
	}
}

func TestCatchesRuleTableConsistencyAndInstructionConflicts(t *testing.T) {
	root := t.TempDir()
	seedCleanRepo(t, root)

	writeFixture(t, root, "pkgs/nix-hygiene/cmd/nix-hygiene/main.go", `package main
func f() { _ = "x: [real-rule] msg" }
`)
	writeFixture(t, root, "flake.nix", `{
  outputs = _: {
      checks = forEachAppSystem (system: {
          real-check = 1;
      }
      // nixpkgs.lib.optionalAttrs (system == "x86_64-linux") {
          linux-check = 1;
      });
  };
}
`)
	writeFixture(t, root, "AGENTS.md", `# Repo

## Rule enforcement table

| Rule | Enforcement |
| --- | --- |
| Valid row | `+"`[real-rule]`"+` + checks.<system>.real-check + checks.x86_64-linux.linux-check |
| Phantom rule | `+"`[no-such-rule]`"+` |
| Missing check | checks.<system>.nonexistent-check |

## Other
Never run `+"`sudo nixos-rebuild`"+`; use `+"`nixos-rebuild --sudo`"+`.
`)
	writeFixture(t, root, ".agents/skills/demo/SKILL.md", `---
name: demo
description: Demo
---
Run sudo nixos-rebuild switch to apply.
Call hyprctl keyword monitor to update.
Delegate via pi -p "review".
`)

	ruleErrs := strings.Join(checkRuleTableConsistency(root), "\n")
	for _, want := range []string{
		"AGENTS.md:8: [rule-table-consistency] Rule enforcement table cites unknown nix-hygiene rule `[no-such-rule]`",
		"AGENTS.md:9: [rule-table-consistency] Rule enforcement table cites unknown flake check `checks.<system>.nonexistent-check`",
	} {
		if !strings.Contains(ruleErrs, want) {
			t.Fatalf("expected %q in rule table errors, got:\n%s", want, ruleErrs)
		}
	}
	for _, unwant := range []string{"real-rule", "real-check", "linux-check"} {
		if strings.Contains(ruleErrs, unwant) {
			t.Fatalf("unexpected violation for %q in:\n%s", unwant, ruleErrs)
		}
	}

	conflictErrs := strings.Join(checkInstructionConflicts(root), "\n")
	for _, want := range []string{
		".agents/skills/demo/SKILL.md:5: [instruction-conflicts] Instruction recommends forbidden pattern `sudo nixos-rebuild`",
		".agents/skills/demo/SKILL.md:6: [instruction-conflicts] Instruction recommends forbidden pattern `hyprctl keyword`",
		".agents/skills/demo/SKILL.md:7: [instruction-conflicts] Instruction recommends forbidden pattern `pi -p`",
	} {
		if !strings.Contains(conflictErrs, want) {
			t.Fatalf("expected %q in instruction conflict errors, got:\n%s", want, conflictErrs)
		}
	}
	if strings.Contains(conflictErrs, "AGENTS.md") {
		t.Fatalf("expected negated mention in AGENTS.md to pass, got:\n%s", conflictErrs)
	}
}

func TestFlakeUpdateInstructionsUseTheSyncingWrapper(t *testing.T) {
	root := t.TempDir()
	for _, rel := range []string{"AGENTS.md", ".agents/skills/nix-update/SKILL.md"} {
		writeFixture(t, root, rel, "Use `nix flake update` for all inputs.\n")
		errs := checkInstructionConflicts(root)
		if len(errs) != 1 || !strings.Contains(errs[0], rel+":1:") || !strings.Contains(errs[0], "`flake-bump`") {
			t.Fatalf("expected actionable diagnostic for %s, got %v", rel, errs)
		}
		writeFixture(t, root, rel, "Run `nix run .#flake-bump -- -check -all`.\n")
		if errs := checkInstructionConflicts(root); len(errs) != 0 {
			t.Fatalf("expected supported wrapper to pass, got %v", errs)
		}
	}
}

func TestRuleTableCannotBeMovedOutOfAgentInstructions(t *testing.T) {
	root := t.TempDir()
	writeFixture(t, root, "docs/agents/rule-enforcement.md", "# Rule enforcement table\n")
	for _, contents := range []string{
		"# Repo\n",
		"# Repo\n\n## Rule enforcement table\n\nSee [the table](docs/agents/rule-enforcement.md).\n",
		"# Repo\n\n## Rule enforcement table\n\n| Rule | Enforcement |\n| --- | --- |\n",
	} {
		writeFixture(t, root, "AGENTS.md", contents)
		errs := checkRuleTableConsistency(root)
		if len(errs) != 1 || !strings.HasPrefix(errs[0], "AGENTS.md: [rule-table-consistency]") {
			t.Fatalf("expected missing rule table diagnostic for %q, got %v", contents, errs)
		}
	}
	if err := os.Remove(filepath.Join(root, "AGENTS.md")); err != nil {
		t.Fatal(err)
	}
	writeFixture(t, root, "flake.nix", "{}\n")
	errs := checkRuleTableConsistency(root)
	if len(errs) != 1 || !strings.Contains(errs[0], "AGENTS.md: [rule-table-consistency] Missing `AGENTS.md`") {
		t.Fatalf("expected deleted AGENTS.md diagnostic, got %v", errs)
	}
}

func TestCheckTylerBrowserAgentParity(t *testing.T) {
	okRoot := t.TempDir()
	writeFixture(t, okRoot, "home/cli/tyler-browser.nix", `cp ${pkgs.writeText "r" (import ./browser-instructions.nix)} "$out/rules/AGENTS.md"`)
	writeFixture(t, okRoot, "home/cli/browser-instructions.nix", `tyler-browser request_vault_login submit_challenge desktop_task tyler_vault_action request_secret`)
	writeFixture(t, okRoot, "home/cli/tyler-browser/SKILL.md", `tyler_vault_action vault_prompt_action prepare_login tty_required tyler-oauth-login --url-from-output request_secret passwordFile`)
	writeFixture(t, okRoot, "home/desktop/t3code.nix", `install_t3_agy_plugin h "tyler-vault-guard" config.my.agentHarness.agyTylerVaultPlugin`)
	if errs := checkTylerBrowserAgentParity(okRoot); len(errs) != 0 {
		t.Fatalf("expected no parity errors, got: %v", errs)
	}

	badRoot := t.TempDir()
	writeFixture(t, badRoot, "home/cli/tyler-browser.nix", `mkdir -p "$out"`)
	writeFixture(t, badRoot, "home/cli/browser-instructions.nix", `tyler-browser`)
	writeFixture(t, badRoot, "home/cli/tyler-browser/SKILL.md", `tyler_vault_action`)
	writeFixture(t, badRoot, "home/desktop/t3code.nix", `mkdir -p "$out"`)
	errs := strings.Join(checkTylerBrowserAgentParity(badRoot), "\n")
	for _, want := range []string{
		"home/cli/tyler-browser.nix: [tyler-browser-agent-parity] Missing required cross-agent Tyler/Vault contract token `rules/AGENTS.md`.",
		"home/cli/browser-instructions.nix: [tyler-browser-agent-parity] Missing required cross-agent Tyler/Vault contract token `request_vault_login`.",
		"home/cli/browser-instructions.nix: [tyler-browser-agent-parity] Missing required cross-agent Tyler/Vault contract token `tyler_vault_action`.",
		"home/cli/browser-instructions.nix: [tyler-browser-agent-parity] Missing required cross-agent Tyler/Vault contract token `request_secret`.",
		"home/cli/tyler-browser/SKILL.md: [tyler-browser-agent-parity] Missing required cross-agent Tyler/Vault contract token `--url-from-output`.",
		"home/cli/tyler-browser/SKILL.md: [tyler-browser-agent-parity] Missing required cross-agent Tyler/Vault contract token `request_secret`.",
		"home/cli/tyler-browser/SKILL.md: [tyler-browser-agent-parity] Missing required cross-agent Tyler/Vault contract token `passwordFile`.",
		"home/desktop/t3code.nix: [tyler-browser-agent-parity] Missing required cross-agent Tyler/Vault contract token `tyler-vault-guard`.",
		"home/desktop/t3code.nix: [tyler-browser-agent-parity] Missing required cross-agent Tyler/Vault contract token `agyTylerVaultPlugin`.",
	} {
		if !strings.Contains(errs, want) {
			t.Fatalf("expected %q in errors, got:\n%s", want, errs)
		}
	}
}

func TestCheckPiToolCallNoBlockingAsync(t *testing.T) {
	okRoot := t.TempDir()
	writeFixture(t, okRoot, "home/cli/pi-extensions/sync-ok.ts", `export default function (pi: any) {
	const claimLock = () => undefined;
	pi.on("tool_call", (event: any) => {
		return claimLock();
	});
}
`)
	writeFixture(t, okRoot, "home/cli/pi-extensions/async-ok.ts", `export default function (pi: any) {
	// nix-hygiene: allow-async-tool-call: interactive ctx.ui.select prompt
	pi.on("tool_call", async (event: any, ctx: any) => {
		const choice = await ctx.ui.select("Allow?", ["Yes", "No"]);
		if (choice !== "Yes") return { block: true, reason: "denied" };
	});
}
`)
	writeFixture(t, okRoot, "home/cli/pi-rs/agent-hooks/rewrite.ts", `export default function (pi: any) {
	// nix-hygiene: allow-async-tool-call: bounded 1000ms rewrite subprocess
	pi.on("tool_call", async (event: any) => {
		await execFileP("pi-rs", ["rewrite"], { timeout: 1000 });
	});
}
`)
	if errs := checkPiToolCallNoBlockingAsync(okRoot); len(errs) != 0 {
		t.Fatalf("expected valid tool_call handlers to pass, got: %v", errs)
	}

	badRoot := t.TempDir()
	// Exact regression from the tool-ergonomics acquireToolLock deadlock.
	writeFixture(t, badRoot, "home/cli/pi-extensions/deadlock-sync.ts", `export default function (pi: any) {
	const acquireToolLock = async (id: string, key: string): Promise<void> => {
		await new Promise<void>((resolve) => resolve());
	};
	pi.on("tool_call", (event: any) => {
		return acquireToolLock(event.toolCallId, "nix").then(() => undefined);
	});
}
`)
	writeFixture(t, badRoot, "home/cli/pi-extensions/unannotated-async.ts", `export default function (pi: any) {
	pi.on("tool_call", async (event: any) => {
		await something();
	});
}
`)
	writeFixture(t, badRoot, "home/cli/pi-extensions/annotated-manual-promise.ts", `export default function (pi: any) {
	async function waitTurn() {
		await new Promise<void>((r) => r());
	}
	// nix-hygiene: allow-async-tool-call: trying to wait on a lock
	pi.on("tool_call", async (event: any) => {
		await waitTurn();
	});
}
`)
	errs := strings.Join(checkPiToolCallNoBlockingAsync(badRoot), "\n")
	for _, want := range []string{
		"home/cli/pi-extensions/deadlock-sync.ts:5: [pi-tool-call-no-blocking-async] Synchronous `tool_call` handler uses Promise chaining/construction (`.then(`)",
		"home/cli/pi-extensions/deadlock-sync.ts:5: [pi-tool-call-no-blocking-async] Synchronous `tool_call` handler calls async helper `acquireToolLock(...)`",
		"home/cli/pi-extensions/unannotated-async.ts:2: [pi-tool-call-no-blocking-async] Async `tool_call` handler without explicit justification",
		"home/cli/pi-extensions/annotated-manual-promise.ts:6: [pi-tool-call-no-blocking-async] `tool_call` handler calls async helper `waitTurn` that constructs a manual Promise",
	} {
		if !strings.Contains(errs, want) {
			t.Fatalf("expected %q in errors, got:\n%s", want, errs)
		}
	}
}

func TestCheckNoHardcodedWorkstationDisplay(t *testing.T) {
	okRoot := t.TempDir()
	writeFixture(t, okRoot, "hardware/workstation/amd-gpu.nix", `{
  displays ? {
    dp1 = "DP-3";
    dp2 = "DP-5";
    dp3 = "DP-4";
  },
  ...
}:
{
  # Comment mentioning DP-3 / DP-4 / DP-5 is fine.
  boot.kernelParams = [
    "video=${displays.dp2}:panel_orientation=right_side_up"
    "video=${displays.dp3}:panel_orientation=right_side_up"
  ];
}
`)
	writeFixture(t, okRoot, "home/desktop/display-options.nix", `{
  options.displays.dp1 = {
    example = "DP-4";
  };
}
`)
	writeFixture(t, okRoot, "home/desktop/noctalia-toolbar.nix", `{ displays }:
{
  right.match = if (displays.dp3 or null) != null then displays.dp3 else "DP-4";
}
`)
	if errs := checkNoHardcodedWorkstationDisplay(okRoot); len(errs) != 0 {
		t.Fatalf("expected valid display configs to pass, got: %v", errs)
	}

	badRoot := t.TempDir()
	writeFixture(t, badRoot, "hardware/workstation/amd-gpu.nix", `{ ... }:
{
  boot.kernelParams = [
    "video=DP-3:panel_orientation=right_side_up"
  ];
}
`)
	writeFixture(t, badRoot, "home/desktop/hyprland.nix", `{ ... }:
{
  monitor = [ { output = "DP-4"; } ];
  startup = "xrandr --output DP-5 --primary";
}
`)
	writeFixture(t, badRoot, "flake.nix", `{
  check = ''
    grep -Fq 'output "DP-4"' file
  '';
}
`)
	errs := strings.Join(checkNoHardcodedWorkstationDisplay(badRoot), "\n")
	for _, want := range []string{
		"hardware/workstation/amd-gpu.nix:4: [no-hardcoded-workstation-display]",
		"home/desktop/hyprland.nix:3: [no-hardcoded-workstation-display]",
		"home/desktop/hyprland.nix:4: [no-hardcoded-workstation-display]",
		"flake.nix:3: [no-hardcoded-workstation-display]",
	} {
		if !strings.Contains(errs, want) {
			t.Fatalf("expected %q in errors, got:\n%s", want, errs)
		}
	}
}

func TestCheckNoClaudeAnthropic(t *testing.T) {
	okRoot := t.TempDir()
	writeFixture(t, okRoot, "home/cli/pi-extensions/web-search/provider.ts", `export const PROVIDER_META = { brave: { id: "brave" } };`+"\n")
	writeFixture(t, okRoot, "secrets/workers/credential-names.json", `["litellm_api_key","open_ai_key"]`+"\n")
	writeFixture(t, okRoot, "home/desktop/t3code-providers.nix", `{
  disabledBuiltinEntries = [
    {
      id = "claudeAgent";
      value = {
        driver = "claudeAgent";
        enabled = false;
      };
    }
  ];
}
`)
	writeFixture(t, okRoot, "home/desktop/t3code/orchestrator-personal.md", "Use gemini-4-carbon.\n")
	if errs := checkNoClaudeAnthropic(okRoot); len(errs) != 0 {
		t.Fatalf("expected clean tree to pass, got: %v", errs)
	}

	badRoot := t.TempDir()
	writeFixture(t, badRoot, "home/cli/pi-extensions/web-search/providers/anthropic.ts", "export class AnthropicProvider {}\n")
	writeFixture(t, badRoot, "home/cli/pi-extensions/web-search/provider.ts", `const k = "ANTHROPIC_API_KEY";`+"\n")
	writeFixture(t, badRoot, "secrets/workers/credential-names.json", `["anthropic_api_key"]`+"\n")
	writeFixture(t, badRoot, "home/cli/foo.nix", `{ pkgs }: { home.packages = [ pkgs.claude-code ]; }`+"\n")
	writeFixture(t, badRoot, "home/desktop/t3code/orchestrator-personal.md", "Fallback: claude-opus-5-5.\n")
	writeFixture(t, badRoot, "home/desktop/t3code-providers.nix", `{
  specs = [
    {
      id = "claudeAgent";
      enabled = true;
    }
  ];
}
`)
	errs := strings.Join(checkNoClaudeAnthropic(badRoot), "\n")
	for _, want := range []string{
		"home/cli/pi-extensions/web-search/providers/anthropic.ts: [no-claude-anthropic]",
		"home/cli/pi-extensions/web-search/provider.ts: [no-claude-anthropic]",
		"secrets/workers/credential-names.json: [no-claude-anthropic]",
		"home/cli/foo.nix:1: [no-claude-anthropic]",
		"home/desktop/t3code/orchestrator-personal.md:1: [no-claude-anthropic]",
		"home/desktop/t3code-providers.nix:5: [no-claude-anthropic]",
	} {
		if !strings.Contains(errs, want) {
			t.Fatalf("expected %q in errors, got:\n%s", want, errs)
		}
	}
}

func TestCheckWorkSecretsIsolation(t *testing.T) {
	const (
		adminKey = "age1admin00000000000000000000000000000000000000000000000000000"
		wsKey    = "age1ws00000000000000000000000000000000000000000000000000000000"
		vmKey    = "age1vm00000000000000000000000000000000000000000000000000000000"
	)

	okRoot := t.TempDir()
	writeFixture(t, okRoot, "keys/workstation.age.pub", wsKey+"\n")
	writeFixture(t, okRoot, ".sops.yaml", "keys:\n  - &admin_key "+adminKey+"\n  - &workstation_key "+wsKey+"\n  - &prl_dev_vm_key "+vmKey+"\ncreation_rules:\n  - path_regex: (^|/)secrets/work\\.yaml$\n    key_groups:\n      - age:\n          - *admin_key\n          - *prl_dev_vm_key\n  - path_regex: secrets/.*\\.yaml$\n    key_groups:\n      - age:\n          - *admin_key\n          - *workstation_key\n")
	writeFixture(t, okRoot, "secrets/work.yaml", "litellm_api_key: ENC[AES256_GCM,x]\nlitellm_base_url: ENC[AES256_GCM,x]\nopen_ai_key: ENC[AES256_GCM,x]\ngpg_key_work: ENC[AES256_GCM,x]\ngpg_passphrase_work: ENC[AES256_GCM,x]\ngit_email_work: ENC[AES256_GCM,x]\nsops:\n  age:\n    - recipient: "+adminKey+"\n    - recipient: "+vmKey+"\n")
	writeFixture(t, okRoot, "secrets/secrets.yaml", "user_password: ENC[AES256_GCM,x]\nsops:\n  age:\n    - recipient: "+wsKey+"\n")
	writeFixture(t, okRoot, "docs/t3code/workstation-PROVIDERS.md", "| Order | Group | ID | Display Name |\n| --- | --- | --- | --- |\n| 1 | `local` | `pi-local` | Pi (Local · Muse 30B) |\n")
	if errs := checkWorkSecretsIsolation(okRoot); len(errs) != 0 {
		t.Fatalf("expected clean tree to pass, got: %v", errs)
	}

	badRoot := t.TempDir()
	writeFixture(t, badRoot, ".sops.yaml", "keys:\n  - &admin_key "+adminKey+"\n  - &workstation_key "+wsKey+"\ncreation_rules:\n  - path_regex: (^|/)secrets/work\\.yaml$\n    key_groups:\n      - age:\n          - *admin_key\n          - *workstation_key\n          - "+wsKey+"\n")
	writeFixture(t, badRoot, "secrets/work.yaml", "litellm_base_url: ENC[AES256_GCM,x]\nsops:\n  age:\n    - recipient: "+wsKey+"\n")
	writeFixture(t, badRoot, "secrets/secrets.yaml", "litellm_api_key: ENC[AES256_GCM,x]\ngit_email_work: ENC[AES256_GCM,x]\n")
	writeFixture(t, badRoot, "secrets/netadmin.yaml", "open_ai_key: ENC[AES256_GCM,x]\nsops:\n  age:\n    - recipient: "+wsKey+"\n")
	writeFixture(t, badRoot, "docs/t3code/workstation-PROVIDERS.md", "| Order | Group | ID | Display Name |\n| --- | --- | --- | --- |\n| 5 | `harness` | `pi` | Pi (LiteLLM) |\n")
	errs := strings.Join(checkWorkSecretsIsolation(badRoot), "\n")
	for _, want := range []string{
		"must omit *workstation_key",
		"must omit workstation age pubkey",
		"workstation age pubkey must not be a recipient",
		`Missing required corporate key "litellm_api_key"`,
		`Missing required corporate key "open_ai_key"`,
		`Missing required corporate key "gpg_key_work"`,
		`Corporate key "litellm_api_key" must live in secrets/work.yaml`,
		`Corporate key "git_email_work" must live in secrets/work.yaml`,
		`secrets/netadmin.yaml: [work-secrets-isolation] Corporate key "open_ai_key"`,
		"docs/t3code/workstation-PROVIDERS.md:3: [work-secrets-isolation]",
	} {
		if !strings.Contains(errs, want) {
			t.Fatalf("expected %q in errors, got:\n%s", want, errs)
		}
	}

	shadowedRoot := t.TempDir()
	writeFixture(t, shadowedRoot, ".sops.yaml", "keys:\n  - &admin_key "+adminKey+"\n  - &workstation_key "+wsKey+"\ncreation_rules:\n  - path_regex: secrets/.*\\.yaml$\n    key_groups:\n      - age:\n          - *admin_key\n          - *workstation_key\n  - path_regex: (^|/)secrets/work\\.yaml$\n    key_groups:\n      - age:\n          - *admin_key\n")
	shadowedErrs := strings.Join(checkWorkSecretsIsolation(shadowedRoot), "\n")
	for _, want := range []string{
		"First creation_rule matching `secrets/work.yaml` is broader rule",
		"must omit *workstation_key",
		"Missing or unreadable work SOPS bundle",
		"Missing or unreadable shared SOPS bundle",
	} {
		if !strings.Contains(shadowedErrs, want) {
			t.Fatalf("expected %q in shadowed errors, got:\n%s", want, shadowedErrs)
		}
	}
}

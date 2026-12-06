package main

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func writeFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}
func TestStatusAndSyncPreservesTargetOnlyFilesByDefault(t *testing.T) {
	repo := t.TempDir()
	target := t.TempDir()

	writeFile(t, filepath.Join(repo, "home/desktop/herdr/keys.json"), `{"global":{"ctrl-f2":"auto-namer.retitle"}}`)
	writeFile(t, filepath.Join(repo, "home/desktop/herdr/mods/auto-namer/main.js"), "export default class A {}\n")
	writeFile(t, filepath.Join(repo, "home/desktop/herdr/mods/auto-namer/rules.js"), "export const x = 2;\n")
	writeFile(t, filepath.Join(repo, "home/desktop/herdr/mods/auto-namer/gpui-kit.d.ts"), "// repo generated\n")
	writeFile(t, filepath.Join(repo, "home/desktop/herdr/mods/auto-namer/jsconfig.json"), "{}\n")
	writeFile(t, filepath.Join(repo, "home/desktop/herdr/mods/auto-namer/__pycache__/x.pyc"), "pyc")
	writeFile(t, filepath.Join(target, "keys.json"), `{"global":{}}`)
	writeFile(t, filepath.Join(target, "mods/auto-namer/main.js"), "export default class A {}\n")
	writeFile(t, filepath.Join(target, "mods/auto-namer/rules.js"), "export const x = 1;\n")
	writeFile(t, filepath.Join(target, "mods/auto-namer/local-note.js"), "// target-only\n")
	writeFile(t, filepath.Join(target, "mods/auto-namer/.herdr-preview"), "marker\n")
	writeFile(t, filepath.Join(target, "mods/auto-namer/gpui-kit.d.ts"), "// generated\n")
	writeFile(t, filepath.Join(target, "mods/auto-namer/jsconfig.json"), "{}\n")

	var out, errBuf bytes.Buffer
	code := runCLI([]string{"status", "--check", "--repo", repo, "--target", target}, &out, &errBuf, nil)
	if code != 1 {
		t.Fatalf("expected status --check exit 1 on drift, got %d; out=%s err=%s", code, out.String(), errBuf.String())
	}
	if !strings.Contains(out.String(), "~rules.js") || !strings.Contains(out.String(), "-local-note.js") {
		t.Fatalf("expected modified rules.js and extra local-note.js in status, got:\n%s", out.String())
	}
	if strings.Contains(out.String(), ".herdr-preview") {
		t.Fatalf("expected .herdr-preview runtime marker to be ignored, got:\n%s", out.String())
	}

	// Default sync updates repo files but preserves target-only files and runtime markers.
	var checked []string
	out.Reset()
	errBuf.Reset()
	code = runCLI([]string{"sync", "--keys", "--repo", repo, "--target", target}, &out, &errBuf, func(name string, args ...string) ([]byte, error) {
		checked = append(checked, name+" "+strings.Join(args, " "))
		return []byte("check passed\n"), nil
	})
	if code != 0 {
		t.Fatalf("expected sync exit 0, got %d; err=%s", code, errBuf.String())
	}
	if len(checked) != 1 || !strings.Contains(checked[0], "herdr-app check") {
		t.Fatalf("expected herdr-app check to run on synced mod, got %v", checked)
	}
	for _, keep := range []string{"local-note.js", ".herdr-preview", "gpui-kit.d.ts", "jsconfig.json"} {
		if _, err := os.Stat(filepath.Join(target, "mods/auto-namer", keep)); err != nil {
			t.Fatalf("expected %s to be preserved by default sync: %v", keep, err)
		}
	}

	// Second sync is idempotent (no-op) even with generated files present in source.
	checked = nil
	out.Reset()
	errBuf.Reset()
	code = runCLI([]string{"sync", "--repo", repo, "--target", target}, &out, &errBuf, func(name string, args ...string) ([]byte, error) {
		checked = append(checked, name+" "+strings.Join(args, " "))
		return []byte("check passed\n"), nil
	})
	if code != 0 || len(checked) != 0 || !strings.Contains(out.String(), "clean   mods/auto-namer") {
		t.Fatalf("expected second sync to be idempotent; code=%d checked=%v out=%s err=%s", code, checked, out.String(), errBuf.String())
	}
	// Explicit --prune deletes non-ignored extras while still keeping runtime markers and generated files.
	out.Reset()
	errBuf.Reset()
	code = runCLI([]string{"sync", "--prune", "--no-check", "--repo", repo, "--target", target}, &out, &errBuf, nil)
	if code != 0 {
		t.Fatalf("expected sync --prune exit 0, got %d; err=%s", code, errBuf.String())
	}
	if _, err := os.Stat(filepath.Join(target, "mods/auto-namer/local-note.js")); !os.IsNotExist(err) {
		t.Fatalf("expected local-note.js to be removed with --prune")
	}
	for _, keep := range []string{".herdr-preview", "gpui-kit.d.ts", "jsconfig.json"} {
		if _, err := os.Stat(filepath.Join(target, "mods/auto-namer", keep)); err != nil {
			t.Fatalf("expected %s to remain preserved even with --prune: %v", keep, err)
		}
	}

	out.Reset()
	code = runCLI([]string{"status", "--check", "--repo", repo, "--target", target}, &out, &errBuf, nil)
	if code != 0 {
		t.Fatalf("expected clean status exit 0 after prune, got %d:\n%s", code, out.String())
	}
}

func TestRejectsPathTraversalModNames(t *testing.T) {
	repo := t.TempDir()
	target := t.TempDir()
	writeFile(t, filepath.Join(repo, "home/desktop/herdr/mods/auto-namer/main.js"), "export default class A {}\n")
	writeFile(t, filepath.Join(target, "mods/auto-namer/main.js"), "export default class A {}\n")
	writeFile(t, filepath.Join(target, "important.json"), "{}\n")

	for _, bad := range []string{".", "..", "../", "auto-namer/../auto-namer", "/tmp", ""} {
		var out, errBuf bytes.Buffer
		for _, sub := range []string{"status", "sync"} {
			code := runCLI([]string{sub, "--repo", repo, "--target", target, bad}, &out, &errBuf, nil)
			if code == 0 {
				t.Fatalf("expected %s %q to fail, got exit 0 (out=%s)", sub, bad, out.String())
			}
		}
	}
	if _, err := os.Stat(filepath.Join(target, "important.json")); err != nil {
		t.Fatalf("expected target root files untouched: %v", err)
	}
}

func TestSyncSkipsSymlinkWithoutForce(t *testing.T) {
	repo := t.TempDir()
	target := t.TempDir()
	store := t.TempDir()

	writeFile(t, filepath.Join(repo, "home/desktop/herdr/mods/preview-tabs/main.js"), "export const v = 2;\n")
	writeFile(t, filepath.Join(store, "main.js"), "export const v = 1;\n")
	if err := os.MkdirAll(filepath.Join(target, "mods"), 0o755); err != nil {
		t.Fatal(err)
	}
	dst := filepath.Join(target, "mods/preview-tabs")
	if err := os.Symlink(store, dst); err != nil {
		t.Fatal(err)
	}

	var out, errBuf bytes.Buffer
	code := runCLI([]string{"sync", "--no-check", "--repo", repo, "--target", target, "preview-tabs"}, &out, &errBuf, nil)
	if code != 0 {
		t.Fatalf("unexpected error: %s", errBuf.String())
	}
	if !isSymlink(dst) || !strings.Contains(out.String(), "skip") {
		t.Fatalf("expected symlink mod to be skipped without --force, out=%s", out.String())
	}

	out.Reset()
	code = runCLI([]string{"sync", "--force", "--no-check", "--repo", repo, "--target", target, "preview-tabs"}, &out, &errBuf, nil)
	if code != 0 || isSymlink(dst) {
		t.Fatalf("expected --force to replace symlink with writable copy; code=%d out=%s err=%s", code, out.String(), errBuf.String())
	}
}

func TestSyncSkipsRecursivePerFileSymlinksAndGuardsSymlinkedParents(t *testing.T) {
	repo := t.TempDir()
	target := t.TempDir()
	store := t.TempDir()
	outside := t.TempDir()

	writeFile(t, filepath.Join(repo, "home/desktop/herdr/mods/preview-tabs/main.js"), "export const v = 2;\n")
	writeFile(t, filepath.Join(repo, "home/desktop/herdr/mods/preview-tabs/sub/helper.js"), "export const h = 2;\n")
	writeFile(t, filepath.Join(store, "main.js"), "export const v = 1;\n")
	writeFile(t, filepath.Join(outside, "helper.js"), "original-outside\n")

	// Real directory with per-file symlink (Home Manager recursive = true) and a symlinked subdirectory.
	dst := filepath.Join(target, "mods/preview-tabs")
	if err := os.MkdirAll(dst, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(store, "main.js"), filepath.Join(dst, "main.js")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(dst, "sub")); err != nil {
		t.Fatal(err)
	}

	var out, errBuf bytes.Buffer
	code := runCLI([]string{"status", "--repo", repo, "--target", target, "preview-tabs"}, &out, &errBuf, nil)
	if code != 0 || !strings.Contains(out.String(), "symdrft mods/preview-tabs") {
		t.Fatalf("expected symdrft for recursive symlink mod; code=%d out=%s err=%s", code, out.String(), errBuf.String())
	}

	// Default sync skips without touching per-file symlinks or outside target.
	out.Reset()
	code = runCLI([]string{"sync", "--no-check", "--repo", repo, "--target", target, "preview-tabs"}, &out, &errBuf, nil)
	if code != 0 || !strings.Contains(out.String(), "skip") || !isSymlink(filepath.Join(dst, "main.js")) {
		t.Fatalf("expected recursive symlink mod skipped without --force; code=%d out=%s err=%s", code, out.String(), errBuf.String())
	}

	// Forced sync replaces symlinked parent dir and leaf symlink cleanly without modifying outside/.
	out.Reset()
	code = runCLI([]string{"sync", "--force", "--no-check", "--repo", repo, "--target", target, "preview-tabs"}, &out, &errBuf, nil)
	if code != 0 {
		t.Fatalf("expected --force sync to succeed; code=%d out=%s err=%s", code, out.String(), errBuf.String())
	}
	if isSymlink(filepath.Join(dst, "main.js")) || isSymlink(filepath.Join(dst, "sub")) {
		t.Fatalf("expected leaf and parent symlinks replaced with real files/dirs")
	}
	outsideData, err := os.ReadFile(filepath.Join(outside, "helper.js"))
	if err != nil || string(outsideData) != "original-outside\n" {
		t.Fatalf("expected external symlink target untouched, got %q (err=%v)", string(outsideData), err)
	}
}

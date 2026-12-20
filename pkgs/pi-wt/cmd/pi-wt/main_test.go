package main

import (
	"bytes"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func initTestRepo(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	runG := func(args ...string) {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		cmd.Env = append(os.Environ(),
			"GIT_CONFIG_GLOBAL=/dev/null",
			"GIT_CONFIG_SYSTEM=/dev/null",
			"GIT_AUTHOR_NAME=Test",
			"GIT_AUTHOR_EMAIL=test@example.com",
			"GIT_COMMITTER_NAME=Test",
			"GIT_COMMITTER_EMAIL=test@example.com",
		)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v failed: %v\n%s", args, err, string(out))
		}
	}
	runG("init", "-b", "main")
	if err := os.WriteFile(filepath.Join(dir, "package-lock.json"), []byte(`{"lockfileVersion":3}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "README.md"), []byte("hello\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runG("add", ".")
	runG("commit", "-m", "initial")

	real, err := filepath.EvalSymlinks(dir)
	if err != nil {
		return dir
	}
	return real
}

func TestSanitizeSlugAndHerdrTabName(t *testing.T) {
	if got := sanitizeSlug("  Fix Auth / Bug #42! "); got != "fix-auth-bug-42" {
		t.Fatalf("sanitizeSlug = %q, want fix-auth-bug-42", got)
	}
	if got := herdrTabName("very-long-worktree-feature-name-12345"); len(got) > 20 || strings.HasSuffix(got, "-") {
		t.Fatalf("herdrTabName = %q violates <=20 char kebab rule", got)
	}
}

func TestParseArgsValidation(t *testing.T) {
	cfg, err := parseArgs([]string{"-ephemeral", "feat-x", "main", "--", "--race", "hello"})
	if err != nil {
		t.Fatalf("unexpected err: %v", err)
	}
	if cfg.slug != "feat-x" || cfg.baseRef != "main" || !cfg.ephemeral || cfg.branch != "wt/feat-x" {
		t.Fatalf("unexpected cfg: %+v", cfg)
	}
	if len(cfg.passthrough) != 2 || cfg.passthrough[0] != "--race" || cfg.passthrough[1] != "hello" {
		t.Fatalf("unexpected passthrough: %v", cfg.passthrough)
	}
	if _, err := parseArgs([]string{"feat", "--bad-ref"}); err == nil {
		t.Fatalf("expected error for base-ref starting with '-'")
	}
}

func TestBuildLaunchEnvSetsCargoTargetDir(t *testing.T) {
	env := buildLaunchEnv("/tmp/myrepo", []string{"HOME=/tmp/home", "XDG_CACHE_HOME=/tmp/cache"}, false)
	found := ""
	for _, kv := range env {
		if strings.HasPrefix(kv, "CARGO_TARGET_DIR=") {
			found = kv
		}
	}
	if !strings.HasPrefix(found, "CARGO_TARGET_DIR=/tmp/cache/pi-wt/cargo/") {
		t.Fatalf("expected shared CARGO_TARGET_DIR, got %q", found)
	}

	preserved := buildLaunchEnv("/tmp/myrepo", []string{"CARGO_TARGET_DIR=/custom/target"}, false)
	if len(preserved) != 1 || preserved[0] != "CARGO_TARGET_DIR=/custom/target" {
		t.Fatalf("expected existing CARGO_TARGET_DIR to be preserved, got %v", preserved)
	}

	withMbx := buildLaunchEnv("/tmp/myrepo", []string{"HOME=/tmp/home"}, true)
	if len(withMbx) != 1 || withMbx[0] != "HOME=/tmp/home" {
		t.Fatalf("expected CARGO_TARGET_DIR to be omitted when mbx is present, got %v", withMbx)
	}
}

func TestWorktreeCreateHydrateAndEphemeralCleanup(t *testing.T) {
	repo := initTestRepo(t)

	// Populate untracked caches & local files in main checkout.
	nmDir := filepath.Join(repo, "node_modules", "pkg")
	if err := os.MkdirAll(nmDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(nmDir, "index.js"), []byte("module.exports = 1;\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, ".env.local"), []byte("FOO=bar\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	// 1. Create & print path -> hydrates node_modules + .env.local + updates .git/info/exclude
	var stdout, stderr bytes.Buffer
	code := run([]string{"-print-path", "auth-fix"}, repo, &stdout, &stderr)
	if code != 0 {
		t.Fatalf("print-path failed (code=%d): %s", code, stderr.String())
	}
	wtPath := strings.TrimSpace(stdout.String())
	wantPath := filepath.Join(repo, ".worktrees", "auth-fix")
	if wtPath != wantPath {
		t.Fatalf("wtPath = %q, want %q", wtPath, wantPath)
	}
	if _, err := os.Stat(filepath.Join(wtPath, "node_modules", "pkg", "index.js")); err != nil {
		t.Fatalf("expected hydrated node_modules in worktree: %v", err)
	}
	linkTarget, err := os.Readlink(filepath.Join(wtPath, ".env.local"))
	if err != nil || linkTarget != filepath.Join(repo, ".env.local") {
		t.Fatalf("expected .env.local symlink to main repo, got %q (err=%v)", linkTarget, err)
	}
	excludeData, err := os.ReadFile(filepath.Join(repo, ".git", "info", "exclude"))
	if err != nil || !strings.Contains(string(excludeData), ".worktrees/") {
		t.Fatalf("expected .worktrees/ in .git/info/exclude, got %q", string(excludeData))
	}

	// 2. Ephemeral clean run -> auto-removed
	stdout.Reset()
	stderr.Reset()
	code = run([]string{"-ephemeral", "-no-hydrate", "-cmd", "true", "ephem-clean"}, repo, &stdout, &stderr)
	if code != 0 {
		t.Fatalf("ephem-clean failed (code=%d): %s", code, stderr.String())
	}
	if _, err := os.Stat(filepath.Join(repo, ".worktrees", "ephem-clean")); !os.IsNotExist(err) {
		t.Fatalf("expected ephem-clean worktree to be auto-removed")
	}

	// 3. Ephemeral dirty run -> kept
	stdout.Reset()
	stderr.Reset()
	code = run([]string{"-ephemeral", "-no-hydrate", "-cmd", "sh", "ephem-dirty", "--", "-c", "echo wip > dirty.txt"}, repo, &stdout, &stderr)
	if code != 0 {
		t.Fatalf("ephem-dirty failed (code=%d): %s", code, stderr.String())
	}
	if _, err := os.Stat(filepath.Join(repo, ".worktrees", "ephem-dirty", "dirty.txt")); err != nil {
		t.Fatalf("expected ephem-dirty worktree to be kept: %v", err)
	}
}

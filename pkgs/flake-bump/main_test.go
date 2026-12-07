package main

import (
	"bytes"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func mustGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %s in %s failed: %v\n%s", strings.Join(args, " "), dir, err, out)
	}
	return strings.TrimSpace(string(out))
}

func writeFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatalf("write %s: %v", path, err)
	}
}

func setupRemoteAndClone(t *testing.T) (bareDir, cloneDir string) {
	t.Helper()
	tmp := t.TempDir()
	bareDir = filepath.Join(tmp, "origin.git")
	seedDir := filepath.Join(tmp, "seed")
	cloneDir = filepath.Join(tmp, "clone")

	mustGit(t, tmp, "init", "--bare", "--initial-branch=main", bareDir)
	mustGit(t, tmp, "clone", bareDir, seedDir)
	mustGit(t, seedDir, "config", "user.name", "Test")
	mustGit(t, seedDir, "config", "user.email", "test@example.com")
	writeFile(t, filepath.Join(seedDir, "flake.nix"), "{ outputs = { ... }: {}; }\n")
	writeFile(t, filepath.Join(seedDir, "flake.lock"), `{"nodes":{"root":{},"tyler":{"locked":{"rev":"1111111111111111"}}},"version":7}`+"\n")
	mustGit(t, seedDir, "add", "flake.nix", "flake.lock")
	mustGit(t, seedDir, "commit", "-m", "init")
	mustGit(t, seedDir, "push", "origin", "main")

	mustGit(t, tmp, "clone", bareDir, cloneDir)
	mustGit(t, cloneDir, "config", "user.name", "Test")
	mustGit(t, cloneDir, "config", "user.email", "test@example.com")
	return bareDir, cloneDir
}

func TestValidateInputName(t *testing.T) {
	for _, valid := range []string{"tyler", "fulcrum-src", "nixpkgs_unstable", "a.b"} {
		if err := validateInputName(valid); err != nil {
			t.Fatalf("expected valid input %q, got error: %v", valid, err)
		}
	}
	for _, bad := range []string{"", "-all", "--override-input", "../evil", "foo/bar", "a..b", "with space"} {
		if err := validateInputName(bad); err == nil {
			t.Fatalf("expected error for invalid input %q", bad)
		}
	}
}

func TestRunBumpFastForwardsAheadRemoteAndSummarizesLockDelta(t *testing.T) {
	bareDir, cloneDir := setupRemoteAndClone(t)

	// Push an upstream commit from another clone so cloneDir is behind origin/main.
	otherDir := filepath.Join(t.TempDir(), "other")
	mustGit(t, filepath.Dir(otherDir), "clone", bareDir, otherDir)
	mustGit(t, otherDir, "config", "user.name", "Other")
	mustGit(t, otherDir, "config", "user.email", "other@example.com")
	writeFile(t, filepath.Join(otherDir, "README.md"), "upstream change\n")
	mustGit(t, otherDir, "add", "README.md")
	mustGit(t, otherDir, "commit", "-m", "upstream")
	mustGit(t, otherDir, "push", "origin", "main")
	upstreamHead := mustGit(t, otherDir, "rev-parse", "HEAD")

	var out bytes.Buffer
	var sawInputs []string
	err := runBump(bumpOptions{
		repo:   cloneDir,
		remote: "origin",
		branch: "main",
		inputs: []string{"tyler"},
	}, func(repo string, inputs []string) error {
		sawInputs = append([]string(nil), inputs...)
		if got := mustGit(t, repo, "rev-parse", "HEAD"); got != upstreamHead {
			t.Fatalf("expected fast-forwarded HEAD %s before updateFn, got %s", upstreamHead, got)
		}
		writeFile(t, filepath.Join(repo, "flake.lock"), `{"nodes":{"root":{},"tyler":{"locked":{"rev":"2222222222222222"}}},"version":7}`+"\n")
		return nil
	}, &out)
	if err != nil {
		t.Fatalf("runBump failed: %v", err)
	}
	if len(sawInputs) != 1 || sawInputs[0] != "tyler" {
		t.Fatalf("unexpected inputs passed to updateFn: %v", sawInputs)
	}
	if !strings.Contains(out.String(), "tyler: 111111111111 -> 222222222222") {
		t.Fatalf("expected lock delta summary in output, got:\n%s", out.String())
	}
}

func TestRunBumpRefusesDirtyTreeAndNonMainBranchAndDivergedMain(t *testing.T) {
	bareDir, cloneDir := setupRemoteAndClone(t)

	// 1. Non-main branch fails before running updateFn.
	mustGit(t, cloneDir, "checkout", "-b", "topic")
	err := runBump(bumpOptions{
		repo:   cloneDir,
		remote: "origin",
		branch: "main",
		inputs: []string{"tyler"},
	}, func(string, []string) error {
		t.Fatal("updateFn must not run on wrong branch")
		return nil
	}, &bytes.Buffer{})
	if err == nil || !strings.Contains(err.Error(), `"topic"`) {
		t.Fatalf("expected wrong branch error, got: %v", err)
	}
	mustGit(t, cloneDir, "checkout", "main")

	// 2. Dirty working tree fails before running updateFn.
	writeFile(t, filepath.Join(cloneDir, "flake.nix"), "{ outputs = { ... }: { dirty = true; }; }\n")
	err = runBump(bumpOptions{
		repo:   cloneDir,
		remote: "origin",
		branch: "main",
		inputs: []string{"tyler"},
	}, func(string, []string) error {
		t.Fatal("updateFn must not run on dirty tree")
		return nil
	}, &bytes.Buffer{})
	if err == nil || !strings.Contains(err.Error(), "dirty checkout") {
		t.Fatalf("expected dirty checkout error, got: %v", err)
	}
	mustGit(t, cloneDir, "checkout", "--", "flake.nix")

	// 3. Diverged local main fails --ff-only before running updateFn.
	otherDir := filepath.Join(t.TempDir(), "other2")
	mustGit(t, filepath.Dir(otherDir), "clone", bareDir, otherDir)
	mustGit(t, otherDir, "config", "user.name", "Other")
	mustGit(t, otherDir, "config", "user.email", "other@example.com")
	writeFile(t, filepath.Join(otherDir, "remote.txt"), "remote\n")
	mustGit(t, otherDir, "add", "remote.txt")
	mustGit(t, otherDir, "commit", "-m", "remote commit")
	mustGit(t, otherDir, "push", "origin", "main")

	writeFile(t, filepath.Join(cloneDir, "local.txt"), "local\n")
	mustGit(t, cloneDir, "add", "local.txt")
	mustGit(t, cloneDir, "commit", "-m", "local diverged commit")

	err = runBump(bumpOptions{
		repo:   cloneDir,
		remote: "origin",
		branch: "main",
		inputs: []string{"tyler"},
	}, func(string, []string) error {
		t.Fatal("updateFn must not run on diverged main")
		return nil
	}, &bytes.Buffer{})
	if err == nil || !strings.Contains(err.Error(), "cannot fast-forward") {
		t.Fatalf("expected cannot fast-forward error, got: %v", err)
	}
}

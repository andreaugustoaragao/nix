package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func mustGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-C", dir, "-c", "commit.gpgsign=false"}, args...)...)
	cmd.Env = append(os.Environ(),
		"GIT_CONFIG_NOSYSTEM=1",
		"GIT_CONFIG_GLOBAL=/dev/null",
		"GIT_AUTHOR_NAME=Test",
		"GIT_AUTHOR_EMAIL=test@example.com",
		"GIT_COMMITTER_NAME=Test",
		"GIT_COMMITTER_EMAIL=test@example.com",
	)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v failed: %v\n%s", args, err, string(out))
	}
	return string(out)
}

func initTestRepo(t *testing.T) string {
	t.Helper()
	repo := filepath.Join(t.TempDir(), "repo")
	if err := os.MkdirAll(repo, 0o755); err != nil {
		t.Fatal(err)
	}
	mustGit(t, repo, "init", "-b", "main")
	if err := os.WriteFile(filepath.Join(repo, ".gitignore"), []byte("*.ignored\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, "file.txt"), []byte("base\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	mustGit(t, repo, "add", ".")
	mustGit(t, repo, "commit", "-m", "initial")
	return repo
}

func TestDirtyWorktreeArchivesVerifiesAndRemoves(t *testing.T) {
	repo := initTestRepo(t)
	wt := filepath.Join(t.TempDir(), "wt-dirty")
	mustGit(t, repo, "worktree", "add", "-b", "feat/dirty", wt, "main")

	// Staged edit, unstaged edit, untracked file, ignored file, and symlink.
	if err := os.WriteFile(filepath.Join(wt, "file.txt"), []byte("staged\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	mustGit(t, wt, "add", "file.txt")
	if err := os.WriteFile(filepath.Join(wt, "file.txt"), []byte("unstaged\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(wt, "untracked.txt"), []byte("hello\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(wt, "secret.ignored"), []byte("ignored-data\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("untracked.txt", filepath.Join(wt, "link.txt")); err != nil {
		t.Fatal(err)
	}

	backupDir := filepath.Join(t.TempDir(), "backups")
	// Dry-run must leave worktree untouched.
	if rc := cmdRemove([]string{"--repo", repo, "--backup-dir", backupDir, "--dry-run", wt}); rc != 0 {
		t.Fatalf("dry-run failed with rc=%d", rc)
	}
	if _, err := os.Stat(wt); err != nil {
		t.Fatalf("dry-run removed worktree: %v", err)
	}

	// Real remove must archive, restore-verify, and remove.
	if rc := cmdRemove([]string{"--repo", repo, "--backup-dir", backupDir, wt}); rc != 0 {
		t.Fatalf("remove failed with rc=%d", rc)
	}
	if _, err := os.Stat(wt); !os.IsNotExist(err) {
		t.Fatalf("expected worktree %s to be removed", wt)
	}

	// Verify private backup directory contains restored files matching exact bytes.
	entries, err := os.ReadDir(backupDir)
	if err != nil || len(entries) != 1 {
		t.Fatalf("expected 1 backup dir in %s, got %v (err=%v)", backupDir, entries, err)
	}
	archiveDir := filepath.Join(backupDir, entries[0].Name())
	restoreDir := t.TempDir()
	if err := extractTar(filepath.Join(archiveDir, "worktree.tar"), restoreDir); err != nil {
		t.Fatalf("extract backup failed: %v", err)
	}
	for rel, want := range map[string]string{
		"file.txt":       "unstaged\n",
		"untracked.txt":  "hello\n",
		"secret.ignored": "ignored-data\n",
	} {
		got, err := os.ReadFile(filepath.Join(restoreDir, rel))
		if err != nil || string(got) != want {
			t.Errorf("restored %s: got %q (err=%v), want %q", rel, string(got), err, want)
		}
	}
	target, err := os.Readlink(filepath.Join(restoreDir, "link.txt"))
	if err != nil || target != "untracked.txt" {
		t.Errorf("restored symlink: got %q (err=%v), want untracked.txt", target, err)
	}
	stagedPatch, _ := os.ReadFile(filepath.Join(archiveDir, "staged.patch"))
	if !strings.Contains(string(stagedPatch), "+staged") {
		t.Errorf("expected staged.patch to contain +staged, got:\n%s", string(stagedPatch))
	}
}

func TestRefusesPrimaryAndActiveMergeHead(t *testing.T) {
	repo := initTestRepo(t)
	if rc := cmdRemove([]string{"--repo", repo, repo}); rc == 0 {
		t.Fatalf("expected refusal when removing primary checkout")
	}

	wt := filepath.Join(t.TempDir(), "wt-merge")
	mustGit(t, repo, "worktree", "add", "-b", "feat/merge", wt, "main")
	gitDir := strings.TrimSpace(mustGit(t, wt, "rev-parse", "--git-dir"))
	if !filepath.IsAbs(gitDir) {
		gitDir = filepath.Join(wt, gitDir)
	}
	if err := os.WriteFile(filepath.Join(gitDir, "MERGE_HEAD"), []byte("deadbeef\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	backupDir := filepath.Join(t.TempDir(), "backups")
	if rc := cmdRemove([]string{"--repo", repo, "--backup-dir", backupDir, wt}); rc == 0 {
		t.Fatalf("expected refusal when MERGE_HEAD is present")
	}
	if _, err := os.Stat(wt); err != nil {
		t.Fatalf("worktree with MERGE_HEAD was unexpectedly removed")
	}

	// Active Git operations must remain refused unconditionally (no bypass flag).
	if rc := cmdRemove([]string{"--repo", repo, "--backup-dir", backupDir, "--always-archive", wt}); rc == 0 {
		t.Fatalf("expected refusal even with --always-archive when MERGE_HEAD is present")
	}
	if _, err := os.Stat(wt); err != nil {
		t.Fatalf("worktree with MERGE_HEAD was unexpectedly removed")
	}
}

func TestFailsClosedWhenWorktreeAuditFails(t *testing.T) {
	repo := initTestRepo(t)
	wt := filepath.Join(t.TempDir(), "wt-broken")
	mustGit(t, repo, "worktree", "add", "-b", "feat/broken", wt, "main")
	if err := os.WriteFile(filepath.Join(wt, "unsaved.txt"), []byte("keep-me\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	// Corrupt the worktree's .git pointer so git status fails; remove must fail closed.
	if err := os.WriteFile(filepath.Join(wt, ".git"), []byte("gitdir: /nonexistent/path\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	backupDir := filepath.Join(t.TempDir(), "backups")
	if rc := cmdRemove([]string{"--repo", repo, "--backup-dir", backupDir, wt}); rc == 0 {
		t.Fatalf("expected fail-closed refusal when worktree git audit fails")
	}
	got, err := os.ReadFile(filepath.Join(wt, "unsaved.txt"))
	if err != nil || string(got) != "keep-me\n" {
		t.Fatalf("expected unsaved.txt preserved after failed audit, got %q (err=%v)", string(got), err)
	}
}

func TestCleanMergedWorktreeRemovesWithoutArchive(t *testing.T) {
	repo := initTestRepo(t)
	wt := filepath.Join(t.TempDir(), "wt-clean")
	mustGit(t, repo, "worktree", "add", "--detach", wt, "main")

	backupDir := filepath.Join(t.TempDir(), "backups")
	if rc := cmdRemove([]string{"--repo", repo, "--backup-dir", backupDir, wt}); rc != 0 {
		t.Fatalf("expected clean merged remove to succeed, got rc=%d", rc)
	}
	if _, err := os.Stat(wt); !os.IsNotExist(err) {
		t.Fatalf("expected clean worktree to be removed")
	}
	if _, err := os.Stat(backupDir); !os.IsNotExist(err) {
		t.Fatalf("expected no archive dir created for clean merged worktree")
	}
}

func TestUnmergedDetachedHeadPinsDurableRef(t *testing.T) {
	repo := initTestRepo(t)
	wt := filepath.Join(t.TempDir(), "wt-detached")
	mustGit(t, repo, "worktree", "add", "--detach", wt, "main")

	// Create two unmerged commits on detached HEAD.
	if err := os.WriteFile(filepath.Join(wt, "c1.txt"), []byte("commit-1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	mustGit(t, wt, "add", "c1.txt")
	mustGit(t, wt, "commit", "-m", "detached commit 1")
	c1 := strings.TrimSpace(mustGit(t, wt, "rev-parse", "HEAD"))

	if err := os.WriteFile(filepath.Join(wt, "c2.txt"), []byte("commit-2\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	mustGit(t, wt, "add", "c2.txt")
	mustGit(t, wt, "commit", "-m", "detached commit 2")
	c2 := strings.TrimSpace(mustGit(t, wt, "rev-parse", "HEAD"))

	backupDir := filepath.Join(t.TempDir(), "backups")
	if rc := cmdRemove([]string{"--repo", repo, "--backup-dir", backupDir, wt}); rc != 0 {
		t.Fatalf("expected detached remove with archive+pin to succeed, got rc=%d", rc)
	}

	entries, err := os.ReadDir(backupDir)
	if err != nil || len(entries) != 1 {
		t.Fatalf("expected 1 backup dir, got %v (err=%v)", entries, err)
	}
	pinBytes, err := os.ReadFile(filepath.Join(backupDir, entries[0].Name(), "pinned-ref.txt"))
	if err != nil {
		t.Fatalf("missing pinned-ref.txt: %v", err)
	}
	pinRef := strings.TrimSpace(string(pinBytes))
	if got := strings.TrimSpace(mustGit(t, repo, "rev-parse", "--verify", pinRef)); got != c2 {
		t.Fatalf("pinned ref %s resolved to %s, want %s", pinRef, got, c2)
	}
	// Confirm intermediate commit c1 is still reachable from the pinned ref.
	mustGit(t, repo, "merge-base", "--is-ancestor", c1, pinRef)
}

func TestRemoveDoesNotPruneUnrelatedMissingWorktree(t *testing.T) {
	repo := initTestRepo(t)
	wtRemove := filepath.Join(t.TempDir(), "wt-remove")
	wtAside := filepath.Join(t.TempDir(), "wt-aside")
	wtMoved := filepath.Join(t.TempDir(), "wt-moved")
	mustGit(t, repo, "worktree", "add", "--detach", wtRemove, "main")
	mustGit(t, repo, "worktree", "add", "--detach", wtAside, "main")

	// Temporarily move an unrelated linked checkout aside so its path is missing.
	if err := os.Rename(wtAside, wtMoved); err != nil {
		t.Fatal(err)
	}

	backupDir := filepath.Join(t.TempDir(), "backups")
	if rc := cmdRemove([]string{"--repo", repo, "--backup-dir", backupDir, wtRemove}); rc != 0 {
		t.Fatalf("expected clean remove of wtRemove to succeed, got rc=%d", rc)
	}

	entries, err := listWorktrees(repo)
	if err != nil {
		t.Fatal(err)
	}
	foundAside := false
	for _, e := range entries {
		if e.Path == wtAside {
			foundAside = true
		}
	}
	if !foundAside {
		t.Fatalf("unrelated missing worktree %s was unexpectedly pruned; entries=%+v", wtAside, entries)
	}
}

func TestRefusesMissingTargetEvenWithAlwaysArchive(t *testing.T) {
	repo := initTestRepo(t)
	wt := filepath.Join(t.TempDir(), "wt-missing")
	wtMoved := filepath.Join(t.TempDir(), "wt-moved")
	mustGit(t, repo, "worktree", "add", "--detach", wt, "main")

	if err := os.Rename(wt, wtMoved); err != nil {
		t.Fatal(err)
	}

	backupDir := filepath.Join(t.TempDir(), "backups")
	for _, extra := range [][]string{{}, {"--always-archive"}} {
		args := append([]string{"--repo", repo, "--backup-dir", backupDir}, extra...)
		args = append(args, wt)
		if rc := cmdRemove(args); rc == 0 {
			t.Fatalf("expected refusal for missing target with args %v", extra)
		}
	}

	entries, err := listWorktrees(repo)
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, e := range entries {
		if e.Path == wt {
			found = true
		}
	}
	if !found {
		t.Fatalf("missing target %s registration was unexpectedly removed; entries=%+v", wt, entries)
	}
}

func TestAbortsOnConcurrentEditBeforeRemove(t *testing.T) {
	repo := initTestRepo(t)
	wt := filepath.Join(t.TempDir(), "wt-race")
	mustGit(t, repo, "worktree", "add", "-b", "feat/race", wt, "main")
	if err := os.WriteFile(filepath.Join(wt, "work.txt"), []byte("v1\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	backupDir := filepath.Join(t.TempDir(), "backups")
	beforeFinalVerifyHook = func(wtPath string) {
		_ = os.WriteFile(filepath.Join(wtPath, "work.txt"), []byte("v2-late-edit\n"), 0o644)
	}
	t.Cleanup(func() { beforeFinalVerifyHook = nil })

	if rc := cmdRemove([]string{"--repo", repo, "--backup-dir", backupDir, wt}); rc == 0 {
		t.Fatalf("expected removal to abort after concurrent late edit")
	}
	got, err := os.ReadFile(filepath.Join(wt, "work.txt"))
	if err != nil || string(got) != "v2-late-edit\n" {
		t.Fatalf("expected late edit preserved on disk, got %q (err=%v)", string(got), err)
	}
}

func TestUnbornHeadWorktreeArchivesAndRemoves(t *testing.T) {
	repo := filepath.Join(t.TempDir(), "unborn-repo")
	if err := os.MkdirAll(repo, 0o755); err != nil {
		t.Fatal(err)
	}
	mustGit(t, repo, "init", "-b", "main")

	wt := filepath.Join(t.TempDir(), "wt-orphan")
	mustGit(t, repo, "worktree", "add", "--orphan", "-b", "chief/orphan", wt)
	if err := os.WriteFile(filepath.Join(wt, "draft.txt"), []byte("unborn-work\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	backupDir := filepath.Join(t.TempDir(), "backups")
	if rc := cmdRemove([]string{"--repo", repo, "--backup-dir", backupDir, wt}); rc != 0 {
		t.Fatalf("expected unborn-HEAD archive+remove to succeed, got rc=%d", rc)
	}
	if _, err := os.Stat(wt); !os.IsNotExist(err) {
		t.Fatalf("expected unborn-HEAD worktree to be removed")
	}
	entries, err := os.ReadDir(backupDir)
	if err != nil || len(entries) != 1 {
		t.Fatalf("expected 1 backup dir in %s, got %v (err=%v)", backupDir, entries, err)
	}
	restoreDir := t.TempDir()
	if err := extractTar(filepath.Join(backupDir, entries[0].Name(), "worktree.tar"), restoreDir); err != nil {
		t.Fatalf("extract backup failed: %v", err)
	}
	got, err := os.ReadFile(filepath.Join(restoreDir, "draft.txt"))
	if err != nil || string(got) != "unborn-work\n" {
		t.Fatalf("restored draft.txt: got %q (err=%v), want unborn-work", string(got), err)
	}
}

func TestUnbornHeadAbortsWhenSymbolicBranchSwitches(t *testing.T) {
	repo := filepath.Join(t.TempDir(), "unborn-switch-repo")
	if err := os.MkdirAll(repo, 0o755); err != nil {
		t.Fatal(err)
	}
	mustGit(t, repo, "init", "-b", "main")

	wt := filepath.Join(t.TempDir(), "wt-orphan-switch")
	mustGit(t, repo, "worktree", "add", "--orphan", "-b", "chief/orphan-a", wt)
	if err := os.WriteFile(filepath.Join(wt, "draft.txt"), []byte("keep\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	backupDir := filepath.Join(t.TempDir(), "backups")
	beforeFinalVerifyHook = func(wtPath string) {
		_ = exec.Command("git", "-C", wtPath, "symbolic-ref", "HEAD", "refs/heads/chief/orphan-b").Run()
	}
	t.Cleanup(func() { beforeFinalVerifyHook = nil })

	if rc := cmdRemove([]string{"--repo", repo, "--backup-dir", backupDir, wt}); rc == 0 {
		t.Fatalf("expected abort when unborn symbolic HEAD switched during backup")
	}
	got, err := os.ReadFile(filepath.Join(wt, "draft.txt"))
	if err != nil || string(got) != "keep\n" {
		t.Fatalf("expected checkout preserved after symbolic HEAD switch, got %q (err=%v)", string(got), err)
	}
}

func initRepoWithRemote(t *testing.T) (string, string) {
	t.Helper()
	remote := filepath.Join(t.TempDir(), "remote.git")
	mustGit(t, filepath.Dir(remote), "init", "--bare", "--initial-branch=main", remote)
	repo := initTestRepo(t)
	mustGit(t, repo, "remote", "add", "origin", remote)
	mustGit(t, repo, "push", "-u", "origin", "main")
	return repo, remote
}

func TestCleanPushedUpstreamWorktreeRemovesWithoutArchive(t *testing.T) {
	repo, _ := initRepoWithRemote(t)
	wt := filepath.Join(t.TempDir(), "wt-pushed")
	mustGit(t, repo, "worktree", "add", "-b", "feat/pushed", wt, "main")
	if err := os.WriteFile(filepath.Join(wt, "pushed.txt"), []byte("done\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	mustGit(t, wt, "add", "pushed.txt")
	mustGit(t, wt, "commit", "-m", "pushed commit")
	mustGit(t, wt, "push", "origin", "HEAD:refs/heads/main")
	// Local main remains behind origin/main, so entry.Head is only reachable via origin/main.
	mustGit(t, repo, "fetch", "origin", "main")

	entries, err := listWorktrees(repo)
	if err != nil || len(entries) != 2 {
		t.Fatalf("expected 2 worktrees, got %+v (err=%v)", entries, err)
	}
	audit := auditWorktree(repo, entries[1], false, entries[0].Branch)
	if audit.InMain || !audit.InUpstream {
		t.Fatalf("expected InMain=false, InUpstream=true, got %+v", audit)
	}

	backupDir := filepath.Join(t.TempDir(), "backups")
	if rc := cmdRemove([]string{"--repo", repo, "--backup-dir", backupDir, wt}); rc != 0 {
		t.Fatalf("expected upstream-pushed clean remove to succeed, got rc=%d", rc)
	}
	if _, err := os.Stat(wt); !os.IsNotExist(err) {
		t.Fatalf("expected worktree %s to be removed", wt)
	}
	if _, err := os.Stat(backupDir); !os.IsNotExist(err) {
		t.Fatalf("expected no archive dir created when commit is already in origin/main")
	}
}

func TestDirtyPushedUpstreamWorktreeStillArchives(t *testing.T) {
	repo, _ := initRepoWithRemote(t)
	wt := filepath.Join(t.TempDir(), "wt-pushed-dirty")
	mustGit(t, repo, "worktree", "add", "-b", "feat/pushed-dirty", wt, "main")
	if err := os.WriteFile(filepath.Join(wt, "pushed.txt"), []byte("done\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	mustGit(t, wt, "add", "pushed.txt")
	mustGit(t, wt, "commit", "-m", "pushed commit")
	mustGit(t, wt, "push", "origin", "HEAD:refs/heads/main")
	mustGit(t, repo, "fetch", "origin", "main")
	if err := os.WriteFile(filepath.Join(wt, "uncommitted.txt"), []byte("keep\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	backupDir := filepath.Join(t.TempDir(), "backups")
	if rc := cmdRemove([]string{"--repo", repo, "--backup-dir", backupDir, wt}); rc != 0 {
		t.Fatalf("expected dirty upstream-pushed archive+remove to succeed, got rc=%d", rc)
	}
	entries, err := os.ReadDir(backupDir)
	if err != nil || len(entries) != 1 {
		t.Fatalf("expected 1 backup dir for dirty upstream worktree, got %v (err=%v)", entries, err)
	}
}

func TestDetachedUpstreamRewindRemainsReachableAfterFetchPruneAndGC(t *testing.T) {
	repo, remote := initRepoWithRemote(t)
	initial := strings.TrimSpace(mustGit(t, repo, "rev-parse", "main"))

	peer := filepath.Join(t.TempDir(), "peer")
	mustGit(t, filepath.Dir(peer), "clone", remote, peer)
	if err := os.WriteFile(filepath.Join(peer, "rewound.txt"), []byte("ephemeral\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	mustGit(t, peer, "add", "rewound.txt")
	mustGit(t, peer, "commit", "-m", "commit later rewound")
	mustGit(t, peer, "push", "origin", "main")

	// Repo fetches origin/main (local main stays behind at initial), then opens a clean detached worktree there.
	mustGit(t, repo, "fetch", "origin", "main")
	wt := filepath.Join(t.TempDir(), "wt-detached-upstream")
	mustGit(t, repo, "worktree", "add", "--detach", wt, "origin/main")
	detachedHead := strings.TrimSpace(mustGit(t, wt, "rev-parse", "HEAD"))
	if detachedHead == initial {
		t.Fatalf("expected detached worktree ahead of initial commit")
	}

	// Peer rewinds origin/main back to initial before cleanup runs (cached origin/main in repo is now stale).
	mustGit(t, peer, "reset", "--hard", initial)
	mustGit(t, peer, "push", "--force", "origin", "main")

	backupDir := filepath.Join(t.TempDir(), "backups")
	if rc := cmdRemove([]string{"--repo", repo, "--backup-dir", backupDir, wt}); rc != 0 {
		t.Fatalf("expected detached upstream remove to succeed, got rc=%d", rc)
	}

	// Next fetch/prune + aggressive GC must not collect detachedHead.
	mustGit(t, repo, "fetch", "--prune", "origin")
	if got := strings.TrimSpace(mustGit(t, repo, "rev-parse", "origin/main")); got != initial {
		t.Fatalf("expected origin/main rewound to %s, got %s", initial, got)
	}
	mustGit(t, repo, "reflog", "expire", "--expire=now", "--all")
	mustGit(t, repo, "gc", "--prune=now")

	mustGit(t, repo, "cat-file", "-e", detachedHead+"^{commit}")
	entries, err := os.ReadDir(backupDir)
	if err != nil || len(entries) != 1 {
		t.Fatalf("expected 1 backup dir with pin receipt, got %v (err=%v)", entries, err)
	}
	pinBytes, err := os.ReadFile(filepath.Join(backupDir, entries[0].Name(), "pinned-ref.txt"))
	if err != nil {
		t.Fatalf("missing pinned-ref.txt: %v", err)
	}
	pinRef := strings.TrimSpace(string(pinBytes))
	if got := strings.TrimSpace(mustGit(t, repo, "rev-parse", "--verify", pinRef)); got != detachedHead {
		t.Fatalf("pinned ref %s resolved to %s, want %s", pinRef, got, detachedHead)
	}
}

func TestRemoveDryRunAfterPositionalArgDoesNotDelete(t *testing.T) {
	repo := initTestRepo(t)
	wt := filepath.Join(t.TempDir(), "wt-dryrun")
	mustGit(t, repo, "worktree", "add", "-b", "feat-dry", wt, "main")

	rc := cmdRemove([]string{"--repo", repo, wt, "--dry-run"})
	if rc != 0 {
		t.Fatalf("expected dry-run after positional arg to succeed, got rc=%d", rc)
	}
	if _, err := os.Stat(wt); err != nil {
		t.Fatalf("expected worktree %s to remain intact after --dry-run, got err=%v", wt, err)
	}
}

func TestArchiveExcludesBuildDirsButKeepsSourceAndIgnoredFiles(t *testing.T) {
	repo := initTestRepo(t)
	wt := filepath.Join(t.TempDir(), "wt-build-dirs")
	mustGit(t, repo, "worktree", "add", "-b", "feat/build-dirs", wt, "main")

	// Regenerable build/cache directories that must be excluded from worktree.tar.
	excludedFiles := []string{
		"target/debug/app",
		"web/node_modules/pkg/index.js",
		".next/cache/chunk.js",
		"foo-cargo-cache/debug/dep.rlib",
	}
	for _, rel := range excludedFiles {
		full := filepath.Join(wt, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte("big-build-artifact"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	// Non-build untracked and ignored files must still be archived and verified.
	if err := os.WriteFile(filepath.Join(wt, "notes.txt"), []byte("keep-me\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(wt, "secret.ignored"), []byte("keep-ignored\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	backupDir := filepath.Join(t.TempDir(), "backups")
	if rc := cmdRemove([]string{"--repo", repo, "--backup-dir", backupDir, wt}); rc != 0 {
		t.Fatalf("remove failed with rc=%d", rc)
	}
	if _, err := os.Stat(wt); !os.IsNotExist(err) {
		t.Fatalf("worktree was not removed: %v", err)
	}

	entries, err := os.ReadDir(backupDir)
	if err != nil || len(entries) != 1 {
		t.Fatalf("expected 1 backup dir, got %v (err=%v)", entries, err)
	}
	restoreDir := t.TempDir()
	if err := extractTar(filepath.Join(backupDir, entries[0].Name(), "worktree.tar"), restoreDir); err != nil {
		t.Fatalf("extract backup failed: %v", err)
	}
	for _, rel := range excludedFiles {
		if _, err := os.Stat(filepath.Join(restoreDir, filepath.FromSlash(rel))); !os.IsNotExist(err) {
			t.Errorf("expected build artifact %s to be excluded from archive", rel)
		}
	}
	for rel, want := range map[string]string{
		"notes.txt":      "keep-me\n",
		"secret.ignored": "keep-ignored\n",
	} {
		got, err := os.ReadFile(filepath.Join(restoreDir, rel))
		if err != nil || string(got) != want {
			t.Errorf("restored %s: got %q (err=%v), want %q", rel, string(got), err, want)
		}
	}
}

func TestPruneOldBackups(t *testing.T) {
	root := t.TempDir()
	for _, name := range []string{"2026-12-01", "2026-12-06", "2026-12-07", "2026-12-20", "keep-non-date"} {
		if err := os.MkdirAll(filepath.Join(root, name), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(root, "2026-01-01"), []byte("file"), 0o600); err != nil {
		t.Fatal(err)
	}

	now := time.Date(2026, 12, 21, 15, 30, 0, 0, time.UTC)
	pruned, err := pruneOldBackups(root, 14, now)
	if err != nil {
		t.Fatalf("pruneOldBackups failed: %v", err)
	}
	if pruned != 2 {
		t.Fatalf("expected 2 pruned dirs, got %d", pruned)
	}
	for _, gone := range []string{"2026-12-01", "2026-12-06"} {
		if _, err := os.Stat(filepath.Join(root, gone)); !os.IsNotExist(err) {
			t.Errorf("expected %s to be pruned", gone)
		}
	}
	for _, kept := range []string{"2026-12-07", "2026-12-20", "keep-non-date", "2026-01-01"} {
		if _, err := os.Stat(filepath.Join(root, kept)); err != nil {
			t.Errorf("expected %s to be kept, got err=%v", kept, err)
		}
	}
}

func TestRemoveAutoPrunesDefaultBackupRoot(t *testing.T) {
	stateHome := t.TempDir()
	t.Setenv("XDG_STATE_HOME", stateHome)

	backupsRoot := filepath.Join(stateHome, "worktree-backups")
	oldDay := time.Now().AddDate(0, 0, -30).Format("2006-01-02")
	recentDay := time.Now().AddDate(0, 0, -2).Format("2006-01-02")
	for _, day := range []string{oldDay, recentDay} {
		if err := os.MkdirAll(filepath.Join(backupsRoot, day), 0o700); err != nil {
			t.Fatal(err)
		}
	}

	repo := initTestRepo(t)
	wt := filepath.Join(t.TempDir(), "wt-autoprune")
	mustGit(t, repo, "worktree", "add", "-b", "feat/autoprune", wt, "main")
	if err := os.WriteFile(filepath.Join(wt, "dirty.txt"), []byte("x\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	if rc := cmdRemove([]string{"--repo", repo, wt}); rc != 0 {
		t.Fatalf("remove failed with rc=%d", rc)
	}
	if _, err := os.Stat(filepath.Join(backupsRoot, oldDay)); !os.IsNotExist(err) {
		t.Errorf("expected old backup day %s to be auto-pruned", oldDay)
	}
	if _, err := os.Stat(filepath.Join(backupsRoot, recentDay)); err != nil {
		t.Errorf("expected recent backup day %s to be kept: %v", recentDay, err)
	}
}

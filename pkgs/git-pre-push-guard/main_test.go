package main

import (
	"bytes"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

const zeroOID = "0000000000000000000000000000000000000000"

func gitTest(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
	cmd.Env = append(os.Environ(), "GIT_OPTIONAL_LOCKS=0", "GIT_CONFIG_GLOBAL=/dev/null")
	var out bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &out
	if err := cmd.Run(); err != nil {
		t.Fatalf("git -C %s %s failed: %v\n%s", dir, strings.Join(args, " "), err, out.String())
	}
	return strings.TrimSpace(out.String())
}

func initRepoWithCommit(t *testing.T) (repoDir, baseOID string) {
	t.Helper()
	repoDir = t.TempDir()
	gitTest(t, repoDir, "init", "-b", "main")
	gitTest(t, repoDir, "config", "core.hooksPath", "/dev/null")
	gitTest(t, repoDir, "config", "user.name", "Test User")
	gitTest(t, repoDir, "config", "user.email", "test@example.com")
	writeAndCommit(t, repoDir, "README.md", "base\n", "init")
	baseOID = gitTest(t, repoDir, "rev-parse", "HEAD")
	return repoDir, baseOID
}

func writeAndCommit(t *testing.T, repoDir, relPath, content, message string) string {
	t.Helper()
	full := filepath.Join(repoDir, relPath)
	if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
		t.Fatalf("write %s: %v", full, err)
	}
	gitTest(t, repoDir, "add", relPath)
	gitTest(t, repoDir, "commit", "-m", message)
	return gitTest(t, repoDir, "rev-parse", "HEAD")
}

func TestAllowsFastForwardPush(t *testing.T) {
	repo, baseOID := initRepoWithCommit(t)
	tipOID := writeAndCommit(t, repo, "a.txt", "a\n", "add a")

	input := fmt.Sprintf("refs/heads/main %s refs/heads/main %s\n", tipOID, baseOID)
	var stderr bytes.Buffer
	if err := run([]string{"-C", repo, "origin"}, strings.NewReader(input), &stderr); err != nil {
		t.Fatalf("expected fast-forward push to succeed, got error: %v", err)
	}
}

func TestAllowsNoOpAndEmptyStdin(t *testing.T) {
	repo, baseOID := initRepoWithCommit(t)
	var stderr bytes.Buffer
	if err := run([]string{"-C", repo, "origin"}, strings.NewReader("\n"), &stderr); err != nil {
		t.Fatalf("expected empty stdin to succeed, got error: %v", err)
	}

	input := fmt.Sprintf("refs/heads/main %s refs/heads/main %s\n", baseOID, baseOID)
	if err := run([]string{"-C", repo, "origin"}, strings.NewReader(input), &stderr); err != nil {
		t.Fatalf("expected no-op push to succeed, got error: %v", err)
	}
}

func TestAllowsNewBranchAndTagPush(t *testing.T) {
	repo, baseOID := initRepoWithCommit(t)
	input := fmt.Sprintf(
		"refs/heads/feature %s refs/heads/feature %s\nrefs/tags/v0.1.0 %s refs/tags/v0.1.0 %s\n",
		baseOID, zeroOID, baseOID, zeroOID,
	)
	var stderr bytes.Buffer
	if err := run([]string{"-C", repo, "origin"}, strings.NewReader(input), &stderr); err != nil {
		t.Fatalf("expected new branch and tag push to succeed, got error: %v", err)
	}
}

func TestBlocksProtectedMainDeletionAllowsTopicDeletion(t *testing.T) {
	repo, baseOID := initRepoWithCommit(t)
	var stderr bytes.Buffer

	delMain := fmt.Sprintf("(delete) %s refs/heads/main %s\n", zeroOID, baseOID)
	err := run([]string{"-C", repo, "origin"}, strings.NewReader(delMain), &stderr)
	if err == nil || !strings.Contains(err.Error(), "refusing deletion of protected branch origin/main") {
		t.Fatalf("expected protected main deletion error, got: %v", err)
	}

	delTopic := fmt.Sprintf("(delete) %s refs/heads/topic %s\n", zeroOID, baseOID)
	if err := run([]string{"-C", repo, "origin"}, strings.NewReader(delTopic), &stderr); err != nil {
		t.Fatalf("expected topic deletion to succeed, got: %v", err)
	}
}

func TestBlocksMissingRemoteCommit(t *testing.T) {
	repo, baseOID := initRepoWithCommit(t)
	missingOID := "1111111111111111111111111111111111111111"
	input := fmt.Sprintf("refs/heads/main %s refs/heads/main %s\n", baseOID, missingOID)
	var stderr bytes.Buffer
	err := run([]string{"-C", repo, "origin"}, strings.NewReader(input), &stderr)
	if err == nil || !strings.Contains(err.Error(), "commit not present locally") || !strings.Contains(err.Error(), "git fetch origin && git rebase origin/main") {
		t.Fatalf("expected missing remote commit guidance, got: %v", err)
	}
}

func TestBlocksDivergedPushAndReportsCherryDuplicates(t *testing.T) {
	repo, baseOID := initRepoWithCommit(t)

	// Local branch gets a commit whose patch will also exist on remote, plus a unique local commit.
	dupLocalOID := writeAndCommit(t, repo, "shared.txt", "same patch\n", "shared patch local")
	localTipOID := writeAndCommit(t, repo, "local.txt", "local only\n", "unique local")

	// Diverged remote branch from base: has a remote-only commit first so the
	// cherry-picked shared patch gets a distinct parent/commit OID while keeping
	// the exact same diff (patch-id).
	gitTest(t, repo, "checkout", "-b", "remote-sim", baseOID)
	writeAndCommit(t, repo, "remote.txt", "remote only\n", "unique remote")
	gitTest(t, repo, "cherry-pick", dupLocalOID)
	remoteTipOID := gitTest(t, repo, "rev-parse", "HEAD")

	// Return to main and attempt push against remoteTipOID.
	gitTest(t, repo, "checkout", "main")
	input := fmt.Sprintf("refs/heads/main %s refs/heads/main %s\n", localTipOID, remoteTipOID)
	var stderr bytes.Buffer
	err := run([]string{"-C", repo, "origin"}, strings.NewReader(input), &stderr)
	if err == nil {
		t.Fatal("expected diverged push to fail")
	}
	msg := err.Error()
	for _, want := range []string{
		"refusing non-fast-forward/diverged push to origin/main",
		"ahead 2, behind 2 (1 patch-equivalent already on remote, 1 unique local)",
		"git fetch origin && git cherry -v origin/main refs/heads/main",
	} {
		if !strings.Contains(msg, want) {
			t.Fatalf("expected %q in error output, got:\n%s", want, msg)
		}
	}
}

func TestEndToEndGitPushHook(t *testing.T) {
	binDir := t.TempDir()
	binPath := filepath.Join(binDir, "git-pre-push-guard")
	buildCmd := exec.Command("go", "build", "-o", binPath, ".")
	if out, err := buildCmd.CombinedOutput(); err != nil {
		t.Fatalf("go build failed: %v\n%s", err, string(out))
	}

	bareDir := filepath.Join(t.TempDir(), "remote.git")
	bareCmd := exec.Command("git", "init", "--bare", "-b", "main", bareDir)
	if out, err := bareCmd.CombinedOutput(); err != nil {
		t.Fatalf("git init --bare failed: %v\n%s", err, string(out))
	}

	seedDir, _ := initRepoWithCommit(t)
	gitTest(t, seedDir, "remote", "add", "origin", bareDir)
	gitTest(t, seedDir, "push", "-u", "origin", "main")

	localDir := filepath.Join(t.TempDir(), "local")
	cloneLocal := exec.Command("git", "clone", "-c", "core.hooksPath=/dev/null", bareDir, localDir)
	if out, err := cloneLocal.CombinedOutput(); err != nil {
		t.Fatalf("clone local failed: %v\n%s", err, string(out))
	}
	gitTest(t, localDir, "config", "user.name", "Local User")
	gitTest(t, localDir, "config", "user.email", "local@example.com")

	upstreamDir := filepath.Join(t.TempDir(), "upstream")
	cloneUp := exec.Command("git", "clone", "-c", "core.hooksPath=/dev/null", bareDir, upstreamDir)
	if out, err := cloneUp.CombinedOutput(); err != nil {
		t.Fatalf("clone upstream failed: %v\n%s", err, string(out))
	}
	gitTest(t, upstreamDir, "config", "user.name", "Upstream User")
	gitTest(t, upstreamDir, "config", "user.email", "upstream@example.com")

	// Install .githooks/pre-push in localDir using the compiled binary.
	hookDir := filepath.Join(localDir, ".githooks")
	if err := os.MkdirAll(hookDir, 0o755); err != nil {
		t.Fatalf("mkdir hookDir: %v", err)
	}
	shPath, err := exec.LookPath("sh")
	if err != nil {
		shPath = "/bin/sh"
	}
	hookScript := fmt.Sprintf("#!%s\nexec %q \"$@\"\n", shPath, binPath)
	if err := os.WriteFile(filepath.Join(hookDir, "pre-push"), []byte(hookScript), 0o755); err != nil {
		t.Fatalf("write pre-push hook: %v", err)
	}
	gitTest(t, localDir, "config", "core.hooksPath", ".githooks")

	// 1. Fast-forward push succeeds through the real hook.
	ffOID := writeAndCommit(t, localDir, "ff.txt", "ff\n", "fast forward")
	gitTest(t, localDir, "push", "origin", "main")
	if got := gitTest(t, bareDir, "rev-parse", "refs/heads/main"); got != ffOID {
		t.Fatalf("expected bare main at %s after fast-forward push, got %s", ffOID, got)
	}

	// 2. Upstream advances bare remote, local adds a diverged commit and fetches.
	gitTest(t, upstreamDir, "pull", "--ff-only", "origin", "main")
	remoteOID := writeAndCommit(t, upstreamDir, "upstream.txt", "up\n", "upstream commit")
	gitTest(t, upstreamDir, "push", "origin", "main")

	writeAndCommit(t, localDir, "local.txt", "loc\n", "diverged local commit")
	gitTest(t, localDir, "fetch", "origin")

	// Even with --force, .githooks/pre-push must reject a diverged push and keep remote untouched.
	pushCmd := exec.Command("git", "-C", localDir, "push", "--force", "origin", "main")
	pushCmd.Env = append(os.Environ(), "GIT_CONFIG_GLOBAL=/dev/null")
	out, err := pushCmd.CombinedOutput()
	if err == nil {
		t.Fatalf("expected forced diverged push via hook to fail, succeeded:\n%s", string(out))
	}
	if !strings.Contains(string(out), "pre-push guard: refusing non-fast-forward/diverged push to origin/main") {
		t.Fatalf("expected pre-push guard error message, got:\n%s", string(out))
	}
	if got := gitTest(t, bareDir, "rev-parse", "refs/heads/main"); got != remoteOID {
		t.Fatalf("bare main should remain untouched at %s, got %s", remoteOID, got)
	}

	// Protected branch deletion via hook must also fail cleanly.
	delCmd := exec.Command("git", "-C", localDir, "push", "origin", ":main")
	delCmd.Env = append(os.Environ(), "GIT_CONFIG_GLOBAL=/dev/null")
	delOut, delErr := delCmd.CombinedOutput()
	if delErr == nil {
		t.Fatalf("expected main deletion via hook to fail, succeeded:\n%s", string(delOut))
	}
	if !strings.Contains(string(delOut), "refusing deletion of protected branch origin/main") {
		t.Fatalf("expected protected branch deletion guard error, got:\n%s", string(delOut))
	}
	if got := gitTest(t, bareDir, "rev-parse", "refs/heads/main"); got != remoteOID {
		t.Fatalf("bare main should remain untouched at %s after deletion attempt, got %s", remoteOID, got)
	}
}

func recordingCheck(t *testing.T, got *[]string) flakeCheckFunc {
	t.Helper()
	return func(repoDir, oid string, stderr io.Writer) error {
		*got = append(*got, oid)
		return nil
	}
}

func TestFlakeCheckRunsOncePerDistinctPublishedCommit(t *testing.T) {
	repo, baseOID := initRepoWithCommit(t)
	tipOID := writeAndCommit(t, repo, "a.txt", "a\n", "add a")
	otherOID := writeAndCommit(t, repo, "b.txt", "b\n", "add b")

	var checked []string
	input := fmt.Sprintf(
		"refs/heads/main %s refs/heads/main %s\nrefs/tags/v0.1.0 %s refs/tags/v0.1.0 %s\nrefs/heads/feature %s refs/heads/feature %s\n",
		otherOID, baseOID,
		otherOID, zeroOID,
		tipOID, zeroOID,
	)
	var stderr bytes.Buffer
	if err := runWith([]string{"-C", repo, "origin"}, strings.NewReader(input), &stderr, recordingCheck(t, &checked)); err != nil {
		t.Fatalf("expected publish to reach flake check, got: %v", err)
	}
	if strings.Join(checked, ",") != otherOID+","+tipOID {
		t.Fatalf("expected distinct tips %s then %s, got %v", otherOID, tipOID, checked)
	}
}

func TestFlakeCheckSkipsNoOpDeletionAndDiverged(t *testing.T) {
	repo, baseOID := initRepoWithCommit(t)
	localOID := writeAndCommit(t, repo, "a.txt", "a\n", "local")
	gitTest(t, repo, "checkout", "-b", "remote-sim", baseOID)
	remoteOID := writeAndCommit(t, repo, "b.txt", "b\n", "remote")
	gitTest(t, repo, "checkout", "main")

	var checked []string
	check := recordingCheck(t, &checked)
	var stderr bytes.Buffer

	noOp := fmt.Sprintf("refs/heads/main %s refs/heads/main %s\n(delete) %s refs/heads/topic %s\n", baseOID, baseOID, zeroOID, baseOID)
	if err := runWith([]string{"-C", repo, "origin"}, strings.NewReader(noOp), &stderr, check); err != nil {
		t.Fatalf("expected no-op and topic deletion to succeed, got: %v", err)
	}
	if len(checked) != 0 {
		t.Fatalf("expected no flake check, got %v", checked)
	}

	diverged := fmt.Sprintf("refs/heads/main %s refs/heads/main %s\n", localOID, remoteOID)
	err := runWith([]string{"-C", repo, "origin"}, strings.NewReader(diverged), &stderr, check)
	if err == nil || !strings.Contains(err.Error(), "refusing non-fast-forward/diverged push") {
		t.Fatalf("expected diverged push to fail before flake check, got: %v", err)
	}
	if len(checked) != 0 {
		t.Fatalf("flake check ran for a rejected push: %v", checked)
	}
}

func TestFlakeCheckErrorBlocksPush(t *testing.T) {
	repo, baseOID := initRepoWithCommit(t)
	tipOID := writeAndCommit(t, repo, "a.txt", "a\n", "add a")
	input := fmt.Sprintf("refs/heads/main %s refs/heads/main %s\n", tipOID, baseOID)
	var stderr bytes.Buffer
	err := runWith([]string{"-C", repo, "origin"}, strings.NewReader(input), &stderr, func(string, string, io.Writer) error {
		return fmt.Errorf("eval failed")
	})
	if err == nil || !strings.Contains(err.Error(), "nix flake check failed for "+tipOID[:7]) || !strings.Contains(err.Error(), "eval failed") {
		t.Fatalf("expected flake check failure to block the push, got: %v", err)
	}
}

func TestPrePushHookExecsBuiltGuardWithStdin(t *testing.T) {
	hook, err := filepath.Abs(filepath.Join("..", "..", ".githooks", "pre-push"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(hook); err != nil {
		t.Skip("hook script is outside the package source")
	}

	logDir := t.TempDir()
	bin := t.TempDir()
	guardRoot := t.TempDir()
	if err := os.MkdirAll(filepath.Join(guardRoot, "bin"), 0o755); err != nil {
		t.Fatal(err)
	}
	guardScript := fmt.Sprintf("#!/bin/sh\ncat > %q\n", filepath.Join(logDir, "guard-stdin"))
	if err := os.WriteFile(filepath.Join(guardRoot, "bin", "git-pre-push-guard"), []byte(guardScript), 0o755); err != nil {
		t.Fatal(err)
	}
	nixScript := fmt.Sprintf(`#!/bin/sh
printf '%%s\n' "$*" >> %q
if [ "$1" = build ]; then
  cat > %q
  printf '%%s\n' %q
  exit 0
fi
echo "unexpected nix args: $*" >&2
exit 1
`, filepath.Join(logDir, "args"), filepath.Join(logDir, "build-stdin"), guardRoot)
	if err := os.WriteFile(filepath.Join(bin, "nix"), []byte(nixScript), 0o755); err != nil {
		t.Fatal(err)
	}
	if catPath, err := exec.LookPath("cat"); err == nil {
		_ = os.Symlink(catPath, filepath.Join(bin, "cat"))
	}
	payload := "refs/heads/main abc refs/heads/main def\n"
	cmd := exec.Command(hook, "origin", "git@example.com:repo.git")
	cmd.Dir = t.TempDir()
	cmd.Env = append(os.Environ(), "PATH="+bin+string(os.PathListSeparator)+"/usr/bin"+string(os.PathListSeparator)+"/bin")
	cmd.Stdin = strings.NewReader(payload)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("hook failed: %v\n%s", err, out)
	}
	args, err := os.ReadFile(filepath.Join(logDir, "args"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(args), "--print-out-paths") || strings.Contains(string(args), "run") {
		t.Fatalf("expected nix build --print-out-paths and no nix run, args:\n%s", args)
	}
	buildStdin, err := os.ReadFile(filepath.Join(logDir, "build-stdin"))
	if err != nil {
		t.Fatal(err)
	}
	if len(buildStdin) != 0 {
		t.Fatalf("nix build saw pre-push stdin:\n%s", buildStdin)
	}
	guardStdin, err := os.ReadFile(filepath.Join(logDir, "guard-stdin"))
	if err != nil {
		t.Fatal(err)
	}
	if string(guardStdin) != payload {
		t.Fatalf("guard stdin = %q, want %q", guardStdin, payload)
	}
}

func TestDefaultFlakeCheckSkipsRepoWithoutFlake(t *testing.T) {
	repo, oid := initRepoWithCommit(t)
	bin := t.TempDir()
	if err := os.WriteFile(filepath.Join(bin, "nix"), []byte("#!/bin/sh\nexit 99\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	var stderr bytes.Buffer
	if err := defaultFlakeCheck(repo, oid, &stderr); err != nil {
		t.Fatalf("repo without flake.nix should skip nix, got: %v", err)
	}
}

func TestDefaultFlakeCheckRunsNixInCleanCheckout(t *testing.T) {
	repo, _ := initRepoWithCommit(t)
	oid := writeAndCommit(t, repo, "flake.nix", "{ }\n", "add flake")
	logPath := filepath.Join(t.TempDir(), "nix.log")
	bin := t.TempDir()
	script := fmt.Sprintf("#!/bin/sh\nprintf '%%s\\n' \"$*\" > %q\ngit rev-parse HEAD >> %q\ngit status --porcelain >> %q\n", logPath, logPath, logPath)
	if err := os.WriteFile(filepath.Join(bin, "nix"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))

	var stderr bytes.Buffer
	if err := defaultFlakeCheck(repo, oid, &stderr); err != nil {
		t.Fatalf("default flake check: %v\n%s", err, stderr.String())
	}
	if !strings.Contains(stderr.String(), "nix flake check at "+oid[:7]) {
		t.Fatalf("expected progress line, got: %s", stderr.String())
	}
	logBytes, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSuffix(string(logBytes), "\n"), "\n")
	if len(lines) != 2 || lines[0] != "run .#nix-flake-check" || lines[1] != oid {
		t.Fatalf("expected nix to run in a clean checkout of %s, log:\n%s", oid, logBytes)
	}

	failBin := t.TempDir()
	if err := os.WriteFile(filepath.Join(failBin, "nix"), []byte("#!/bin/sh\nexit 1\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", failBin+string(os.PathListSeparator)+os.Getenv("PATH"))
	err = defaultFlakeCheck(repo, oid, &stderr)
	if err == nil || !strings.Contains(err.Error(), "nix run .#nix-flake-check") {
		t.Fatalf("expected nix failure, got: %v", err)
	}
}

func TestRejectsStaleRemoteTipBeforeFlakeCheck(t *testing.T) {
	bareDir := filepath.Join(t.TempDir(), "remote.git")
	if out, err := exec.Command("git", "init", "--bare", "-b", "main", bareDir).CombinedOutput(); err != nil {
		t.Fatalf("git init --bare failed: %v\n%s", err, out)
	}

	seedDir, baseOID := initRepoWithCommit(t)
	gitTest(t, seedDir, "remote", "add", "origin", bareDir)
	gitTest(t, seedDir, "push", "-u", "origin", "main")

	localDir := filepath.Join(t.TempDir(), "local")
	if out, err := exec.Command("git", "clone", "-c", "core.hooksPath=/dev/null", bareDir, localDir).CombinedOutput(); err != nil {
		t.Fatalf("clone local failed: %v\n%s", err, out)
	}
	gitTest(t, localDir, "config", "user.name", "Local User")
	gitTest(t, localDir, "config", "user.email", "local@example.com")
	localOID := writeAndCommit(t, localDir, "local.txt", "local\n", "local commit")

	otherDir := filepath.Join(t.TempDir(), "other")
	if out, err := exec.Command("git", "clone", "-c", "core.hooksPath=/dev/null", bareDir, otherDir).CombinedOutput(); err != nil {
		t.Fatalf("clone other failed: %v\n%s", err, out)
	}
	gitTest(t, otherDir, "config", "user.name", "Other User")
	gitTest(t, otherDir, "config", "user.email", "other@example.com")
	movedOID := writeAndCommit(t, otherDir, "other.txt", "moved\n", "remote moved")
	gitTest(t, otherDir, "push", "origin", "main")

	var checked []string
	input := fmt.Sprintf("refs/heads/main %s refs/heads/main %s\n", localOID, baseOID)
	var stderr bytes.Buffer
	err := runWith([]string{"-C", localDir, "origin", bareDir}, strings.NewReader(input), &stderr, recordingCheck(t, &checked))
	if err == nil {
		t.Fatal("expected stale remote tip check to fail before flake check")
	}
	if !strings.Contains(err.Error(), "remote moved on origin/main before flake check") || !strings.Contains(err.Error(), movedOID[:7]) {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(checked) != 0 {
		t.Fatalf("flake check ran despite stale remote tip: %v", checked)
	}
}

func TestRejectsRemoteMovedDuringFlakeCheck(t *testing.T) {
	repo, baseOID := initRepoWithCommit(t)
	tipOID := writeAndCommit(t, repo, "a.txt", "a\n", "add a")
	movedOID := "1111111111111111111111111111111111111111"

	calls := 0
	lsRemote := func(_, _, _ string) (string, error) {
		calls++
		if calls == 1 {
			return baseOID, nil
		}
		return movedOID, nil
	}
	var checked []string
	input := fmt.Sprintf("refs/heads/main %s refs/heads/main %s\n", tipOID, baseOID)
	var stderr bytes.Buffer
	err := runWithDeps([]string{"-C", repo, "origin", "https://example.invalid/repo.git"}, strings.NewReader(input), &stderr, recordingCheck(t, &checked), lsRemote)
	if err == nil {
		t.Fatal("expected post-flakeCheck remote tip check to fail when remote moved")
	}
	if !strings.Contains(err.Error(), "remote moved on origin/main") || !strings.Contains(err.Error(), movedOID[:7]) {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(checked) != 1 || checked[0] != tipOID {
		t.Fatalf("expected flake check to run once before second tip check, got %v", checked)
	}
}

// Package main implements the Git pre-push hook guard that blocks
// non-fast-forward or diverged branch pushes and protected branch deletions.
// After those checks pass, it runs `nix run .#nix-flake-check` in a clean
// checkout of each distinct commit being published, when that commit
// contains flake.nix.
package main

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
)

type flakeCheckFunc func(repoDir, oid string, stderr io.Writer) error
type lsRemoteFunc func(repoDir, remoteTarget, ref string) (string, error)

type pushUpdate struct {
	LocalRef  string
	LocalOID  string
	RemoteRef string
	RemoteOID string
}

func isZeroOID(oid string) bool {
	if len(oid) < 40 {
		return false
	}
	for i := range len(oid) {
		if oid[i] != '0' {
			return false
		}
	}
	return true
}

func shortOID(oid string) string {
	if len(oid) <= 7 {
		return oid
	}
	return oid[:7]
}

func gitOutput(repoDir string, args ...string) (string, error) {
	cmd := exec.Command("git", append([]string{"-C", repoDir}, args...)...)
	cmd.Env = append(os.Environ(), "GIT_OPTIONAL_LOCKS=0")
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = err.Error()
		}
		return "", fmt.Errorf("git %s: %s", strings.Join(args, " "), msg)
	}
	return stdout.String(), nil
}

func parseLeftRightCounts(repoDir, remoteOID, localOID string) (behind, ahead int, err error) {
	out, err := gitOutput(repoDir, "rev-list", "--left-right", "--count", remoteOID+"..."+localOID)
	if err != nil {
		return 0, 0, err
	}
	fields := strings.Fields(out)
	if len(fields) != 2 {
		return 0, 0, fmt.Errorf("unexpected rev-list --count output %q", strings.TrimSpace(out))
	}
	behind, err = strconv.Atoi(fields[0])
	if err != nil {
		return 0, 0, err
	}
	ahead, err = strconv.Atoi(fields[1])
	if err != nil {
		return 0, 0, err
	}
	return behind, ahead, nil
}

func countCherryStatus(repoDir, remoteOID, localOID string) (dupOnRemote, uniqueLocal int, err error) {
	out, err := gitOutput(repoDir, "cherry", remoteOID, localOID)
	if err != nil {
		return 0, 0, err
	}
	for line := range strings.SplitSeq(out, "\n") {
		if strings.HasPrefix(line, "- ") {
			dupOnRemote++
		} else if strings.HasPrefix(line, "+ ") {
			uniqueLocal++
		}
	}
	return dupOnRemote, uniqueLocal, nil
}

func checkUpdate(repoDir, remoteName string, protected map[string]bool, u pushUpdate) error {
	if !strings.HasPrefix(u.RemoteRef, "refs/heads/") {
		return nil
	}
	branch := strings.TrimPrefix(u.RemoteRef, "refs/heads/")

	if isZeroOID(u.LocalOID) {
		if protected[u.RemoteRef] {
			return fmt.Errorf("pre-push guard: refusing deletion of protected branch %s/%s (%s)", remoteName, branch, u.RemoteRef)
		}
		return nil
	}
	if isZeroOID(u.RemoteOID) || u.LocalOID == u.RemoteOID {
		return nil
	}

	if _, err := gitOutput(repoDir, "cat-file", "-e", u.RemoteOID+"^{commit}"); err != nil {
		return fmt.Errorf(
			"pre-push guard: refusing push to %s/%s\n"+
				"  local:  %s (%s)\n"+
				"  remote: %s (%s, commit not present locally)\n"+
				"  fix:    git fetch %s && git rebase %s/%s",
			remoteName, branch,
			u.LocalRef, shortOID(u.LocalOID),
			u.RemoteRef, shortOID(u.RemoteOID),
			remoteName, remoteName, branch,
		)
	}

	if _, err := gitOutput(repoDir, "merge-base", "--is-ancestor", u.RemoteOID, u.LocalOID); err == nil {
		return nil
	}

	behind, ahead, countErr := parseLeftRightCounts(repoDir, u.RemoteOID, u.LocalOID)
	dupOnRemote, uniqueLocal, cherryErr := countCherryStatus(repoDir, u.RemoteOID, u.LocalOID)
	statusLine := "diverged (non-fast-forward)"
	if countErr == nil && cherryErr == nil {
		statusLine = fmt.Sprintf(
			"ahead %d, behind %d (%d patch-equivalent already on remote, %d unique local)",
			ahead, behind, dupOnRemote, uniqueLocal,
		)
	} else if countErr == nil {
		statusLine = fmt.Sprintf("ahead %d, behind %d", ahead, behind)
	}

	return fmt.Errorf(
		"pre-push guard: refusing non-fast-forward/diverged push to %s/%s\n"+
			"  local:  %s (%s)\n"+
			"  remote: %s (%s)\n"+
			"  status: %s\n"+
			"  fix:    git fetch %s && git cherry -v %s/%s %s\n"+
			"          then reconcile/rebase onto %s/%s (use --no-verify only for intentional non-main force-push)",
		remoteName, branch,
		u.LocalRef, shortOID(u.LocalOID),
		u.RemoteRef, shortOID(u.RemoteOID),
		statusLine,
		remoteName, remoteName, branch, u.LocalRef,
		remoteName, branch,
	)
}

func parseUpdates(r io.Reader) ([]pushUpdate, error) {
	scanner := bufio.NewScanner(r)
	scanner.Buffer(make([]byte, 0, 64*1024), 1024*1024)
	var updates []pushUpdate
	lineNo := 0
	for scanner.Scan() {
		lineNo++
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) != 4 {
			return nil, fmt.Errorf("pre-push guard: malformed pre-push input line %d: %q", lineNo, line)
		}
		updates = append(updates, pushUpdate{
			LocalRef:  fields[0],
			LocalOID:  fields[1],
			RemoteRef: fields[2],
			RemoteOID: fields[3],
		})
	}
	if err := scanner.Err(); err != nil {
		return nil, fmt.Errorf("pre-push guard: read stdin: %w", err)
	}
	return updates, nil
}

func run(args []string, stdin io.Reader, stderr io.Writer) error {
	return runWithDeps(args, stdin, stderr, defaultFlakeCheck, defaultLSRemote)
}

func runWith(args []string, stdin io.Reader, stderr io.Writer, flakeCheck flakeCheckFunc) error {
	return runWithDeps(args, stdin, stderr, flakeCheck, defaultLSRemote)
}

func resolveRemoteTarget(repoDir, remoteName, remoteURL string) string {
	if trimmed := strings.TrimSpace(remoteURL); trimmed != "" {
		return trimmed
	}
	out, err := gitOutput(repoDir, "remote", "get-url", remoteName)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(out)
}

func defaultLSRemote(repoDir, remoteTarget, ref string) (string, error) {
	out, err := gitOutput(repoDir, "ls-remote", "--refs", "--", remoteTarget, ref)
	if err != nil {
		return "", err
	}
	for line := range strings.SplitSeq(out, "\n") {
		fields := strings.Fields(line)
		if len(fields) >= 2 && fields[1] == ref {
			return fields[0], nil
		}
	}
	return "", nil
}

func verifyRemoteTips(repoDir, remoteName, remoteURL string, updates []pushUpdate, lsRemote lsRemoteFunc) error {
	target := resolveRemoteTarget(repoDir, remoteName, remoteURL)
	if target == "" || lsRemote == nil {
		return nil
	}
	checked := make(map[string]struct{}, len(updates))
	for _, u := range updates {
		if !strings.HasPrefix(u.RemoteRef, "refs/heads/") || isZeroOID(u.LocalOID) || isZeroOID(u.RemoteOID) || u.LocalOID == u.RemoteOID {
			continue
		}
		if _, seen := checked[u.RemoteRef]; seen {
			continue
		}
		checked[u.RemoteRef] = struct{}{}

		liveOID, err := lsRemote(repoDir, target, u.RemoteRef)
		if err != nil {
			branch := strings.TrimPrefix(u.RemoteRef, "refs/heads/")
			return fmt.Errorf("pre-push guard: check live remote tip for %s/%s: %w", remoteName, branch, err)
		}
		if liveOID != "" && liveOID != u.RemoteOID {
			branch := strings.TrimPrefix(u.RemoteRef, "refs/heads/")
			return fmt.Errorf(
				"pre-push guard: remote moved on %s/%s before flake check\n"+
					"  advertised: %s (%s)\n"+
					"  live:       %s (%s)\n"+
					"  fix:        git fetch %s && git rebase %s/%s",
				remoteName, branch,
				u.RemoteRef, shortOID(u.RemoteOID),
				u.RemoteRef, shortOID(liveOID),
				remoteName, remoteName, branch,
			)
		}
	}
	return nil
}

func acquireGuardLock(repoDir string) (func(), error) {
	lockDir := repoDir
	if out, err := gitOutputCleanEnv(repoDir, "rev-parse", "--git-common-dir"); err == nil {
		cd := strings.TrimSpace(out)
		if !filepath.IsAbs(cd) {
			cd = filepath.Join(repoDir, cd)
		}
		lockDir = cd
	}
	lockPath := filepath.Join(lockDir, "pre-push-guard.lock")
	f, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return func() {}, nil
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX); err != nil {
		_ = f.Close()
		return func() {}, fmt.Errorf("pre-push guard: acquire lock %s: %w", lockPath, err)
	}
	return func() {
		_ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
		_ = f.Close()
	}, nil
}

const (
	verifiedTreeStampFile  = "nix-last-verified-tree"
	verifiedTreeStampScope = "nix-flake-check"
)

func isValidOID(oid string) bool {
	if len(oid) != 40 && len(oid) != 64 {
		return false
	}
	for i := range len(oid) {
		c := oid[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')) {
			return false
		}
	}
	return true
}

func gitOutputCleanEnv(repoDir string, args ...string) (string, error) {
	cmd := exec.Command("git", append([]string{"-C", repoDir}, args...)...)
	cmd.Env = envWithoutGit()
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = err.Error()
		}
		return "", fmt.Errorf("git %s: %s", strings.Join(args, " "), msg)
	}
	return stdout.String(), nil
}

func resolveGitDir(repoDir string) (string, error) {
	absRepo, err := filepath.Abs(repoDir)
	if err != nil {
		return "", err
	}
	out, err := gitOutputCleanEnv(absRepo, "rev-parse", "--git-dir")
	if err != nil {
		return "", err
	}
	gitDir := strings.TrimSpace(out)
	if gitDir == "" {
		return "", fmt.Errorf("empty git-dir for %s", absRepo)
	}
	if !filepath.IsAbs(gitDir) {
		gitDir = filepath.Join(absRepo, gitDir)
	}
	return gitDir, nil
}

func isWorktreeClean(repoDir string) (bool, error) {
	out, err := gitOutputCleanEnv(repoDir, "status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none")
	if err != nil {
		return false, err
	}
	return strings.TrimSpace(out) == "", nil
}

func resolveTreeOID(repoDir, rev string) (string, error) {
	out, err := gitOutputCleanEnv(repoDir, "rev-parse", "--verify", "--quiet", rev+"^{tree}")
	if err != nil {
		return "", err
	}
	treeOID := strings.TrimSpace(out)
	if !isValidOID(treeOID) {
		return "", fmt.Errorf("unexpected tree OID %q for %s", treeOID, rev)
	}
	return treeOID, nil
}

func resolveCommitOID(repoDir, rev string) (string, error) {
	out, err := gitOutputCleanEnv(repoDir, "rev-parse", "--verify", "--quiet", rev+"^{commit}")
	if err != nil {
		return "", err
	}
	commitOID := strings.TrimSpace(out)
	if !isValidOID(commitOID) {
		return "", fmt.Errorf("unexpected commit OID %q for %s", commitOID, rev)
	}
	return commitOID, nil
}

func writeVerifiedTreeStamp(repoDir, expectTree string, stderr io.Writer, flakeCheck flakeCheckFunc) error {
	if flakeCheck == nil {
		flakeCheck = defaultFlakeCheck
	}
	if expectTree != "" && !isValidOID(expectTree) {
		return fmt.Errorf("pre-push guard: invalid --expect-tree OID %q", expectTree)
	}
	absRepo, err := filepath.Abs(repoDir)
	if err != nil {
		return err
	}
	unlock, err := acquireGuardLock(absRepo)
	if err != nil {
		return err
	}
	defer unlock()

	clean, err := isWorktreeClean(absRepo)
	if err != nil {
		return fmt.Errorf("pre-push guard: check worktree cleanliness: %w", err)
	}
	if !clean {
		return fmt.Errorf("pre-push guard: refusing --write-stamp on dirty worktree (commit, stash, or clean untracked files first)")
	}
	headCommit, err := resolveCommitOID(absRepo, "HEAD")
	if err != nil {
		return fmt.Errorf("pre-push guard: resolve HEAD: %w", err)
	}
	treeBefore, err := resolveTreeOID(absRepo, "HEAD")
	if err != nil {
		return fmt.Errorf("pre-push guard: resolve HEAD^{tree}: %w", err)
	}
	if expectTree != "" && treeBefore != expectTree {
		return fmt.Errorf("pre-push guard: refusing --write-stamp because HEAD^{tree} (%s) does not match --expect-tree (%s)", shortOID(treeBefore), shortOID(expectTree))
	}

	if err := flakeCheck(absRepo, headCommit, stderr); err != nil {
		return fmt.Errorf("pre-push guard: --write-stamp check failed for %s: %w", shortOID(headCommit), err)
	}

	cleanAfter, err := isWorktreeClean(absRepo)
	if err != nil {
		return fmt.Errorf("pre-push guard: re-check worktree cleanliness: %w", err)
	}
	if !cleanAfter {
		return fmt.Errorf("pre-push guard: refusing --write-stamp because worktree became dirty during check")
	}
	treeAfter, err := resolveTreeOID(absRepo, "HEAD")
	if err != nil {
		return fmt.Errorf("pre-push guard: re-resolve HEAD^{tree}: %w", err)
	}
	if treeAfter != treeBefore {
		return fmt.Errorf("pre-push guard: refusing --write-stamp because HEAD^{tree} changed during check (%s -> %s)", shortOID(treeBefore), shortOID(treeAfter))
	}

	gitDir, err := resolveGitDir(absRepo)
	if err != nil {
		return fmt.Errorf("pre-push guard: resolve git dir: %w", err)
	}
	stampPath := filepath.Join(gitDir, verifiedTreeStampFile)
	tmpFile, err := os.CreateTemp(gitDir, verifiedTreeStampFile+".tmp.*")
	if err != nil {
		return fmt.Errorf("pre-push guard: create temp stamp file: %w", err)
	}
	tmpPath := tmpFile.Name()
	cleanupTmp := true
	defer func() {
		if cleanupTmp {
			_ = os.Remove(tmpPath)
		}
	}()
	if _, err := tmpFile.WriteString(treeBefore + " " + verifiedTreeStampScope + "\n"); err != nil {
		_ = tmpFile.Close()
		return fmt.Errorf("pre-push guard: write stamp: %w", err)
	}
	if err := tmpFile.Chmod(0o644); err != nil {
		_ = tmpFile.Close()
		return fmt.Errorf("pre-push guard: chmod stamp: %w", err)
	}
	if err := tmpFile.Close(); err != nil {
		return fmt.Errorf("pre-push guard: close stamp: %w", err)
	}
	if err := os.Rename(tmpPath, stampPath); err != nil {
		return fmt.Errorf("pre-push guard: install stamp %s: %w", stampPath, err)
	}
	cleanupTmp = false
	fmt.Fprintf(stderr, "pre-push guard: recorded verified HEAD tree %s (%s) in %s\n", shortOID(treeBefore), verifiedTreeStampScope, stampPath)
	return nil
}

// matchesVerifiedTreeStamp returns true only when the worktree is clean and
// <git-dir>/nix-last-verified-tree contains exact "<treeOID> nix-flake-check"
// matching both HEAD^{tree} and oid^{tree}.
// Any error, dirty file, missing stamp, wrong scope, or tree mismatch fails closed (false).
func matchesVerifiedTreeStamp(repoDir, oid string) (string, bool) {
	absRepo, err := filepath.Abs(repoDir)
	if err != nil {
		return "", false
	}
	clean, err := isWorktreeClean(absRepo)
	if err != nil || !clean {
		return "", false
	}
	gitDir, err := resolveGitDir(absRepo)
	if err != nil {
		return "", false
	}
	raw, err := os.ReadFile(filepath.Join(gitDir, verifiedTreeStampFile))
	if err != nil {
		return "", false
	}
	trimmed := strings.TrimSpace(string(raw))
	if strings.ContainsAny(trimmed, "\r\n") {
		return "", false
	}
	fields := strings.Fields(trimmed)
	if len(fields) != 2 || !isValidOID(fields[0]) || fields[1] != verifiedTreeStampScope {
		return "", false
	}
	stamped := fields[0]
	headTree, err := resolveTreeOID(absRepo, "HEAD")
	if err != nil || stamped != headTree {
		return "", false
	}
	oidTree, err := resolveTreeOID(absRepo, oid)
	if err != nil || stamped != oidTree {
		return "", false
	}
	return oidTree, true
}

func runWithDeps(args []string, stdin io.Reader, stderr io.Writer, flakeCheck flakeCheckFunc, lsRemote lsRemoteFunc) error {
	fs := flag.NewFlagSet("git-pre-push-guard", flag.ContinueOnError)
	fs.SetOutput(stderr)
	repoDir := fs.String("C", ".", "repository directory")
	protectedCSV := fs.String("protected", "refs/heads/main,refs/heads/master", "comma-separated protected refs")
	writeStamp := fs.Bool("write-stamp", false, "run nix-flake-check on clean HEAD and record scoped verified-tree stamp")
	expectTree := fs.String("expect-tree", "", "require HEAD^{tree} to match this exact OID when using --write-stamp")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *expectTree != "" && !*writeStamp {
		return fmt.Errorf("pre-push guard: --expect-tree requires --write-stamp")
	}
	if *writeStamp {
		return writeVerifiedTreeStamp(*repoDir, *expectTree, stderr, flakeCheck)
	}

	remoteName := "origin"
	if fs.NArg() >= 1 && strings.TrimSpace(fs.Arg(0)) != "" {
		remoteName = fs.Arg(0)
	}
	remoteURL := ""
	if fs.NArg() >= 2 {
		remoteURL = fs.Arg(1)
	}

	protected := make(map[string]bool)
	for ref := range strings.SplitSeq(*protectedCSV, ",") {
		if trimmed := strings.TrimSpace(ref); trimmed != "" {
			protected[trimmed] = true
		}
	}

	updates, err := parseUpdates(stdin)
	if err != nil {
		return err
	}
	if len(updates) == 0 {
		return nil
	}

	var failures []string
	for _, u := range updates {
		if err := checkUpdate(*repoDir, remoteName, protected, u); err != nil {
			failures = append(failures, err.Error())
		}
	}
	if len(failures) > 0 {
		return fmt.Errorf("%s", strings.Join(failures, "\n\n"))
	}
	unlock, err := acquireGuardLock(*repoDir)
	if err != nil {
		return err
	}
	defer unlock()

	if err := verifyRemoteTips(*repoDir, remoteName, remoteURL, updates, lsRemote); err != nil {
		return err
	}
	for _, oid := range publishOIDs(updates) {
		if err := flakeCheck(*repoDir, oid, stderr); err != nil {
			return fmt.Errorf("pre-push guard: nix flake check failed for %s: %w", shortOID(oid), err)
		}
	}
	if err := verifyRemoteTips(*repoDir, remoteName, remoteURL, updates, lsRemote); err != nil {
		return err
	}
	return nil
}

// publishOIDs returns the distinct local commits a push would publish.
// Deletions and no-op updates are omitted. The tip is enough: that is the
// tree the remote will serve.
func publishOIDs(updates []pushUpdate) []string {
	seen := make(map[string]struct{}, len(updates))
	oids := make([]string, 0, len(updates))
	for _, u := range updates {
		if isZeroOID(u.LocalOID) || u.LocalOID == u.RemoteOID {
			continue
		}
		if _, ok := seen[u.LocalOID]; ok {
			continue
		}
		seen[u.LocalOID] = struct{}{}
		oids = append(oids, u.LocalOID)
	}
	return oids
}

func envWithoutGit() []string {
	drop := map[string]bool{
		"GIT_DIR":                          true,
		"GIT_WORK_TREE":                    true,
		"GIT_INDEX_FILE":                   true,
		"GIT_PREFIX":                       true,
		"GIT_COMMON_DIR":                   true,
		"GIT_OBJECT_DIRECTORY":             true,
		"GIT_ALTERNATE_OBJECT_DIRECTORIES": true,
	}
	env := make([]string, 0, len(os.Environ())+1)
	for _, entry := range os.Environ() {
		key, _, _ := strings.Cut(entry, "=")
		if drop[key] || key == "GIT_OPTIONAL_LOCKS" {
			continue
		}
		env = append(env, entry)
	}
	return append(env, "GIT_OPTIONAL_LOCKS=0")
}

func commitHasPath(repoDir, oid, path string) (bool, error) {
	// ls-tree exits 0 when the path is absent. cat-file -e exits 128 for that
	// case, which is the same code git uses for a fatal repository error.
	cmd := exec.Command("git", "-C", repoDir, "ls-tree", "--name-only", oid, "--", path)
	cmd.Env = envWithoutGit()
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = err.Error()
		}
		return false, fmt.Errorf("git ls-tree %s: %s", shortOID(oid), msg)
	}
	return strings.TrimSpace(stdout.String()) == path, nil
}

func gitIn(dir string, stderr io.Writer, args ...string) error {
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	cmd.Env = envWithoutGit()
	cmd.Stdout = stderr
	cmd.Stderr = stderr
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("git %s: %w", strings.Join(args, " "), err)
	}
	return nil
}

func defaultFlakeCheck(repoDir, oid string, stderr io.Writer) error {
	hasFlake, err := commitHasPath(repoDir, oid, "flake.nix")
	if err != nil {
		return err
	}
	if !hasFlake {
		return nil
	}

	absRepo, err := filepath.Abs(repoDir)
	if err != nil {
		return err
	}
	if stampedTree, ok := matchesVerifiedTreeStamp(absRepo, oid); ok {
		fmt.Fprintf(stderr, "pre-push guard: HEAD tree %s already verified by %s (skipping nix flake check)\n", shortOID(stampedTree), verifiedTreeStampFile)
		return nil
	}
	var treeOID string
	var receiptPath string
	if commonDirRaw, err := gitOutputCleanEnv(absRepo, "rev-parse", "--git-common-dir"); err == nil {
		commonDir := strings.TrimSpace(commonDirRaw)
		if !filepath.IsAbs(commonDir) {
			commonDir = filepath.Join(absRepo, commonDir)
		}
		if resolvedTree, err := resolveTreeOID(absRepo, oid); err == nil {
			treeOID = resolvedTree
			nixPath, _ := exec.LookPath("nix")
			nixSum := fmt.Sprintf("%x", sha256.Sum256([]byte(nixPath)))[:12]
			receiptPath = filepath.Join(commonDir, "pre-push-verified", treeOID+"-"+nixSum)
			if _, statErr := os.Stat(receiptPath); statErr == nil {
				fmt.Fprintf(stderr, "pre-push guard: tree %s already verified (skipping nix flake check)\n", shortOID(treeOID))
				return nil
			}
		}
	}
	tmp, err := os.MkdirTemp("", "pre-push-flake-check-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(tmp)

	clone := filepath.Join(tmp, "src")
	fmt.Fprintf(stderr, "pre-push guard: nix flake check at %s (clean checkout)\n", shortOID(oid))
	// --shared avoids copying objects and does not register a worktree on the
	// repo git push already has open.
	if err := gitIn(tmp, stderr, "clone", "--shared", "--no-checkout", "--quiet", absRepo, clone); err != nil {
		return err
	}
	if err := gitIn(clone, stderr, "checkout", "--detach", "--quiet", oid); err != nil {
		return err
	}

	cmd := exec.Command("nix", "run", ".#nix-flake-check")
	cmd.Dir = clone
	cmd.Env = envWithoutGit()
	cmd.Stdout = stderr
	cmd.Stderr = stderr
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("nix run .#nix-flake-check: %w", err)
	}
	if receiptPath != "" {
		_ = os.MkdirAll(filepath.Dir(receiptPath), 0o755)
		_ = os.WriteFile(receiptPath, []byte(oid+"\n"), 0o644)
	}
	return nil
}

func main() {
	if err := run(os.Args[1:], os.Stdin, os.Stderr); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

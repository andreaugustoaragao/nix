package main

import (
	"archive/tar"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"time"
)

type worktreeEntry struct {
	Path     string
	Head     string
	Branch   string
	Detached bool
	Locked   bool
	Prunable bool
}

type worktreeAudit struct {
	Entry      worktreeEntry
	Primary    bool
	Missing    bool
	AuditErr   error
	ActiveOps  []string
	ActivePIDs []int
	DirtyLines []string
	Ignored    []string
	InMain     bool
	InUpstream bool
	SharesMain bool
}

func runGit(dir string, args ...string) (string, error) {
	cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return "", fmt.Errorf("git %s: %w (%s)", strings.Join(args, " "), err, strings.TrimSpace(stderr.String()))
	}
	return stdout.String(), nil
}

func listWorktrees(repo string) ([]worktreeEntry, error) {
	out, err := runGit(repo, "worktree", "list", "--porcelain")
	if err != nil {
		return nil, err
	}
	var entries []worktreeEntry
	var cur *worktreeEntry
	flush := func() {
		if cur != nil && cur.Path != "" {
			if abs, err := filepath.EvalSymlinks(cur.Path); err == nil {
				cur.Path = abs
			} else if abs, err := filepath.Abs(cur.Path); err == nil {
				cur.Path = abs
			}
			entries = append(entries, *cur)
		}
		cur = nil
	}
	for _, line := range strings.Split(out, "\n") {
		if line == "" {
			flush()
			continue
		}
		if cur == nil {
			cur = &worktreeEntry{}
		}
		k, v, _ := strings.Cut(line, " ")
		switch k {
		case "worktree":
			cur.Path = v
		case "HEAD":
			cur.Head = v
		case "branch":
			cur.Branch = v
		case "detached":
			cur.Detached = true
		case "locked":
			cur.Locked = true
		case "prunable":
			cur.Prunable = true
		}
	}
	flush()
	return entries, nil
}

func findActivePIDs(targetPath string) []int {
	if runtime.GOOS != "linux" {
		return nil
	}
	resolvedTarget := targetPath
	if eval, err := filepath.EvalSymlinks(targetPath); err == nil {
		resolvedTarget = eval
	}
	prefix := resolvedTarget + string(filepath.Separator)
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return nil
	}
	selfPID := os.Getpid()
	var pids []int
	for _, e := range entries {
		pid, err := strconv.Atoi(e.Name())
		if err != nil || pid == selfPID {
			continue
		}
		cwd, err := os.Readlink(filepath.Join("/proc", e.Name(), "cwd"))
		if err != nil {
			continue
		}
		if eval, err := filepath.EvalSymlinks(cwd); err == nil {
			cwd = eval
		}
		if cwd == resolvedTarget || strings.HasPrefix(cwd, prefix) {
			pids = append(pids, pid)
		}
	}
	slices.Sort(pids)
	return pids
}

func activeGitOps(wtPath string) ([]string, error) {
	gitDirOut, err := runGit(wtPath, "rev-parse", "--git-dir")
	if err != nil {
		return nil, err
	}
	gitDir := strings.TrimSpace(gitDirOut)
	if !filepath.IsAbs(gitDir) {
		gitDir = filepath.Join(wtPath, gitDir)
	}
	var ops []string
	for _, marker := range []string{"MERGE_HEAD", "REBASE_HEAD", "CHERRY_PICK_HEAD", "rebase-merge", "rebase-apply"} {
		if _, err := os.Stat(filepath.Join(gitDir, marker)); err == nil {
			ops = append(ops, marker)
		}
	}
	return ops, nil
}

func auditWorktree(repo string, entry worktreeEntry, isPrimary bool, primaryBranch string) worktreeAudit {
	a := worktreeAudit{
		Entry:      entry,
		Primary:    isPrimary,
		SharesMain: !isPrimary && primaryBranch != "" && entry.Branch == primaryBranch,
	}
	if _, err := os.Stat(entry.Path); err != nil {
		a.Missing = true
		return a
	}
	a.ActivePIDs = findActivePIDs(entry.Path)
	ops, err := activeGitOps(entry.Path)
	if err != nil {
		a.AuditErr = fmt.Errorf("inspect git-dir: %w", err)
		return a
	}
	a.ActiveOps = ops
	st, err := runGit(entry.Path, "status", "--porcelain=v1", "--ignored=matching")
	if err != nil {
		a.AuditErr = fmt.Errorf("git status: %w", err)
		return a
	}
	for _, line := range strings.Split(strings.TrimRight(st, "\n"), "\n") {
		if line == "" {
			continue
		}
		if strings.HasPrefix(line, "!!") {
			a.Ignored = append(a.Ignored, line)
		} else {
			a.DirtyLines = append(a.DirtyLines, line)
		}
	}
	if entry.Head != "" {
		baseRef := "main"
		if _, err := runGit(repo, "rev-parse", "--verify", baseRef); err != nil {
			baseRef = "HEAD"
		}
		cmd := exec.Command("git", "-C", repo, "merge-base", "--is-ancestor", entry.Head, baseRef)
		if cmd.Run() == nil {
			a.InMain = true
		}
		if upstream, err := runGit(repo, "rev-parse", "--verify", "-q", baseRef+"@{upstream}"); err == nil {
			upstream = strings.TrimSpace(upstream)
			if upstream != "" {
				ucmd := exec.Command("git", "-C", repo, "merge-base", "--is-ancestor", entry.Head, upstream)
				if ucmd.Run() == nil {
					a.InUpstream = true
				}
			}
		}
	}
	return a
}

type fileRecord struct {
	Kind       string // "file", "symlink", "dir"
	Digest     string // sha256 hex for files; link target for symlinks
	LinkTarget string
}

var excludedBuildDirNames = map[string]bool{
	"target":        true,
	"node_modules":  true,
	".next":         true,
	".nuxt":         true,
	".svelte-kit":   true,
	".turbo":        true,
	".parcel-cache": true,
	".venv":         true,
	"__pycache__":   true,
	".pytest_cache": true,
	".mypy_cache":   true,
	".ruff_cache":   true,
	".gradle":       true,
	".direnv":       true,
	".zig-cache":    true,
	"zig-out":       true,
}

func isExcludedBuildDir(name string) bool {
	return excludedBuildDirNames[name] || strings.HasSuffix(name, "-cargo-cache")
}

func snapshotTreeManifest(root string) (map[string]fileRecord, error) {
	manifest := map[string]fileRecord{}
	err := filepath.WalkDir(root, func(full string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if full == root {
			return nil
		}
		rel, err := filepath.Rel(root, full)
		if err != nil {
			return err
		}
		rel = filepath.ToSlash(rel)
		if rel == ".git" || strings.HasPrefix(rel, ".git/") || (d.IsDir() && isExcludedBuildDir(d.Name())) {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		info, err := os.Lstat(full)
		if err != nil {
			return err
		}
		mode := info.Mode()
		switch {
		case mode&os.ModeSymlink != 0:
			target, err := os.Readlink(full)
			if err != nil {
				return err
			}
			manifest[rel] = fileRecord{Kind: "symlink", LinkTarget: target}
		case mode.IsDir():
			manifest[rel] = fileRecord{Kind: "dir"}
		case mode.IsRegular():
			f, err := os.Open(full)
			if err != nil {
				return err
			}
			h := sha256.New()
			_, copyErr := io.Copy(h, f)
			closeErr := f.Close()
			if copyErr != nil {
				return copyErr
			}
			if closeErr != nil {
				return closeErr
			}
			manifest[rel] = fileRecord{Kind: "file", Digest: hex.EncodeToString(h.Sum(nil))}
		}
		return nil
	})
	return manifest, err
}

func writeWorktreeTar(wtPath, tarPath string) error {
	f, err := os.OpenFile(tarPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	tw := tar.NewWriter(f)
	walkErr := filepath.WalkDir(wtPath, func(full string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if full == wtPath {
			return nil
		}
		rel, err := filepath.Rel(wtPath, full)
		if err != nil {
			return err
		}
		rel = filepath.ToSlash(rel)
		if rel == ".git" || strings.HasPrefix(rel, ".git/") || (d.IsDir() && isExcludedBuildDir(d.Name())) {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		info, err := os.Lstat(full)
		if err != nil {
			return err
		}
		var linkTarget string
		if info.Mode()&os.ModeSymlink != 0 {
			linkTarget, err = os.Readlink(full)
			if err != nil {
				return err
			}
		}
		hdr, err := tar.FileInfoHeader(info, linkTarget)
		if err != nil {
			return err
		}
		hdr.Name = rel
		if err := tw.WriteHeader(hdr); err != nil {
			return err
		}
		if info.Mode().IsRegular() {
			src, err := os.Open(full)
			if err != nil {
				return err
			}
			_, copyErr := io.Copy(tw, src)
			closeErr := src.Close()
			if copyErr != nil {
				return copyErr
			}
			if closeErr != nil {
				return closeErr
			}
		}
		return nil
	})
	twErr := tw.Close()
	fErr := f.Close()
	if walkErr != nil {
		return walkErr
	}
	if twErr != nil {
		return twErr
	}
	return fErr
}

func extractTar(tarPath, dest string) error {
	f, err := os.Open(tarPath)
	if err != nil {
		return err
	}
	defer f.Close()
	tr := tar.NewReader(f)
	cleanDest := filepath.Clean(dest) + string(filepath.Separator)
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return err
		}
		target := filepath.Join(dest, filepath.FromSlash(hdr.Name))
		if !strings.HasPrefix(filepath.Clean(target)+string(filepath.Separator), cleanDest) && filepath.Clean(target) != filepath.Clean(dest) {
			return fmt.Errorf("unsafe tar path %q", hdr.Name)
		}
		switch hdr.Typeflag {
		case tar.TypeDir:
			if err := os.MkdirAll(target, 0o755); err != nil {
				return err
			}
		case tar.TypeSymlink:
			if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
				return err
			}
			if err := os.Symlink(hdr.Linkname, target); err != nil {
				return err
			}
		case tar.TypeReg:
			if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
				return err
			}
			mode := fs.FileMode(hdr.Mode) & 0o777
			if mode == 0 {
				mode = 0o644
			}
			out, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, mode)
			if err != nil {
				return err
			}
			_, copyErr := io.Copy(out, tr)
			closeErr := out.Close()
			if copyErr != nil {
				return copyErr
			}
			if closeErr != nil {
				return closeErr
			}
		}
	}
}

type verifiedSnapshot struct {
	BackupDir        string
	RestoredManifest map[string]fileRecord
	StagedPatch      string
	Head             string
	Branch           string
}

// Test seam invoked between archiveAndVerify and verifyQuiescentBeforeRemove.
var beforeFinalVerifyHook func(wtPath string)

func manifestsEqual(want, got map[string]fileRecord) error {
	if len(want) != len(got) {
		return fmt.Errorf("entry count mismatch: archive has %d, live/restored has %d", len(want), len(got))
	}
	for k, w := range want {
		g, ok := got[k]
		if !ok || g != w {
			return fmt.Errorf("mismatch at %q: want %+v, got %+v", k, w, g)
		}
	}
	return nil
}

// archiveAndVerify writes a private backup and restore-verifies it. Writers
// targeting the worktree must be quiescent; verifyQuiescentBeforeRemove rechecks
// tree digests, staged diff, HEAD, and active Git ops immediately before removal.
func archiveAndVerify(repo string, audit worktreeAudit, backupRoot string) (verifiedSnapshot, error) {
	var empty verifiedSnapshot
	if err := os.MkdirAll(backupRoot, 0o700); err != nil {
		return empty, err
	}
	if err := os.Chmod(backupRoot, 0o700); err != nil {
		return empty, err
	}
	shortHead := audit.Entry.Head
	if len(shortHead) > 8 {
		shortHead = shortHead[:8]
	}
	if shortHead == "" {
		shortHead = "nohead"
	}
	baseName := fmt.Sprintf("%s-%s", filepath.Base(audit.Entry.Path), shortHead)
	dest := filepath.Join(backupRoot, baseName)
	for suffix := 1; ; suffix++ {
		if _, err := os.Stat(dest); os.IsNotExist(err) {
			break
		}
		dest = filepath.Join(backupRoot, fmt.Sprintf("%s-%d", baseName, suffix))
	}
	if err := os.MkdirAll(dest, 0o700); err != nil {
		return empty, err
	}

	writePrivate := func(name, content string) error {
		return os.WriteFile(filepath.Join(dest, name), []byte(content), 0o600)
	}
	if err := writePrivate("HEAD.txt", audit.Entry.Head+"\n"); err != nil {
		return empty, err
	}
	statusOut, err := runGit(audit.Entry.Path, "status", "--porcelain=v1", "--ignored=matching")
	if err != nil {
		return empty, fmt.Errorf("capture status: %w", err)
	}
	if err := writePrivate("status.txt", statusOut); err != nil {
		return empty, err
	}
	stagedOut, err := runGit(audit.Entry.Path, "diff", "--binary", "--cached")
	if err != nil {
		return empty, fmt.Errorf("capture staged diff: %w", err)
	}
	if err := writePrivate("staged.patch", stagedOut); err != nil {
		return empty, err
	}
	unstagedOut, err := runGit(audit.Entry.Path, "diff", "--binary")
	if err != nil {
		return empty, fmt.Errorf("capture unstaged diff: %w", err)
	}
	if err := writePrivate("unstaged.patch", unstagedOut); err != nil {
		return empty, err
	}

	tarPath := filepath.Join(dest, "worktree.tar")
	if err := writeWorktreeTar(audit.Entry.Path, tarPath); err != nil {
		return empty, fmt.Errorf("archive tar: %w", err)
	}

	// Restore-verify into an isolated temp dir and compare every file digest & symlink.
	origManifest, err := snapshotTreeManifest(audit.Entry.Path)
	if err != nil {
		return empty, fmt.Errorf("snapshot original: %w", err)
	}
	verifyDir, err := os.MkdirTemp("", "worktree-clean-verify-*")
	if err != nil {
		return empty, err
	}
	defer os.RemoveAll(verifyDir)

	if err := extractTar(tarPath, verifyDir); err != nil {
		return empty, fmt.Errorf("restore-verify extract: %w", err)
	}
	restoredManifest, err := snapshotTreeManifest(verifyDir)
	if err != nil {
		return empty, fmt.Errorf("snapshot restored: %w", err)
	}
	if err := manifestsEqual(origManifest, restoredManifest); err != nil {
		return empty, fmt.Errorf("restore-verify: %w", err)
	}

	// Pin unmerged detached HEADs under a durable Git ref so intermediate commits
	// stay GC-reachable after the worktree (and its HEAD reflog) is removed.
	if audit.Entry.Detached && !audit.InMain && audit.Entry.Head != "" {
		pinRef := "refs/worktree-clean/" + filepath.Base(dest)
		if _, err := runGit(repo, "update-ref", pinRef, audit.Entry.Head); err != nil {
			return empty, fmt.Errorf("pin detached HEAD %s: %w", pinRef, err)
		}
		got, err := runGit(repo, "rev-parse", "--verify", pinRef)
		if err != nil || strings.TrimSpace(got) != audit.Entry.Head {
			return empty, fmt.Errorf("verify detached HEAD pin %s failed", pinRef)
		}
		if err := writePrivate("pinned-ref.txt", pinRef+"\n"); err != nil {
			return empty, err
		}
	}
	return verifiedSnapshot{
		BackupDir:        dest,
		RestoredManifest: restoredManifest,
		StagedPatch:      stagedOut,
		Head:             audit.Entry.Head,
		Branch:           audit.Entry.Branch,
	}, nil
}

func isUnbornHead(head string) bool {
	return head == "" || strings.Trim(head, "0") == ""
}

func verifyQuiescentBeforeRemove(wtPath string, snap verifiedSnapshot) error {
	ops, err := activeGitOps(wtPath)
	if err != nil {
		return fmt.Errorf("recheck git-dir: %w", err)
	}
	if len(ops) > 0 {
		return fmt.Errorf("active git ops started during backup: %s", strings.Join(ops, ","))
	}
	if isUnbornHead(snap.Head) {
		if snap.Branch == "" {
			return fmt.Errorf("cannot verify unborn HEAD without symbolic branch")
		}
		symOut, err := runGit(wtPath, "symbolic-ref", "HEAD")
		if err != nil {
			return fmt.Errorf("recheck symbolic-ref HEAD: %w", err)
		}
		symRef := strings.TrimSpace(symOut)
		if symRef != snap.Branch {
			return fmt.Errorf("symbolic HEAD changed during backup (%s -> %s)", snap.Branch, symRef)
		}
		cmd := exec.Command("git", "-C", wtPath, "show-ref", "--exists", symRef)
		err = cmd.Run()
		if err == nil {
			return fmt.Errorf("unborn branch %s received a commit during backup", symRef)
		}
		var exitErr *exec.ExitError
		if !errors.As(err, &exitErr) || exitErr.ExitCode() != 2 {
			return fmt.Errorf("recheck unborn branch %s: %w", symRef, err)
		}
	} else {
		headOut, err := runGit(wtPath, "rev-parse", "HEAD")
		if err != nil {
			return fmt.Errorf("recheck HEAD: %w", err)
		}
		if strings.TrimSpace(headOut) != snap.Head {
			return fmt.Errorf("HEAD changed during backup (%s -> %s)", snap.Head, strings.TrimSpace(headOut))
		}
	}
	stagedNow, err := runGit(wtPath, "diff", "--binary", "--cached")
	if err != nil {
		return fmt.Errorf("recheck staged diff: %w", err)
	}
	if stagedNow != snap.StagedPatch {
		return fmt.Errorf("staged index changed during backup")
	}
	liveNow, err := snapshotTreeManifest(wtPath)
	if err != nil {
		return fmt.Errorf("recheck live tree: %w", err)
	}
	if err := manifestsEqual(snap.RestoredManifest, liveNow); err != nil {
		return fmt.Errorf("worktree modified after backup: %w", err)
	}
	return nil
}

const defaultRetainDays = 14

func defaultBackupRoot() string {
	stateHome := os.Getenv("XDG_STATE_HOME")
	if stateHome == "" {
		home, _ := os.UserHomeDir()
		stateHome = filepath.Join(home, ".local", "state")
	}
	return filepath.Join(stateHome, "worktree-backups")
}

func defaultBackupDir() string {
	return filepath.Join(defaultBackupRoot(), time.Now().Format("2006-01-02"))
}

func pruneOldBackups(backupsRoot string, retainDays int, now time.Time) (int, error) {
	if retainDays <= 0 {
		return 0, nil
	}
	entries, err := os.ReadDir(backupsRoot)
	if err != nil {
		if os.IsNotExist(err) {
			return 0, nil
		}
		return 0, err
	}
	cutoff := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.UTC).AddDate(0, 0, -retainDays)
	pruned := 0
	var firstErr error
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		day, err := time.Parse("2006-01-02", e.Name())
		if err != nil {
			continue
		}
		if day.Before(cutoff) {
			if err := os.RemoveAll(filepath.Join(backupsRoot, e.Name())); err != nil {
				if firstErr == nil {
					firstErr = err
				}
				continue
			}
			pruned++
		}
	}
	return pruned, firstErr
}

func cmdList(args []string) int {
	fs := flag.NewFlagSet("list", flag.ContinueOnError)
	repo := fs.String("repo", ".", "path to git repository")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	entries, err := listWorktrees(*repo)
	if err != nil {
		fmt.Fprintf(os.Stderr, "worktree-clean: %v\n", err)
		return 1
	}
	primaryBranch := ""
	if len(entries) > 0 {
		primaryBranch = entries[0].Branch
	}
	for i, e := range entries {
		a := auditWorktree(*repo, e, i == 0, primaryBranch)
		shortHead := e.Head
		if len(shortHead) > 8 {
			shortHead = shortHead[:8]
		}
		branch := e.Branch
		if branch == "" {
			branch = "(detached)"
		}
		var flags []string
		if a.Primary {
			flags = append(flags, "PRIMARY")
		}
		if a.Missing {
			flags = append(flags, "MISSING")
		}
		if a.AuditErr != nil {
			flags = append(flags, fmt.Sprintf("AUDIT-ERROR=%q", a.AuditErr.Error()))
		}
		if a.SharesMain {
			flags = append(flags, "SHARES-PRIMARY-BRANCH")
		}
		if len(a.ActivePIDs) > 0 {
			flags = append(flags, fmt.Sprintf("ACTIVE-PIDS=%v", a.ActivePIDs))
		}
		if len(a.ActiveOps) > 0 {
			flags = append(flags, "OPS="+strings.Join(a.ActiveOps, ","))
		}
		if len(a.DirtyLines) > 0 {
			flags = append(flags, fmt.Sprintf("dirty=%d", len(a.DirtyLines)))
		}
		if len(a.Ignored) > 0 {
			flags = append(flags, fmt.Sprintf("ignored=%d", len(a.Ignored)))
		}
		if !a.Primary && !a.Missing {
			if a.InMain {
				flags = append(flags, "in-main")
			} else if a.InUpstream {
				flags = append(flags, "in-upstream")
			} else {
				flags = append(flags, "NOT-in-main")
			}
		}
		fmt.Printf("%s | %s | %s | %s\n", e.Path, shortHead, branch, strings.Join(flags, " "))
	}
	return 0
}

func permuteFlags(args []string, valueFlags map[string]bool) []string {
	var flags, pos []string
	for i := 0; i < len(args); i++ {
		a := args[i]
		if a == "--" {
			pos = append(pos, args[i:]...)
			break
		}
		if strings.HasPrefix(a, "-") && len(a) > 1 {
			flags = append(flags, a)
			name := strings.TrimLeft(a, "-")
			if !strings.Contains(name, "=") && valueFlags[name] && i+1 < len(args) {
				i++
				flags = append(flags, args[i])
			}
			continue
		}
		pos = append(pos, a)
	}
	return append(flags, pos...)
}

func cmdRemove(args []string) int {
	fs := flag.NewFlagSet("remove", flag.ContinueOnError)
	repo := fs.String("repo", ".", "path to git repository")
	backupDir := fs.String("backup-dir", defaultBackupDir(), "private backup directory")
	retainDays := fs.Int("retain-days", defaultRetainDays, "auto-prune dated backups older than this many days (0 to disable)")
	dryRun := fs.Bool("dry-run", false, "show what would be archived and removed without mutating anything")
	alwaysArchive := fs.Bool("always-archive", false, "archive even clean worktrees already reachable from main")
	if err := fs.Parse(permuteFlags(args, map[string]bool{"repo": true, "backup-dir": true, "retain-days": true})); err != nil {
		return 2
	}
	targets := fs.Args()
	if len(targets) == 0 {
		fmt.Fprintln(os.Stderr, "Usage: worktree-clean remove [flags] <worktree-path>...")
		return 2
	}
	for _, raw := range targets {
		if strings.HasPrefix(raw, "-") {
			fmt.Fprintf(os.Stderr, "worktree-clean: unexpected flag-like argument %q\n", raw)
			return 2
		}
	}

	entries, err := listWorktrees(*repo)
	if err != nil || len(entries) == 0 {
		fmt.Fprintf(os.Stderr, "worktree-clean: %v\n", err)
		return 1
	}
	primaryPath := entries[0].Path
	primaryBranch := entries[0].Branch
	byPath := map[string]worktreeEntry{}
	for _, e := range entries {
		byPath[e.Path] = e
	}

	type validatedTarget struct {
		absPath      string
		audit        worktreeAudit
		needsArchive bool
	}
	validated := make([]validatedTarget, 0, len(targets))

	// Phase 1: resolve and audit every target before mutating any worktree.
	for _, rawTarget := range targets {
		candidate := rawTarget
		if !filepath.IsAbs(candidate) && !strings.ContainsRune(candidate, filepath.Separator) {
			if _, statErr := os.Stat(candidate); os.IsNotExist(statErr) {
				slugPath := filepath.Join(primaryPath, ".worktrees", candidate)
				if _, slugErr := os.Stat(slugPath); slugErr == nil {
					candidate = slugPath
				}
			}
		}
		absTarget, err := filepath.Abs(candidate)
		if err != nil {
			fmt.Fprintf(os.Stderr, "worktree-clean: resolve %q: %v\n", rawTarget, err)
			return 1
		}
		if eval, err := filepath.EvalSymlinks(absTarget); err == nil {
			absTarget = eval
		}
		if absTarget == primaryPath {
			fmt.Fprintf(os.Stderr, "worktree-clean: refusing to remove primary checkout %s\n", absTarget)
			return 1
		}
		entry, ok := byPath[absTarget]
		if !ok {
			fmt.Fprintf(os.Stderr, "worktree-clean: %s is not a registered linked worktree\n", absTarget)
			return 1
		}

		audit := auditWorktree(*repo, entry, false, primaryBranch)
		if audit.Missing {
			fmt.Fprintf(os.Stderr, "worktree-clean: refusing to remove %s (worktree path missing or inaccessible; restore or inspect metadata manually)\n", absTarget)
			return 1
		}
		if audit.AuditErr != nil {
			fmt.Fprintf(os.Stderr, "worktree-clean: refusing to remove %s (audit failed: %v)\n", absTarget, audit.AuditErr)
			return 1
		}
		if len(audit.ActivePIDs) > 0 {
			fmt.Fprintf(os.Stderr, "worktree-clean: refusing to remove %s (active processes in worktree: %v)\n", absTarget, audit.ActivePIDs)
			return 1
		}
		if len(audit.ActiveOps) > 0 {
			fmt.Fprintf(os.Stderr, "worktree-clean: refusing to remove %s (active git ops: %s; finish or abort the operation before removing)\n", absTarget, strings.Join(audit.ActiveOps, ","))
			return 1
		}

		needsArchive := *alwaysArchive || len(audit.DirtyLines) > 0 || len(audit.Ignored) > 0 || (!audit.InMain && (audit.Entry.Detached || !audit.InUpstream))
		validated = append(validated, validatedTarget{absPath: absTarget, audit: audit, needsArchive: needsArchive})
	}

	// Phase 2: dry-run report or archive + remove.
	for _, vt := range validated {
		absTarget := vt.absPath
		audit := vt.audit
		if *dryRun {
			fmt.Printf("DRY-RUN: %s (archive=%v dirty=%d ignored=%d in_main=%v in_upstream=%v)\n", absTarget, vt.needsArchive, len(audit.DirtyLines), len(audit.Ignored), audit.InMain, audit.InUpstream)
			continue
		}

		if vt.needsArchive {
			snap, err := archiveAndVerify(*repo, audit, *backupDir)
			if err != nil {
				fmt.Fprintf(os.Stderr, "worktree-clean: backup/verify failed for %s: %v (worktree left untouched)\n", absTarget, err)
				return 1
			}
			if beforeFinalVerifyHook != nil {
				beforeFinalVerifyHook(absTarget)
			}
			if err := verifyQuiescentBeforeRemove(absTarget, snap); err != nil {
				fmt.Fprintf(os.Stderr, "worktree-clean: aborting removal of %s (%v; archive kept at %s)\n", absTarget, err, snap.BackupDir)
				return 1
			}
			fmt.Printf("ARCHIVED & VERIFIED: %s -> %s\n", absTarget, snap.BackupDir)
			if _, err := runGit(*repo, "worktree", "remove", "--force", absTarget); err != nil {
				fmt.Fprintf(os.Stderr, "worktree-clean: %v\n", err)
				return 1
			}
		} else {
			// Omit --force on the no-archive path so Git itself rejects any unexpected dirtiness.
			if _, err := runGit(*repo, "worktree", "remove", absTarget); err != nil {
				fmt.Fprintf(os.Stderr, "worktree-clean: %v\n", err)
				return 1
			}
		}
		fmt.Printf("REMOVED: %s\n", absTarget)
	}
	if !*dryRun && *retainDays > 0 && filepath.Clean(filepath.Dir(*backupDir)) == filepath.Clean(defaultBackupRoot()) {
		pruned, err := pruneOldBackups(defaultBackupRoot(), *retainDays, time.Now())
		if err != nil {
			fmt.Fprintf(os.Stderr, "worktree-clean: warning: prune old backups: %v\n", err)
		} else if pruned > 0 {
			fmt.Printf("PRUNED %d old backup day(s) (>%dd) from %s\n", pruned, *retainDays, defaultBackupRoot())
		}
	}
	return 0
}

func main() {
	if len(os.Args) < 2 {
		os.Exit(cmdList(nil))
	}
	switch os.Args[1] {
	case "-h", "--help", "help":
		fmt.Println("Usage: worktree-clean <list|remove|rm> [flags] [worktree-path...]")
		os.Exit(0)
	case "list":
		os.Exit(cmdList(os.Args[2:]))
	case "remove", "rm":
		os.Exit(cmdRemove(os.Args[2:]))
	default:
		fmt.Fprintf(os.Stderr, "Unknown subcommand %q (expected list or remove)\n", os.Args[1])
		os.Exit(2)
	}
}

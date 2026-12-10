package checkpoint

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const (
	DefaultMaxNonLFSBytes = 10 * 1024 * 1024 // 10 MiB
	DefaultIdleQuiet      = 10 * time.Minute
	DefaultMaxAgeCeiling  = 2 * time.Hour
	DefaultBriefRollover  = 6 * time.Hour
)

var ErrLockBusy = errors.New("vault-checkpoint lock is currently held by another process")

type RunnerConfig struct {
	RepoDir        string
	StateDir       string
	EventsDir      string
	Host           string
	GitBin         string
	RequireLFS     bool
	MaxNonLFSBytes int64
	IdleQuiet      time.Duration
	MaxAgeCeiling  time.Duration
	BriefRollover  time.Duration
	Alerts         *AlertDeduplicator
	Now            func() time.Time
}

func (c *RunnerConfig) now() time.Time {
	if c.Now != nil {
		return c.Now()
	}
	return time.Now()
}

func (c *RunnerConfig) gitBin() string {
	if strings.TrimSpace(c.GitBin) != "" {
		return c.GitBin
	}
	return "git"
}

func (c *RunnerConfig) maxNonLFS() int64 {
	if c.MaxNonLFSBytes > 0 {
		return c.MaxNonLFSBytes
	}
	return DefaultMaxNonLFSBytes
}

func (c *RunnerConfig) idleQuiet() time.Duration {
	if c.IdleQuiet > 0 {
		return c.IdleQuiet
	}
	return DefaultIdleQuiet
}

func (c *RunnerConfig) maxAgeCeiling() time.Duration {
	if c.MaxAgeCeiling > 0 {
		return c.MaxAgeCeiling
	}
	return DefaultMaxAgeCeiling
}

func (c *RunnerConfig) briefRollover() time.Duration {
	if c.BriefRollover > 0 {
		return c.BriefRollover
	}
	return DefaultBriefRollover
}

// sanitizedGitEnv strips ALL GIT_* variables except GIT_SSH_COMMAND so hostile or
// inherited Git environment settings cannot alter signing, filters, hooks, or pathspecs.
func sanitizedGitEnv(extra ...string) []string {
	env := make([]string, 0, len(os.Environ())+len(extra))
	for _, kv := range os.Environ() {
		k, _, ok := strings.Cut(kv, "=")
		if !ok {
			continue
		}
		if strings.HasPrefix(k, "GIT_") && k != "GIT_SSH_COMMAND" {
			continue
		}
		env = append(env, kv)
	}
	env = append(env, extra...)
	return env
}

func (c *RunnerConfig) runGitWithIO(stdin []byte, extraEnv []string, args ...string) ([]byte, error) {
	full := append([]string{"--no-replace-objects", "--literal-pathspecs", "-C", c.RepoDir}, args...)
	cmd := exec.Command(c.gitBin(), full...)
	cmd.Env = sanitizedGitEnv(extraEnv...)
	if stdin != nil {
		cmd.Stdin = bytes.NewReader(stdin)
	}
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	if err != nil {
		sub := "git"
		if len(args) > 0 {
			sub = "git " + args[0]
		}
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = strings.TrimSpace(stdout.String())
		}
		return stdout.Bytes(), fmt.Errorf("%s failed: %w (%s)", sub, err, msg)
	}
	return stdout.Bytes(), nil
}

func (c *RunnerConfig) runGit(args ...string) (string, error) {
	out, err := c.runGitWithIO(nil, nil, args...)
	return string(out), err
}

func (c *RunnerConfig) runGitIdx(indexFile string, stdin []byte, args ...string) ([]byte, error) {
	return c.runGitWithIO(stdin, []string{"GIT_INDEX_FILE=" + indexFile}, args...)
}

// AcquireRepoLock takes an exclusive non-blocking flock under stateDir using O_NOFOLLOW.
func AcquireRepoLock(stateDir string) (*os.File, error) {
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		return nil, err
	}
	lockPath := filepath.Join(stateDir, "git.lock")
	fd, err := syscall.Open(lockPath, syscall.O_CREAT|syscall.O_RDWR|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0o600)
	if err != nil {
		return nil, err
	}
	f := os.NewFile(uintptr(fd), lockPath)
	info, statErr := f.Stat()
	if statErr != nil || !info.Mode().IsRegular() {
		_ = f.Close()
		return nil, fmt.Errorf("lock path %s is not a regular file", lockPath)
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		_ = f.Close()
		if errors.Is(err, syscall.EWOULDBLOCK) || errors.Is(err, syscall.EAGAIN) {
			return nil, ErrLockBusy
		}
		return nil, err
	}
	return f, nil
}

func ReleaseRepoLock(f *os.File) {
	if f == nil {
		return
	}
	_ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
	_ = f.Close()
}

// CheckRepoHealth validates branch, worktree root, cutover markers, and clean Git state.
func (c *RunnerConfig) CheckRepoHealth(requireOrigin bool) error {
	for _, rel := range []string{".fulcrum", ".fulcrum/shared-runtime"} {
		full := filepath.Join(c.RepoDir, rel)
		info, err := os.Lstat(full)
		if err == nil {
			if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
				return fmt.Errorf("cutover marker directory %s cannot be inspected safely", rel)
			}
		} else if !os.IsNotExist(err) {
			return fmt.Errorf("inspect %s: %w", rel, err)
		}
	}
	for _, marker := range []string{".fulcrum/shared-runtime/cutover.json", ".fulcrum/shared-runtime/cutover.json.partial"} {
		if _, err := os.Lstat(filepath.Join(c.RepoDir, marker)); err == nil {
			return fmt.Errorf("vault checkpoint paused: shared vault cutover marker present")
		}
	}

	topRaw, err := c.runGit("rev-parse", "--show-toplevel")
	if err != nil {
		return fmt.Errorf("not a valid Git worktree: %w", err)
	}
	topReal, err1 := filepath.EvalSymlinks(strings.TrimSpace(topRaw))
	repoReal, err2 := filepath.EvalSymlinks(c.RepoDir)
	if err1 != nil || err2 != nil || topReal != repoReal {
		return fmt.Errorf("vault checkpoint must run at repository root")
	}

	branchRaw, err := c.runGit("symbolic-ref", "--quiet", "--short", "HEAD")
	if err != nil {
		return fmt.Errorf("vault checkpoint cannot run on detached HEAD")
	}
	if strings.TrimSpace(branchRaw) != "main" {
		return fmt.Errorf("vault checkpoint requires branch main (found %s)", strings.TrimSpace(branchRaw))
	}
	if _, err := c.runGit("rev-parse", "--verify", "HEAD"); err != nil {
		return fmt.Errorf("vault repository requires an existing initial commit")
	}
	if requireOrigin {
		if _, err := c.runGit("remote", "get-url", "origin"); err != nil {
			return fmt.Errorf("vault repository requires configured origin remote")
		}
	}
	for _, state := range []string{"MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer"} {
		pRaw, pErr := c.runGit("rev-parse", "--git-path", state)
		if pErr != nil {
			return pErr
		}
		p := strings.TrimSpace(pRaw)
		if !filepath.IsAbs(p) {
			p = filepath.Join(c.RepoDir, p)
		}
		if _, err := os.Lstat(p); err == nil {
			return fmt.Errorf("vault checkpoint paused: finish existing Git operation (%s)", state)
		}
	}
	unmerged, err := c.runGit("ls-files", "--unmerged")
	if err != nil {
		return err
	}
	if strings.TrimSpace(unmerged) != "" {
		return fmt.Errorf("vault checkpoint paused: unresolved unmerged files present")
	}
	return nil
}

type DirtyEntry struct {
	Path      string
	Untracked bool
	Deleted   bool
	Status    string // "A", "M", "D"
}

// ListDirtyEntries parses `git status --porcelain=v1 -z --untracked-files=all`,
// preserving exact raw path bytes and handling both ends of renames/copies.
func (c *RunnerConfig) ListDirtyEntries() ([]DirtyEntry, error) {
	raw, err := c.runGit("status", "--porcelain=v1", "-z", "--untracked-files=all")
	if err != nil {
		return nil, err
	}
	if raw == "" {
		return nil, nil
	}
	parts := strings.Split(raw, "\x00")
	seen := map[string]DirtyEntry{}
	var order []string
	addEntry := func(e DirtyEntry) {
		if prev, exists := seen[e.Path]; !exists {
			order = append(order, e.Path)
			seen[e.Path] = e
		} else {
			// Never let an untracked entry mask a tracked entry (e.g. D + ?? on a denied path).
			if !prev.Untracked && e.Untracked {
				e.Untracked = false
			}
			seen[e.Path] = e
		}
	}
	for i := 0; i < len(parts); i++ {
		rec := parts[i]
		if len(rec) < 4 {
			continue
		}
		xy := rec[:2]
		p := rec[3:]
		isRename := xy[0] == 'R' || xy[1] == 'R'
		isCopy := xy[0] == 'C' || xy[1] == 'C'

		var src string
		if isRename || isCopy {
			if i+1 >= len(parts) {
				return nil, fmt.Errorf("malformed porcelain rename/copy entry")
			}
			src = parts[i+1]
			i++
			if !ValidateGitRelPath(src) {
				return nil, fmt.Errorf("invalid source path in porcelain rename/copy")
			}
			if IsDeniedPath(src) {
				return nil, fmt.Errorf("fail-closed: staged rename/copy from denied path %q", src)
			}
		}

		if !ValidateGitRelPath(p) {
			return nil, fmt.Errorf("invalid path in porcelain status")
		}
		untracked := xy == "??"
		deleted := xy[1] == 'D' || (xy[0] == 'D' && !isRename)
		status := "M"
		if deleted {
			status = "D"
		} else if untracked || xy[0] == 'A' || isRename || isCopy {
			status = "A"
		}
		if isRename {
			addEntry(DirtyEntry{
				Path:      src,
				Untracked: false,
				Deleted:   true,
				Status:    "D",
			})
		}
		addEntry(DirtyEntry{
			Path:      p,
			Untracked: untracked,
			Deleted:   deleted,
			Status:    status,
		})
	}

	out := make([]DirtyEntry, 0, len(order))
	for _, p := range order {
		out = append(out, seen[p])
	}
	return out, nil
}

func (c *RunnerConfig) assertNoTrackedDeniedPaths(entries []DirtyEntry) error {
	for _, e := range entries {
		if IsDeniedPath(e.Path) && !e.Untracked {
			return fmt.Errorf("fail-closed: tracked denied path %q present in index/worktree", e.Path)
		}
	}
	return nil
}

func (c *RunnerConfig) verifyLFSReady() error {
	cleanFilter, err := c.runGit("config", "--get", "filter.lfs.clean")
	if err != nil || strings.TrimSpace(cleanFilter) == "" {
		return fmt.Errorf("git-lfs filter is not configured (filter.lfs.clean missing)")
	}
	if _, err := exec.LookPath("git-lfs"); err != nil {
		return fmt.Errorf("git-lfs executable not found on PATH")
	}
	return nil
}

// runCheckAttrFilter invokes `git check-attr filter` with optional config overrides and `--source`.
func (c *RunnerConfig) runCheckAttrFilter(sourceRef string, paths []string, extraPrefix ...string) (map[string]string, error) {
	result := make(map[string]string, len(paths))
	if len(paths) == 0 {
		return result, nil
	}
	args := append([]string{}, extraPrefix...)
	args = append(args, "check-attr")
	if strings.TrimSpace(sourceRef) != "" {
		args = append(args, "--source="+sourceRef)
	}
	args = append(args, "-z", "filter", "--")
	args = append(args, paths...)
	raw, err := c.runGitWithIO(nil, nil, args...)
	if err != nil {
		return nil, err
	}
	parts := bytes.Split(raw, []byte{0})
	for i := 0; i+2 < len(parts); i += 3 {
		p := string(parts[i])
		val := string(parts[i+2])
		result[p] = val
	}
	return result, nil
}

// checkFilterAttrsAt queries BOTH native Git attributes (what git add/checkout will actually
// apply under the repo's real core.ignorecase) AND portable case-sensitive attributes
// (`-c core.ignorecase=false`). If the two disagree on `filter=lfs` for any path (e.g.
// `*.pdf` matching `.PDF` or `*.MD` matching `.md` on APFS), it fails closed so non-portable
// or sneaky case-dependent LFS filters can never bypass either commit or outgoing push checks.
func (c *RunnerConfig) checkFilterAttrsAt(sourceRef string, paths []string) (map[string]string, error) {
	if len(paths) == 0 {
		return map[string]string{}, nil
	}
	native, err := c.runCheckAttrFilter(sourceRef, paths)
	if err != nil {
		return nil, err
	}
	portable, err := c.runCheckAttrFilter(sourceRef, paths, "-c", "core.ignorecase=false")
	if err != nil {
		return nil, err
	}
	for _, p := range paths {
		nv := native[p]
		pv := portable[p]
		if nv != pv && (nv == "lfs" || pv == "lfs") {
			return nil, fmt.Errorf("fail-closed: case-dependent filter=lfs attribute for %q (native=%q, case-sensitive=%q); use case-insensitive .gitattributes patterns", p, nv, pv)
		}
	}
	return portable, nil
}

func (c *RunnerConfig) checkFilterAttrs(paths []string) (map[string]string, error) {
	return c.checkFilterAttrsAt("", paths)
}

type verifiedSnapshot struct {
	Entry  DirtyEntry
	Mode   string // "100644" or "100755"
	Data   []byte // nil on delete or LFS
	Size   int64  // exact verified byte length (for LFS pointer verification)
	UseLFS bool
	Kind   string
	Area   string
	SHA256 string
}

// listStagedPaths returns paths currently differing between HEAD and the real index
// (operator-staged or partially-staged work that automated RunCommit must not clobber).
func (c *RunnerConfig) listStagedPaths() (map[string]bool, error) {
	raw, err := c.runGitWithIO(nil, nil, "diff", "--cached", "--name-only", "-z")
	if err != nil {
		return nil, err
	}
	out := map[string]bool{}
	for _, rec := range bytes.Split(raw, []byte{0}) {
		if len(rec) > 0 {
			out[string(rec)] = true
		}
	}
	return out, nil
}

// verifyAndCaptureCandidates validates every selected entry and captures the exact bytes
// confined inside RepoDir without following symlinks in ANY path component.
func (c *RunnerConfig) verifyAndCaptureCandidates(
	entries []DirtyEntry,
	expectedHashes map[string]string,
) ([]verifiedSnapshot, error) {
	var nonDeleted []string
	var eligible []DirtyEntry
	for _, e := range entries {
		if IsDeniedPath(e.Path) {
			if e.Untracked {
				continue
			}
			return nil, fmt.Errorf("fail-closed: tracked denied path %q", e.Path)
		}
		eligible = append(eligible, e)
		if !e.Deleted {
			nonDeleted = append(nonDeleted, e.Path)
		}
	}
	if len(eligible) == 0 {
		return nil, nil
	}

	// If .gitattributes is dirty in the working tree but NOT part of this batch,
	// evaluate attributes against HEAD so an uncommitted .gitattributes edit cannot fool staging.
	attrSource := ""
	inBatch := map[string]bool{}
	for _, e := range eligible {
		inBatch[e.Path] = true
	}
	if !inBatch[".gitattributes"] {
		if stRaw, stErr := c.runGit("status", "--porcelain=v1", "--", ".gitattributes"); stErr == nil && strings.TrimSpace(stRaw) != "" {
			attrSource = "HEAD"
		}
	}
	filters, err := c.checkFilterAttrsAt(attrSource, nonDeleted)
	if err != nil {
		return nil, fmt.Errorf("fail-closed: check-attr filter failed: %w", err)
	}
	checkedLFS := false

	snapshots := make([]verifiedSnapshot, 0, len(eligible))
	for _, e := range eligible {
		abs := filepath.Join(c.RepoDir, filepath.FromSlash(e.Path))
		if e.Deleted {
			// Verify deletion by actual absence on disk (ENOENT), not porcelain alone.
			if _, statErr := os.Lstat(abs); !os.IsNotExist(statErr) {
				return nil, fmt.Errorf("fail-closed: path %q marked deleted in index still exists on disk", e.Path)
			}
			snapshots = append(snapshots, verifiedSnapshot{
				Entry: e,
				Area:  ClassifyArea(e.Path),
				Kind:  ClassifyKindFromBytes(e.Path, nil),
			})
			continue
		}

		useLFS := filters[e.Path] == "lfs"
		// Never allow .gitattributes filter=lfs to exempt Markdown/text or non-approved extensions
		// from confidentiality policy, conflict scanning, or the 10 MiB non-LFS cap.
		if useLFS && !IsLFSPath(e.Path) {
			return nil, fmt.Errorf("fail-closed: filter=lfs is not permitted on non-LFS path %q", e.Path)
		}
		if IsLFSPath(e.Path) && c.RequireLFS {
			if !useLFS {
				return nil, fmt.Errorf("fail-closed: LFS extension %q does not resolve filter=lfs in .gitattributes", e.Path)
			}
			if !checkedLFS {
				if err := c.verifyLFSReady(); err != nil {
					return nil, fmt.Errorf("fail-closed: %w", err)
				}
				checkedLFS = true
			}
		}

		var data []byte
		var fileMode os.FileMode
		var actualSHA string
		var actualSize int64
		if useLFS {
			var streamErr error
			fileMode, actualSize, actualSHA, streamErr = StreamFileSHA256InRootNoFollow(c.RepoDir, e.Path)
			if streamErr != nil {
				return nil, fmt.Errorf("fail-closed: refusing unreadable/symlink/non-regular LFS file %q: %w", e.Path, streamErr)
			}
		} else {
			var readErr error
			data, fileMode, actualSHA, readErr = ReadRegularFileInRootNoFollow(c.RepoDir, e.Path, c.maxNonLFS())
			if readErr != nil {
				if errors.Is(readErr, ErrFileTooLarge) {
					return nil, fmt.Errorf("fail-closed: file %q exceeds %d byte cap", e.Path, c.maxNonLFS())
				}
				return nil, fmt.Errorf("fail-closed: refusing unreadable/symlink/non-regular file %q: %w", e.Path, readErr)
			}
			actualSize = int64(len(data))
		}
		if expectedHashes != nil {
			if want, ok := expectedHashes[e.Path]; ok {
				if want == "" || actualSHA != want {
					return nil, fmt.Errorf("hash mismatch for %q", e.Path)
				}
			}
		}
		if !useLFS {
			if err := InspectMarkdownPolicy(c.RepoDir, e.Path, data); err != nil {
				return nil, fmt.Errorf("fail-closed: policy violation in %q: %w", e.Path, err)
			}
			if IsTextPath(e.Path) {
				hasMarkers, scanErr := HasConflictMarkersReader(bytes.NewReader(data))
				if scanErr != nil {
					return nil, fmt.Errorf("fail-closed: conflict scan error in %q: %w", e.Path, scanErr)
				}
				if hasMarkers {
					return nil, fmt.Errorf("fail-closed: unresolved Git conflict markers in %q", e.Path)
				}
			}
		}
		gitMode := "100644"
		if fileMode&0o111 != 0 {
			gitMode = "100755"
		}
		snapshots = append(snapshots, verifiedSnapshot{
			Entry:  e,
			Mode:   gitMode,
			Data:   data,
			Size:   actualSize,
			UseLFS: useLFS,
			Area:   ClassifyArea(e.Path),
			Kind:   ClassifyKindFromBytes(e.Path, data),
			SHA256: actualSHA,
		})
	}
	return snapshots, nil
}

type CommitResult struct {
	Committed int
	Commits   []string
}

// commitSnapshots builds an isolated temporary index from HEAD, injects ONLY the exact
// verified blobs/LFS pointers without re-reading working-tree bytes at commit time,
// commits via write-tree + commit-tree + CAS update-ref, and selectively refreshes
// only the committed paths in the main index (preserving any operator-staged work).
func (c *RunnerConfig) commitSnapshots(snapshots []verifiedSnapshot, writer, trigger, runID string) (string, error) {
	if len(snapshots) == 0 {
		return "", nil
	}
	sort.Slice(snapshots, func(i, j int) bool { return snapshots[i].Entry.Path < snapshots[j].Entry.Path })

	headRaw, err := c.runGit("rev-parse", "HEAD")
	if err != nil {
		return "", err
	}
	headOID := strings.TrimSpace(headRaw)
	headTreeRaw, err := c.runGit("rev-parse", "HEAD^{tree}")
	if err != nil {
		return "", err
	}
	headTreeOID := strings.TrimSpace(headTreeRaw)

	tmpDir, err := os.MkdirTemp("", "vault-checkpoint-idx-*")
	if err != nil {
		return "", err
	}
	defer os.RemoveAll(tmpDir)
	_ = os.Chmod(tmpDir, 0o700)
	tmpIndex := filepath.Join(tmpDir, "index")

	if _, err := c.runGitIdx(tmpIndex, nil, "read-tree", headOID); err != nil {
		return "", err
	}

	type committedIndexEntry struct {
		Path    string
		Mode    string
		OID     string
		Deleted bool
	}
	var committedEntries []committedIndexEntry
	changes := make([]StagedFileChange, 0, len(snapshots))

	for _, snap := range snapshots {
		p := snap.Entry.Path
		if snap.Entry.Deleted {
			if _, err := c.runGitIdx(tmpIndex, nil, "update-index", "--force-remove", "--", p); err != nil {
				return "", err
			}
			committedEntries = append(committedEntries, committedIndexEntry{Path: p, Deleted: true})
		} else if snap.UseLFS && c.RequireLFS {
			if _, err := c.runGitIdx(tmpIndex, nil, "add", "--", p); err != nil {
				return "", err
			}
			stageRaw, err := c.runGitIdx(tmpIndex, nil, "ls-files", "--stage", "-z", "--", p)
			if err != nil {
				return "", err
			}
			mode, oid, parseErr := parseLsFilesStageSingle(stageRaw, p)
			if parseErr != nil {
				return "", fmt.Errorf("fail-closed: inspect staged LFS object for %q: %w", p, parseErr)
			}
			if mode != "100644" && mode != "100755" {
				return "", fmt.Errorf("fail-closed: staged mode %s disallowed for %q", mode, p)
			}
			blob, err := c.runGitWithIO(nil, nil, "cat-file", "blob", oid)
			if err != nil {
				return "", err
			}
			ptrOID, ptrSize, ok := ParseLFSPointer(blob)
			if !ok {
				return "", fmt.Errorf("fail-closed: staged LFS path %q did not produce a valid LFS pointer", p)
			}
			if ptrOID != snap.SHA256 || ptrSize != snap.Size {
				return "", fmt.Errorf("fail-closed: staged LFS pointer for %q changed concurrently (TOCTOU)", p)
			}
			committedEntries = append(committedEntries, committedIndexEntry{Path: p, Mode: mode, OID: oid})
		} else {
			oidRaw, err := c.runGitWithIO(snap.Data, nil, "hash-object", "-w", "--stdin")
			if err != nil {
				return "", err
			}
			oid := strings.TrimSpace(string(oidRaw))
			cacheInfo := fmt.Sprintf("%s,%s,%s", snap.Mode, oid, p)
			if _, err := c.runGitIdx(tmpIndex, nil, "update-index", "--add", "--cacheinfo", cacheInfo); err != nil {
				return "", err
			}
			committedEntries = append(committedEntries, committedIndexEntry{Path: p, Mode: snap.Mode, OID: oid})
		}
		changes = append(changes, StagedFileChange{
			Path:   p,
			Status: snap.Entry.Status,
			Area:   snap.Area,
			Kind:   snap.Kind,
		})
	}
	// Enforce ADR-0002 companion pairing against the full resulting commit tree
	// (blocks committing an orphaned .meta.md or deleting a binary while keeping its companion).
	treeListRaw, err := c.runGitIdx(tmpIndex, nil, "ls-files", "-z")
	if err != nil {
		return "", err
	}
	resultingTreePaths := map[string]bool{}
	for _, rec := range bytes.Split(treeListRaw, []byte{0}) {
		if len(rec) > 0 {
			resultingTreePaths[string(rec)] = true
		}
	}
	for _, snap := range snapshots {
		if !snap.Entry.Deleted && IsMetaMdPath(snap.Entry.Path) {
			if err := InspectCompanionTreePairing(snap.Entry.Path, snap.Data, resultingTreePaths); err != nil {
				return "", fmt.Errorf("fail-closed: %w", err)
			}
		}
		if snap.Entry.Deleted {
			for p := range resultingTreePaths {
				if sib, ok := StripMetaMdSuffix(p); ok && sib == snap.Entry.Path {
					return "", fmt.Errorf("fail-closed: deleting %q would leave orphaned companion %q", snap.Entry.Path, p)
				}
			}
		}
	}

	treeRaw, err := c.runGitIdx(tmpIndex, nil, "write-tree")
	if err != nil {
		return "", err
	}
	treeOID := strings.TrimSpace(string(treeRaw))
	if treeOID == headTreeOID {
		return "", nil
	}

	host := c.Host
	if host == "" {
		host, _ = os.Hostname()
	}
	msg, err := FormatCommitMessage(CommitMetadata{
		Writer:  writer,
		Trigger: trigger,
		Host:    host,
		RunID:   runID,
		Changes: changes,
	})
	if err != nil {
		return "", err
	}

	commitArgs := []string{"commit-tree", treeOID, "-p", headOID}
	if gpgRaw, gErr := c.runGit("config", "--bool", "--get", "commit.gpgsign"); gErr == nil && strings.TrimSpace(gpgRaw) == "true" {
		commitArgs = append(commitArgs, "-S")
	}
	commitRaw, err := c.runGitWithIO([]byte(msg), nil, commitArgs...)
	if err != nil {
		return "", err
	}
	newCommitOID := strings.TrimSpace(string(commitRaw))

	// CAS update refs/heads/main so concurrent manual commits cannot be overwritten.
	if _, err := c.runGit("update-ref", "-m", "vault-checkpoint: "+trigger, "refs/heads/main", newCommitOID, headOID); err != nil {
		return "", err
	}

	// Selectively sync ONLY the committed paths into the main index so unrelated
	// operator-staged work stays preserved.
	var indexInfo bytes.Buffer
	for _, ce := range committedEntries {
		if ce.Deleted {
			fmt.Fprintf(&indexInfo, "0 %s\t%s\x00", strings.Repeat("0", 40), ce.Path)
		} else {
			fmt.Fprintf(&indexInfo, "%s %s\t%s\x00", ce.Mode, ce.OID, ce.Path)
		}
	}
	if indexInfo.Len() > 0 {
		if _, err := c.runGitWithIO(indexInfo.Bytes(), nil, "update-index", "-z", "--index-info"); err != nil {
			return newCommitOID, fmt.Errorf("commit %s succeeded but main index refresh failed: %w", newCommitOID[:min(12, len(newCommitOID))], err)
		}
	}
	return newCommitOID, nil
}

func parseLsFilesStageSingle(raw []byte, expectedPath string) (mode, oid string, err error) {
	recs := bytes.Split(raw, []byte{0})
	for _, rec := range recs {
		if len(rec) == 0 {
			continue
		}
		meta, pathPart, ok := bytes.Cut(rec, []byte{'\t'})
		if !ok || string(pathPart) != expectedPath {
			continue
		}
		fields := strings.Fields(string(meta))
		if len(fields) >= 2 {
			return fields[0], fields[1], nil
		}
	}
	return "", "", fmt.Errorf("no staged index entry found")
}

func (c *RunnerConfig) reportOpErr(operation, categoryKey, title, safeSummary string, err error) error {
	if c.Alerts != nil && err != nil {
		c.Alerts.ReportFailure(operation, categoryKey, title, safeSummary)
	}
	return err
}

// RunCommit executes one primary-host checkpoint evaluation pass (ADR-0024).
func (c *RunnerConfig) RunCommit() (CommitResult, error) {
	var res CommitResult
	if err := c.CheckRepoHealth(false); err != nil {
		return res, c.reportOpErr(
			"commit",
			"health",
			"Vault Checkpoint Paused",
			"Repository is not ready for automated checkpoints (inspect journalctl --user -u vault-checkpoint-commit).",
			err,
		)
	}

	now := c.now()
	cur := LoadCursor(c.StateDir)
	events, nextOffsets := ReadNewEvents(c.EventsDir, cur)

	var substantiveBatches []WriteEventRecord
	for _, ev := range events {
		if ev.Phase == "batch_complete" && ev.BatchKind == "substantive" {
			substantiveBatches = append(substantiveBatches, ev)
			if ev.RunID != "" {
				for p, rid := range cur.PendingRunFiles {
					if rid == ev.RunID {
						delete(cur.PendingRunFiles, p)
					}
				}
			}
		} else if ev.Phase == "batch_complete" && ev.BatchKind == "brief_only" {
			for _, f := range ev.Files {
				if !ValidateGitRelPath(f.Path) || IsDeniedPath(f.Path) {
					continue
				}
				sha := ""
				if f.SHA256 != nil {
					sha = *f.SHA256
				}
				if sha != "" {
					cur.PendingBriefs[f.Path] = PendingWriter{Writer: ev.Writer, SHA256: sha}
				}
			}
			if ev.RunID != "" {
				for p, rid := range cur.PendingRunFiles {
					if rid == ev.RunID {
						delete(cur.PendingRunFiles, p)
					}
				}
			}
		} else if ev.Phase == "file" {
			for _, f := range ev.Files {
				if !ValidateGitRelPath(f.Path) || IsDeniedPath(f.Path) {
					continue
				}
				sha := ""
				if f.SHA256 != nil {
					sha = *f.SHA256
				}
				if ev.RunID != "" {
					// In-progress automated run output: hold out of interactive idle sweeps until batch_complete.
					cur.PendingRunFiles[f.Path] = ev.RunID
				}
				if prev, ok := cur.PendingWriters[f.Path]; ok && prev.Writer != ev.Writer {
					cur.PendingWriters[f.Path] = PendingWriter{Writer: "mixed", SHA256: sha}
					cur.MixedPaths[f.Path] = true
				} else {
					cur.PendingWriters[f.Path] = PendingWriter{Writer: ev.Writer, SHA256: sha}
				}
			}
		}
	}
	// 1. Process substantive completed batches with strict hash-verified path-scoped staging.
	for _, batch := range substantiveBatches {
		dirtyList, err := c.ListDirtyEntries()
		if err != nil {
			return res, c.reportOpErr("commit", "status", "Vault Checkpoint Failed", "Could not inspect Vault Git status.", err)
		}
		if err := c.assertNoTrackedDeniedPaths(dirtyList); err != nil {
			return res, c.reportOpErr("commit", "tracked-denied", "Vault Checkpoint Blocked", "A restricted path is tracked in Vault Git.", err)
		}
		dirtyByPath := map[string]DirtyEntry{}
		for _, d := range dirtyList {
			dirtyByPath[d.Path] = d
		}

		batchLatest := map[string]WriteEventFile{}
		for _, f := range batch.Files {
			if !ValidateGitRelPath(f.Path) || IsDeniedPath(f.Path) {
				continue
			}
			batchLatest[f.Path] = f
		}

		var stageSet []DirtyEntry
		expectedHashes := map[string]string{}
		rejectedInBatch := map[string]bool{}
		seen := map[string]bool{}
		stagedByOp, _ := c.listStagedPaths()

		for p, wf := range batchLatest {
			d, isDirty := dirtyByPath[p]
			if !isDirty || stagedByOp[p] {
				continue
			}
			if wf.Op == "delete" {
				if _, statErr := os.Lstat(filepath.Join(c.RepoDir, filepath.FromSlash(p))); os.IsNotExist(statErr) && d.Deleted {
					stageSet = append(stageSet, d)
					seen[p] = true
				} else {
					rejectedInBatch[p] = true
					cur.MixedPaths[p] = true
				}
				continue
			}
			// Require a valid non-empty post-write SHA-256 on every non-delete batch entry.
			if d.Deleted || wf.SHA256 == nil || strings.TrimSpace(*wf.SHA256) == "" {
				rejectedInBatch[p] = true
				cur.MixedPaths[p] = true
				continue
			}
			actualSHA, shaErr := FileSHA256NoFollow(filepath.Join(c.RepoDir, filepath.FromSlash(p)))
			if shaErr != nil || actualSHA != *wf.SHA256 {
				rejectedInBatch[p] = true
				cur.MixedPaths[p] = true
				continue
			}
			stageSet = append(stageSet, d)
			expectedHashes[p] = *wf.SHA256
			seen[p] = true
		}

		// Fold ONLY hash-verified pending briefs into the substantive checkpoint
		// (never folding human-edited or unreceipted briefs as automated work).
		foldedBrief := false
		for _, d := range dirtyList {
			if !IsBriefPath(d.Path) || seen[d.Path] || rejectedInBatch[d.Path] || cur.MixedPaths[d.Path] || stagedByOp[d.Path] {
				continue
			}
			pb, hasReceipt := cur.PendingBriefs[d.Path]
			if !hasReceipt || pb.SHA256 == "" || d.Deleted {
				cur.MixedPaths[d.Path] = true
				continue
			}
			actualSHA, shaErr := FileSHA256NoFollow(filepath.Join(c.RepoDir, filepath.FromSlash(d.Path)))
			if shaErr != nil || actualSHA != pb.SHA256 {
				cur.MixedPaths[d.Path] = true
				continue
			}
			stageSet = append(stageSet, d)
			expectedHashes[d.Path] = pb.SHA256
			seen[d.Path] = true
			foldedBrief = true
		}
		if len(stageSet) > 0 {
			snapshots, err := c.verifyAndCaptureCandidates(stageSet, expectedHashes)
			if err != nil {
				return res, c.reportOpErr("commit", "preflight-batch", "Vault Checkpoint Blocked", "Preflight blocked an automated checkpoint (inspect journalctl).", err)
			}
			sha, err := c.commitSnapshots(snapshots, batch.Writer, "batch-complete", batch.RunID)
			if err != nil {
				return res, c.reportOpErr("commit", "commit-batch", "Vault Checkpoint Failed", "Failed to create automated Vault checkpoint (inspect journalctl).", err)
			}
			if sha != "" {
				res.Committed++
				res.Commits = append(res.Commits, sha)
				for _, s := range snapshots {
					delete(cur.MixedPaths, s.Entry.Path)
					delete(cur.PendingWriters, s.Entry.Path)
					delete(cur.PendingBriefs, s.Entry.Path)
					delete(cur.PendingRunFiles, s.Entry.Path)
					delete(cur.FirstDirtyAt, s.Entry.Path)
				}
				if foldedBrief {
					cur.LastBrief = now.UTC().Format(time.RFC3339)
				}
			}
		}
	}

	// 2. Evaluate remaining dirty files for interactive idle-debounce or brief-only rollover.
	dirtyList, err := c.ListDirtyEntries()
	if err != nil {
		return res, c.reportOpErr("commit", "status", "Vault Checkpoint Failed", "Could not inspect Vault Git status.", err)
	}
	if err := c.assertNoTrackedDeniedPaths(dirtyList); err != nil {
		return res, c.reportOpErr("commit", "tracked-denied", "Vault Checkpoint Blocked", "A restricted path is tracked in Vault Git.", err)
	}

	// Track first-dirty observation timestamps and prune clean paths from cursor state.
	currentlyDirty := map[string]bool{}
	var nonBrief []DirtyEntry
	var briefOnly []DirtyEntry
	for _, d := range dirtyList {
		if IsDeniedPath(d.Path) {
			continue // untracked denied skipped; tracked denied already rejected above
		}
		currentlyDirty[d.Path] = true
		if _, ok := cur.FirstDirtyAt[d.Path]; !ok {
			cur.FirstDirtyAt[d.Path] = c.initialDirtyTimestamp(d, now).UTC().Format(time.RFC3339)
		}
		if IsBriefPath(d.Path) && !cur.MixedPaths[d.Path] {
			briefOnly = append(briefOnly, d)
		} else {
			nonBrief = append(nonBrief, d)
		}
	}
	for p := range cur.FirstDirtyAt {
		if !currentlyDirty[p] {
			delete(cur.FirstDirtyAt, p)
		}
	}
	for p := range cur.PendingWriters {
		if !currentlyDirty[p] {
			delete(cur.PendingWriters, p)
		}
	}
	for p := range cur.MixedPaths {
		if !currentlyDirty[p] {
			delete(cur.MixedPaths, p)
		}
	}
	for p := range cur.PendingBriefs {
		if !currentlyDirty[p] {
			delete(cur.PendingBriefs, p)
		}
	}
	for p := range cur.PendingRunFiles {
		if !currentlyDirty[p] {
			delete(cur.PendingRunFiles, p)
		}
	}

	// Preserve any file the operator has explicitly staged/partially-staged in the real index
	// across BOTH interactive idle commits and brief-only rollovers.
	stagedByOp, _ := c.listStagedPaths()
	if len(stagedByOp) > 0 {
		filterUnstaged := func(list []DirtyEntry) []DirtyEntry {
			out := make([]DirtyEntry, 0, len(list))
			for _, d := range list {
				if !stagedByOp[d.Path] {
					out = append(out, d)
				}
			}
			return out
		}
		nonBrief = filterUnstaged(nonBrief)
		briefOnly = filterUnstaged(briefOnly)
	}

	// Hold files belonging to an in-progress automated run out of idle-debounce commits
	// (bounded by maxAgeCeiling so a crashed run never strands files permanently).
	if len(cur.PendingRunFiles) > 0 && len(nonBrief) > 0 {
		heldFiltered := make([]DirtyEntry, 0, len(nonBrief))
		for _, d := range nonBrief {
			if _, inRun := cur.PendingRunFiles[d.Path]; inRun {
				if raw, ok := cur.FirstDirtyAt[d.Path]; ok {
					if firstT, pErr := time.Parse(time.RFC3339, raw); pErr == nil && now.Sub(firstT) < c.maxAgeCeiling() {
						continue
					}
				} else {
					continue
				}
			}
			heldFiltered = append(heldFiltered, d)
		}
		nonBrief = heldFiltered
	}

	// Reclassify any brief whose hash no longer matches a verified brief_only receipt
	// into interactive nonBrief (writer=mixed) instead of brief-rollover.
	if len(briefOnly) > 0 {
		var verifiedBriefs []DirtyEntry
		for _, d := range briefOnly {
			pb, hasReceipt := cur.PendingBriefs[d.Path]
			if hasReceipt && pb.SHA256 != "" && !d.Deleted {
				if actualSHA, shaErr := FileSHA256NoFollow(filepath.Join(c.RepoDir, filepath.FromSlash(d.Path))); shaErr == nil && actualSHA == pb.SHA256 {
					verifiedBriefs = append(verifiedBriefs, d)
					continue
				}
				// Brief diverged after an automated receipt -> human mixed edit!
				cur.MixedPaths[d.Path] = true
				nonBrief = append(nonBrief, d)
				continue
			}
			verifiedBriefs = append(verifiedBriefs, d)
		}
		briefOnly = verifiedBriefs
	}

	if len(nonBrief) > 0 {
		newest, oldest := c.ageBounds(nonBrief, cur.FirstDirtyAt, now)
		trigger := ""
		if now.Sub(newest) >= c.idleQuiet() {
			trigger = "idle-debounce"
		} else if now.Sub(oldest) >= c.maxAgeCeiling() {
			trigger = "max-age-ceiling"
		}
		if trigger != "" {
			snapshots, err := c.verifyAndCaptureCandidates(nonBrief, nil)
			if err != nil {
				return res, c.reportOpErr("commit", "preflight-interactive", "Vault Checkpoint Blocked", "Preflight blocked an interactive Vault checkpoint (inspect journalctl).", err)
			}
			if len(snapshots) > 0 {
				writer := determineInteractiveWriter(snapshots, cur.PendingWriters, cur.MixedPaths)
				sha, err := c.commitSnapshots(snapshots, writer, trigger, "")
				if err != nil {
					return res, c.reportOpErr("commit", "commit-interactive", "Vault Checkpoint Failed", "Failed to create interactive Vault checkpoint (inspect journalctl).", err)
				}
				if sha != "" {
					res.Committed++
					res.Commits = append(res.Commits, sha)
					for _, s := range snapshots {
						delete(cur.MixedPaths, s.Entry.Path)
						delete(cur.PendingWriters, s.Entry.Path)
						delete(cur.PendingBriefs, s.Entry.Path)
						delete(cur.PendingRunFiles, s.Entry.Path)
						delete(cur.FirstDirtyAt, s.Entry.Path)
					}
				}
			}
		}
	} else if len(briefOnly) > 0 {
		if c.briefRolloverDue(briefOnly, cur.FirstDirtyAt, cur.LastBrief, now) {
			expectedBriefHashes := map[string]string{}
			briefWriter := "fulcrum:work-intake"
			for _, d := range briefOnly {
				if pb, ok := cur.PendingBriefs[d.Path]; ok && pb.SHA256 != "" {
					expectedBriefHashes[d.Path] = pb.SHA256
					if pb.Writer != "" {
						briefWriter = pb.Writer
					}
				}
			}
			snapshots, err := c.verifyAndCaptureCandidates(briefOnly, expectedBriefHashes)
			if err != nil {
				return res, c.reportOpErr("commit", "preflight-brief", "Vault Checkpoint Blocked", "Preflight blocked brief rollover checkpoint (inspect journalctl).", err)
			}
			if len(snapshots) > 0 {
				sha, err := c.commitSnapshots(snapshots, briefWriter, "brief-rollover", "")
				if err != nil {
					return res, c.reportOpErr("commit", "commit-brief", "Vault Checkpoint Failed", "Failed to create brief rollover checkpoint (inspect journalctl).", err)
				}
				if sha != "" {
					res.Committed++
					res.Commits = append(res.Commits, sha)
					for _, s := range snapshots {
						delete(cur.FirstDirtyAt, s.Entry.Path)
						delete(cur.PendingWriters, s.Entry.Path)
						delete(cur.PendingBriefs, s.Entry.Path)
					}
					cur.LastBrief = now.UTC().Format(time.RFC3339)
				}
			}
		}
	}
	cur.Offsets = nextOffsets
	PruneOldEventLogs(c.EventsDir, cur.Offsets, now, 7*24*time.Hour)
	if err := SaveCursor(c.StateDir, cur); err != nil {
		return res, err
	}
	if c.Alerts != nil {
		c.Alerts.ClearOperation("commit")
	}
	return res, nil
}

func (c *RunnerConfig) initialDirtyTimestamp(e DirtyEntry, now time.Time) time.Time {
	if !e.Deleted {
		if info, err := os.Lstat(filepath.Join(c.RepoDir, filepath.FromSlash(e.Path))); err == nil {
			if info.ModTime().Before(now) {
				return info.ModTime()
			}
		}
	}
	return now
}

// ageBounds returns newest activity time (using mtime for regular files and firstSeen
// for deletions so deletions become idle!) and oldest persisted first-dirty time (so
// continuous edits to one file still hit the 2h ceiling).
func (c *RunnerConfig) ageBounds(entries []DirtyEntry, firstDirty map[string]string, now time.Time) (newest, oldest time.Time) {
	first := true
	for _, e := range entries {
		firstSeen := now
		if raw, ok := firstDirty[e.Path]; ok {
			if parsed, err := time.Parse(time.RFC3339, raw); err == nil {
				firstSeen = parsed
			}
		}
		lastAct := firstSeen
		if !e.Deleted {
			if info, err := os.Lstat(filepath.Join(c.RepoDir, filepath.FromSlash(e.Path))); err == nil {
				lastAct = info.ModTime()
			}
		}
		if first {
			newest, oldest = lastAct, firstSeen
			first = false
			continue
		}
		if lastAct.After(newest) {
			newest = lastAct
		}
		if firstSeen.Before(oldest) {
			oldest = firstSeen
		}
	}
	return newest, oldest
}

func (c *RunnerConfig) briefRolloverDue(briefEntries []DirtyEntry, firstDirty map[string]string, lastBriefRFC3339 string, now time.Time) bool {
	localNow := now.Local()
	eod := time.Date(localNow.Year(), localNow.Month(), localNow.Day(), 23, 55, 0, 0, localNow.Location())
	var lastBrief time.Time
	if lastBriefRFC3339 != "" {
		lastBrief, _ = time.Parse(time.RFC3339, lastBriefRFC3339)
	}
	if !localNow.Before(eod) && (lastBrief.IsZero() || lastBrief.Before(eod)) {
		return true
	}
	_, oldest := c.ageBounds(briefEntries, firstDirty, now)
	if now.Sub(oldest) >= c.briefRollover() {
		return true
	}
	if !lastBrief.IsZero() && now.Sub(lastBrief) >= c.briefRollover() {
		return true
	}
	return false
}

func determineInteractiveWriter(snapshots []verifiedSnapshot, pending map[string]PendingWriter, mixedPaths map[string]bool) string {
	writer := ""
	for _, s := range snapshots {
		p := s.Entry.Path
		if mixedPaths[p] {
			return "mixed"
		}
		w := "human"
		if pw, ok := pending[p]; ok {
			if pw.SHA256 != "" && s.SHA256 != "" && pw.SHA256 != s.SHA256 {
				return "mixed"
			}
			w = pw.Writer
		}
		if writer == "" {
			writer = w
		} else if writer != w {
			return "mixed"
		}
	}
	if writer == "" {
		return "human"
	}
	return writer
}

// RunNow performs an explicit operator checkpoint of all eligible dirty files.
func (c *RunnerConfig) RunNow() (string, error) {
	if err := c.CheckRepoHealth(false); err != nil {
		return "", err
	}
	dirtyList, err := c.ListDirtyEntries()
	if err != nil {
		return "", err
	}
	if len(dirtyList) == 0 {
		return "", nil
	}
	snapshots, err := c.verifyAndCaptureCandidates(dirtyList, nil)
	if err != nil {
		return "", err
	}
	if len(snapshots) == 0 {
		return "", nil
	}
	sha, err := c.commitSnapshots(snapshots, "manual", "manual", "")
	if err != nil {
		return "", err
	}
	cur := LoadCursor(c.StateDir)
	for _, s := range snapshots {
		delete(cur.MixedPaths, s.Entry.Path)
		delete(cur.PendingWriters, s.Entry.Path)
		delete(cur.FirstDirtyAt, s.Entry.Path)
	}
	cur.LastBrief = c.now().UTC().Format(time.RFC3339)
	_ = SaveCursor(c.StateDir, cur)
	if c.Alerts != nil {
		c.Alerts.ClearOperation("commit")
	}
	return sha, nil
}

// auditOutgoingRange validates EVERY commit (including non-linear merge commits and
// merge-resolution-only content) in remoteOID..tipOID via immutable `ls-tree -rz --full-tree`,
// memoizing `(oid, path)` pairs already present at remoteOID or previously verified.
func (c *RunnerConfig) auditOutgoingRange(remoteOID, tipOID string) error {
	checkedBlobs := map[string]bool{}
	// Seed already-published (oid, path) pairs at remoteOID so unchanged historical files
	// aren't re-read on every push while any newly introduced/renamed/modified entry in
	// any linear or merge commit is audited in full.
	if baseEntries, err := c.listFullTreeEntries(remoteOID); err == nil {
		for _, e := range baseEntries {
			checkedBlobs[e.Mode+"|"+e.OID+"|"+e.Path] = true
		}
	}

	revListRaw, err := c.runGit("rev-list", remoteOID+".."+tipOID)
	if err != nil {
		return fmt.Errorf("list outgoing commits: %w", err)
	}
	commits := strings.Fields(revListRaw)
	for _, commit := range commits {
		entries, err := c.listFullTreeEntries(commit)
		if err != nil {
			return fmt.Errorf("inspect outgoing commit %s: %w", commit[:min(12, len(commit))], err)
		}
		treePaths := make(map[string]bool, len(entries))
		allPaths := make([]string, 0, len(entries))
		for _, e := range entries {
			treePaths[e.Path] = true
			allPaths = append(allPaths, e.Path)
		}
		// Check .gitattributes filter resolution as of THIS exact commit!
		var commitFilters map[string]string
		if c.RequireLFS && len(allPaths) > 0 {
			commitFilters, err = c.checkFilterAttrsAt(commit, allPaths)
			if err != nil {
				return fmt.Errorf("check-attr --source=%s failed: %w", commit[:min(12, len(commit))], err)
			}
		}
		for _, e := range entries {
			// Always validate entry mode/type BEFORE consulting the cache so a mode-only
			// conversion (e.g. 100644 -> 120000 symlink with identical blob OID) is caught.
			if e.Type != "blob" || (e.Mode != "100644" && e.Mode != "100755") {
				return fmt.Errorf("outgoing commit %s introduces disallowed entry %s/%s at %q", commit[:min(12, len(commit))], e.Mode, e.Type, e.Path)
			}
			if c.RequireLFS {
				hasLFSAttr := commitFilters[e.Path] == "lfs"
				if IsLFSPath(e.Path) && !hasLFSAttr {
					return fmt.Errorf("outgoing commit %s lacks filter=lfs attribute for %q", commit[:min(12, len(commit))], e.Path)
				}
				if !IsLFSPath(e.Path) && hasLFSAttr {
					return fmt.Errorf("outgoing commit %s applies filter=lfs to non-LFS path %q", commit[:min(12, len(commit))], e.Path)
				}
			}
			if IsMetaMdPath(e.Path) {
				// Always verify companion pairing against THIS commit's tree (even if blob unchanged while binary deleted!).
				blob, bErr := c.runGitWithIO(nil, nil, "cat-file", "blob", e.OID)
				if bErr != nil {
					return bErr
				}
				if pErr := InspectCompanionTreePairing(e.Path, blob, treePaths); pErr != nil {
					return fmt.Errorf("outgoing commit %s violates companion pairing: %w", commit[:min(12, len(commit))], pErr)
				}
			}
			blobKey := e.Mode + "|" + e.OID + "|" + e.Path
			if checkedBlobs[blobKey] {
				continue
			}
			if !ValidateGitRelPath(e.Path) || IsDeniedPath(e.Path) {
				return fmt.Errorf("outgoing commit %s introduces denied path %q", commit[:min(12, len(commit))], e.Path)
			}
			sizeRaw, err := c.runGit("cat-file", "-s", e.OID)
			if err != nil {
				return fmt.Errorf("size outgoing blob %s: %w", e.OID, err)
			}
			blobSize, err := strconv.ParseInt(strings.TrimSpace(sizeRaw), 10, 64)
			if err != nil {
				return fmt.Errorf("parse blob size: %w", err)
			}
			if IsLFSPath(e.Path) && c.RequireLFS {
				if blobSize > 1024 {
					return fmt.Errorf("outgoing commit %s stores non-LFS raw binary at %q (%d bytes)", commit[:min(12, len(commit))], e.Path, blobSize)
				}
				blob, err := c.runGitWithIO(nil, nil, "cat-file", "blob", e.OID)
				if err != nil {
					return err
				}
				if !IsValidLFSPointer(blob) {
					return fmt.Errorf("outgoing commit %s stores invalid LFS pointer at %q", commit[:min(12, len(commit))], e.Path)
				}
				checkedBlobs[blobKey] = true
				continue
			}
			if blobSize > c.maxNonLFS() {
				return fmt.Errorf("outgoing commit %s exceeds %d byte non-LFS cap at %q (%d bytes)", commit[:min(12, len(commit))], c.maxNonLFS(), e.Path, blobSize)
			}
			if IsMarkdownPath(e.Path) || IsTextPath(e.Path) {
				blob, err := c.runGitWithIO(nil, nil, "cat-file", "blob", e.OID)
				if err != nil {
					return err
				}
				if err := InspectMarkdownPolicy("", e.Path, blob); err != nil {
					return fmt.Errorf("outgoing commit %s violates markdown policy at %q: %w", commit[:min(12, len(commit))], e.Path, err)
				}
				if IsTextPath(e.Path) {
					hasMarkers, scanErr := HasConflictMarkersReader(bytes.NewReader(blob))
					if scanErr != nil || hasMarkers {
						return fmt.Errorf("outgoing commit %s contains conflict markers at %q", commit[:min(12, len(commit))], e.Path)
					}
				}
			}
			checkedBlobs[blobKey] = true
		}
	}
	return nil
}

type fullTreeEntry struct {
	Mode string
	Type string
	OID  string
	Path string
}

func (c *RunnerConfig) listFullTreeEntries(commitOrTree string) ([]fullTreeEntry, error) {
	raw, err := c.runGitWithIO(nil, nil, "ls-tree", "-r", "-z", "--full-tree", commitOrTree)
	if err != nil {
		return nil, err
	}
	recs := bytes.Split(raw, []byte{0})
	out := make([]fullTreeEntry, 0, len(recs))
	for _, rec := range recs {
		if len(rec) == 0 {
			continue
		}
		meta, pathPart, ok := bytes.Cut(rec, []byte{'\t'})
		if !ok {
			continue
		}
		fields := strings.Fields(string(meta))
		if len(fields) < 3 {
			continue
		}
		out = append(out, fullTreeEntry{
			Mode: fields[0],
			Type: fields[1],
			OID:  fields[2],
			Path: string(pathPart),
		})
	}
	return out, nil
}

// RunPush audits EVERY outgoing commit/blob in origin/main..HEAD and pushes strictly
// the exact audited tipOID with an exact-OID --force-with-lease.
func (c *RunnerConfig) RunPush() (bool, error) {
	if err := c.CheckRepoHealth(true); err != nil {
		return false, c.reportOpErr("push", "health", "Vault Push Paused", "Repository is not ready to push (inspect journalctl --user -u vault-checkpoint-push).", err)
	}
	if _, err := c.runGit("fetch", "origin", "refs/heads/main:refs/remotes/origin/main"); err != nil {
		return false, c.reportOpErr("push", "fetch", "Vault Push Failed", "Could not fetch origin/main before push.", err)
	}
	headRaw, err := c.runGit("rev-parse", "refs/heads/main")
	if err != nil {
		return false, err
	}
	remoteRaw, err := c.runGit("rev-parse", "refs/remotes/origin/main")
	if err != nil {
		return false, err
	}
	tipOID := strings.TrimSpace(headRaw)
	remoteOID := strings.TrimSpace(remoteRaw)
	if tipOID == remoteOID {
		if c.Alerts != nil {
			c.Alerts.ClearOperation("push")
		}
		return false, nil
	}
	if _, err := c.runGit("merge-base", "--is-ancestor", remoteOID, tipOID); err != nil {
		divErr := errors.New("origin/main diverged from local main; reconcile manually before pushing")
		return false, c.reportOpErr("push", "diverged", "Vault Push Blocked", "Remote main diverged from local main; reconcile manually.", divErr)
	}
	if err := c.auditOutgoingRange(remoteOID, tipOID); err != nil {
		return false, c.reportOpErr("push", "outgoing-audit", "Vault Push Blocked", "Outgoing commits failed confidentiality/policy audit (inspect journalctl --user -u vault-checkpoint-push).", err)
	}
	if _, err := c.runGit("-c", "push.followTags=false", "push", "--force-with-lease=refs/heads/main:"+remoteOID, "origin", tipOID+":refs/heads/main"); err != nil {
		return false, c.reportOpErr("push", "push", "Vault Push Failed", "Could not push audited Vault checkpoints to origin/main.", err)
	}
	if c.Alerts != nil {
		c.Alerts.ClearOperation("push")
	}
	return true, nil
}

// RunPull implements secondary-host pull-only sync: fetch + fast-forward only,
// failing closed on any tracked/non-denied dirty file, missing LFS, or divergence.
func (c *RunnerConfig) RunPull() (bool, error) {
	if err := c.CheckRepoHealth(true); err != nil {
		return false, c.reportOpErr("pull", "health", "Vault Pull Paused", "Repository is not ready to pull.", err)
	}
	dirty, err := c.ListDirtyEntries()
	if err != nil {
		return false, c.reportOpErr("pull", "status", "Vault Pull Failed", "Could not inspect Vault Git status.", err)
	}
	for _, d := range dirty {
		if d.Untracked && IsDeniedPath(d.Path) {
			continue
		}
		dirtyErr := fmt.Errorf("vault has uncommitted local edits on %s; pull paused", c.Host)
		return false, c.reportOpErr("pull", "dirty", "Vault Pull Paused", "Vault has local edits on this host; pull paused without modifying files.", dirtyErr)
	}
	if c.RequireLFS {
		if err := c.verifyLFSReady(); err != nil {
			return false, c.reportOpErr("pull", "lfs-missing", "Vault Pull Blocked", "Git LFS is not configured on this host; pull blocked to prevent pointer checkouts.", err)
		}
	}
	if _, err := c.runGit("fetch", "origin", "refs/heads/main:refs/remotes/origin/main"); err != nil {
		return false, c.reportOpErr("pull", "fetch", "Vault Pull Failed", "Could not fetch origin/main.", err)
	}
	headRaw, err := c.runGit("rev-parse", "HEAD")
	if err != nil {
		return false, err
	}
	remoteRaw, err := c.runGit("rev-parse", "origin/main")
	if err != nil {
		return false, err
	}
	if strings.TrimSpace(headRaw) == strings.TrimSpace(remoteRaw) {
		if c.Alerts != nil {
			c.Alerts.ClearOperation("pull")
		}
		return false, nil
	}
	if _, err := c.runGit("merge-base", "--is-ancestor", "HEAD", "origin/main"); err != nil {
		divErr := fmt.Errorf("local main on %s diverged from origin/main; pull paused", c.Host)
		return false, c.reportOpErr("pull", "diverged", "Vault Pull Paused", "Local Vault branch diverged from origin/main; reconcile manually.", divErr)
	}
	if _, err := c.runGit("merge", "--ff-only", "--no-overwrite-ignore", "origin/main"); err != nil {
		return false, c.reportOpErr("pull", "merge-ff", "Vault Pull Failed", "Fast-forward pull failed; working tree preserved.", err)
	}
	if c.Alerts != nil {
		c.Alerts.ClearOperation("pull")
	}
	return true, nil
}

// RunLFSPrune runs `git lfs prune` under the shared repo lock.
func (c *RunnerConfig) RunLFSPrune() error {
	if err := c.CheckRepoHealth(false); err != nil {
		return err
	}
	if err := c.verifyLFSReady(); err != nil {
		return err
	}
	if _, err := c.runGit("lfs", "prune"); err != nil {
		return c.reportOpErr("lfs-prune", "lfs-prune", "Vault LFS Prune Failed", "Weekly Git LFS prune failed (inspect journalctl).", err)
	}
	if c.Alerts != nil {
		c.Alerts.ClearOperation("lfs-prune")
	}
	return nil
}

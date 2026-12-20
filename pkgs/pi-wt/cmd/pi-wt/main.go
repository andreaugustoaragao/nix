package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
)

const worktreesDirName = ".worktrees"

type repoInfo struct {
	worktreeRoot string
	mainRepoRoot string
	gitCommonDir string
}

type hydrateReport struct {
	reflinked []string
	symlinked []string
}

type config struct {
	slug       string
	baseRef    string
	branch     string
	herdr      bool
	noHydrate  bool
	ephemeral  bool
	printPath  bool
	cmdBin     string
	passthrough []string
}

var (
	reNonSlug   = regexp.MustCompile(`[^a-z0-9-]+`)
	reMultiDash = regexp.MustCompile(`-+`)
)

func sanitizeSlug(raw string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	s = reNonSlug.ReplaceAllString(s, "-")
	s = reMultiDash.ReplaceAllString(s, "-")
	s = strings.Trim(s, "-")
	if len(s) > 40 {
		s = strings.TrimRight(s[:40], "-")
	}
	return s
}

// herdrTabName formats a slug for Herdr Desktop tab names (lowercase kebab-case, <= 20 chars).
func herdrTabName(slug string) string {
	s := sanitizeSlug(slug)
	if len(s) > 20 {
		s = strings.TrimRight(s[:20], "-")
	}
	if s == "" {
		return "worktree"
	}
	return s
}

func runGit(cwd string, args ...string) (string, error) {
	cmd := exec.Command("git", args...)
	cmd.Dir = cwd
	var out, errBuf bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &errBuf
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(errBuf.String())
		if msg == "" {
			msg = err.Error()
		}
		return "", fmt.Errorf("git %s: %s", strings.Join(args, " "), msg)
	}
	return strings.TrimSpace(out.String()), nil
}

func detectRepo(cwd string) (repoInfo, error) {
	out, err := runGit(cwd, "--no-optional-locks", "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir")
	if err != nil {
		return repoInfo{}, fmt.Errorf("not inside a git repository: %w", err)
	}
	lines := strings.Split(out, "\n")
	if len(lines) < 2 {
		return repoInfo{}, errors.New("unexpected git rev-parse output")
	}
	wtRoot := filepath.Clean(strings.TrimSpace(lines[0]))
	commonDir := filepath.Clean(strings.TrimSpace(lines[1]))
	if filepath.Base(commonDir) != ".git" {
		return repoInfo{}, fmt.Errorf("unsupported bare or separate-git-dir repository (%s)", commonDir)
	}
	mainRoot := filepath.Dir(commonDir)
	st, err := os.Stat(filepath.Join(mainRoot, ".git"))
	if err != nil || !st.IsDir() {
		return repoInfo{}, fmt.Errorf("could not verify main checkout root (%s)", mainRoot)
	}
	if real, err := filepath.EvalSymlinks(mainRoot); err == nil {
		mainRoot = real
	}
	if real, err := filepath.EvalSymlinks(wtRoot); err == nil {
		wtRoot = real
	}
	if real, err := filepath.EvalSymlinks(commonDir); err == nil {
		commonDir = real
	}
	return repoInfo{
		worktreeRoot: wtRoot,
		mainRepoRoot: mainRoot,
		gitCommonDir: commonDir,
	}, nil
}

func ensureWorktreesExcluded(gitCommonDir string) error {
	infoDir := filepath.Join(gitCommonDir, "info")
	if err := os.MkdirAll(infoDir, 0o755); err != nil {
		return err
	}
	excludePath := filepath.Join(infoDir, "exclude")
	existing, err := os.ReadFile(excludePath)
	if err != nil && !os.IsNotExist(err) {
		return err
	}
	for _, line := range strings.Split(string(existing), "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == ".worktrees/" || trimmed == ".worktrees" {
			return nil
		}
	}
	var buf bytes.Buffer
	buf.Write(existing)
	if len(existing) > 0 && existing[len(existing)-1] != '\n' {
		buf.WriteByte('\n')
	}
	buf.WriteString(".worktrees/\n")
	return os.WriteFile(excludePath, buf.Bytes(), 0o644)
}

func branchExists(repoRoot, branch string) bool {
	_, err := runGit(repoRoot, "--no-optional-locks", "show-ref", "--verify", "--quiet", "refs/heads/"+branch)
	return err == nil
}

func fileSHA256(path string) (string, bool) {
	f, err := os.Open(path)
	if err != nil {
		return "", false
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", false
	}
	return hex.EncodeToString(h.Sum(nil)), true
}

func lockfilesMatch(mainRoot, wtRoot string, candidates []string) bool {
	checked := false
	for _, rel := range candidates {
		hMain, okMain := fileSHA256(filepath.Join(mainRoot, rel))
		hWt, okWt := fileSHA256(filepath.Join(wtRoot, rel))
		if !okMain && !okWt {
			continue
		}
		if okMain != okWt || hMain != hWt {
			return false
		}
		checked = true
	}
	return checked
}

func reflinkCopyDir(src, dst string) error {
	var args []string
	if runtime.GOOS == "darwin" {
		args = []string{"-c", "-R", src, dst}
	} else {
		args = []string{"--reflink=auto", "-a", src, dst}
	}
	cmd := exec.Command("cp", args...)
	return cmd.Run()
}

func isTrackedInGit(repoRoot, relPath string) bool {
	_, err := runGit(repoRoot, "--no-optional-locks", "ls-files", "--error-unmatch", "--", relPath)
	return err == nil
}

func hydrateWorktree(mainRoot, wtRoot string) hydrateReport {
	var report hydrateReport

	cacheSpecs := []struct {
		dir       string
		lockfiles []string
	}{
		{
			dir:       "node_modules",
			lockfiles: []string{"pnpm-lock.yaml", "package-lock.json", "yarn.lock", "bun.lock", "bun.lockb", "package.json"},
		},
		{
			dir:       ".venv",
			lockfiles: []string{"uv.lock", "poetry.lock", "pyproject.toml", "requirements.txt"},
		},
	}

	for _, spec := range cacheSpecs {
		src := filepath.Join(mainRoot, spec.dir)
		dst := filepath.Join(wtRoot, spec.dir)
		if st, err := os.Stat(src); err != nil || !st.IsDir() {
			continue
		}
		if _, err := os.Lstat(dst); err == nil {
			continue
		}
		if !lockfilesMatch(mainRoot, wtRoot, spec.lockfiles) {
			continue
		}
		if err := reflinkCopyDir(src, dst); err == nil {
			report.reflinked = append(report.reflinked, spec.dir)
		}
	}

	localSymlinks := []string{".envrc", ".env.local", ".scratch"}
	for _, rel := range localSymlinks {
		src := filepath.Join(mainRoot, rel)
		dst := filepath.Join(wtRoot, rel)
		if _, err := os.Lstat(src); err != nil {
			continue
		}
		if _, err := os.Lstat(dst); err == nil {
			continue
		}
		if isTrackedInGit(mainRoot, rel) {
			continue
		}
		if err := os.Symlink(src, dst); err == nil {
			report.symlinked = append(report.symlinked, rel)
		}
	}

	return report
}

func sharedCargoTargetDir(mainRoot, xdgCacheHome, homeDir string) string {
	cacheBase := strings.TrimSpace(xdgCacheHome)
	if cacheBase == "" {
		cacheBase = filepath.Join(homeDir, ".cache")
	}
	sum := sha256.Sum256([]byte(mainRoot))
	return filepath.Join(cacheBase, "pi-wt", "cargo", hex.EncodeToString(sum[:])[:12])
}

func buildLaunchEnv(mainRoot string, baseEnv []string, hasMbx bool) []string {
	// When mr-boxington (mbx) is available, let mbx manage per-worktree reflinked
	// target directories natively so parallel worktrees never contend on .cargo-lock.
	if hasMbx {
		return baseEnv
	}
	hasCargoTarget := false
	xdgCache := ""
	homeDir := ""
	for _, kv := range baseEnv {
		if strings.HasPrefix(kv, "CARGO_TARGET_DIR=") {
			hasCargoTarget = true
		} else if strings.HasPrefix(kv, "XDG_CACHE_HOME=") {
			xdgCache = strings.TrimPrefix(kv, "XDG_CACHE_HOME=")
		} else if strings.HasPrefix(kv, "HOME=") {
			homeDir = strings.TrimPrefix(kv, "HOME=")
		}
	}
	if hasCargoTarget {
		return baseEnv
	}
	if homeDir == "" {
		homeDir, _ = os.UserHomeDir()
	}
	targetDir := sharedCargoTargetDir(mainRoot, xdgCache, homeDir)
	out := make([]string, len(baseEnv), len(baseEnv)+1)
	copy(out, baseEnv)
	out = append(out, "CARGO_TARGET_DIR="+targetDir)
	return out
}

func cleanupIfClean(mainRoot, wtPath, branch, baseSha string) (removed bool, reason string) {
	statusOut, err := runGit(wtPath, "--no-optional-locks", "status", "--porcelain=v1")
	if err != nil {
		return false, "kept (status probe failed)"
	}
	if strings.TrimSpace(statusOut) != "" {
		return false, "kept (uncommitted changes)"
	}
	revOut, err := runGit(wtPath, "--no-optional-locks", "rev-list", "--count", baseSha+"..HEAD")
	if err != nil {
		return false, "kept (commit probe failed)"
	}
	count, err := strconv.Atoi(strings.TrimSpace(revOut))
	if err != nil || count > 0 {
		return false, fmt.Sprintf("kept (%d commit(s) ahead)", count)
	}
	if _, err := runGit(mainRoot, "worktree", "remove", "--force", wtPath); err != nil {
		return false, "kept (worktree remove failed)"
	}
	_, _ = runGit(mainRoot, "branch", "-D", branch)
	return true, "clean — auto-removed"
}

func parseArgs(args []string) (config, error) {
	var cfg config
	fs := flag.NewFlagSet("pi-wt", flag.ContinueOnError)
	fs.StringVar(&cfg.branch, "branch", "", "Branch name (default: wt/<slug>)")
	fs.BoolVar(&cfg.herdr, "herdr", false, "Open in a named Herdr tab instead of running inline")
	fs.BoolVar(&cfg.noHydrate, "no-hydrate", false, "Skip reflink cache hydration and local file symlinks")
	fs.BoolVar(&cfg.ephemeral, "ephemeral", false, "Auto-remove worktree and branch on exit if clean with 0 commits")
	fs.BoolVar(&cfg.printPath, "print-path", false, "Print created/reused worktree path and exit")
	fs.StringVar(&cfg.cmdBin, "cmd", "pi", "Command to launch inside the worktree")

	// Split passthrough args after "--" before flag parsing.
	var flagArgs []string
	for i, a := range args {
		if a == "--" {
			flagArgs = args[:i]
			cfg.passthrough = args[i+1:]
			break
		}
	}
	if flagArgs == nil {
		flagArgs = args
	}

	if err := fs.Parse(flagArgs); err != nil {
		return cfg, err
	}
	pos := fs.Args()
	if len(pos) < 1 {
		return cfg, errors.New("usage: pi-wt [flags] <slug> [base-ref] [-- <pi-args...>]")
	}
	cfg.slug = sanitizeSlug(pos[0])
	if cfg.slug == "" {
		return cfg, fmt.Errorf("invalid slug %q", pos[0])
	}
	if len(pos) >= 2 {
		cfg.baseRef = strings.TrimSpace(pos[1])
		if strings.HasPrefix(cfg.baseRef, "-") {
			return cfg, fmt.Errorf("invalid base-ref %q: must not start with '-'", cfg.baseRef)
		}
	} else {
		cfg.baseRef = "HEAD"
	}
	if cfg.branch == "" {
		cfg.branch = "wt/" + cfg.slug
	} else if strings.HasPrefix(cfg.branch, "-") {
		return cfg, fmt.Errorf("invalid branch %q: must not start with '-'", cfg.branch)
	}
	return cfg, nil
}

func run(args []string, cwd string, stdout, stderr io.Writer) int {
	cfg, err := parseArgs(args)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 2
	}

	repo, err := detectRepo(cwd)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}

	if err := ensureWorktreesExcluded(repo.gitCommonDir); err != nil {
		fmt.Fprintf(stderr, "warning: could not update .git/info/exclude: %v\n", err)
	}

	wtParent := filepath.Join(repo.mainRepoRoot, worktreesDirName)
	wtPath := filepath.Join(wtParent, cfg.slug)
	var baseSha string
	created := false

	if _, err := os.Stat(filepath.Join(wtPath, ".git")); err == nil {
		baseSha, _ = runGit(wtPath, "--no-optional-locks", "rev-parse", "HEAD")
	} else {
		baseSha, err = runGit(repo.worktreeRoot, "--no-optional-locks", "rev-parse", "--verify", cfg.baseRef+"^{commit}")
		if err != nil {
			fmt.Fprintf(stderr, "failed to resolve base ref %q: %v\n", cfg.baseRef, err)
			return 1
		}
		if err := os.MkdirAll(wtParent, 0o755); err != nil {
			fmt.Fprintf(stderr, "failed to create %s: %v\n", wtParent, err)
			return 1
		}
		if branchExists(repo.mainRepoRoot, cfg.branch) {
			_, err = runGit(repo.mainRepoRoot, "worktree", "add", wtPath, cfg.branch)
		} else {
			_, err = runGit(repo.mainRepoRoot, "worktree", "add", "-b", cfg.branch, wtPath, baseSha)
		}
		if err != nil {
			fmt.Fprintf(stderr, "failed to create worktree: %v\n", err)
			return 1
		}
		created = true
	}

	if !cfg.noHydrate {
		rep := hydrateWorktree(repo.mainRepoRoot, wtPath)
		if !cfg.printPath && (len(rep.reflinked) > 0 || len(rep.symlinked) > 0) {
			fmt.Fprintf(stderr, "pi-wt: hydrated (reflink: %v, symlink: %v)\n", rep.reflinked, rep.symlinked)
		}
	}

	if cfg.printPath {
		fmt.Fprintln(stdout, wtPath)
		return 0
	}

	_, mbxErr := exec.LookPath("mbx")
	launchEnv := buildLaunchEnv(repo.mainRepoRoot, os.Environ(), mbxErr == nil)

	if cfg.herdr {
		tabName := herdrTabName(cfg.slug)
		if herdrBin, err := exec.LookPath("herdr-app"); err == nil {
			herdrArgs := append([]string{"tab.new", "--name", tabName, "--cwd", wtPath, "--", cfg.cmdBin}, cfg.passthrough...)
			cmd := exec.Command(herdrBin, herdrArgs...)
			cmd.Env = launchEnv
			cmd.Stdout = stdout
			cmd.Stderr = stderr
			if err := cmd.Run(); err != nil {
				fmt.Fprintf(stderr, "pi-wt: herdr-app failed: %v\n", err)
				return 1
			}
			return 0
		}
		if hcBin, err := exec.LookPath("hc"); err == nil {
			hcArgs := append([]string{"run", "--name", tabName + "-pi", "--cwd", wtPath, "--", cfg.cmdBin}, cfg.passthrough...)
			cmd := exec.Command(hcBin, hcArgs...)
			cmd.Env = launchEnv
			cmd.Stdout = stdout
			cmd.Stderr = stderr
			if err := cmd.Run(); err != nil {
				fmt.Fprintf(stderr, "pi-wt: hc failed: %v\n", err)
				return 1
			}
			return 0
		}
		fmt.Fprintln(stderr, "pi-wt: --herdr requested but neither herdr-app nor hc is in PATH")
		return 1
	}

	cmd := exec.Command(cfg.cmdBin, cfg.passthrough...)
	cmd.Dir = wtPath
	cmd.Env = launchEnv
	cmd.Stdin = os.Stdin
	cmd.Stdout = stdout
	cmd.Stderr = stderr
	runErr := cmd.Run()

	exitCode := 0
	if runErr != nil {
		var ee *exec.ExitError
		if errors.As(runErr, &ee) {
			exitCode = ee.ExitCode()
		} else {
			fmt.Fprintf(stderr, "pi-wt: failed to run %s: %v\n", cfg.cmdBin, runErr)
			exitCode = 1
		}
	}

	if cfg.ephemeral && created && baseSha != "" {
		removed, reason := cleanupIfClean(repo.mainRepoRoot, wtPath, cfg.branch, baseSha)
		if removed {
			fmt.Fprintf(stderr, "pi-wt: %s (%s)\n", reason, cfg.branch)
		} else {
			fmt.Fprintf(stderr, "pi-wt: %s at %s (%s)\n", reason, wtPath, cfg.branch)
		}
	}

	return exitCode
}

func main() {
	cwd, err := os.Getwd()
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	os.Exit(run(os.Args[1:], cwd, os.Stdout, os.Stderr))
}

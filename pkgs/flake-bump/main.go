package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
)

var (
	validInputNameRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]*$`)
	validRefRe       = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._/-]*$`)
)

type bumpOptions struct {
	repo   string
	remote string
	branch string
	all    bool
	noSync bool
	inputs []string
}

type lockFile struct {
	Nodes map[string]struct {
		Locked struct {
			Rev     string `json:"rev"`
			NarHash string `json:"narHash"`
		} `json:"locked"`
	} `json:"nodes"`
}

func validateInputName(name string) error {
	if !validInputNameRe.MatchString(name) || strings.Contains(name, "..") {
		return fmt.Errorf("invalid flake input name %q", name)
	}
	return nil
}

func validateGitRefPart(kind, val string) error {
	if val == "" || !validRefRe.MatchString(val) || strings.Contains(val, "..") || strings.HasSuffix(val, "/") {
		return fmt.Errorf("invalid git %s %q", kind, val)
	}
	return nil
}

func runGit(dir string, args ...string) (string, error) {
	cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		errMsg := strings.TrimSpace(stderr.String())
		if errMsg == "" {
			return "", fmt.Errorf("git %s: %w", strings.Join(args, " "), err)
		}
		return "", fmt.Errorf("git %s: %w (%s)", strings.Join(args, " "), err, errMsg)
	}
	return stdout.String(), nil
}

func runNixFlakeUpdate(repo string, inputs []string, stdout, stderr io.Writer) error {
	args := []string{"flake", "update"}
	args = append(args, inputs...)
	cmd := exec.Command("nix", args...)
	cmd.Dir = repo
	cmd.Stdout = stdout
	cmd.Stderr = stderr
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("nix %s: %w", strings.Join(args, " "), err)
	}
	return nil
}

func readLockSummaries(lockPath string) (map[string]string, error) {
	data, err := os.ReadFile(lockPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return map[string]string{}, nil
		}
		return nil, fmt.Errorf("read %s: %w", lockPath, err)
	}
	var lf lockFile
	if err := json.Unmarshal(data, &lf); err != nil {
		return nil, fmt.Errorf("parse %s: %w", lockPath, err)
	}
	out := make(map[string]string, len(lf.Nodes))
	for name, node := range lf.Nodes {
		if name == "root" {
			continue
		}
		switch {
		case node.Locked.Rev != "":
			rev := node.Locked.Rev
			if len(rev) > 12 {
				rev = rev[:12]
			}
			out[name] = rev
		case node.Locked.NarHash != "":
			h := node.Locked.NarHash
			if len(h) > 18 {
				h = h[:18]
			}
			out[name] = h
		}
	}
	return out, nil
}

func formatLockSummary(before, after map[string]string, opts bumpOptions) []string {
	var names []string
	if opts.all {
		seen := make(map[string]struct{}, len(before)+len(after))
		for k := range before {
			seen[k] = struct{}{}
		}
		for k := range after {
			seen[k] = struct{}{}
		}
		for k := range seen {
			names = append(names, k)
		}
		sort.Strings(names)
	} else {
		names = append(names, opts.inputs...)
	}

	var lines []string
	for _, name := range names {
		oldVal, hadOld := before[name]
		newVal, hasNew := after[name]
		switch {
		case !hadOld && !hasNew:
			if !opts.all {
				lines = append(lines, fmt.Sprintf("%s: not recorded in flake.lock", name))
			}
		case !hadOld && hasNew:
			lines = append(lines, fmt.Sprintf("%s: (none) -> %s", name, newVal))
		case hadOld && !hasNew:
			lines = append(lines, fmt.Sprintf("%s: %s -> (removed)", name, oldVal))
		case oldVal == newVal:
			if !opts.all {
				lines = append(lines, fmt.Sprintf("%s: unchanged (%s)", name, newVal))
			}
		default:
			lines = append(lines, fmt.Sprintf("%s: %s -> %s", name, oldVal, newVal))
		}
	}
	return lines
}

func runBump(
	opts bumpOptions,
	updateFn func(repo string, inputs []string) error,
	stdout io.Writer,
) error {
	if opts.all && len(opts.inputs) > 0 {
		return fmt.Errorf("cannot specify input names alongside -all")
	}
	if !opts.all && len(opts.inputs) == 0 {
		return fmt.Errorf("specify one or more flake input names (or pass -all)")
	}
	for _, name := range opts.inputs {
		if err := validateInputName(name); err != nil {
			return err
		}
	}
	if err := validateGitRefPart("remote", opts.remote); err != nil {
		return err
	}
	if err := validateGitRefPart("branch", opts.branch); err != nil {
		return err
	}

	repo := opts.repo
	if repo == "" {
		top, err := runGit(".", "rev-parse", "--show-toplevel")
		if err != nil {
			return fmt.Errorf("locate git repository: %w", err)
		}
		repo = strings.TrimSpace(top)
	}
	absRepo, err := filepath.Abs(repo)
	if err != nil {
		return fmt.Errorf("resolve repo path: %w", err)
	}
	repo = absRepo

	if _, err := os.Stat(filepath.Join(repo, "flake.nix")); err != nil {
		return fmt.Errorf("missing flake.nix in %s: %w", repo, err)
	}

	if !opts.noSync {
		headBranch, err := runGit(repo, "symbolic-ref", "--short", "HEAD")
		if err != nil {
			return fmt.Errorf("refusing sync on detached HEAD in %s (expected branch %q): %w", repo, opts.branch, err)
		}
		headBranch = strings.TrimSpace(headBranch)
		if headBranch != opts.branch {
			return fmt.Errorf("current branch is %q in %s (expected %q); switch branches or pass -branch / -no-sync", headBranch, repo, opts.branch)
		}

		statusOut, err := runGit(repo, "status", "--porcelain=v1", "--untracked-files=normal")
		if err != nil {
			return err
		}
		if trimmed := strings.TrimSpace(statusOut); trimmed != "" {
			return fmt.Errorf("refusing fast-forward sync in dirty checkout %s (commit/stash or isolate in .worktrees/ first):\n%s", repo, trimmed)
		}

		if _, err := runGit(repo, "fetch", opts.remote, opts.branch); err != nil {
			return err
		}
		targetRef := opts.remote + "/" + opts.branch
		if _, err := runGit(repo, "merge", "--ff-only", targetRef); err != nil {
			return fmt.Errorf("cannot fast-forward local %q to %s (run `git -C %s rebase %s` first): %w", opts.branch, targetRef, repo, targetRef, err)
		}
	}

	lockPath := filepath.Join(repo, "flake.lock")
	before, err := readLockSummaries(lockPath)
	if err != nil {
		return err
	}

	var updateInputs []string
	if !opts.all {
		updateInputs = opts.inputs
	}
	if err := updateFn(repo, updateInputs); err != nil {
		return err
	}

	after, err := readLockSummaries(lockPath)
	if err != nil {
		return err
	}
	for _, line := range formatLockSummary(before, after, opts) {
		fmt.Fprintln(stdout, line)
	}
	return nil
}

func run(args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("flake-bump", flag.ContinueOnError)
	fs.SetOutput(stderr)
	fs.Usage = func() {
		fmt.Fprintf(stderr, "Usage: flake-bump [flags] <input>...\n")
		fmt.Fprintf(stderr, "       flake-bump [flags] -all\n\n")
		fmt.Fprintf(stderr, "Syncs a clean local branch with origin before running `nix flake update`.\n\n")
		fs.PrintDefaults()
	}

	var opts bumpOptions
	fs.StringVar(&opts.repo, "repo", "", "Path to flake Git checkout (defaults to current repo root)")
	fs.StringVar(&opts.remote, "remote", "origin", "Git remote to fast-forward from")
	fs.StringVar(&opts.branch, "branch", "main", "Expected local and remote branch to sync")
	fs.BoolVar(&opts.all, "all", false, "Update all flake inputs instead of named inputs")
	fs.BoolVar(&opts.noSync, "no-sync", false, "Skip branch/cleanliness/fast-forward sync checks")
	if err := fs.Parse(args); err != nil {
		return err
	}
	opts.inputs = fs.Args()

	return runBump(opts, func(repo string, inputs []string) error {
		return runNixFlakeUpdate(repo, inputs, stdout, stderr)
	}, stdout)
}

func main() {
	if err := run(os.Args[1:], os.Stdout, os.Stderr); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			os.Exit(0)
		}
		fmt.Fprintf(os.Stderr, "flake-bump: %v\n", err)
		os.Exit(1)
	}
}

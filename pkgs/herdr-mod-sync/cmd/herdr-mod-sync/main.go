package main

import (
	"bytes"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
)

var ignoredTargetNames = map[string]bool{
	"gpui-kit.d.ts": true,
	"jsconfig.json": true,
	"node_modules":  true,
	"__pycache__":   true,
	".DS_Store":     true,
}

func isIgnoredTargetEntry(name string) bool {
	return ignoredTargetNames[name] ||
		strings.HasSuffix(name, ".hm-backup") ||
		strings.HasSuffix(name, ".pyc") ||
		strings.HasPrefix(name, ".herdr-")
}

type driftReport struct {
	Name      string
	IsSymlink bool
	Missing   []string
	Modified  []string
	Extra     []string
}

func (r driftReport) Clean() bool {
	return len(r.Missing) == 0 && len(r.Modified) == 0 && len(r.Extra) == 0
}

func (r driftReport) Summary() string {
	var parts []string
	for _, p := range r.Missing {
		parts = append(parts, "+"+p)
	}
	for _, p := range r.Modified {
		parts = append(parts, "~"+p)
	}
	for _, p := range r.Extra {
		parts = append(parts, "-"+p)
	}
	return strings.Join(parts, ", ")
}

func collectFiles(root string, ignoreGenerated bool) (map[string]string, error) {
	files := make(map[string]string)
	info, err := os.Stat(root)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return files, nil
		}
		return nil, err
	}
	if !info.IsDir() {
		return nil, fmt.Errorf("%s is not a directory", root)
	}
	err = filepath.WalkDir(root, func(full string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if full == root {
			return nil
		}
		name := d.Name()
		if ignoreGenerated && isIgnoredTargetEntry(name) {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if d.IsDir() {
			return nil
		}
		rel, err := filepath.Rel(root, full)
		if err != nil {
			return err
		}
		files[filepath.ToSlash(rel)] = full
		return nil
	})
	return files, err
}

func filesEqual(a, b string) (bool, error) {
	ba, err := os.ReadFile(a)
	if err != nil {
		return false, err
	}
	bb, err := os.ReadFile(b)
	if err != nil {
		return false, err
	}
	return bytes.Equal(ba, bb), nil
}

func isSymlink(path string) bool {
	fi, err := os.Lstat(path)
	return err == nil && fi.Mode()&os.ModeSymlink != 0
}

func modHasSymlinks(dstDir string) bool {
	if isSymlink(dstDir) {
		return true
	}
	found := false
	_ = filepath.WalkDir(dstDir, func(full string, d fs.DirEntry, err error) error {
		if err != nil || full == dstDir {
			return nil
		}
		if isIgnoredTargetEntry(d.Name()) {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if d.Type()&os.ModeSymlink != 0 {
			found = true
			return fs.SkipAll
		}
		return nil
	})
	return found
}

func diffMod(name, srcDir, dstDir string) (driftReport, error) {
	rep := driftReport{Name: name, IsSymlink: modHasSymlinks(dstDir)}
	srcFiles, err := collectFiles(srcDir, true)
	if err != nil {
		return rep, err
	}
	dstFiles, err := collectFiles(dstDir, true)
	if err != nil {
		return rep, err
	}

	for rel, srcPath := range srcFiles {
		dstPath, ok := dstFiles[rel]
		if !ok {
			rep.Missing = append(rep.Missing, rel)
			continue
		}
		eq, err := filesEqual(srcPath, dstPath)
		if err != nil {
			return rep, err
		}
		if !eq {
			rep.Modified = append(rep.Modified, rel)
		}
	}
	for rel := range dstFiles {
		if _, ok := srcFiles[rel]; !ok {
			rep.Extra = append(rep.Extra, rel)
		}
	}
	slices.Sort(rep.Missing)
	slices.Sort(rep.Modified)
	slices.Sort(rep.Extra)
	return rep, nil
}

func diffFile(name, srcFile, dstFile string) (driftReport, error) {
	rep := driftReport{Name: name, IsSymlink: isSymlink(dstFile)}
	if _, err := os.Stat(dstFile); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			rep.Missing = []string{name}
			return rep, nil
		}
		return rep, err
	}
	eq, err := filesEqual(srcFile, dstFile)
	if err != nil {
		return rep, err
	}
	if !eq {
		rep.Modified = []string{name}
	}
	return rep, nil
}

func ensureRealDirChain(root, relDir string) error {
	if isSymlink(root) {
		if err := os.Remove(root); err != nil {
			return err
		}
	}
	if err := os.MkdirAll(root, 0o755); err != nil {
		return err
	}
	if relDir == "" || relDir == "." {
		return nil
	}
	cur := root
	for _, part := range strings.Split(filepath.ToSlash(relDir), "/") {
		if part == "" || part == "." {
			continue
		}
		cur = filepath.Join(cur, part)
		if isSymlink(cur) {
			if err := os.Remove(cur); err != nil {
				return err
			}
		}
		if err := os.Mkdir(cur, 0o755); err != nil && !errors.Is(err, os.ErrExist) {
			return err
		}
	}
	return nil
}

func copyFileWritable(root, rel, src string) error {
	relDir := filepath.Dir(filepath.FromSlash(rel))
	if err := ensureRealDirChain(root, relDir); err != nil {
		return err
	}
	dst := filepath.Join(root, filepath.FromSlash(rel))
	if isSymlink(dst) {
		if err := os.Remove(dst); err != nil {
			return err
		}
	}
	data, err := os.ReadFile(src)
	if err != nil {
		return err
	}
	return os.WriteFile(dst, data, 0o644)
}

func syncMod(name, srcDir, dstDir string, force, prune bool) (changed bool, skippedSymlink bool, err error) {
	if modHasSymlinks(dstDir) {
		if !force {
			return false, true, nil
		}
		if isSymlink(dstDir) {
			if err := os.Remove(dstDir); err != nil {
				return false, false, err
			}
		}
	}
	if err := os.MkdirAll(dstDir, 0o755); err != nil {
		return false, false, err
	}

	rep, err := diffMod(name, srcDir, dstDir)
	if err != nil {
		return false, false, err
	}
	toWrite := append(slices.Clone(rep.Missing), rep.Modified...)
	if len(toWrite) == 0 && (!prune || len(rep.Extra) == 0) {
		return false, false, nil
	}

	for _, rel := range toWrite {
		src := filepath.Join(srcDir, filepath.FromSlash(rel))
		if err := copyFileWritable(dstDir, rel, src); err != nil {
			return false, false, err
		}
	}
	if prune {
		for _, rel := range rep.Extra {
			dst := filepath.Join(dstDir, filepath.FromSlash(rel))
			if err := os.Remove(dst); err != nil && !errors.Is(err, os.ErrNotExist) {
				return false, false, err
			}
		}
	}
	return true, false, nil
}

func findRepoRoot(explicit string) (string, error) {
	if explicit != "" {
		abs, err := filepath.Abs(explicit)
		if err != nil {
			return "", err
		}
		if fi, err := os.Stat(filepath.Join(abs, "home", "desktop", "herdr", "mods")); err == nil && fi.IsDir() {
			return abs, nil
		}
		return "", fmt.Errorf("%s does not contain home/desktop/herdr/mods", abs)
	}
	cwd, err := os.Getwd()
	if err != nil {
		return "", err
	}
	for dir := cwd; ; dir = filepath.Dir(dir) {
		if fi, err := os.Stat(filepath.Join(dir, "home", "desktop", "herdr", "mods")); err == nil && fi.IsDir() {
			return dir, nil
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			break
		}
	}
	return "", errors.New("could not find repo root containing home/desktop/herdr/mods; pass --repo")
}

func defaultTargetDir() (string, error) {
	if env := strings.TrimSpace(os.Getenv("HERDR_APP_HOME")); env != "" {
		return env, nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, ".config", "herdr-app"), nil
}

func listRepoMods(repoRoot string, selected []string) ([]string, error) {
	modsDir := filepath.Join(repoRoot, "home", "desktop", "herdr", "mods")
	entries, err := os.ReadDir(modsDir)
	if err != nil {
		return nil, err
	}
	available := make(map[string]bool, len(entries))
	var all []string
	for _, e := range entries {
		if e.IsDir() {
			available[e.Name()] = true
			all = append(all, e.Name())
		}
	}
	slices.Sort(all)

	if len(selected) == 0 {
		return all, nil
	}
	seen := make(map[string]bool, len(selected))
	var out []string
	for _, m := range selected {
		if !available[m] {
			return nil, fmt.Errorf("unknown mod %q under %s", m, modsDir)
		}
		if !seen[m] {
			seen[m] = true
			out = append(out, m)
		}
	}
	return out, nil
}

type runner func(name string, args ...string) ([]byte, error)

func defaultRunner(name string, args ...string) ([]byte, error) {
	return exec.Command(name, args...).CombinedOutput()
}

func runCLI(args []string, stdout, stderr io.Writer, runCmd runner) int {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" {
		fmt.Fprintln(stdout, "Usage: herdr-mod-sync <status|sync> [flags] [mod...]")
		fmt.Fprintln(stdout, "  status [--repo DIR] [--target DIR] [--check] [mod...]")
		fmt.Fprintln(stdout, "  sync   [--repo DIR] [--target DIR] [--keys] [--force] [--prune] [--no-check] [mod...]")
		return 0
	}

	sub := args[0]
	fs := flag.NewFlagSet(sub, flag.ContinueOnError)
	fs.SetOutput(stderr)
	repoFlag := fs.String("repo", "", "Nix repository root (auto-detected from cwd)")
	targetFlag := fs.String("target", "", "Herdr config directory (default $HERDR_APP_HOME or ~/.config/herdr-app)")

	var checkFlag, keysFlag, forceFlag, pruneFlag, noCheckFlag *bool
	switch sub {
	case "status":
		checkFlag = fs.Bool("check", false, "Exit 1 if any drift is detected")
	case "sync":
		keysFlag = fs.Bool("keys", false, "Also sync home/desktop/herdr/keys.json")
		forceFlag = fs.Bool("force", false, "Replace symlinked mods with writable copies")
		pruneFlag = fs.Bool("prune", false, "Delete non-ignored target-only files absent from repo")
		noCheckFlag = fs.Bool("no-check", false, "Skip `herdr-app check` after syncing")
	default:
		fmt.Fprintf(stderr, "herdr-mod-sync: unknown subcommand %q (expected status or sync)\n", sub)
		return 2
	}

	if err := fs.Parse(args[1:]); err != nil {
		return 2
	}

	repoRoot, err := findRepoRoot(*repoFlag)
	if err != nil {
		fmt.Fprintf(stderr, "herdr-mod-sync: %v\n", err)
		return 1
	}
	targetRoot := *targetFlag
	if targetRoot == "" {
		targetRoot, err = defaultTargetDir()
		if err != nil {
			fmt.Fprintf(stderr, "herdr-mod-sync: %v\n", err)
			return 1
		}
	}

	mods, err := listRepoMods(repoRoot, fs.Args())
	if err != nil {
		fmt.Fprintf(stderr, "herdr-mod-sync: %v\n", err)
		return 1
	}

	if sub == "status" {
		anyDrift := false
		if len(fs.Args()) == 0 {
			kRep, err := diffFile("keys.json",
				filepath.Join(repoRoot, "home", "desktop", "herdr", "keys.json"),
				filepath.Join(targetRoot, "keys.json"),
			)
			if err != nil {
				fmt.Fprintf(stderr, "herdr-mod-sync: keys.json: %v\n", err)
				return 1
			}
			if kRep.Clean() {
				fmt.Fprintf(stdout, "clean   keys.json\n")
			} else {
				anyDrift = true
				fmt.Fprintf(stdout, "drift   keys.json (%s)\n", kRep.Summary())
			}
		}
		for _, m := range mods {
			rep, err := diffMod(m,
				filepath.Join(repoRoot, "home", "desktop", "herdr", "mods", m),
				filepath.Join(targetRoot, "mods", m),
			)
			if err != nil {
				fmt.Fprintf(stderr, "herdr-mod-sync: %s: %v\n", m, err)
				return 1
			}
			kind := "clean  "
			if rep.IsSymlink && rep.Clean() {
				kind = "symlink"
			} else if !rep.Clean() {
				anyDrift = true
				if rep.IsSymlink {
					kind = "symdrft"
				} else {
					kind = "drift  "
				}
			}
			if rep.Clean() {
				fmt.Fprintf(stdout, "%s mods/%s\n", kind, m)
			} else {
				fmt.Fprintf(stdout, "%s mods/%s (%s)\n", kind, m, rep.Summary())
			}
		}
		if *checkFlag && anyDrift {
			return 1
		}
		return 0
	}

	// sub == "sync"
	if *keysFlag {
		src := filepath.Join(repoRoot, "home", "desktop", "herdr", "keys.json")
		dst := filepath.Join(targetRoot, "keys.json")
		kRep, err := diffFile("keys.json", src, dst)
		if err != nil {
			fmt.Fprintf(stderr, "herdr-mod-sync: keys.json: %v\n", err)
			return 1
		}
		if kRep.IsSymlink && !*forceFlag {
			fmt.Fprintf(stdout, "skip    keys.json (symlink; pass --force to detach)\n")
		} else if !kRep.Clean() {
			if err := copyFileWritable(targetRoot, "keys.json", src); err != nil {
				fmt.Fprintf(stderr, "herdr-mod-sync: keys.json: %v\n", err)
				return 1
			}
			fmt.Fprintf(stdout, "synced  keys.json\n")
		} else {
			fmt.Fprintf(stdout, "clean   keys.json\n")
		}
	}

	var synced []string
	for _, m := range mods {
		src := filepath.Join(repoRoot, "home", "desktop", "herdr", "mods", m)
		dst := filepath.Join(targetRoot, "mods", m)
		changed, skipped, err := syncMod(m, src, dst, *forceFlag, *pruneFlag)
		if err != nil {
			fmt.Fprintf(stderr, "herdr-mod-sync: %s: %v\n", m, err)
			return 1
		}
		if skipped {
			fmt.Fprintf(stdout, "skip    mods/%s (symlink; pass --force to detach)\n", m)
			continue
		}
		if changed {
			fmt.Fprintf(stdout, "synced  mods/%s\n", m)
			synced = append(synced, m)
		} else {
			fmt.Fprintf(stdout, "clean   mods/%s\n", m)
		}
	}

	if !*noCheckFlag {
		for _, m := range synced {
			dst := filepath.Join(targetRoot, "mods", m)
			out, err := runCmd("herdr-app", "check", dst)
			if err != nil {
				fmt.Fprintf(stderr, "herdr-mod-sync: herdr-app check %s failed:\n%s\n", dst, string(out))
				return 1
			}
			fmt.Fprintf(stdout, "checked mods/%s\n", m)
		}
	}
	return 0
}

func main() {
	os.Exit(runCLI(os.Args[1:], os.Stdout, os.Stderr, defaultRunner))
}

package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"syscall"
	"time"
)

type options struct {
	System string
	Remote bool
	Help   bool
}

type cmdRunner interface {
	RunStreaming(name string, args []string, extraEnv []string) error
	Output(name string, args []string) (string, error)
}

type execRunner struct {
	stdout io.Writer
	stderr io.Writer
}

func (r execRunner) RunStreaming(name string, args []string, extraEnv []string) error {
	cmd := exec.Command(name, args...)
	cmd.Stdin = os.Stdin
	cmd.Stdout = r.stdout
	cmd.Stderr = r.stderr
	if len(extraEnv) > 0 {
		cmd.Env = append(os.Environ(), extraEnv...)
	}
	return cmd.Run()
}

func (r execRunner) Output(name string, args []string) (string, error) {
	var stdout, stderr bytes.Buffer
	cmd := exec.Command(name, args...)
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg != "" {
			return "", fmt.Errorf("%s %s: %w: %s", name, strings.Join(args, " "), err, msg)
		}
		return "", fmt.Errorf("%s %s: %w", name, strings.Join(args, " "), err)
	}
	return stdout.String(), nil
}

func detectNixSystem(goos, goarch string) (string, error) {
	switch goos + "/" + goarch {
	case "linux/arm64":
		return "aarch64-linux", nil
	case "linux/amd64":
		return "x86_64-linux", nil
	case "darwin/arm64":
		return "aarch64-darwin", nil
	case "darwin/amd64":
		return "x86_64-darwin", nil
	default:
		return "", fmt.Errorf("unsupported host platform: %s/%s (use --system to override)", goos, goarch)
	}
}

func parseArgs(args []string) (options, []string, error) {
	var opts options
	var rest []string
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if arg == "--" {
			rest = append(rest, args[i+1:]...)
			break
		}
		switch {
		case arg == "-h" || arg == "--help":
			opts.Help = true
		case arg == "--remote":
			opts.Remote = true
		case arg == "--system":
			if i+1 >= len(args) {
				return opts, nil, errors.New("--system requires a value")
			}
			i++
			opts.System = args[i]
		case strings.HasPrefix(arg, "--system="):
			opts.System = strings.TrimPrefix(arg, "--system=")
			if opts.System == "" {
				return opts, nil, errors.New("--system requires a non-empty value")
			}
		case strings.HasPrefix(arg, "-"):
			return opts, nil, fmt.Errorf("unknown flag: %s", arg)
		default:
			rest = append(rest, arg)
		}
	}
	return opts, rest, nil
}

var foreignSystemAttrRe = regexp.MustCompile(`^(?:checks|packages|devShells|apps|legacyPackages)\.(x86_64-linux|aarch64-linux|aarch64-darwin|x86_64-darwin)\b`)

func validateLocalBuildSystem(attr, hostSystem string, remote bool) error {
	if remote {
		return nil
	}
	clean := strings.TrimPrefix(attr, ".#")
	if m := foreignSystemAttrRe.FindStringSubmatch(clean); m != nil && m[1] != hostSystem {
		return fmt.Errorf("blocked cross-system local build (%s on %s); use `<system>` or pass --remote", attr, hostSystem)
	}
	return nil
}

func buildNixBuildArgs(attr, system string, remote bool) []string {
	attr = strings.TrimPrefix(attr, ".#")
	attr = strings.ReplaceAll(attr, "<system>", system)
	args := []string{"build"}
	if !remote {
		args = append(args, "--builders", "")
	}
	args = append(args, "--no-link", ".#"+attr)
	return args
}

var flakeSourceExts = map[string]bool{
	".nix": true,
	".ts":  true,
	".go":  true,
	".js":  true,
	".md":  true,
}

func filterUntrackedFlakeFiles(paths []string) []string {
	var matched []string
	for _, p := range paths {
		p = strings.TrimSpace(p)
		if p == "" {
			continue
		}
		ext := strings.ToLower(filepath.Ext(p))
		if flakeSourceExts[ext] {
			matched = append(matched, p)
		}
	}
	sort.Strings(matched)
	return matched
}

func checkUntrackedFiles(r cmdRunner) error {
	out, err := r.Output("git", []string{"ls-files", "--others", "--exclude-standard"})
	if err != nil {
		return fmt.Errorf("preflight git untracked check failed: %w", err)
	}
	untracked := filterUntrackedFlakeFiles(strings.Split(out, "\n"))
	if len(untracked) > 0 {
		var b strings.Builder
		b.WriteString("error: untracked flake-relevant files detected (Nix flakes only evaluate the Git index):\n")
		for _, f := range untracked {
			fmt.Fprintf(&b, "  - %s\n", f)
		}
		b.WriteString("Run `git add <path>` to stage them before running checks.")
		return errors.New(b.String())
	}
	return nil
}

func resolvePath(path string) string {
	if path == "" {
		return ""
	}
	if _, err := os.Stat(path); err != nil {
		return ""
	}
	resolved, err := filepath.EvalSymlinks(path)
	if err != nil {
		return path
	}
	return resolved
}

func resolvePiExtEnv(system string, homeDir string, getenv func(string) string, r cmdRunner) []string {
	var env []string

	nodeModules := getenv("PI_EXTENSION_NODE_MODULES")
	if nodeModules == "" && homeDir != "" {
		nodeModules = resolvePath(filepath.Join(homeDir, ".pi", "agent", "node_modules"))
	}
	if nodeModules == "" {
		if out, err := r.Output("nix", []string{"eval", "--raw", ".#devShells." + system + ".pi-extensions.PI_EXTENSION_NODE_MODULES"}); err == nil {
			nodeModules = strings.TrimSpace(out)
		}
	}
	if nodeModules != "" {
		env = append(env, "PI_EXTENSION_NODE_MODULES="+nodeModules)
	}

	fontDir := getenv("PI_HUD_FONT_DIR")
	if fontDir == "" && homeDir != "" {
		fontDir = resolvePath(filepath.Join(homeDir, ".pi", "agent", "extensions", "usage-footer", "fonts"))
	}
	if fontDir == "" {
		if out, err := r.Output("nix", []string{"eval", "--raw", ".#devShells." + system + ".pi-extensions.PI_HUD_FONT_DIR"}); err == nil {
			fontDir = strings.TrimSpace(out)
		}
	}
	if fontDir != "" {
		env = append(env, "PI_HUD_FONT_DIR="+fontDir)
	}

	managedExt := getenv("PI_MANAGED_EXTENSIONS")
	if managedExt == "" && homeDir != "" {
		managedExt = resolvePath(filepath.Join(homeDir, ".pi", "agent", "extensions"))
	}
	if managedExt != "" {
		env = append(env, "PI_MANAGED_EXTENSIONS="+managedExt)
	}

	return env
}

func usage(w io.Writer) {
	fmt.Fprintln(w, `Usage: repo-check [--system <sys>] [--remote] <subcommand> [args...]

Subcommands:
  fast                    Verify no untracked flake files, then run checks.<system>.fast
  cross-eval              Verify no untracked flake files, then eval checks across all supported systems
  pi-ext [test-files...]  Run checks.<system>.pi-extensions, or run node --test on specific files
  build <attr>            Run nix build --no-link .#<attr> (expands <system> placeholder)
  searx [endpoint]        Smoke-test local SearXNG JSON API (results, URLs, unresponsive engines)

Flags:
  --system <sys>          Override detected Nix system (e.g. aarch64-linux, x86_64-linux)
  --remote                Omit --builders '' to allow remote builders
  -h, --help              Show this help`)
}

func acquireRepoNixLock(r cmdRunner) (func(), error) {
	lockDir := os.TempDir()
	if out, err := r.Output("git", []string{"rev-parse", "--git-common-dir"}); err == nil {
		if cd := strings.TrimSpace(out); cd != "" {
			if abs, err := filepath.Abs(cd); err == nil {
				lockDir = abs
			} else {
				lockDir = cd
			}
		}
	}
	lockPath := filepath.Join(lockDir, "repo-check-nix.lock")
	f, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return func() {}, nil
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX); err != nil {
		_ = f.Close()
		return func() {}, fmt.Errorf("acquire repo-check lock %s: %w", lockPath, err)
	}
	return func() {
		_ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
		_ = f.Close()
	}, nil
}

func run(args []string, stdout, stderr io.Writer, r cmdRunner) error {
	opts, rest, err := parseArgs(args)
	if err != nil {
		return err
	}
	if opts.Help || len(rest) == 0 {
		usage(stdout)
		if opts.Help {
			return nil
		}
		return errors.New("missing subcommand")
	}

	system := opts.System
	if system == "" {
		system, err = detectNixSystem(runtime.GOOS, runtime.GOARCH)
		if err != nil {
			return err
		}
	}

	subcmd := rest[0]
	subargs := rest[1:]

	switch subcmd {
	case "fast":
		if len(subargs) > 0 {
			return fmt.Errorf("fast takes no positional arguments, got %v", subargs)
		}
		if err := checkUntrackedFiles(r); err != nil {
			return err
		}
		unlock, err := acquireRepoNixLock(r)
		if err != nil {
			return err
		}
		defer unlock()
		nixArgs := buildNixBuildArgs("checks.<system>.fast", system, opts.Remote)
		return r.RunStreaming("nix", nixArgs, nil)

	case "cross-eval":
		if len(subargs) > 0 {
			return fmt.Errorf("cross-eval takes no positional arguments, got %v", subargs)
		}
		if err := checkUntrackedFiles(r); err != nil {
			return err
		}
		unlock, err := acquireRepoNixLock(r)
		if err != nil {
			return err
		}
		defer unlock()
		return r.RunStreaming("nix", buildCrossEvalArgs(), nil)

	case "pi-ext":
		if err := checkUntrackedFiles(r); err != nil {
			return err
		}
		if len(subargs) == 0 {
			unlock, err := acquireRepoNixLock(r)
			if err != nil {
				return err
			}
			defer unlock()
			nixArgs := buildNixBuildArgs("checks.<system>.pi-extensions", system, opts.Remote)
			return r.RunStreaming("nix", nixArgs, nil)
		}
		homeDir, _ := os.UserHomeDir()
		extraEnv := resolvePiExtEnv(system, homeDir, os.Getenv, r)
		resolvedArgs := make([]string, len(subargs))
		for i, a := range subargs {
			resolvedArgs[i] = resolvePiExtTestArg(a, ".")
		}
		nodeArgs := append([]string{"--experimental-strip-types", "--test"}, resolvedArgs...)
		return r.RunStreaming("node", nodeArgs, extraEnv)

	case "build":
		if len(subargs) != 1 {
			return errors.New("build requires exactly one <attr> argument")
		}
		if err := validateLocalBuildSystem(subargs[0], system, opts.Remote); err != nil {
			return err
		}
		if err := checkUntrackedFiles(r); err != nil {
			return err
		}
		unlock, err := acquireRepoNixLock(r)
		if err != nil {
			return err
		}
		defer unlock()
		nixArgs := buildNixBuildArgs(subargs[0], system, opts.Remote)
		return r.RunStreaming("nix", nixArgs, nil)

	case "eval":
		if len(subargs) != 1 {
			return errors.New("eval requires exactly one <attr> argument")
		}
		unlock, err := acquireRepoNixLock(r)
		if err != nil {
			return err
		}
		defer unlock()
		attr := strings.ReplaceAll(strings.TrimPrefix(subargs[0], ".#"), "<system>", system)
		return r.RunStreaming("nix", []string{"eval", ".#" + attr}, nil)

	case "host":
		unlock, err := acquireRepoNixLock(r)
		if err != nil {
			return err
		}
		defer unlock()
		return runHostSubcmd(subargs, opts.Remote, r)

	case "push":
		return runPushSubcmd(r)

	case "pr-merge":
		return runPrMergeSubcmd(subargs, r)

	case "searx":
		return runSearxSubcmd(subargs, stdout)

	default:
		return fmt.Errorf("unknown subcommand: %s", subcmd)
	}
}

// buildCrossEvalArgs evaluates every check derivation across all active
// flake systems (skipping x86_64-darwin, dropped by nixpkgs 26.11).
func buildCrossEvalArgs() []string {
	expr := `c: builtins.mapAttrs (_: s: builtins.all builtins.isString (builtins.map (k: s.${k}.drvPath) (builtins.attrNames s))) (builtins.removeAttrs c ["x86_64-darwin"])`
	return []string{"eval", "--json", ".#checks", "--apply", expr}
}

func resolvePiExtTestArg(arg string, root string) string {
	if arg == "" || strings.HasPrefix(arg, "-") {
		return arg
	}
	if _, err := os.Stat(arg); err == nil {
		return arg
	}
	extRoot := filepath.Join(root, "home", "cli", "pi-extensions")
	relCandidate := filepath.Join(extRoot, arg)
	if _, err := os.Stat(relCandidate); err == nil {
		return relCandidate
	}
	var matches []string
	_ = filepath.WalkDir(extRoot, func(path string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		if d.Name() == arg {
			matches = append(matches, path)
		}
		return nil
	})
	if len(matches) == 1 {
		return matches[0]
	}
	return arg
}

func runHostSubcmd(subargs []string, remote bool, r cmdRunner) error {
	doBuild := false
	var target string
	for _, a := range subargs {
		if a == "--build" {
			doBuild = true
		} else if target == "" {
			target = a
		} else {
			return fmt.Errorf("unexpected argument %q", a)
		}
	}
	if target == "" {
		return errors.New("host requires <machine|all> [--build]")
	}
	raw, err := os.ReadFile("machines.toml")
	if err != nil {
		return fmt.Errorf("read machines.toml: %w", err)
	}
	hosts := map[string]bool{}
	var cur string
	for _, line := range strings.Split(string(raw), "\n") {
		t := strings.TrimSpace(line)
		if strings.HasPrefix(t, "[machines.") && strings.HasSuffix(t, "]") {
			cur = strings.TrimSuffix(strings.TrimPrefix(t, "[machines."), "]")
			hosts[cur] = false
		} else if cur != "" && strings.HasPrefix(t, "profile") && strings.Contains(t, `"darwin"`) {
			hosts[cur] = true
		}
	}
	var names []string
	if target == "all" {
		for k := range hosts {
			names = append(names, k)
		}
		sort.Strings(names)
	} else {
		if _, ok := hosts[target]; !ok {
			return fmt.Errorf("unknown host %q in machines.toml", target)
		}
		names = []string{target}
	}
	for _, h := range names {
		attr := "nixosConfigurations." + h + ".config.system.build.toplevel"
		if hosts[h] {
			attr = "darwinConfigurations." + h + ".system"
		}
		if doBuild {
			if err := r.RunStreaming("nix", buildNixBuildArgs(attr, "", remote), nil); err != nil {
				return err
			}
		} else {
			if err := r.RunStreaming("nix", []string{"eval", "--raw", ".#" + attr + ".drvPath"}, nil); err != nil {
				return err
			}
		}
	}
	return nil
}

func runPushSubcmd(r cmdRunner) error {
	if err := checkUntrackedFiles(r); err != nil {
		return err
	}
	branch, err := r.Output("git", []string{"rev-parse", "--abbrev-ref", "HEAD"})
	if err != nil {
		return err
	}
	branch = strings.TrimSpace(branch)
	if err := r.RunStreaming("git", []string{"fetch", "origin", branch}, nil); err != nil {
		return err
	}
	counts, err := r.Output("git", []string{"rev-list", "--left-right", "--count", "HEAD...origin/" + branch})
	if err == nil {
		fields := strings.Fields(counts)
		if len(fields) == 2 && fields[1] != "0" {
			if err := r.RunStreaming("git", []string{"rebase", "origin/" + branch}, nil); err != nil {
				return err
			}
		}
	}
	return r.RunStreaming("git", []string{"push", "origin", "HEAD:" + branch}, nil)
}

func runPrMergeSubcmd(subargs []string, r cmdRunner) error {
	args := []string{"pr", "view"}
	if len(subargs) > 0 {
		args = append(args, subargs[0])
	}
	args = append(args, "--json", "headRefOid,mergeable,mergeStateStatus")
	var view struct {
		HeadRefOid       string `json:"headRefOid"`
		Mergeable        string `json:"mergeable"`
		MergeStateStatus string `json:"mergeStateStatus"`
	}
	for attempt := 0; attempt < 6; attempt++ {
		out, err := r.Output("gh", args)
		if err != nil {
			return err
		}
		if err := json.Unmarshal([]byte(out), &view); err != nil {
			return err
		}
		if view.Mergeable != "UNKNOWN" && view.MergeStateStatus != "UNKNOWN" {
			break
		}
		time.Sleep(time.Duration(1<<min(attempt, 2)) * time.Second)
	}
	mergeArgs := []string{"pr", "merge"}
	if len(subargs) > 0 {
		mergeArgs = append(mergeArgs, subargs[0])
	}
	mergeArgs = append(mergeArgs, "--merge", "--delete-branch", "--match-head-commit", view.HeadRefOid)
	return r.RunStreaming("gh", mergeArgs, nil)
}

const defaultSearxEndpoint = "http://127.0.0.1:18888"

type searxSearchResponse struct {
	Results []struct {
		Engine string `json:"engine"`
		URL    string `json:"url"`
	} `json:"results"`
	UnresponsiveEngines [][]string `json:"unresponsive_engines"`
}

func isValidSearxURL(raw string) bool {
	u, err := url.Parse(raw)
	if err != nil {
		return false
	}
	return (u.Scheme == "http" || u.Scheme == "https") && u.Host != ""
}

func checkSearxEndpoint(client *http.Client, endpoint string, stdout io.Writer) error {
	base := strings.TrimRight(strings.TrimSpace(endpoint), "/")
	if base == "" {
		return errors.New("searx endpoint must not be empty")
	}
	reqURL := base + "/search?q=nixos&format=json"
	req, err := http.NewRequest(http.MethodGet, reqURL, nil)
	if err != nil {
		return fmt.Errorf("build searx request: %w", err)
	}
	req.Header.Set("Accept", "application/json")

	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("searx request failed (%s): %w", reqURL, err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 1024))
		return fmt.Errorf("searx returned HTTP %d from %s: %s", resp.StatusCode, reqURL, strings.TrimSpace(string(body)))
	}

	var payload searxSearchResponse
	if err := json.NewDecoder(io.LimitReader(resp.Body, 4<<20)).Decode(&payload); err != nil {
		return fmt.Errorf("decode searx JSON from %s: %w", reqURL, err)
	}

	if len(payload.Results) == 0 {
		return fmt.Errorf("searx returned 0 results from %s", reqURL)
	}

	var badURLs []string
	engineSet := map[string]struct{}{}
	for _, res := range payload.Results {
		if res.Engine != "" {
			engineSet[res.Engine] = struct{}{}
		}
		if !isValidSearxURL(res.URL) {
			badURLs = append(badURLs, fmt.Sprintf("%s:%q", res.Engine, res.URL))
		}
	}
	if len(badURLs) > 0 {
		sample := badURLs
		if len(sample) > 3 {
			sample = sample[:3]
		}
		return fmt.Errorf("searx returned %d malformed result URL(s) (e.g. %s)", len(badURLs), strings.Join(sample, ", "))
	}

	if len(payload.UnresponsiveEngines) > 0 {
		var failed []string
		for _, entry := range payload.UnresponsiveEngines {
			failed = append(failed, strings.Join(entry, ": "))
		}
		return fmt.Errorf("searx reported %d unresponsive engine(s): %s", len(failed), strings.Join(failed, "; "))
	}

	engines := make([]string, 0, len(engineSet))
	for eng := range engineSet {
		engines = append(engines, eng)
	}
	sort.Strings(engines)
	fmt.Fprintf(stdout, "searx ok: %d results from [%s] (%s)\n", len(payload.Results), strings.Join(engines, ", "), base)
	return nil
}

func runSearxSubcmd(subargs []string, stdout io.Writer) error {
	if len(subargs) > 1 {
		return fmt.Errorf("searx takes at most one [endpoint] argument, got %v", subargs)
	}
	endpoint := ""
	if len(subargs) == 1 {
		endpoint = subargs[0]
	} else if env := strings.TrimSpace(os.Getenv("SEARXNG_ENDPOINT")); env != "" {
		endpoint = env
	} else {
		endpoint = defaultSearxEndpoint
	}
	client := &http.Client{Timeout: 10 * time.Second}
	return checkSearxEndpoint(client, endpoint, stdout)
}

func main() {
	r := execRunner{stdout: os.Stdout, stderr: os.Stderr}
	if err := run(os.Args[1:], os.Stdout, os.Stderr, r); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

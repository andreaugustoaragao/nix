package main

import (
	"bytes"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"sort"
	"strings"
	"time"
)

const (
	defaultNPMRegistryURL = "https://registry.npmjs.org/@earendil-works/pi-coding-agent"
	defaultGitHubAPIURL   = "https://api.github.com"
	defaultTernBuildURL   = "https://build.stencil.so"
	ompGitHubRepo         = "can1357/oh-my-pi"
)

var (
	validInputNameRe  = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]*$`)
	validRefRe        = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._/-]*$`)
	validSemverRe     = regexp.MustCompile(`^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][A-Za-z0-9._-]+)?$`)
	ompVersionLineRe  = regexp.MustCompile(`(?m)^(\s*version\s*=\s*")([^"]+)(";)`)
	ternBuildIDLineRe = regexp.MustCompile(`(?m)^(\s*buildId\s*=\s*")([^"]+)(";)`)
	fodGotHashRe      = regexp.MustCompile(`(?m)^\s*got:\s+(sha256-[A-Za-z0-9+/=]+)\s*$`)
)

type bumpOptions struct {
	repo   string
	remote string
	branch string
	all    bool
	noSync bool
	check  bool
	inputs []string
}

type releaseBumpOptions struct {
	repo    string
	remote  string
	branch  string
	noSync  bool
	check   bool
	version string
}

type lockFile struct {
	Nodes map[string]struct {
		Locked struct {
			Rev     string `json:"rev"`
			NarHash string `json:"narHash"`
		} `json:"locked"`
	} `json:"nodes"`
}

type piPackageJSON struct {
	Name         string            `json:"name"`
	Version      string            `json:"version"`
	Private      bool              `json:"private"`
	Description  string            `json:"description"`
	Dependencies map[string]string `json:"dependencies"`
	Overrides    json.RawMessage   `json:"overrides,omitempty"`
	Engines      json.RawMessage   `json:"engines,omitempty"`
}

type piReleasePin struct {
	Version     string `json:"version"`
	NPMDepsHash string `json:"npmDepsHash"`
}

type releasesFile struct {
	Codex  json.RawMessage `json:"codex"`
	Pi     piReleasePin    `json:"pi"`
	Cursor json.RawMessage `json:"cursor"`
}

type npmPackageResponse struct {
	DistTags map[string]string          `json:"dist-tags"`
	Versions map[string]json.RawMessage `json:"versions"`
}

type githubReleaseAsset struct {
	Name               string `json:"name"`
	BrowserDownloadURL string `json:"browser_download_url"`
}

type githubRelease struct {
	TagName string               `json:"tag_name"`
	Assets  []githubReleaseAsset `json:"assets"`
}

type bumpDeps struct {
	httpClient      *http.Client
	npmRegistryURL  string
	githubAPIURL    string
	ternBuildURL    string
	hostSystem      string
	updateFlake     func(repo string, inputs []string) error
	npmLockOnly     func(dir string) error
	prefetchNPMDeps func(lockPath string) (string, error)
	probeFodHash    func(repo, attr string) (string, error)
	runFlakeCheck   func(repo string) error
}

func detectLinuxSystem() string {
	switch runtime.GOOS + "/" + runtime.GOARCH {
	case "linux/amd64":
		return "x86_64-linux"
	case "linux/arm64":
		return "aarch64-linux"
	default:
		return ""
	}
}

func parseFodGotHash(output string) (string, bool) {
	if !strings.Contains(output, "hash mismatch") {
		return "", false
	}
	m := fodGotHashRe.FindStringSubmatch(output)
	if m == nil {
		return "", false
	}
	return m[1], true
}

func runProbeFodHash(repo, attr string) (string, error) {
	cmd := exec.Command("nix", "build", "--no-link", ".#"+attr)
	cmd.Dir = repo
	var out bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &out
	err := cmd.Run()
	if err == nil {
		return "", nil
	}
	if got, ok := parseFodGotHash(out.String()); ok {
		return got, nil
	}
	return "", fmt.Errorf("nix build .#%s: %w: %s", attr, err, strings.TrimSpace(out.String()))
}

func defaultDeps(stdout, stderr io.Writer) bumpDeps {
	return bumpDeps{
		httpClient:     &http.Client{Timeout: 30 * time.Second},
		npmRegistryURL: defaultNPMRegistryURL,
		githubAPIURL:   defaultGitHubAPIURL,
		ternBuildURL:   defaultTernBuildURL,
		hostSystem:     detectLinuxSystem(),
		updateFlake: func(repo string, inputs []string) error {
			return runNixFlakeUpdate(repo, inputs, stdout, stderr)
		},
		npmLockOnly: func(dir string) error {
			return runCommandIn(dir, stdout, stderr, "npm", "install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund")
		},
		prefetchNPMDeps: runPrefetchNPMDeps,
		probeFodHash:    runProbeFodHash,
		runFlakeCheck: func(repo string) error {
			return runCommandIn(repo, stdout, stderr, "nix", "run", ".#nix-flake-check")
		},
	}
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

func normalizeVersion(raw string) (string, error) {
	trimmed := strings.TrimPrefix(strings.TrimSpace(raw), "v")
	if !validSemverRe.MatchString(trimmed) {
		return "", fmt.Errorf("invalid semver version %q", raw)
	}
	return trimmed, nil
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

func runCommandIn(dir string, stdout, stderr io.Writer, name string, args ...string) error {
	cmd := exec.Command(name, args...)
	cmd.Dir = dir
	cmd.Stdout = stdout
	cmd.Stderr = stderr
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("%s %s: %w", name, strings.Join(args, " "), err)
	}
	return nil
}

func runNixFlakeUpdate(repo string, inputs []string, stdout, stderr io.Writer) error {
	args := []string{"flake", "update"}
	args = append(args, inputs...)
	return runCommandIn(repo, stdout, stderr, "nix", args...)
}

func runPrefetchNPMDeps(lockPath string) (string, error) {
	cmd := exec.Command("prefetch-npm-deps", lockPath)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			return "", fmt.Errorf("prefetch-npm-deps %s: %w", lockPath, err)
		}
		return "", fmt.Errorf("prefetch-npm-deps %s: %w (%s)", lockPath, err, msg)
	}
	hash := strings.TrimSpace(stdout.String())
	if !strings.HasPrefix(hash, "sha256-") {
		return "", fmt.Errorf("unexpected prefetch-npm-deps output %q", hash)
	}
	return hash, nil
}

func locateAndSyncRepo(repo, remote, branch string, noSync bool) (string, string, error) {
	if err := validateGitRefPart("remote", remote); err != nil {
		return "", "", err
	}
	if err := validateGitRefPart("branch", branch); err != nil {
		return "", "", err
	}

	if repo == "" {
		top, err := runGit(".", "rev-parse", "--show-toplevel")
		if err != nil {
			return "", "", fmt.Errorf("locate git repository: %w", err)
		}
		repo = strings.TrimSpace(top)
	}
	absRepo, err := filepath.Abs(repo)
	if err != nil {
		return "", "", fmt.Errorf("resolve repo path: %w", err)
	}
	repo = absRepo

	if _, err := os.Stat(filepath.Join(repo, "flake.nix")); err != nil {
		return "", "", fmt.Errorf("missing flake.nix in %s: %w", repo, err)
	}

	var syncedOID string
	if !noSync {
		headBranch, err := runGit(repo, "symbolic-ref", "--short", "HEAD")
		if err != nil {
			return "", "", fmt.Errorf("refusing sync on detached HEAD in %s (expected branch %q): %w", repo, branch, err)
		}
		headBranch = strings.TrimSpace(headBranch)
		if headBranch != branch {
			return "", "", fmt.Errorf("current branch is %q in %s (expected %q); switch branches or pass -branch / -no-sync", headBranch, repo, branch)
		}

		statusOut, err := runGit(repo, "status", "--porcelain=v1", "--untracked-files=normal")
		if err != nil {
			return "", "", err
		}
		if trimmed := strings.TrimSpace(statusOut); trimmed != "" {
			return "", "", fmt.Errorf("refusing fast-forward sync in dirty checkout %s (commit/stash or isolate in .worktrees/ first):\n%s", repo, trimmed)
		}

		if _, err := runGit(repo, "fetch", remote, branch); err != nil {
			return "", "", err
		}
		targetRef := remote + "/" + branch
		if _, err := runGit(repo, "merge", "--ff-only", targetRef); err != nil {
			return "", "", fmt.Errorf("cannot fast-forward local %q to %s (run `git -C %s rebase %s` first): %w", branch, targetRef, repo, targetRef, err)
		}
		headOID, err := runGit(repo, "rev-parse", "HEAD")
		if err != nil {
			return "", "", fmt.Errorf("read synced HEAD in %s: %w", repo, err)
		}
		syncedOID = strings.TrimSpace(headOID)
	}

	return repo, syncedOID, nil
}

func verifyRemoteTipAndCheck(repo, remote, branch, syncedOID string, checkFn func(repo string) error) error {
	if syncedOID != "" {
		lsOut, lsErr := runGit(repo, "ls-remote", "--refs", "--", remote, "refs/heads/"+branch)
		if lsErr != nil {
			return fmt.Errorf("check live remote tip before nix-flake-check: %w", lsErr)
		}
		fields := strings.Fields(lsOut)
		if len(fields) >= 1 && fields[0] != syncedOID {
			live := fields[0]
			if len(live) > 7 {
				live = live[:7]
			}
			exp := syncedOID
			if len(exp) > 7 {
				exp = exp[:7]
			}
			return fmt.Errorf("%s/%s moved from %s to %s before nix-flake-check; run `git -C %s pull --rebase %s %s` first", remote, branch, exp, live, repo, remote, branch)
		}
	}
	return checkFn(repo)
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
		newVal, hadNew := after[name]
		switch {
		case !hadOld && hadNew:
			lines = append(lines, fmt.Sprintf("%s: (new) -> %s", name, newVal))
		case hadOld && !hadNew:
			lines = append(lines, fmt.Sprintf("%s: %s -> (removed)", name, oldVal))
		case !hadOld && !hadNew:
			lines = append(lines, fmt.Sprintf("%s: (not present in flake.lock)", name))
		case oldVal == newVal:
			lines = append(lines, fmt.Sprintf("%s: unchanged (%s)", name, newVal))
		default:
			lines = append(lines, fmt.Sprintf("%s: %s -> %s", name, oldVal, newVal))
		}
	}
	return lines
}

func warnFulcrumDrift(after map[string]string, inputs []string, all bool, stderr io.Writer) {
	if stderr == nil {
		return
	}
	srcRev, hasSrc := after["fulcrum-src"]
	wsRev, hasWS := after["fulcrum-workstation-src"]
	if !hasSrc || !hasWS || srcRev == wsRev {
		return
	}
	bumpedSrc := slices.Contains(inputs, "fulcrum-src")
	bumpedWS := slices.Contains(inputs, "fulcrum-workstation-src")
	if !all && bumpedSrc != bumpedWS {
		fmt.Fprintf(
			stderr,
			"warning: fulcrum-src (%s) and fulcrum-workstation-src (%s) differ in flake.lock; workstation (x86_64-linux) uses fulcrum-workstation-src while other hosts use fulcrum-src (run `flake-bump fulcrum` to update both)\n",
			srcRev, wsRev,
		)
		return
	}
	if bumpedSrc && bumpedWS {
		fmt.Fprintf(
			stderr,
			"warning: fulcrum-src (%s) and fulcrum-workstation-src (%s) still differ in flake.lock after updating both inputs\n",
			srcRev, wsRev,
		)
	}
}

func runBump(
	opts bumpOptions,
	updateFn func(repo string, inputs []string) error,
	stdout io.Writer,
) error {
	return runBumpWithDeps(opts, bumpDeps{updateFlake: updateFn}, stdout, io.Discard)
}

func runBumpWithDeps(opts bumpOptions, deps bumpDeps, stdout, stderr io.Writer) error {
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

	repo, syncedOID, err := locateAndSyncRepo(opts.repo, opts.remote, opts.branch, opts.noSync)
	if err != nil {
		return err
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
	if err := deps.updateFlake(repo, updateInputs); err != nil {
		return err
	}

	after, err := readLockSummaries(lockPath)
	if err != nil {
		return err
	}
	for _, line := range formatLockSummary(before, after, opts) {
		fmt.Fprintln(stdout, line)
	}
	warnFulcrumDrift(after, opts.inputs, opts.all, stderr)
	if opts.check {
		return verifyRemoteTipAndCheck(repo, opts.remote, opts.branch, syncedOID, deps.runFlakeCheck)
	}
	return nil
}

func fetchJSON(client *http.Client, rawURL string, headers map[string]string, dst any) error {
	req, err := http.NewRequest(http.MethodGet, rawURL, nil)
	if err != nil {
		return err
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return fmt.Errorf("GET %s: HTTP %d: %s", rawURL, resp.StatusCode, strings.TrimSpace(string(body)))
	}
	return json.NewDecoder(resp.Body).Decode(dst)
}

func fetchText(client *http.Client, rawURL string, headers map[string]string) (string, error) {
	req, err := http.NewRequest(http.MethodGet, rawURL, nil)
	if err != nil {
		return "", err
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return "", fmt.Errorf("GET %s: HTTP %d: %s", rawURL, resp.StatusCode, strings.TrimSpace(string(body)))
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return "", err
	}
	return string(data), nil
}

func resolvePiVersion(client *http.Client, registryURL, requested string) (string, error) {
	var meta npmPackageResponse
	if err := fetchJSON(client, registryURL, map[string]string{"Accept": "application/json"}, &meta); err != nil {
		return "", fmt.Errorf("query npm metadata: %w", err)
	}
	if requested == "" {
		latest := strings.TrimSpace(meta.DistTags["latest"])
		if latest == "" {
			return "", fmt.Errorf("npm metadata missing dist-tags.latest")
		}
		return normalizeVersion(latest)
	}
	ver, err := normalizeVersion(requested)
	if err != nil {
		return "", err
	}
	if _, ok := meta.Versions[ver]; !ok {
		return "", fmt.Errorf("pi version %q not found on npm", ver)
	}
	return ver, nil
}

func runPiBump(opts releaseBumpOptions, deps bumpDeps, stdout io.Writer) error {
	repo, syncedOID, err := locateAndSyncRepo(opts.repo, opts.remote, opts.branch, opts.noSync)
	if err != nil {
		return err
	}

	targetVer, err := resolvePiVersion(deps.httpClient, deps.npmRegistryURL, opts.version)
	if err != nil {
		return err
	}
	pkgDir := filepath.Join(repo, "pkgs", "agent-binaries")
	pkgPath := filepath.Join(pkgDir, "package.json")
	relPath := filepath.Join(pkgDir, "releases.json")
	lockPath := filepath.Join(pkgDir, "package-lock.json")

	pkgBytes, err := os.ReadFile(pkgPath)
	if err != nil {
		return fmt.Errorf("read %s: %w", pkgPath, err)
	}
	var pkg piPackageJSON
	if err := json.Unmarshal(pkgBytes, &pkg); err != nil {
		return fmt.Errorf("parse %s: %w", pkgPath, err)
	}

	relBytes, err := os.ReadFile(relPath)
	if err != nil {
		return fmt.Errorf("read %s: %w", relPath, err)
	}
	var rel releasesFile
	if err := json.Unmarshal(relBytes, &rel); err != nil {
		return fmt.Errorf("parse %s: %w", relPath, err)
	}

	oldVer := rel.Pi.Version
	pkg.Version = targetVer
	if pkg.Dependencies == nil {
		pkg.Dependencies = map[string]string{}
	}
	pkg.Dependencies["@earendil-works/pi-coding-agent"] = targetVer

	newPkgBytes, err := json.MarshalIndent(&pkg, "", "  ")
	if err != nil {
		return err
	}
	newPkgBytes = append(newPkgBytes, '\n')
	if err := os.WriteFile(pkgPath, newPkgBytes, 0o644); err != nil {
		return fmt.Errorf("write %s: %w", pkgPath, err)
	}

	if err := deps.npmLockOnly(pkgDir); err != nil {
		return err
	}
	npmHash, err := deps.prefetchNPMDeps(lockPath)
	if err != nil {
		return err
	}

	rel.Pi = piReleasePin{
		Version:     targetVer,
		NPMDepsHash: npmHash,
	}
	newRelBytes, err := json.MarshalIndent(&rel, "", "  ")
	if err != nil {
		return err
	}
	newRelBytes = append(newRelBytes, '\n')
	if err := os.WriteFile(relPath, newRelBytes, 0o644); err != nil {
		return fmt.Errorf("write %s: %w", relPath, err)
	}

	if oldVer == targetVer {
		fmt.Fprintf(stdout, "pi: unchanged (%s, %s)\n", targetVer, npmHash)
	} else {
		fmt.Fprintf(stdout, "pi: %s -> %s (%s)\n", oldVer, targetVer, npmHash)
	}
	if opts.check {
		return verifyRemoteTipAndCheck(repo, opts.remote, opts.branch, syncedOID, deps.runFlakeCheck)
	}
	return nil
}

func sha256HexToSRI(hexDigest string) (string, error) {
	raw, err := hex.DecodeString(strings.TrimSpace(hexDigest))
	if err != nil || len(raw) != 32 {
		return "", fmt.Errorf("invalid sha256 hex digest %q", hexDigest)
	}
	return "sha256-" + base64.StdEncoding.EncodeToString(raw), nil
}

func parseOmpChecksums(body string) (map[string]string, error) {
	required := []string{"omp-linux-arm64", "omp-linux-x64", "omp-darwin-arm64", "omp-darwin-x64"}
	hexByFile := make(map[string]string, len(required))
	for _, line := range strings.Split(body, "\n") {
		fields := strings.Fields(line)
		if len(fields) < 2 {
			continue
		}
		name := filepath.Base(strings.TrimPrefix(fields[1], "*"))
		sri, err := sha256HexToSRI(fields[0])
		if err != nil {
			continue
		}
		hexByFile[name] = sri
	}

	out := make(map[string]string, len(required))
	for _, name := range required {
		sri, ok := hexByFile[name]
		if !ok {
			return nil, fmt.Errorf("SHA256SUMS.txt missing checksum for %s", name)
		}
		target := strings.TrimPrefix(name, "omp-")
		out[target] = sri
	}
	return out, nil
}

func replaceCapture(src string, re *regexp.Regexp, value string, errContext string) (string, string, error) {
	locs := re.FindAllStringSubmatchIndex(src, -1)
	if len(locs) != 1 {
		return "", "", fmt.Errorf("expected exactly 1 %s in pkgs/omp.nix, found %d", errContext, len(locs))
	}
	m := locs[0]
	oldVal := src[m[4]:m[5]]
	return src[:m[4]] + value + src[m[5]:], oldVal, nil
}

func updateOmpNix(src, version string, hashes map[string]string) (string, string, error) {
	updated, oldVer, err := replaceCapture(src, ompVersionLineRe, version, "version assignment")
	if err != nil {
		return "", "", err
	}

	for _, target := range []string{"linux-arm64", "linux-x64", "darwin-arm64", "darwin-x64"} {
		hash, ok := hashes[target]
		if !ok {
			return "", "", fmt.Errorf("missing computed hash for target %s", target)
		}
		re := regexp.MustCompile(`(?m)(target\s*=\s*"` + regexp.QuoteMeta(target) + `";\s*\n\s*hash\s*=\s*")([^"]+)(";)`)
		var err error
		updated, _, err = replaceCapture(updated, re, hash, "hash assignment for target "+target)
		if err != nil {
			return "", "", err
		}
	}
	return updated, oldVer, nil
}

func runOmpBump(opts releaseBumpOptions, deps bumpDeps, stdout io.Writer) error {
	repo, syncedOID, err := locateAndSyncRepo(opts.repo, opts.remote, opts.branch, opts.noSync)
	if err != nil {
		return err
	}

	baseURL := strings.TrimRight(deps.githubAPIURL, "/")
	relURL := fmt.Sprintf("%s/repos/%s/releases/latest", baseURL, ompGitHubRepo)
	if opts.version != "" {
		ver, err := normalizeVersion(opts.version)
		if err != nil {
			return err
		}
		relURL = fmt.Sprintf("%s/repos/%s/releases/tags/v%s", baseURL, ompGitHubRepo, ver)
	}

	headers := map[string]string{
		"Accept":     "application/vnd.github+json",
		"User-Agent": "flake-bump",
	}
	var rel githubRelease
	if err := fetchJSON(deps.httpClient, relURL, headers, &rel); err != nil {
		return fmt.Errorf("query GitHub release %s: %w", relURL, err)
	}
	targetVer, err := normalizeVersion(rel.TagName)
	if err != nil {
		return fmt.Errorf("unexpected release tag %q: %w", rel.TagName, err)
	}

	var checksumURL string
	for _, asset := range rel.Assets {
		if asset.Name == "SHA256SUMS.txt" {
			checksumURL = asset.BrowserDownloadURL
			break
		}
	}
	if checksumURL == "" {
		return fmt.Errorf("release %s has no SHA256SUMS.txt asset", rel.TagName)
	}

	checksumBody, err := fetchText(deps.httpClient, checksumURL, map[string]string{"User-Agent": "flake-bump"})
	if err != nil {
		return fmt.Errorf("download SHA256SUMS.txt: %w", err)
	}
	hashes, err := parseOmpChecksums(checksumBody)
	if err != nil {
		return err
	}

	ompNixPath := filepath.Join(repo, "pkgs", "omp.nix")
	nixBytes, err := os.ReadFile(ompNixPath)
	if err != nil {
		return fmt.Errorf("read %s: %w", ompNixPath, err)
	}
	updated, oldVer, err := updateOmpNix(string(nixBytes), targetVer, hashes)
	if err != nil {
		return err
	}
	if err := os.WriteFile(ompNixPath, []byte(updated), 0o644); err != nil {
		return fmt.Errorf("write %s: %w", ompNixPath, err)
	}

	if oldVer == targetVer {
		fmt.Fprintf(stdout, "omp: unchanged (%s)\n", targetVer)
	} else {
		fmt.Fprintf(stdout, "omp: %s -> %s\n", oldVer, targetVer)
	}
	if opts.check {
		return verifyRemoteTipAndCheck(repo, opts.remote, opts.branch, syncedOID, deps.runFlakeCheck)
	}
	return nil
}

func runReleaseSubcommand(kind string, args []string, deps bumpDeps, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("flake-bump "+kind, flag.ContinueOnError)
	fs.SetOutput(stderr)
	fs.Usage = func() {
		fmt.Fprintf(stderr, "Usage: flake-bump %s [flags] [version]\n\n", kind)
		fs.PrintDefaults()
	}

	var opts releaseBumpOptions
	fs.StringVar(&opts.repo, "repo", "", "Path to flake Git checkout (defaults to current repo root)")
	fs.StringVar(&opts.remote, "remote", "origin", "Git remote to fast-forward from")
	fs.StringVar(&opts.branch, "branch", "main", "Expected local and remote branch to sync")
	fs.BoolVar(&opts.noSync, "no-sync", false, "Skip branch/cleanliness/fast-forward sync checks")
	fs.BoolVar(&opts.check, "check", false, "Verify live remote tip and run `nix run .#nix-flake-check` after updating")
	fs.StringVar(&opts.version, "version", "", "Target version (defaults to latest published release)")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() > 1 {
		return fmt.Errorf("expected at most one version argument, got %d", fs.NArg())
	}
	if fs.NArg() == 1 {
		if opts.version != "" {
			return fmt.Errorf("cannot specify both -version and positional version")
		}
		opts.version = fs.Arg(0)
	}

	if kind == "pi" {
		return runPiBump(opts, deps, stdout)
	}
	if kind == "tern" {
		return runTernBump(opts, deps, stdout)
	}
	return runOmpBump(opts, deps, stdout)
}

type ternBuildFile struct {
	Name   string `json:"name"`
	SHA256 string `json:"sha256"`
}

type ternBuildResponse struct {
	Build struct {
		ID      string          `json:"id"`
		Version string          `json:"version"`
		Files   []ternBuildFile `json:"files"`
	} `json:"build"`
}

func updateTernNix(src, version, buildID string, hashes map[string]string) (string, string, error) {
	updated, oldVer, err := replaceCapture(src, ompVersionLineRe, version, "version assignment")
	if err != nil {
		return "", "", err
	}
	updated, _, err = replaceCapture(updated, ternBuildIDLineRe, buildID, "buildId assignment")
	if err != nil {
		return "", "", err
	}
	for _, target := range []string{"linux-x86_64", "linux-arm64", "macos-arm64"} {
		hash, ok := hashes[target]
		if !ok {
			return "", "", fmt.Errorf("missing computed hash for target %s", target)
		}
		re := regexp.MustCompile(`(?m)(target\s*=\s*"` + regexp.QuoteMeta(target) + `";(?:\s*\n\s*ext\s*=\s*"[^"]+";)?\s*\n\s*hash\s*=\s*")([^"]+)(";)`)
		updated, _, err = replaceCapture(updated, re, hash, "hash assignment for target "+target)
		if err != nil {
			return "", "", err
		}
	}
	return updated, oldVer, nil
}

func runTernBump(opts releaseBumpOptions, deps bumpDeps, stdout io.Writer) error {
	repo, syncedOID, err := locateAndSyncRepo(opts.repo, opts.remote, opts.branch, opts.noSync)
	if err != nil {
		return err
	}

	baseURL := strings.TrimRight(deps.ternBuildURL, "/")
	apiURL := baseURL + "/api/products/tern/latest/linux-x86_64?channel=stable"
	if opts.version != "" {
		ver, err := normalizeVersion(opts.version)
		if err != nil {
			return err
		}
		apiURL = fmt.Sprintf("%s/api/products/tern/versions/%s/linux-x86_64", baseURL, ver)
	}

	headers := map[string]string{
		"Accept":     "application/json",
		"User-Agent": "flake-bump",
	}
	var resp ternBuildResponse
	if err := fetchJSON(deps.httpClient, apiURL, headers, &resp); err != nil {
		return fmt.Errorf("fetch Tern build metadata: %w", err)
	}
	targetVer := strings.TrimSpace(resp.Build.Version)
	buildID := strings.TrimSpace(resp.Build.ID)
	if targetVer == "" || buildID == "" {
		return fmt.Errorf("Tern build metadata missing version or build id")
	}

	ternTargets := []struct {
		target string
		ext    string
	}{
		{target: "linux-x86_64", ext: "tar.gz"},
		{target: "linux-arm64", ext: "tar.gz"},
		{target: "macos-arm64", ext: "zip"},
	}
	hashes := make(map[string]string, len(ternTargets))
	for _, spec := range ternTargets {
		wantName := fmt.Sprintf("Tern-%s-%s.%s", targetVer, spec.target, spec.ext)
		var hexHash string
		for _, f := range resp.Build.Files {
			if f.Name == wantName {
				hexHash = f.SHA256
				break
			}
		}
		if hexHash == "" {
			return fmt.Errorf("Tern build %s missing archive %s", targetVer, wantName)
		}
		raw, err := hex.DecodeString(strings.TrimSpace(hexHash))
		if err != nil || len(raw) != 32 {
			return fmt.Errorf("invalid sha256 for %s: %q", wantName, hexHash)
		}
		hashes[spec.target] = "sha256-" + base64.StdEncoding.EncodeToString(raw)
	}

	ternNixPath := filepath.Join(repo, "pkgs", "tern.nix")
	nixBytes, err := os.ReadFile(ternNixPath)
	if err != nil {
		return fmt.Errorf("read %s: %w", ternNixPath, err)
	}
	updated, oldVer, err := updateTernNix(string(nixBytes), targetVer, buildID, hashes)
	if err != nil {
		return err
	}
	if err := os.WriteFile(ternNixPath, []byte(updated), 0o644); err != nil {
		return fmt.Errorf("write %s: %w", ternNixPath, err)
	}

	if oldVer == targetVer {
		fmt.Fprintf(stdout, "tern: unchanged (%s)\n", targetVer)
	} else {
		fmt.Fprintf(stdout, "tern: %s -> %s (%s)\n", oldVer, targetVer, buildID)
	}
	if opts.check {
		return verifyRemoteTipAndCheck(repo, opts.remote, opts.branch, syncedOID, deps.runFlakeCheck)
	}
	return nil
}

func run(args []string, stdout, stderr io.Writer) error {
	return runWithDeps(args, defaultDeps(stdout, stderr), stdout, stderr)
}

func refreshFulcrumFodHashes(
	repo string,
	probe func(repo, attr string) (string, error),
	hostSystem string,
	stdout, stderr io.Writer,
) error {
	hashPath := filepath.Join(repo, "pkgs", "fulcrum-node-modules-hash.json")
	raw, err := os.ReadFile(hashPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return fmt.Errorf("read %s: %w", hashPath, err)
	}
	var hashes map[string]string
	if err := json.Unmarshal(raw, &hashes); err != nil {
		return fmt.Errorf("parse %s: %w", hashPath, err)
	}

	systems := []string{"x86_64-linux", "aarch64-linux"}
	if hostSystem == "aarch64-linux" {
		systems = []string{"aarch64-linux", "x86_64-linux"}
	}

	primary := systems[0]
	peer := systems[1]
	changed := false
	primaryNewHash := ""

	gotPrimary, err := probe(repo, "packages."+primary+".fulcrum-node-modules")
	if err != nil {
		return fmt.Errorf("probe %s fulcrum-node-modules FOD hash: %w", primary, err)
	}
	if gotPrimary != "" && gotPrimary != hashes[primary] {
		old := hashes[primary]
		hashes[primary] = gotPrimary
		primaryNewHash = gotPrimary
		changed = true
		fmt.Fprintf(stdout, "fulcrum-node-modules (%s): %s -> %s\n", primary, old, gotPrimary)
	}

	gotPeer, peerErr := probe(repo, "packages."+peer+".fulcrum-node-modules")
	switch {
	case peerErr == nil && gotPeer != "" && gotPeer != hashes[peer]:
		old := hashes[peer]
		hashes[peer] = gotPeer
		changed = true
		fmt.Fprintf(stdout, "fulcrum-node-modules (%s): %s -> %s\n", peer, old, gotPeer)
	case peerErr != nil && primaryNewHash != "" && hashes[peer] != primaryNewHash:
		old := hashes[peer]
		hashes[peer] = primaryNewHash
		changed = true
		fmt.Fprintf(stdout, "fulcrum-node-modules (%s): %s -> %s (mirrored from %s)\n", peer, old, primaryNewHash, primary)
		fmt.Fprintf(stderr, "note: mirrored fulcrum-node-modules hash to %s because peer build was unavailable (%v)\n", peer, peerErr)
	case peerErr != nil && hashes[primary] != hashes[peer]:
		fmt.Fprintf(stderr, "warning: fulcrum-node-modules hash differs between %s (%s) and %s (%s) and peer build was unavailable (%v)\n", primary, hashes[primary], peer, hashes[peer], peerErr)
	}

	if !changed {
		return nil
	}
	out, err := json.MarshalIndent(hashes, "", "  ")
	if err != nil {
		return fmt.Errorf("encode %s: %w", hashPath, err)
	}
	out = append(out, '\n')
	if err := os.WriteFile(hashPath, out, 0o644); err != nil {
		return fmt.Errorf("write %s: %w", hashPath, err)
	}
	return nil
}

func runFulcrumSubcommand(args []string, deps bumpDeps, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("flake-bump fulcrum", flag.ContinueOnError)
	fs.SetOutput(stderr)
	fs.Usage = func() {
		fmt.Fprintf(stderr, "Usage: flake-bump fulcrum [flags]\n\n")
		fmt.Fprintf(stderr, "Updates both fulcrum-src and fulcrum-workstation-src in flake.lock\n")
		fmt.Fprintf(stderr, "and refreshes pkgs/fulcrum-node-modules-hash.json for both Linux arches.\n\n")
		fs.PrintDefaults()
	}

	var opts bumpOptions
	var refreshHashes bool
	fs.StringVar(&opts.repo, "repo", "", "Path to flake Git checkout (defaults to current repo root)")
	fs.StringVar(&opts.remote, "remote", "origin", "Git remote to fast-forward from")
	fs.StringVar(&opts.branch, "branch", "main", "Expected local and remote branch to sync")
	fs.BoolVar(&opts.noSync, "no-sync", false, "Skip branch/cleanliness/fast-forward sync checks")
	fs.BoolVar(&opts.check, "check", false, "Verify live remote tip and run `nix run .#nix-flake-check` after updating")
	fs.BoolVar(&refreshHashes, "refresh-hashes", true, "Refresh pkgs/fulcrum-node-modules-hash.json for both Linux architectures")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() > 0 {
		return fmt.Errorf("unexpected arguments for fulcrum subcommand: %s", strings.Join(fs.Args(), " "))
	}
	opts.inputs = []string{"fulcrum-src", "fulcrum-workstation-src"}
	checkRequested := opts.check
	if refreshHashes && deps.probeFodHash != nil {
		opts.check = false
	}
	if err := runBumpWithDeps(opts, deps, stdout, stderr); err != nil {
		return err
	}
	if refreshHashes && deps.probeFodHash != nil {
		repoDir := opts.repo
		if repoDir == "" {
			var err error
			repoDir, err = runGit(".", "rev-parse", "--show-toplevel")
			if err != nil {
				return err
			}
		}
		if err := refreshFulcrumFodHashes(repoDir, deps.probeFodHash, deps.hostSystem, stdout, stderr); err != nil {
			return err
		}
		if checkRequested {
			return deps.runFlakeCheck(repoDir)
		}
	}
	return nil
}

func runLockSubcommand(args []string, _ bumpDeps, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("flake-bump lock", flag.ContinueOnError)
	fs.SetOutput(stderr)
	allowDirty := fs.Bool("allow-dirty-lock", false, "Allow running nix flake lock when flake.lock already has uncommitted changes")
	repo := fs.String("repo", ".", "Path to flake Git checkout (defaults to current directory)")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if !*allowDirty {
		if err := exec.Command("git", "-C", *repo, "diff", "--quiet", "HEAD", "--", "flake.lock").Run(); err != nil {
			return fmt.Errorf("flake.lock has uncommitted changes vs HEAD; commit/stash them or pass -allow-dirty-lock")
		}
	}
	cmd := exec.Command("nix", "flake", "lock")
	cmd.Dir = *repo
	cmd.Stdout = stdout
	cmd.Stderr = stderr
	if err := cmd.Run(); err != nil {
		return err
	}
	fmt.Fprintln(stdout, "flake.lock reconciled cleanly.")
	return nil
}

func runWithDeps(args []string, deps bumpDeps, stdout, stderr io.Writer) error {
	if len(args) > 0 {
		switch args[0] {
		case "pi", "omp", "tern":
			return runReleaseSubcommand(args[0], args[1:], deps, stdout, stderr)
		case "fulcrum":
			return runFulcrumSubcommand(args[1:], deps, stdout, stderr)
		case "lock":
			return runLockSubcommand(args[1:], deps, stdout, stderr)
		}
	}

	fs := flag.NewFlagSet("flake-bump", flag.ContinueOnError)
	fs.SetOutput(stderr)
	fs.Usage = func() {
		fmt.Fprintf(stderr, "Usage: flake-bump [flags] <input>...\n")
		fmt.Fprintf(stderr, "       flake-bump [flags] -all\n")
		fmt.Fprintf(stderr, "       flake-bump fulcrum [flags]\n")
		fmt.Fprintf(stderr, "       flake-bump pi [flags] [version]\n")
		fmt.Fprintf(stderr, "       flake-bump omp [flags] [version]\n")
		fmt.Fprintf(stderr, "       flake-bump tern [flags] [version]\n\n")
		fmt.Fprintf(stderr, "Syncs a clean local branch with origin before bumping flake inputs or tool pins.\n\n")
		fs.PrintDefaults()
	}

	var opts bumpOptions
	fs.StringVar(&opts.repo, "repo", "", "Path to flake Git checkout (defaults to current repo root)")
	fs.StringVar(&opts.remote, "remote", "origin", "Git remote to fast-forward from")
	fs.StringVar(&opts.branch, "branch", "main", "Expected local and remote branch to sync")
	fs.BoolVar(&opts.all, "all", false, "Update all flake inputs instead of named inputs")
	fs.BoolVar(&opts.noSync, "no-sync", false, "Skip branch/cleanliness/fast-forward sync checks")
	fs.BoolVar(&opts.check, "check", false, "Verify live remote tip and run `nix run .#nix-flake-check` after updating")
	if err := fs.Parse(args); err != nil {
		return err
	}
	opts.inputs = fs.Args()

	return runBumpWithDeps(opts, deps, stdout, stderr)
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

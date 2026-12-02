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
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const (
	defaultKeepGenerations = 5
	ledgerFilename         = "generations.json"
	lockFilename           = ".activate.lock"
)

// Strict single-component Nix store path with Nix base32 digest characters.
var nixStorePathRe = regexp.MustCompile(`^/nix/store/[0-9a-df-np-sv-z]{32}-[A-Za-z0-9._+-]+$`)

type cmdResult struct {
	stdout   string
	stderr   string
	exitCode int
}

type runnerFn func(name string, args ...string) (cmdResult, error)

type activePaths struct {
	App        string `json:"app"`
	Vault      string `json:"vault"`
	WorkIntake string `json:"workIntake,omitempty"`
}

type generationRecord struct {
	ID          int         `json:"id"`
	ActivatedAt string      `json:"activatedAt"`
	Version     string      `json:"version,omitempty"`
	Revision    string      `json:"revision,omitempty"`
	Paths       activePaths `json:"paths"`
}

type ledger struct {
	Current         int                `json:"current"`
	NextID          int                `json:"nextId"`
	PendingRestarts []string           `json:"pendingRestarts,omitempty"`
	Generations     []generationRecord `json:"generations"`
}

type releaseManifest struct {
	PackageVersion string `json:"packageVersion"`
	Source         struct {
		Kind     string `json:"kind"`
		Revision string `json:"revision"`
	} `json:"source"`
}

type applyReport struct {
	Action     string      `json:"action"`
	Generation int         `json:"generation"`
	Changed    []string    `json:"changed"`
	Restarted  []string    `json:"restarted"`
	Active     activePaths `json:"active"`
	DryRun     bool        `json:"dryRun,omitempty"`
	Verified   bool        `json:"verified,omitempty"`
}

type statusReport struct {
	StateDir          string      `json:"stateDir"`
	CurrentGeneration int         `json:"currentGeneration"`
	GenerationsCount  int         `json:"generationsCount"`
	PendingRestarts   []string    `json:"pendingRestarts,omitempty"`
	Active            activePaths `json:"active"`
}

type envDeps struct {
	run               runnerFn
	now               func() time.Time
	resolveLink       func(linkPath string) string
	validateStorePath func(role, path string) (*releaseManifest, error)
	verifyRelease     func(*releaseManifest) error
}

func defaultRunner(name string, args ...string) (cmdResult, error) {
	cmd := exec.Command(name, args...)
	var outBuf, errBuf bytes.Buffer
	cmd.Stdout = &outBuf
	cmd.Stderr = &errBuf
	err := cmd.Run()
	res := cmdResult{stdout: outBuf.String(), stderr: errBuf.String()}
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			res.exitCode = exitErr.ExitCode()
			return res, err
		}
		res.exitCode = -1
		return res, err
	}
	return res, nil
}

func defaultStateDir() (string, error) {
	if override := strings.TrimSpace(os.Getenv("FULCRUM_ACTIVE_RELEASE_DIR")); override != "" {
		return filepath.Abs(override)
	}
	if xdg := strings.TrimSpace(os.Getenv("XDG_STATE_HOME")); xdg != "" {
		return filepath.Abs(filepath.Join(xdg, "fulcrum-v2", "active-release"))
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("resolve home directory: %w", err)
	}
	return filepath.Abs(filepath.Join(home, ".local", "state", "fulcrum-v2", "active-release"))
}

// validateNixStorePathSyntax requires an exact canonical single-component /nix/store path
// with zero trailing slash, whitespace, or dot-segment traversal.
func validateNixStorePathSyntax(role, raw string) (string, error) {
	if raw == "" || raw != strings.TrimSpace(raw) || raw != filepath.Clean(raw) {
		return "", fmt.Errorf("invalid /nix/store path for %s (must be canonical without trailing slash or whitespace): %q", role, raw)
	}
	if !nixStorePathRe.MatchString(raw) {
		return "", fmt.Errorf("invalid /nix/store path for %s: %q", role, raw)
	}
	return raw, nil
}

func requireExecutable(path string) error {
	st, err := os.Stat(path)
	if err != nil {
		return fmt.Errorf("missing required executable %s: %w", path, err)
	}
	if st.IsDir() || st.Mode()&0o111 == 0 {
		return fmt.Errorf("path is not executable: %s", path)
	}
	return nil
}

func requireRegularFile(path string) error {
	st, err := os.Stat(path)
	if err != nil {
		return fmt.Errorf("missing required file %s: %w", path, err)
	}
	if !st.Mode().IsRegular() {
		return fmt.Errorf("path is not a regular file: %s", path)
	}
	return nil
}

func defaultValidateStorePath(role, storePath string) (*releaseManifest, error) {
	clean, err := validateNixStorePathSyntax(role, storePath)
	if err != nil {
		return nil, err
	}
	st, err := os.Lstat(clean)
	if err != nil {
		return nil, fmt.Errorf("store path %s unreachable: %w", clean, err)
	}
	if st.Mode()&os.ModeSymlink != 0 || !st.IsDir() {
		return nil, fmt.Errorf("store path %s must be a real directory", clean)
	}
	switch role {
	case "app":
		if err := requireExecutable(filepath.Join(clean, "bin", "bun")); err != nil {
			return nil, err
		}
		if err := requireRegularFile(filepath.Join(clean, "share", "vault-services", "v2", "server", "src", "main.ts")); err != nil {
			return nil, err
		}
		if err := requireRegularFile(filepath.Join(clean, "share", "vault-services", "v2", "web", "dist", "index.html")); err != nil {
			return nil, err
		}
		manifestPath := filepath.Join(clean, "share", "vault-services", "release.json")
		raw, err := os.ReadFile(manifestPath)
		if err != nil {
			return nil, fmt.Errorf("read release.json: %w", err)
		}
		var m releaseManifest
		if err := json.Unmarshal(raw, &m); err != nil {
			return nil, fmt.Errorf("parse release.json: %w", err)
		}
		if strings.TrimSpace(m.PackageVersion) == "" || len(strings.TrimSpace(m.Source.Revision)) != 40 {
			return nil, fmt.Errorf("invalid release.json in %s", clean)
		}
		return &m, nil
	case "vault":
		for _, bin := range []string{"shared-vault", "vault-extract", "ai-task-scheduler"} {
			if err := requireExecutable(filepath.Join(clean, "bin", bin)); err != nil {
				return nil, err
			}
		}
		return nil, nil
	case "work-intake":
		if err := requireExecutable(filepath.Join(clean, "bin", "work-intake")); err != nil {
			return nil, err
		}
		return nil, nil
	default:
		return nil, fmt.Errorf("unknown component role %q", role)
	}
}

func ensureNonSymlinkDir(path string, mode os.FileMode) error {
	st, err := os.Lstat(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			if mkErr := os.MkdirAll(path, mode); mkErr != nil {
				return mkErr
			}
			st, err = os.Lstat(path)
			if err != nil {
				return err
			}
		} else {
			return err
		}
	}
	if st.Mode()&os.ModeSymlink != 0 || !st.IsDir() {
		return fmt.Errorf("unsafe non-directory or symlink at %s", path)
	}
	return os.Chmod(path, mode)
}

func ensureSafeStateLayout(rawStateDir string) (string, error) {
	absDir, err := filepath.Abs(rawStateDir)
	if err != nil {
		return "", fmt.Errorf("resolve state dir: %w", err)
	}
	if err := ensureNonSymlinkDir(absDir, 0o700); err != nil {
		return "", err
	}
	if err := ensureNonSymlinkDir(filepath.Join(absDir, "roots"), 0o700); err != nil {
		return "", err
	}
	ledPath := filepath.Join(absDir, ledgerFilename)
	if st, err := os.Lstat(ledPath); err == nil {
		if st.Mode()&os.ModeSymlink != 0 || !st.Mode().IsRegular() {
			return "", fmt.Errorf("unsafe non-regular ledger file at %s", ledPath)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", err
	}
	return absDir, nil
}

func withStateLock(stateDir string, fn func() error) error {
	lockPath := filepath.Join(stateDir, lockFilename)
	fd, err := syscall.Open(lockPath, syscall.O_CREAT|syscall.O_RDWR|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0o600)
	if err != nil {
		return fmt.Errorf("open activation lock %s: %w", lockPath, err)
	}
	defer syscall.Close(fd)
	if err := syscall.Flock(fd, syscall.LOCK_EX); err != nil {
		return fmt.Errorf("acquire activation lock %s: %w", lockPath, err)
	}
	defer func() {
		_ = syscall.Flock(fd, syscall.LOCK_UN)
	}()
	return fn()
}

func resolveSymlinkTarget(linkPath string) string {
	st, err := os.Lstat(linkPath)
	if err != nil || st.Mode()&os.ModeSymlink == 0 {
		return ""
	}
	resolved, err := filepath.EvalSymlinks(linkPath)
	if err != nil {
		return ""
	}
	return filepath.Clean(resolved)
}

func atomicSymlink(target, linkPath string) error {
	dir := filepath.Dir(linkPath)
	tmp := filepath.Join(dir, fmt.Sprintf(".%s.tmp.%d.%d", filepath.Base(linkPath), os.Getpid(), time.Now().UnixNano()))
	_ = os.Remove(tmp)
	if err := os.Symlink(target, tmp); err != nil {
		return fmt.Errorf("create temp symlink %s: %w", tmp, err)
	}
	if err := os.Rename(tmp, linkPath); err != nil {
		_ = os.Remove(tmp)
		return fmt.Errorf("rename symlink %s -> %s: %w", tmp, linkPath, err)
	}
	return nil
}

func writeLedgerAtomic(stateDir string, led ledger) error {
	data, err := json.MarshalIndent(led, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	tmp := filepath.Join(stateDir, fmt.Sprintf(".%s.tmp.%d.%d", ledgerFilename, os.Getpid(), time.Now().UnixNano()))
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	_, werr := f.Write(data)
	cerr := f.Close()
	if werr != nil {
		_ = os.Remove(tmp)
		return werr
	}
	if cerr != nil {
		_ = os.Remove(tmp)
		return cerr
	}
	if err := os.Rename(tmp, filepath.Join(stateDir, ledgerFilename)); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

func readLedger(stateDir string) (ledger, error) {
	ledPath := filepath.Join(stateDir, ledgerFilename)
	st, err := os.Lstat(ledPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return ledger{NextID: 1, Generations: []generationRecord{}}, nil
		}
		return ledger{}, err
	}
	if st.Mode()&os.ModeSymlink != 0 || !st.Mode().IsRegular() {
		return ledger{}, fmt.Errorf("unsafe non-regular ledger file at %s", ledPath)
	}
	raw, err := os.ReadFile(ledPath)
	if err != nil {
		return ledger{}, err
	}
	var led ledger
	if err := json.Unmarshal(raw, &led); err != nil {
		return ledger{}, fmt.Errorf("parse %s: %w", ledgerFilename, err)
	}
	if led.NextID < 1 {
		led.NextID = 1
	}
	for _, g := range led.Generations {
		if g.ID >= led.NextID {
			led.NextID = g.ID + 1
		}
	}
	return led, nil
}

func registerGCRoot(run runnerFn, rootLink, storePath string) error {
	if err := ensureNonSymlinkDir(filepath.Dir(rootLink), 0o700); err != nil {
		return err
	}
	res, err := run("nix-store", "--add-root", rootLink, "--indirect", "--realise", storePath)
	if err != nil {
		msg := strings.TrimSpace(res.stderr)
		if msg == "" {
			msg = strings.TrimSpace(res.stdout)
		}
		return fmt.Errorf("nix-store --add-root %s -> %s failed: %w (%s)", rootLink, storePath, err, msg)
	}
	if _, lerr := os.Lstat(rootLink); errors.Is(lerr, os.ErrNotExist) {
		if err := atomicSymlink(storePath, rootLink); err != nil {
			return err
		}
	}
	return nil
}

var canonicalUnitOrder = []string{
	"shared-vault-v2.service",
	"ai-task-scheduler.service",
	"fulcrum.service",
}

func computeServicesToRestart(prev, next activePaths, pending []string, forceRestart bool) (changed []string, units []string) {
	appChanged := prev.App != next.App
	vaultChanged := prev.Vault != next.Vault
	wiChanged := prev.WorkIntake != next.WorkIntake

	if appChanged {
		changed = append(changed, "app")
	}
	if vaultChanged {
		changed = append(changed, "vault")
	}
	if wiChanged {
		changed = append(changed, "work-intake")
	}

	if forceRestart {
		return changed, append([]string{}, canonicalUnitOrder...)
	}

	unitSet := make(map[string]bool)
	for _, u := range pending {
		unitSet[u] = true
	}
	if vaultChanged {
		// Vault binaries include shared-vault, ai-task-scheduler, and vault-extract (on fulcrum.service PATH).
		unitSet["shared-vault-v2.service"] = true
		unitSet["ai-task-scheduler.service"] = true
		unitSet["fulcrum.service"] = true
	}
	if wiChanged {
		unitSet["ai-task-scheduler.service"] = true
		unitSet["fulcrum.service"] = true
	}
	if appChanged {
		unitSet["fulcrum.service"] = true
	}

	for _, u := range canonicalUnitOrder {
		if unitSet[u] {
			units = append(units, u)
		}
	}
	return changed, units
}

func pruneOldGenerations(stateDir string, led *ledger, keep int) {
	if keep < 1 {
		keep = defaultKeepGenerations
	}
	if len(led.Generations) <= keep {
		return
	}
	cutoff := len(led.Generations) - keep
	kept := make([]generationRecord, 0, keep+1)
	keptIDs := make(map[int]bool)
	for i, gen := range led.Generations {
		if i >= cutoff || gen.ID == led.Current {
			kept = append(kept, gen)
			keptIDs[gen.ID] = true
		}
	}
	rootsDir := filepath.Join(stateDir, "roots")
	entries, err := os.ReadDir(rootsDir)
	if err == nil {
		for _, ent := range entries {
			name := ent.Name()
			if !strings.HasPrefix(name, "gen-") {
				continue
			}
			rest := strings.TrimPrefix(name, "gen-")
			dash := strings.IndexByte(rest, '-')
			if dash <= 0 {
				continue
			}
			id, err := strconv.Atoi(rest[:dash])
			if err != nil {
				continue
			}
			if !keptIDs[id] {
				_ = os.Remove(filepath.Join(rootsDir, name))
			}
		}
	}
	led.Generations = kept
}

func activatePathsLocked(
	action string,
	stateDir string,
	next activePaths,
	existingGenID int,
	keep int,
	dryRun bool,
	noRestart bool,
	forceRestart bool,
	deps envDeps,
) (applyReport, error) {
	report := applyReport{
		Action:    action,
		Changed:   []string{},
		Restarted: []string{},
		Active:    next,
		DryRun:    dryRun,
	}

	manifest, err := deps.validateStorePath("app", next.App)
	if err != nil {
		return report, err
	}
	if _, err := deps.validateStorePath("vault", next.Vault); err != nil {
		return report, err
	}
	if next.WorkIntake != "" {
		if _, err := deps.validateStorePath("work-intake", next.WorkIntake); err != nil {
			return report, err
		}
	}

	led, err := readLedger(stateDir)
	if err != nil {
		return report, err
	}

	resolveFn := deps.resolveLink
	if resolveFn == nil {
		resolveFn = resolveSymlinkTarget
	}
	prev := activePaths{
		App:        resolveFn(filepath.Join(stateDir, "app")),
		Vault:      resolveFn(filepath.Join(stateDir, "vault")),
		WorkIntake: resolveFn(filepath.Join(stateDir, "work-intake")),
	}
	changed, units := computeServicesToRestart(prev, next, led.PendingRestarts, forceRestart)
	if changed != nil {
		report.Changed = changed
	}

	if dryRun {
		if !noRestart && units != nil {
			report.Restarted = units
		}
		return report, nil
	}

	genID := existingGenID
	allocatedNew := false
	if genID <= 0 {
		if len(changed) == 0 && led.Current > 0 {
			genID = led.Current
		} else {
			genID = led.NextID
			allocatedNew = true
		}
	}
	rootsDir := filepath.Join(stateDir, "roots")
	appRoot := filepath.Join(rootsDir, fmt.Sprintf("gen-%d-app", genID))
	vaultRoot := filepath.Join(rootsDir, fmt.Sprintf("gen-%d-vault", genID))
	wiRoot := filepath.Join(rootsDir, fmt.Sprintf("gen-%d-work-intake", genID))

	if err := registerGCRoot(deps.run, appRoot, next.App); err != nil {
		return report, err
	}
	if err := registerGCRoot(deps.run, vaultRoot, next.Vault); err != nil {
		return report, err
	}
	if next.WorkIntake != "" {
		if err := registerGCRoot(deps.run, wiRoot, next.WorkIntake); err != nil {
			return report, err
		}
	}
	// Persist PendingRestarts BEFORE swapping symlinks (crash-atomic recovery),
	// while keeping led.Current on the previous generation until ALL active links have switched.
	if action != "seed" {
		led.PendingRestarts = append([]string{}, units...)
		if err := writeLedgerAtomic(stateDir, led); err != nil {
			return report, err
		}
	}

	if err := atomicSymlink(appRoot, filepath.Join(stateDir, "app")); err != nil {
		return report, err
	}
	if err := atomicSymlink(vaultRoot, filepath.Join(stateDir, "vault")); err != nil {
		return report, err
	}
	wiLink := filepath.Join(stateDir, "work-intake")
	if next.WorkIntake != "" {
		if err := atomicSymlink(wiRoot, wiLink); err != nil {
			return report, err
		}
	} else {
		// Reconcile absent optional role so stale work-intake symlinks do not survive rollback.
		if err := os.Remove(wiLink); err != nil && !errors.Is(err, os.ErrNotExist) {
			return report, fmt.Errorf("remove stale work-intake link: %w", err)
		}
	}

	led.Current = genID
	if allocatedNew && genID >= led.NextID {
		led.NextID = genID + 1
	}
	if existingGenID <= 0 && (len(changed) > 0 || len(led.Generations) == 0) {
		rec := generationRecord{
			ID:          genID,
			ActivatedAt: deps.now().UTC().Format(time.RFC3339),
			Paths:       next,
		}
		if manifest != nil {
			rec.Version = manifest.PackageVersion
			rec.Revision = manifest.Source.Revision
		}
		led.Generations = append(led.Generations, rec)
	}
	pruneOldGenerations(stateDir, &led, keep)
	if err := writeLedgerAtomic(stateDir, led); err != nil {
		return report, err
	}
	report.Generation = genID
	if !noRestart && len(units) > 0 {
		remaining := append([]string{}, units...)
		for len(remaining) > 0 {
			unit := remaining[0]
			res, rerr := deps.run("systemctl", "--user", "restart", unit)
			if rerr != nil {
				led.PendingRestarts = remaining
				_ = writeLedgerAtomic(stateDir, led)
				msg := strings.TrimSpace(res.stderr)
				if msg == "" {
					msg = strings.TrimSpace(res.stdout)
				}
				return report, fmt.Errorf("systemctl --user restart %s failed: %w (%s)", unit, rerr, msg)
			}
			report.Restarted = append(report.Restarted, unit)
			remaining = remaining[1:]
		}
	}
	if deps.verifyRelease != nil {
		if err := deps.verifyRelease(manifest); err != nil {
			return report, err
		}
		report.Verified = true
	}
	if !noRestart && len(units) > 0 {
		led.PendingRestarts = nil
		if err := writeLedgerAtomic(stateDir, led); err != nil {
			return report, err
		}
	}

	return report, nil
}

func activatePaths(
	action string,
	rawStateDir string,
	next activePaths,
	existingGenID int,
	keep int,
	dryRun bool,
	noRestart bool,
	forceRestart bool,
	deps envDeps,
) (applyReport, error) {
	if dryRun {
		absDir, err := filepath.Abs(rawStateDir)
		if err != nil {
			return applyReport{}, err
		}
		return activatePathsLocked(action, absDir, next, existingGenID, keep, true, noRestart, forceRestart, deps)
	}
	stateDir, err := ensureSafeStateLayout(rawStateDir)
	if err != nil {
		return applyReport{}, err
	}
	var rep applyReport
	err = withStateLock(stateDir, func() error {
		var innerErr error
		rep, innerErr = activatePathsLocked(action, stateDir, next, existingGenID, keep, false, noRestart, forceRestart, deps)
		return innerErr
	})
	return rep, err
}

func runSeed(rawStateDir string, defaults activePaths, force bool, deps envDeps) (applyReport, error) {
	stateDir, err := ensureSafeStateLayout(rawStateDir)
	if err != nil {
		return applyReport{}, err
	}
	var rep applyReport
	err = withStateLock(stateDir, func() error {
		resolveFn := deps.resolveLink
		if resolveFn == nil {
			resolveFn = resolveSymlinkTarget
		}
		appCur := resolveFn(filepath.Join(stateDir, "app"))
		vaultCur := resolveFn(filepath.Join(stateDir, "vault"))
		wiCur := resolveFn(filepath.Join(stateDir, "work-intake"))

		validApp := appCur != "" && nixStorePathRe.MatchString(appCur)
		validVault := vaultCur != "" && nixStorePathRe.MatchString(vaultCur)
		validWi := wiCur != "" && nixStorePathRe.MatchString(wiCur)

		if !force && validApp && validVault && (defaults.WorkIntake == "" || validWi) {
			led, _ := readLedger(stateDir)
			rep = applyReport{
				Action:     "seed-noop",
				Generation: led.Current,
				Changed:    []string{},
				Restarted:  []string{},
				Active: activePaths{
					App:        appCur,
					Vault:      vaultCur,
					WorkIntake: wiCur,
				},
			}
			return nil
		}

		// When !force, preserve any already-valid roles and seed ONLY the missing/broken role(s).
		target := defaults
		if !force {
			if validApp {
				target.App = appCur
			}
			if validVault {
				target.Vault = vaultCur
			}
			if validWi {
				target.WorkIntake = wiCur
			}
		}
		var innerErr error
		rep, innerErr = activatePathsLocked("seed", stateDir, target, 0, defaultKeepGenerations, false, true, false, deps)
		return innerErr
	})
	return rep, err
}

func runRollback(rawStateDir string, targetGen int, noRestart bool, deps envDeps) (applyReport, error) {
	stateDir, err := ensureSafeStateLayout(rawStateDir)
	if err != nil {
		return applyReport{}, err
	}
	var rep applyReport
	err = withStateLock(stateDir, func() error {
		led, rerr := readLedger(stateDir)
		if rerr != nil {
			return rerr
		}
		if len(led.Generations) == 0 {
			return errors.New("no recorded generations available for rollback")
		}
		var chosen *generationRecord
		if targetGen > 0 {
			for i := range led.Generations {
				if led.Generations[i].ID == targetGen {
					chosen = &led.Generations[i]
					break
				}
			}
			if chosen == nil {
				return fmt.Errorf("generation %d not found in ledger", targetGen)
			}
		} else {
			// Strictly select the greatest generation ID LESS than led.Current (3 -> 2 -> 1, never bouncing back to 3).
			olderIDs := make([]int, 0, len(led.Generations))
			byID := make(map[int]*generationRecord, len(led.Generations))
			for i := range led.Generations {
				g := &led.Generations[i]
				if g.ID < led.Current {
					olderIDs = append(olderIDs, g.ID)
					byID[g.ID] = g
				}
			}
			if len(olderIDs) == 0 {
				return fmt.Errorf("no older generation available to roll back from generation %d", led.Current)
			}
			slices.Sort(olderIDs)
			chosen = byID[olderIDs[len(olderIDs)-1]]
		}
		var innerErr error
		rep, innerErr = activatePathsLocked("rollback", stateDir, chosen.Paths, chosen.ID, defaultKeepGenerations, false, noRestart, false, deps)
		return innerErr
	})
	return rep, err
}

func runStatus(rawStateDir string) (statusReport, error) {
	stateDir, err := filepath.Abs(rawStateDir)
	if err != nil {
		return statusReport{}, err
	}
	led, err := readLedger(stateDir)
	if err != nil {
		return statusReport{}, err
	}
	return statusReport{
		StateDir:          stateDir,
		CurrentGeneration: led.Current,
		GenerationsCount:  len(led.Generations),
		PendingRestarts:   led.PendingRestarts,
		Active: activePaths{
			App:        resolveSymlinkTarget(filepath.Join(stateDir, "app")),
			Vault:      resolveSymlinkTarget(filepath.Join(stateDir, "vault")),
			WorkIntake: resolveSymlinkTarget(filepath.Join(stateDir, "work-intake")),
		},
	}, nil
}

func runCLI(args []string, stdout, stderr io.Writer, deps envDeps) int {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" {
		fmt.Fprintf(stderr, "Usage: fulcrum-activate <apply|rollback|status|seed> [flags]\n")
		return 0
	}
	sub := args[0]
	rest := args[1:]
	defaultDir, err := defaultStateDir()
	if err != nil {
		fmt.Fprintf(stderr, "fulcrum-activate: %v\n", err)
		return 1
	}

	encode := func(v any) int {
		enc := json.NewEncoder(stdout)
		enc.SetIndent("", "  ")
		if err := enc.Encode(v); err != nil {
			fmt.Fprintf(stderr, "fulcrum-activate: encode output: %v\n", err)
			return 1
		}
		return 0
	}

	switch sub {
	case "apply":
		fs := flag.NewFlagSet("fulcrum-activate apply", flag.ContinueOnError)
		fs.SetOutput(stderr)
		var stateDir, appPath, vaultPath, wiPath, caFile string
		var keep, verifyPort int
		var dryRun, noRestart, forceRestart bool
		fs.StringVar(&stateDir, "state-dir", defaultDir, "Active release state directory")
		fs.StringVar(&appPath, "app", "", "Realized /nix/store/...-fulcrum-app path (required)")
		fs.StringVar(&vaultPath, "vault", "", "Realized /nix/store/...-fulcrum-vault-v2 path (required)")
		fs.StringVar(&wiPath, "work-intake", "", "Realized /nix/store/...-fulcrum-work-intake path (optional)")
		fs.IntVar(&keep, "keep", defaultKeepGenerations, "Number of GC-rooted generations to retain")
		fs.BoolVar(&dryRun, "dry-run", false, "Validate and report changed services without mutating symlinks or restarting")
		fs.BoolVar(&noRestart, "no-restart", false, "Update symlinks/GC roots without restarting systemd --user units")
		fs.BoolVar(&forceRestart, "force-restart", false, "Restart all three Fulcrum user units even if unchanged")
		fs.IntVar(&verifyPort, "verify-port", 0, "Verify the live release on this loopback HTTPS port")
		fs.StringVar(&caFile, "verify-ca-file", "", "Trust this PEM certificate for live release verification")
		if err := fs.Parse(rest); err != nil {
			if errors.Is(err, flag.ErrHelp) {
				return 0
			}
			return 2
		}
		if appPath == "" || vaultPath == "" {
			fmt.Fprintf(stderr, "fulcrum-activate apply: --app and --vault are required\n")
			return 2
		}
		if verifyPort != 0 || caFile != "" {
			if verifyPort < 1 || verifyPort > 65535 || caFile == "" || noRestart {
				fmt.Fprintln(stderr, "fulcrum-activate apply: verification requires both --verify-port (1–65535) and --verify-ca-file, and cannot be used with --no-restart")
				return 2
			}
			deps.verifyRelease = func(manifest *releaseManifest) error {
				return waitForLiveRelease(verifyPort, caFile, manifest)
			}
		}
		rep, err := activatePaths("apply", stateDir, activePaths{App: appPath, Vault: vaultPath, WorkIntake: wiPath}, 0, keep, dryRun, noRestart, forceRestart, deps)
		if err != nil {
			fmt.Fprintf(stderr, "fulcrum-activate apply: %v\n", err)
			return 1
		}
		return encode(rep)

	case "seed":
		fs := flag.NewFlagSet("fulcrum-activate seed", flag.ContinueOnError)
		fs.SetOutput(stderr)
		var stateDir, appPath, vaultPath, wiPath string
		var force bool
		fs.StringVar(&stateDir, "state-dir", defaultDir, "Active release state directory")
		fs.StringVar(&appPath, "app", "", "Default /nix/store/...-fulcrum-app path (required)")
		fs.StringVar(&vaultPath, "vault", "", "Default /nix/store/...-fulcrum-vault-v2 path (required)")
		fs.StringVar(&wiPath, "work-intake", "", "Default /nix/store/...-fulcrum-work-intake path (optional)")
		fs.BoolVar(&force, "force", false, "Overwrite existing valid active-release pointers")
		if err := fs.Parse(rest); err != nil {
			if errors.Is(err, flag.ErrHelp) {
				return 0
			}
			return 2
		}
		if appPath == "" || vaultPath == "" {
			fmt.Fprintf(stderr, "fulcrum-activate seed: --app and --vault are required\n")
			return 2
		}
		rep, err := runSeed(stateDir, activePaths{App: appPath, Vault: vaultPath, WorkIntake: wiPath}, force, deps)
		if err != nil {
			fmt.Fprintf(stderr, "fulcrum-activate seed: %v\n", err)
			return 1
		}
		return encode(rep)

	case "rollback":
		fs := flag.NewFlagSet("fulcrum-activate rollback", flag.ContinueOnError)
		fs.SetOutput(stderr)
		var stateDir string
		var gen int
		var noRestart bool
		fs.StringVar(&stateDir, "state-dir", defaultDir, "Active release state directory")
		fs.IntVar(&gen, "generation", 0, "Specific generation ID to roll back to (default: previous older generation)")
		fs.BoolVar(&noRestart, "no-restart", false, "Update symlinks without restarting units")
		if err := fs.Parse(rest); err != nil {
			if errors.Is(err, flag.ErrHelp) {
				return 0
			}
			return 2
		}
		rep, err := runRollback(stateDir, gen, noRestart, deps)
		if err != nil {
			fmt.Fprintf(stderr, "fulcrum-activate rollback: %v\n", err)
			return 1
		}
		return encode(rep)

	case "status":
		fs := flag.NewFlagSet("fulcrum-activate status", flag.ContinueOnError)
		fs.SetOutput(stderr)
		var stateDir string
		fs.StringVar(&stateDir, "state-dir", defaultDir, "Active release state directory")
		if err := fs.Parse(rest); err != nil {
			if errors.Is(err, flag.ErrHelp) {
				return 0
			}
			return 2
		}
		rep, err := runStatus(stateDir)
		if err != nil {
			fmt.Fprintf(stderr, "fulcrum-activate status: %v\n", err)
			return 1
		}
		return encode(rep)

	default:
		fmt.Fprintf(stderr, "fulcrum-activate: unknown subcommand %q (expected apply|rollback|status|seed)\n", sub)
		return 2
	}
}

func main() {
	deps := envDeps{
		run:               defaultRunner,
		now:               time.Now,
		validateStorePath: defaultValidateStorePath,
	}
	os.Exit(runCLI(os.Args[1:], os.Stdout, os.Stderr, deps))
}

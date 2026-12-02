package main

import (
	"bytes"
	"context"
	"encoding/json"
	"encoding/pem"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

const (
	app1 = "/nix/store/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-fulcrum-app-0.253.2"
	app2 = "/nix/store/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb-fulcrum-app-0.254.0"
	app3 = "/nix/store/gggggggggggggggggggggggggggggggg-fulcrum-app-0.254.1"
	vlt1 = "/nix/store/cccccccccccccccccccccccccccccccc-fulcrum-vault-v2-0.2.0"
	vlt2 = "/nix/store/dddddddddddddddddddddddddddddddd-fulcrum-vault-v2-0.2.1"
	wi1  = "/nix/store/11111111111111111111111111111111-fulcrum-work-intake-0.3.0"
	wi2  = "/nix/store/22222222222222222222222222222222-fulcrum-work-intake-0.3.1"
)

func testDeps(t *testing.T, realDirs map[string]string, restarted *[]string, failRestartOnce *bool) envDeps {
	t.Helper()
	revDirs := make(map[string]string, len(realDirs))
	for storePath, realDir := range realDirs {
		revDirs[filepath.Clean(realDir)] = storePath
	}
	return envDeps{
		now: func() time.Time { return time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC) },
		resolveLink: func(linkPath string) string {
			target := resolveSymlinkTarget(linkPath)
			if mapped, ok := revDirs[target]; ok {
				return mapped
			}
			return target
		},
		validateStorePath: func(role, path string) (*releaseManifest, error) {
			if _, err := validateNixStorePathSyntax(role, path); err != nil {
				return nil, err
			}
			if role == "app" {
				var m releaseManifest
				m.PackageVersion = "0.254.0"
				m.Source.Kind = "artifact"
				m.Source.Revision = strings.Repeat("a", 40)
				return &m, nil
			}
			return nil, nil
		},
		run: func(name string, args ...string) (cmdResult, error) {
			if name == "nix-store" && len(args) >= 5 && args[0] == "--add-root" {
				rootLink := args[1]
				storePath := args[4]
				target := storePath
				if mapped, ok := realDirs[storePath]; ok {
					target = mapped
				}
				_ = os.Remove(rootLink)
				if err := os.Symlink(target, rootLink); err != nil {
					return cmdResult{}, err
				}
				return cmdResult{stdout: storePath + "\n"}, nil
			}
			if name == "systemctl" && len(args) == 3 && args[0] == "--user" && args[1] == "restart" {
				if failRestartOnce != nil && *failRestartOnce {
					*failRestartOnce = false
					return cmdResult{stderr: "transient unit failure"}, errors.New("exit 1")
				}
				*restarted = append(*restarted, args[2])
				return cmdResult{}, nil
			}
			t.Fatalf("unexpected command: %s %v", name, args)
			return cmdResult{}, nil
		},
	}
}

func TestSelectiveRestartsIncludingVaultToFulcrum(t *testing.T) {
	ch, units := computeServicesToRestart(
		activePaths{App: app1, Vault: vlt1, WorkIntake: wi1},
		activePaths{App: app2, Vault: vlt1, WorkIntake: wi1},
		nil,
		false,
	)
	if !slices.Equal(ch, []string{"app"}) || !slices.Equal(units, []string{"fulcrum.service"}) {
		t.Fatalf("app-only change should restart ONLY fulcrum.service, got changed=%v units=%v", ch, units)
	}

	ch, units = computeServicesToRestart(
		activePaths{App: app1, Vault: vlt1, WorkIntake: wi1},
		activePaths{App: app1, Vault: vlt1, WorkIntake: wi2},
		nil,
		false,
	)
	if !slices.Equal(ch, []string{"work-intake"}) || !slices.Equal(units, []string{"ai-task-scheduler.service", "fulcrum.service"}) {
		t.Fatalf("work-intake change must restart scheduler + fulcrum only, got changed=%v units=%v", ch, units)
	}

	ch, units = computeServicesToRestart(
		activePaths{App: app1, Vault: vlt1, WorkIntake: wi1},
		activePaths{App: app1, Vault: vlt2, WorkIntake: wi1},
		nil,
		false,
	)
	if !slices.Equal(ch, []string{"vault"}) || !slices.Equal(units, []string{"shared-vault-v2.service", "ai-task-scheduler.service", "fulcrum.service"}) {
		t.Fatalf("vault change must restart vault + scheduler + fulcrum (vault-extract PATH), got changed=%v units=%v", ch, units)
	}

	// Removal of optional work-intake role must count as changed.
	ch, units = computeServicesToRestart(
		activePaths{App: app1, Vault: vlt1, WorkIntake: wi1},
		activePaths{App: app1, Vault: vlt1, WorkIntake: ""},
		nil,
		false,
	)
	if !slices.Equal(ch, []string{"work-intake"}) || !slices.Equal(units, []string{"ai-task-scheduler.service", "fulcrum.service"}) {
		t.Fatalf("removing work-intake must mark changed and restart scheduler + fulcrum, got changed=%v units=%v", ch, units)
	}
}

func TestVerifiedApplyRetriesWithoutAddingGeneration(t *testing.T) {
	stateDir := t.TempDir()
	paths := map[string]string{app1: t.TempDir(), app2: t.TempDir(), vlt1: t.TempDir()}
	var restarted []string
	deps := testDeps(t, paths, &restarted, nil)
	apply := func(app string) (applyReport, error) {
		return activatePaths("apply", stateDir, activePaths{App: app, Vault: vlt1}, 0, defaultKeepGenerations, false, false, false, deps)
	}
	if _, err := apply(app1); err != nil {
		t.Fatal(err)
	}
	verificationError := errors.New("still serving the previous revision")
	deps.verifyRelease = func(*releaseManifest) error { return verificationError }
	if report, err := apply(app2); !errors.Is(err, verificationError) || report.Verified {
		t.Fatalf("expected failed verification, got %+v, %v", report, err)
	}
	status, err := runStatus(stateDir)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(status.PendingRestarts, []string{"fulcrum.service"}) {
		t.Fatalf("expected restart to remain pending, got %v", status.PendingRestarts)
	}
	deps.verifyRelease = func(*releaseManifest) error { return nil }
	if report, err := apply(app2); err != nil || !report.Verified || report.Generation != 2 || !slices.Equal(report.Restarted, status.PendingRestarts) {
		t.Fatalf("expected verified retry of generation 2, got %+v, %v", report, err)
	}
	if report, err := apply(app2); err != nil || !report.Verified || report.Generation != 2 || len(report.Restarted) != 0 {
		t.Fatalf("expected verification without restart on unchanged release, got %+v, %v", report, err)
	}
}

func TestCheckLiveReleaseRequiresVersionAndRevision(t *testing.T) {
	const version = "0.265.0"
	revision := strings.Repeat("a", 40)
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]string{"version": version, "revision": revision})
	}))
	defer server.Close()
	caFile := filepath.Join(t.TempDir(), "localhost.pem")
	if err := os.WriteFile(caFile, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw}), 0o600); err != nil {
		t.Fatal(err)
	}
	var manifest releaseManifest
	manifest.PackageVersion = version
	manifest.Source.Revision = revision
	if err := checkLiveRelease(context.Background(), server.URL+"/api/version", caFile, &manifest); err != nil {
		t.Fatal(err)
	}
	manifest.Source.Revision = strings.Repeat("b", 40)
	if err := checkLiveRelease(context.Background(), server.URL+"/api/version", caFile, &manifest); err == nil {
		t.Fatal("accepted the correct version with a stale revision")
	}
	manifest.Source.Revision = revision
	manifest.PackageVersion = "0.265.1"
	if err := checkLiveRelease(context.Background(), server.URL+"/api/version", caFile, &manifest); err == nil {
		t.Fatal("accepted the correct revision with the wrong version")
	}
}

func TestMonotonicRollbackPendingRestartRetryAndOptionalRoleCleanup(t *testing.T) {
	stateDir := filepath.Join(t.TempDir(), "active-release")
	fakeStore := t.TempDir()
	realDirs := map[string]string{}
	for _, p := range []string{app1, app2, app3, vlt1, wi1} {
		dir := filepath.Join(fakeStore, filepath.Base(p))
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		realDirs[p] = dir
	}

	var restarted []string
	failOnce := false
	deps := testDeps(t, realDirs, &restarted, &failOnce)
	var out, errBuf bytes.Buffer

	// Gen 1 (without work-intake)
	if code := runCLI([]string{"apply", "--state-dir", stateDir, "--app", app1, "--vault", vlt1}, &out, &errBuf, deps); code != 0 {
		t.Fatalf("gen 1 failed: %s", errBuf.String())
	}
	// Gen 2 (with work-intake)
	out.Reset()
	if code := runCLI([]string{"apply", "--state-dir", stateDir, "--app", app2, "--vault", vlt1, "--work-intake", wi1}, &out, &errBuf, deps); code != 0 {
		t.Fatalf("gen 2 failed: %s", errBuf.String())
	}
	// Gen 3 with failed restart -> PendingRestarts persisted, retry MUST restart!
	failOnce = true
	restarted = nil
	out.Reset()
	errBuf.Reset()
	if code := runCLI([]string{"apply", "--state-dir", stateDir, "--app", app3, "--vault", vlt1, "--work-intake", wi1}, &out, &errBuf, deps); code == 0 {
		t.Fatalf("expected failure when restart fails")
	}
	// Retry exact same paths -> PendingRestarts ensures units are still restarted.
	restarted = nil
	out.Reset()
	errBuf.Reset()
	if code := runCLI([]string{"apply", "--state-dir", stateDir, "--app", app3, "--vault", vlt1, "--work-intake", wi1}, &out, &errBuf, deps); code != 0 {
		t.Fatalf("retry apply failed: %s", errBuf.String())
	}
	if len(restarted) == 0 {
		t.Fatalf("retry after failed restart must replay pending restarts")
	}

	// Two consecutive default rollbacks MUST go 3 -> 2 -> 1 (not 3 -> 2 -> 3!).
	out.Reset()
	if code := runCLI([]string{"rollback", "--state-dir", stateDir}, &out, &errBuf, deps); code != 0 {
		t.Fatalf("first rollback failed: %s", errBuf.String())
	}
	var rb1 applyReport
	_ = json.Unmarshal(out.Bytes(), &rb1)
	if rb1.Generation != 2 {
		t.Fatalf("expected rollback 3 -> 2, got %d", rb1.Generation)
	}

	out.Reset()
	if code := runCLI([]string{"rollback", "--state-dir", stateDir}, &out, &errBuf, deps); code != 0 {
		t.Fatalf("second rollback failed: %s", errBuf.String())
	}
	var rb2 applyReport
	_ = json.Unmarshal(out.Bytes(), &rb2)
	if rb2.Generation != 1 {
		t.Fatalf("expected rollback 2 -> 1, got %d", rb2.Generation)
	}
	// Gen 1 had no work-intake: stale work-intake link must be removed!
	if _, err := os.Lstat(filepath.Join(stateDir, "work-intake")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected work-intake symlink removed when rolling back to gen 1, got err=%v", err)
	}
}

func TestRejectsNonCanonicalStorePathsAndSymlinkStateDir(t *testing.T) {
	var restarted []string
	deps := testDeps(t, nil, &restarted, nil)
	var out, errBuf bytes.Buffer
	for _, bad := range []string{"/tmp/evil", app1 + "/", " " + app1, "/nix/store/../../../tmp/evil"} {
		errBuf.Reset()
		if code := runCLI([]string{"apply", "--state-dir", t.TempDir(), "--app", bad, "--vault", vlt1}, &out, &errBuf, deps); code == 0 {
			t.Fatalf("expected rejection for bad path %q", bad)
		}
	}

	// Symlink stateDir must be rejected.
	parent := t.TempDir()
	realTarget := filepath.Join(parent, "real")
	_ = os.MkdirAll(realTarget, 0o700)
	symState := filepath.Join(parent, "sym-state")
	_ = os.Symlink(realTarget, symState)
	errBuf.Reset()
	if code := runCLI([]string{"apply", "--state-dir", symState, "--app", app1, "--vault", vlt1}, &out, &errBuf, deps); code == 0 {
		t.Fatalf("expected rejection for symlink stateDir")
	}
	if !strings.Contains(errBuf.String(), "unsafe non-directory or symlink") {
		t.Fatalf("unexpected error: %s", errBuf.String())
	}
}

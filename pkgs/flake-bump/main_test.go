package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func mustGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
	cmd.Env = append(os.Environ(), "GIT_OPTIONAL_LOCKS=0", "GIT_CONFIG_GLOBAL=/dev/null")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %s in %s failed: %v\n%s", strings.Join(args, " "), dir, err, out)
	}
	return strings.TrimSpace(string(out))
}

func writeFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatalf("write %s: %v", path, err)
	}
}

func setupRemoteAndClone(t *testing.T) (bareDir, cloneDir string) {
	t.Helper()
	tmp := t.TempDir()
	bareDir = filepath.Join(tmp, "origin.git")
	seedDir := filepath.Join(tmp, "seed")
	cloneDir = filepath.Join(tmp, "clone")

	mustGit(t, tmp, "init", "--bare", "--initial-branch=main", bareDir)
	mustGit(t, tmp, "clone", bareDir, seedDir)
	mustGit(t, seedDir, "config", "user.name", "Test")
	mustGit(t, seedDir, "config", "user.email", "test@example.com")
	writeFile(t, filepath.Join(seedDir, "flake.nix"), "{ outputs = { ... }: {}; }\n")
	writeFile(t, filepath.Join(seedDir, "flake.lock"), `{"nodes":{"root":{},"tyler":{"locked":{"rev":"1111111111111111"}}},"version":7}`+"\n")
	mustGit(t, seedDir, "add", "flake.nix", "flake.lock")
	mustGit(t, seedDir, "commit", "-m", "init")
	mustGit(t, seedDir, "push", "origin", "main")

	mustGit(t, tmp, "clone", bareDir, cloneDir)
	mustGit(t, cloneDir, "config", "user.name", "Test")
	mustGit(t, cloneDir, "config", "user.email", "test@example.com")
	return bareDir, cloneDir
}

func TestValidateInputName(t *testing.T) {
	for _, valid := range []string{"tyler", "fulcrum-src", "nixpkgs_unstable", "a.b"} {
		if err := validateInputName(valid); err != nil {
			t.Fatalf("expected valid input %q, got error: %v", valid, err)
		}
	}
	for _, bad := range []string{"", "-all", "--override-input", "../evil", "foo/bar", "a..b", "with space"} {
		if err := validateInputName(bad); err == nil {
			t.Fatalf("expected error for invalid input %q", bad)
		}
	}
}

func TestRunBumpFastForwardsAheadRemoteAndSummarizesLockDelta(t *testing.T) {
	bareDir, cloneDir := setupRemoteAndClone(t)

	// Push an upstream commit from another clone so cloneDir is behind origin/main.
	otherDir := filepath.Join(t.TempDir(), "other")
	mustGit(t, filepath.Dir(otherDir), "clone", bareDir, otherDir)
	mustGit(t, otherDir, "config", "user.name", "Other")
	mustGit(t, otherDir, "config", "user.email", "other@example.com")
	writeFile(t, filepath.Join(otherDir, "README.md"), "upstream change\n")
	mustGit(t, otherDir, "add", "README.md")
	mustGit(t, otherDir, "commit", "-m", "upstream")
	mustGit(t, otherDir, "push", "origin", "main")
	upstreamHead := mustGit(t, otherDir, "rev-parse", "HEAD")

	var out bytes.Buffer
	var sawInputs []string
	err := runBump(bumpOptions{
		repo:   cloneDir,
		remote: "origin",
		branch: "main",
		inputs: []string{"tyler"},
	}, func(repo string, inputs []string) error {
		sawInputs = append([]string(nil), inputs...)
		if got := mustGit(t, repo, "rev-parse", "HEAD"); got != upstreamHead {
			t.Fatalf("expected fast-forwarded HEAD %s before updateFn, got %s", upstreamHead, got)
		}
		writeFile(t, filepath.Join(repo, "flake.lock"), `{"nodes":{"root":{},"tyler":{"locked":{"rev":"2222222222222222"}}},"version":7}`+"\n")
		return nil
	}, &out)
	if err != nil {
		t.Fatalf("runBump failed: %v", err)
	}
	if len(sawInputs) != 1 || sawInputs[0] != "tyler" {
		t.Fatalf("unexpected inputs passed to updateFn: %v", sawInputs)
	}
	if !strings.Contains(out.String(), "tyler: 111111111111 -> 222222222222") {
		t.Fatalf("expected lock delta summary in output, got:\n%s", out.String())
	}
}

func TestRunBumpRefusesDirtyTreeAndNonMainBranchAndDivergedMain(t *testing.T) {
	bareDir, cloneDir := setupRemoteAndClone(t)

	// 1. Non-main branch fails before running updateFn.
	mustGit(t, cloneDir, "checkout", "-b", "topic")
	err := runBump(bumpOptions{
		repo:   cloneDir,
		remote: "origin",
		branch: "main",
		inputs: []string{"tyler"},
	}, func(string, []string) error {
		t.Fatal("updateFn must not run on wrong branch")
		return nil
	}, &bytes.Buffer{})
	if err == nil || !strings.Contains(err.Error(), `"topic"`) {
		t.Fatalf("expected wrong branch error, got: %v", err)
	}
	mustGit(t, cloneDir, "checkout", "main")

	// 2. Dirty working tree fails before running updateFn.
	writeFile(t, filepath.Join(cloneDir, "flake.nix"), "{ outputs = { ... }: { dirty = true; }; }\n")
	err = runBump(bumpOptions{
		repo:   cloneDir,
		remote: "origin",
		branch: "main",
		inputs: []string{"tyler"},
	}, func(string, []string) error {
		t.Fatal("updateFn must not run on dirty tree")
		return nil
	}, &bytes.Buffer{})
	if err == nil || !strings.Contains(err.Error(), "dirty checkout") {
		t.Fatalf("expected dirty checkout error, got: %v", err)
	}
	mustGit(t, cloneDir, "checkout", "--", "flake.nix")

	// 3. Diverged local main fails --ff-only before running updateFn.
	otherDir := filepath.Join(t.TempDir(), "other2")
	mustGit(t, filepath.Dir(otherDir), "clone", bareDir, otherDir)
	mustGit(t, otherDir, "config", "user.name", "Other")
	mustGit(t, otherDir, "config", "user.email", "other@example.com")
	writeFile(t, filepath.Join(otherDir, "remote.txt"), "remote\n")
	mustGit(t, otherDir, "add", "remote.txt")
	mustGit(t, otherDir, "commit", "-m", "remote commit")
	mustGit(t, otherDir, "push", "origin", "main")

	writeFile(t, filepath.Join(cloneDir, "local.txt"), "local\n")
	mustGit(t, cloneDir, "add", "local.txt")
	mustGit(t, cloneDir, "commit", "-m", "local diverged commit")

	err = runBump(bumpOptions{
		repo:   cloneDir,
		remote: "origin",
		branch: "main",
		inputs: []string{"tyler"},
	}, func(string, []string) error {
		t.Fatal("updateFn must not run on diverged main")
		return nil
	}, &bytes.Buffer{})
	if err == nil || !strings.Contains(err.Error(), "cannot fast-forward") {
		t.Fatalf("expected cannot fast-forward error, got: %v", err)
	}
}

func expectedSRI(t *testing.T, payload string) (hexSum, sri string) {
	t.Helper()
	sum := sha256.Sum256([]byte(payload))
	return hex.EncodeToString(sum[:]), "sha256-" + base64.StdEncoding.EncodeToString(sum[:])
}

func TestBumpOmpFromMockRelease(t *testing.T) {
	_, cloneDir := setupRemoteAndClone(t)
	ompPath := filepath.Join(cloneDir, "pkgs", "omp.nix")
	if err := os.MkdirAll(filepath.Dir(ompPath), 0o755); err != nil {
		t.Fatal(err)
	}
	initialOmp := `{ lib }:
let
  version = "19.4.1";
  sources = {
    aarch64-linux = {
      target = "linux-arm64";
      hash = "sha256-old1";
    };
    x86_64-linux = {
      target = "linux-x64";
      hash = "sha256-old2";
    };
    aarch64-darwin = {
      target = "darwin-arm64";
      hash = "sha256-old3";
    };
    x86_64-darwin = {
      target = "darwin-x64";
      hash = "sha256-old4";
    };
  };
in sources
`
	writeFile(t, ompPath, initialOmp)
	mustGit(t, cloneDir, "add", "pkgs/omp.nix")
	mustGit(t, cloneDir, "commit", "-m", "add omp.nix")

	hArmLin, sriArmLin := expectedSRI(t, "linux-arm64")
	hX64Lin, sriX64Lin := expectedSRI(t, "linux-x64")
	hArmDar, sriArmDar := expectedSRI(t, "darwin-arm64")
	hX64Dar, sriX64Dar := expectedSRI(t, "darwin-x64")

	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/repos/can1357/oh-my-pi/releases/latest":
			_ = json.NewEncoder(w).Encode(githubRelease{
				TagName: "v19.4.10",
				Assets: []githubReleaseAsset{{
					Name:               "SHA256SUMS.txt",
					BrowserDownloadURL: srv.URL + "/SHA256SUMS.txt",
				}},
			})
		case "/SHA256SUMS.txt":
			_, _ = w.Write([]byte(
				hArmLin + "  omp-linux-arm64\n" +
					hX64Lin + "  omp-linux-x64\n" +
					hArmDar + "  omp-darwin-arm64\n" +
					hX64Dar + "  omp-darwin-x64\n",
			))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	var out bytes.Buffer
	deps := bumpDeps{
		httpClient:   srv.Client(),
		githubAPIURL: srv.URL,
	}
	if err := runWithDeps([]string{"omp", "-repo", cloneDir}, deps, &out, &bytes.Buffer{}); err != nil {
		t.Fatalf("omp bump failed: %v", err)
	}
	if !strings.Contains(out.String(), "omp: 19.4.1 -> 19.4.10") {
		t.Fatalf("unexpected stdout: %s", out.String())
	}
	updated, err := os.ReadFile(ompPath)
	if err != nil {
		t.Fatal(err)
	}
	text := string(updated)
	for _, want := range []string{`version = "19.4.10";`, sriArmLin, sriX64Lin, sriArmDar, sriX64Dar} {
		if !strings.Contains(text, want) {
			t.Fatalf("updated omp.nix missing %q:\n%s", want, text)
		}
	}
}

func TestBumpTernUpdatesVersionBuildIDAndHashes(t *testing.T) {
	_, cloneDir := setupRemoteAndClone(t)
	ternPath := filepath.Join(cloneDir, "pkgs", "tern.nix")
	if err := os.MkdirAll(filepath.Dir(ternPath), 0o755); err != nil {
		t.Fatal(err)
	}
	initialTern := `{ lib }:
let
  version = "1.0.2";
  buildId = "20261220-000000-aaaaaaa";
  sources = {
    x86_64-linux = {
      target = "linux-x86_64";
      hash = "sha256-oldx64";
    };
    aarch64-linux = {
      target = "linux-arm64";
      ext = "tar.gz";
      hash = "sha256-oldarm";
    };
    aarch64-darwin = {
      target = "macos-arm64";
      ext = "zip";
      hash = "sha256-oldmac";
    };
  };
in
{ inherit version buildId sources; }
`
	writeFile(t, ternPath, initialTern)
	mustGit(t, cloneDir, "add", "pkgs/tern.nix")
	mustGit(t, cloneDir, "commit", "-m", "add tern.nix")

	hX64, sriX64 := expectedSRI(t, "tern-linux-x86_64")
	hArm, sriArm := expectedSRI(t, "tern-linux-arm64")
	hMac, sriMac := expectedSRI(t, "tern-macos-arm64")

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/products/tern/latest/linux-x86_64":
			_, _ = fmt.Fprintf(w, `{
  "build": {
    "id": "20261224-120000-bbbbbbb",
    "version": "1.0.4",
    "files": [
      { "name": "Tern-1.0.4-linux-x86_64.tar.gz", "sha256": %q },
      { "name": "Tern-1.0.4-linux-arm64.tar.gz", "sha256": %q },
      { "name": "Tern-1.0.4-macos-arm64.zip", "sha256": %q }
    ]
  }
}`, hX64, hArm, hMac)
		case "/api/products/tern/versions/1.0.5/linux-x86_64":
			_, _ = fmt.Fprintf(w, `{
  "build": {
    "id": "20261225-010203-ccccccc",
    "version": "1.0.5",
    "files": [
      { "name": "Tern-1.0.5-linux-x86_64.tar.gz", "sha256": %q },
      { "name": "Tern-1.0.5-linux-arm64.tar.gz", "sha256": %q },
      { "name": "Tern-1.0.5-macos-arm64.zip", "sha256": %q }
    ]
  }
}`, hX64, hArm, hMac)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	var out bytes.Buffer
	deps := bumpDeps{
		httpClient:   srv.Client(),
		ternBuildURL: srv.URL,
	}
	if err := runWithDeps([]string{"tern", "-repo", cloneDir}, deps, &out, &bytes.Buffer{}); err != nil {
		t.Fatalf("tern bump (latest) failed: %v", err)
	}
	if !strings.Contains(out.String(), "tern: 1.0.2 -> 1.0.4 (20261224-120000-bbbbbbb)") {
		t.Fatalf("unexpected stdout: %s", out.String())
	}
	updated, err := os.ReadFile(ternPath)
	if err != nil {
		t.Fatal(err)
	}
	text := string(updated)
	for _, want := range []string{`version = "1.0.4";`, `buildId = "20261224-120000-bbbbbbb";`, sriX64, sriArm, sriMac} {
		if !strings.Contains(text, want) {
			t.Fatalf("updated tern.nix missing %q:\n%s", want, text)
		}
	}

	// Explicit version bump with -no-sync
	out.Reset()
	if err := runWithDeps([]string{"tern", "-repo", cloneDir, "-no-sync", "1.0.5"}, deps, &out, &bytes.Buffer{}); err != nil {
		t.Fatalf("tern bump (explicit version) failed: %v", err)
	}
	if !strings.Contains(out.String(), "tern: 1.0.4 -> 1.0.5 (20261225-010203-ccccccc)") {
		t.Fatalf("unexpected stdout for explicit version: %s", out.String())
	}
	updated, err = os.ReadFile(ternPath)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(updated), `version = "1.0.5";`) || !strings.Contains(string(updated), `buildId = "20261225-010203-ccccccc";`) {
		t.Fatalf("explicit version bump did not update tern.nix:\n%s", string(updated))
	}
}

func TestBumpPiPreservesSiblingPinsAndUpdatesLockHash(t *testing.T) {
	_, cloneDir := setupRemoteAndClone(t)
	agentDir := filepath.Join(cloneDir, "pkgs", "agent-binaries")
	if err := os.MkdirAll(agentDir, 0o755); err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(agentDir, "package.json"), `{
  "name": "@earendil-works/pi-coding-agent-install",
  "version": "1.7.0",
  "private": true,
  "description": "Lockfile root",
  "dependencies": {
    "@earendil-works/pi-coding-agent": "1.7.0"
  },
  "overrides": {
    "protobufjs": "7.6.6"
  },
  "engines": {
    "node": ">=22.19.0"
  }
}
`)
	writeFile(t, filepath.Join(agentDir, "releases.json"), `{
  "codex": {
    "version": "0.172.0",
    "z_keep_order": true
  },
  "pi": {
    "version": "1.7.0",
    "npmDepsHash": "sha256-oldhash"
  },
  "cursor": {
    "version": "2026.12.01-2cce722"
  }
}
`)
	mustGit(t, cloneDir, "add", "pkgs/agent-binaries/package.json", "pkgs/agent-binaries/releases.json")
	mustGit(t, cloneDir, "commit", "-m", "add agent pins")

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(npmPackageResponse{
			DistTags: map[string]string{"latest": "1.9.0"},
			Versions: map[string]json.RawMessage{"1.9.0": json.RawMessage(`{}`)},
		})
	}))
	defer srv.Close()

	const wantHash = "sha256-rcOzE9ENuBftoPINj3pI5BLAMe9VtAqhSKCep6jnz+M="
	var out bytes.Buffer
	deps := bumpDeps{
		httpClient:     srv.Client(),
		npmRegistryURL: srv.URL,
		npmLockOnly: func(dir string) error {
			writeFile(t, filepath.Join(dir, "package-lock.json"), `{"lockfileVersion":3}`+"\n")
			return nil
		},
		prefetchNPMDeps: func(lockPath string) (string, error) {
			if _, err := os.Stat(lockPath); err != nil {
				t.Fatalf("missing lockfile before prefetch: %v", err)
			}
			return wantHash, nil
		},
	}
	if err := runWithDeps([]string{"pi", "-repo", cloneDir}, deps, &out, &bytes.Buffer{}); err != nil {
		t.Fatalf("pi bump failed: %v", err)
	}
	if !strings.Contains(out.String(), "pi: 1.7.0 -> 1.9.0 ("+wantHash+")") {
		t.Fatalf("unexpected stdout: %s", out.String())
	}
	relBytes, err := os.ReadFile(filepath.Join(agentDir, "releases.json"))
	if err != nil {
		t.Fatal(err)
	}
	relText := string(relBytes)
	if !strings.Contains(relText, `"z_keep_order": true`) || !strings.Contains(relText, wantHash) || !strings.Contains(relText, `"version": "1.9.0"`) {
		t.Fatalf("unexpected releases.json:\n%s", relText)
	}
	pkgBytes, err := os.ReadFile(filepath.Join(agentDir, "package.json"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(pkgBytes), `"@earendil-works/pi-coding-agent": "1.9.0"`) {
		t.Fatalf("unexpected package.json:\n%s", string(pkgBytes))
	}
}

func TestCheckGuardAbortsWhenRemoteMovesAfterSync(t *testing.T) {
	bareDir, cloneDir := setupRemoteAndClone(t)
	otherDir := filepath.Join(t.TempDir(), "other")
	mustGit(t, filepath.Dir(otherDir), "clone", bareDir, otherDir)
	mustGit(t, otherDir, "config", "user.name", "Other")
	mustGit(t, otherDir, "config", "user.email", "other@example.com")

	ranCheck := false
	var out bytes.Buffer
	err := runBumpWithDeps(bumpOptions{
		repo:   cloneDir,
		remote: "origin",
		branch: "main",
		check:  true,
		inputs: []string{"tyler"},
	}, bumpDeps{
		updateFlake: func(repo string, _ []string) error {
			writeFile(t, filepath.Join(otherDir, "up.txt"), "moved\n")
			mustGit(t, otherDir, "add", "up.txt")
			mustGit(t, otherDir, "commit", "-m", "remote moved")
			mustGit(t, otherDir, "push", "origin", "main")
			// Simulate a concurrent background `git fetch` updating origin/main
			// while the working tree remains synced to the earlier commit.
			mustGit(t, repo, "fetch", "origin", "main")
			return nil
		},
		runFlakeCheck: func(string) error {
			ranCheck = true
			return nil
		},
	}, &out, &bytes.Buffer{})
	if err == nil || !strings.Contains(err.Error(), "moved from") {
		t.Fatalf("expected moved remote error, got: %v", err)
	}
	if ranCheck {
		t.Fatal("checkFn must not run when remote moved after sync")
	}
}

func TestBumpFulcrumUpdatesBothInputsWithoutDriftWarning(t *testing.T) {
	_, cloneDir := setupRemoteAndClone(t)
	writeFile(t, filepath.Join(cloneDir, "flake.lock"), `{
  "nodes": {
    "root": {},
    "fulcrum-src": {"locked": {"rev": "1111111111111111"}},
    "fulcrum-workstation-src": {"locked": {"rev": "1111111111111111"}}
  },
  "version": 7
}
`)
	mustGit(t, cloneDir, "add", "flake.lock")
	mustGit(t, cloneDir, "commit", "-m", "pin fulcrum inputs")

	var sawInputs []string
	var stdout, stderr bytes.Buffer
	err := runWithDeps([]string{"fulcrum", "-repo", cloneDir}, bumpDeps{
		updateFlake: func(repo string, inputs []string) error {
			sawInputs = append([]string(nil), inputs...)
			writeFile(t, filepath.Join(repo, "flake.lock"), `{
  "nodes": {
    "root": {},
    "fulcrum-src": {"locked": {"rev": "2222222222222222"}},
    "fulcrum-workstation-src": {"locked": {"rev": "2222222222222222"}}
  },
  "version": 7
}
`)
			return nil
		},
	}, &stdout, &stderr)
	if err != nil {
		t.Fatalf("flake-bump fulcrum failed: %v", err)
	}
	if strings.Join(sawInputs, ",") != "fulcrum-src,fulcrum-workstation-src" {
		t.Fatalf("unexpected updated inputs: %v", sawInputs)
	}
	if !strings.Contains(stdout.String(), "fulcrum-src: 111111111111 -> 222222222222") ||
		!strings.Contains(stdout.String(), "fulcrum-workstation-src: 111111111111 -> 222222222222") {
		t.Fatalf("unexpected stdout:\n%s", stdout.String())
	}
	if stderr.Len() != 0 {
		t.Fatalf("expected no drift warning when both match, got:\n%s", stderr.String())
	}
}

func TestBumpSingleFulcrumInputWarnsOnDrift(t *testing.T) {
	_, cloneDir := setupRemoteAndClone(t)
	writeFile(t, filepath.Join(cloneDir, "flake.lock"), `{
  "nodes": {
    "root": {},
    "fulcrum-src": {"locked": {"rev": "1111111111111111"}},
    "fulcrum-workstation-src": {"locked": {"rev": "1111111111111111"}}
  },
  "version": 7
}
`)
	mustGit(t, cloneDir, "add", "flake.lock")
	mustGit(t, cloneDir, "commit", "-m", "pin fulcrum inputs")

	var stdout, stderr bytes.Buffer
	err := runWithDeps([]string{"-repo", cloneDir, "fulcrum-src"}, bumpDeps{
		updateFlake: func(repo string, _ []string) error {
			writeFile(t, filepath.Join(repo, "flake.lock"), `{
  "nodes": {
    "root": {},
    "fulcrum-src": {"locked": {"rev": "2222222222222222"}},
    "fulcrum-workstation-src": {"locked": {"rev": "1111111111111111"}}
  },
  "version": 7
}
`)
			return nil
		},
	}, &stdout, &stderr)
	if err != nil {
		t.Fatalf("flake-bump fulcrum-src failed: %v", err)
	}
	if !strings.Contains(stderr.String(), "warning: fulcrum-src (222222222222) and fulcrum-workstation-src (111111111111) differ") ||
		!strings.Contains(stderr.String(), "flake-bump fulcrum") {
		t.Fatalf("expected fulcrum drift warning on stderr, got:\n%s", stderr.String())
	}
}

func TestParseFodGotHash(t *testing.T) {
	sample := `error: hash mismatch in fixed-output derivation '/nix/store/xxx-fulcrum-node-modules-fod-1.drv':
         specified: sha256-SG41siarflYWvrbCmvZ7JXEqPTm2ehZvLEN5ssAjDu8=
            got:    sha256-J0hWgGr3BZxJ0XGR/N/C2OLNBoq+nRG6FlsVjjTPrus=
`
	got, ok := parseFodGotHash(sample)
	if !ok || got != "sha256-J0hWgGr3BZxJ0XGR/N/C2OLNBoq+nRG6FlsVjjTPrus=" {
		t.Fatalf("parseFodGotHash = (%q, %v), want hash", got, ok)
	}
	if _, ok := parseFodGotHash("error: builder failed with exit code 1"); ok {
		t.Fatal("expected non-mismatch error to return false")
	}
}

func TestBumpFulcrumRefreshesBothFodHashes(t *testing.T) {
	_, cloneDir := setupRemoteAndClone(t)
	writeFile(t, filepath.Join(cloneDir, "flake.lock"), `{
  "nodes": {
    "root": {},
    "fulcrum-src": {"locked": {"rev": "1111111111111111"}},
    "fulcrum-workstation-src": {"locked": {"rev": "1111111111111111"}}
  },
  "version": 7
}
`)
	if err := os.MkdirAll(filepath.Join(cloneDir, "pkgs"), 0o755); err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(cloneDir, "pkgs", "fulcrum-node-modules-hash.json"), `{
  "aarch64-linux": "sha256-oldA=",
  "x86_64-linux": "sha256-oldX="
}
`)
	mustGit(t, cloneDir, "add", "flake.lock", "pkgs/fulcrum-node-modules-hash.json")
	mustGit(t, cloneDir, "commit", "-m", "pin fulcrum inputs and hashes")

	var stdout, stderr bytes.Buffer
	err := runWithDeps([]string{"fulcrum", "-repo", cloneDir}, bumpDeps{
		hostSystem: "x86_64-linux",
		updateFlake: func(repo string, _ []string) error {
			writeFile(t, filepath.Join(repo, "flake.lock"), `{
  "nodes": {
    "root": {},
    "fulcrum-src": {"locked": {"rev": "2222222222222222"}},
    "fulcrum-workstation-src": {"locked": {"rev": "2222222222222222"}}
  },
  "version": 7
}
`)
			return nil
		},
		probeFodHash: func(_ string, attr string) (string, error) {
			switch attr {
			case "packages.x86_64-linux.fulcrum-node-modules":
				return "sha256-newX=", nil
			case "packages.aarch64-linux.fulcrum-node-modules":
				return "sha256-newA=", nil
			default:
				return "", fmt.Errorf("unexpected attr %s", attr)
			}
		},
	}, &stdout, &stderr)
	if err != nil {
		t.Fatalf("flake-bump fulcrum failed: %v", err)
	}
	raw, err := os.ReadFile(filepath.Join(cloneDir, "pkgs", "fulcrum-node-modules-hash.json"))
	if err != nil {
		t.Fatalf("read hash file: %v", err)
	}
	want := "{\n  \"aarch64-linux\": \"sha256-newA=\",\n  \"x86_64-linux\": \"sha256-newX=\"\n}\n"
	if string(raw) != want {
		t.Fatalf("unexpected hash file:\ngot:\n%s\nwant:\n%s", string(raw), want)
	}
	if stderr.Len() != 0 {
		t.Fatalf("unexpected stderr:\n%s", stderr.String())
	}
}

func TestBumpFulcrumMirrorsPeerHashWhenUnavailable(t *testing.T) {
	_, cloneDir := setupRemoteAndClone(t)
	writeFile(t, filepath.Join(cloneDir, "flake.lock"), `{
  "nodes": {
    "root": {},
    "fulcrum-src": {"locked": {"rev": "1111111111111111"}},
    "fulcrum-workstation-src": {"locked": {"rev": "1111111111111111"}}
  },
  "version": 7
}
`)
	if err := os.MkdirAll(filepath.Join(cloneDir, "pkgs"), 0o755); err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(cloneDir, "pkgs", "fulcrum-node-modules-hash.json"), `{
  "aarch64-linux": "sha256-old=",
  "x86_64-linux": "sha256-old="
}
`)
	mustGit(t, cloneDir, "add", "flake.lock", "pkgs/fulcrum-node-modules-hash.json")
	mustGit(t, cloneDir, "commit", "-m", "pin fulcrum inputs and hashes")

	var stdout, stderr bytes.Buffer
	err := runWithDeps([]string{"fulcrum", "-repo", cloneDir}, bumpDeps{
		hostSystem: "x86_64-linux",
		updateFlake: func(repo string, _ []string) error {
			writeFile(t, filepath.Join(repo, "flake.lock"), `{
  "nodes": {
    "root": {},
    "fulcrum-src": {"locked": {"rev": "2222222222222222"}},
    "fulcrum-workstation-src": {"locked": {"rev": "2222222222222222"}}
  },
  "version": 7
}
`)
			return nil
		},
		probeFodHash: func(_ string, attr string) (string, error) {
			switch attr {
			case "packages.x86_64-linux.fulcrum-node-modules":
				return "sha256-new=", nil
			case "packages.aarch64-linux.fulcrum-node-modules":
				return "", errors.New("no remote builder for aarch64-linux")
			default:
				return "", fmt.Errorf("unexpected attr %s", attr)
			}
		},
	}, &stdout, &stderr)
	if err != nil {
		t.Fatalf("flake-bump fulcrum failed: %v", err)
	}
	raw, err := os.ReadFile(filepath.Join(cloneDir, "pkgs", "fulcrum-node-modules-hash.json"))
	if err != nil {
		t.Fatalf("read hash file: %v", err)
	}
	want := "{\n  \"aarch64-linux\": \"sha256-new=\",\n  \"x86_64-linux\": \"sha256-new=\"\n}\n"
	if string(raw) != want {
		t.Fatalf("unexpected hash file:\ngot:\n%s\nwant:\n%s", string(raw), want)
	}
	if !strings.Contains(stderr.String(), "mirrored fulcrum-node-modules hash to aarch64-linux") {
		t.Fatalf("expected mirror note on stderr, got:\n%s", stderr.String())
	}
}

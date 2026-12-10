package main

import (
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

var testSystem = "/nix/store/" + strings.Repeat("0", 32) + "-darwin-system-darwin-25.11"

type fakeCall struct {
	name string
	args []string
	opts CmdOptions
}

type testHarness struct {
	t              *testing.T
	base           string
	repo           string
	runner         *DarwinRebuilder
	calls          []fakeCall
	gitDirty       bool
	aqua           bool
	buildCode      int
	buildJSON      string
	authCode       int
	authStderr     string
	switchesSystem bool
	brewCode       int
	brewStdout     string
	brewStderr     string
}

func newTestHarness(t *testing.T) *testHarness {
	t.Helper()
	base := t.TempDir()
	repo := filepath.Join(base, "repo")
	if err := os.MkdirAll(repo, 0o755); err != nil {
		t.Fatal(err)
	}
	cfg := Config{
		Repository: repo,
		Hostname:   "mac-work",
		Git:        "git",
		Nix:        "nix",
		Activator:  "/nix/store/" + strings.Repeat("a", 32) + "-darwin-nix-rebuild-activate/bin/darwin-nix-rebuild-activate",
		Osascript:  "osascript",
		Launchctl:  "launchctl",
		Brew:       "brew",
	}
	runner, err := NewDarwinRebuilder(cfg, filepath.Join(base, "config.json"), filepath.Join(base, "state"))
	if err != nil {
		t.Fatal(err)
	}
	runner.CurrentSystem = filepath.Join(base, "current-system")
	if err := os.Symlink("/nix/store/previous-system", runner.CurrentSystem); err != nil {
		t.Fatal(err)
	}
	h := &testHarness{
		t:              t,
		base:           base,
		repo:           repo,
		runner:         runner,
		gitDirty:       true,
		aqua:           true,
		buildCode:      0,
		buildJSON:      `[{"outputs":{"out":"` + testSystem + `"}}]`,
		authCode:       0,
		switchesSystem: true,
		brewCode:       0,
		brewStdout:     `{"casks":[]}`,
	}
	runner.RunCmd = h.fake
	return h
}

func (h *testHarness) fake(name string, args []string, opts CmdOptions) (CmdResult, error) {
	h.calls = append(h.calls, fakeCall{name: name, args: append([]string(nil), args...), opts: opts})
	res := CmdResult{}
	switch name {
	case "git":
		if h.gitDirty {
			res.Stdout = " M tracked\x00"
		}
	case "launchctl":
		if h.aqua {
			res.Stdout = "Aqua\n"
		} else {
			res.Stdout = "Background\n"
		}
	case "nix":
		res.Stdout = h.buildJSON
		res.ReturnCode = h.buildCode
	case "osascript":
		if hasAdminPrivileges(args) {
			res.ReturnCode = h.authCode
			res.Stderr = h.authStderr
			if res.ReturnCode == 0 && h.switchesSystem {
				_ = os.Remove(h.runner.CurrentSystem)
				_ = os.Symlink(testSystem, h.runner.CurrentSystem)
			}
		}
	case "brew":
		res.Stdout = h.brewStdout
		res.Stderr = h.brewStderr
		res.ReturnCode = h.brewCode
	}
	return res, nil
}

func hasAdminPrivileges(args []string) bool {
	for _, a := range args {
		if strings.Contains(a, "administrator privileges") {
			return true
		}
	}
	return false
}

func (h *testHarness) elevatedCalls() []fakeCall {
	var out []fakeCall
	for _, c := range h.calls {
		if c.name == "osascript" && hasAdminPrivileges(c.args) {
			out = append(out, c)
		}
	}
	return out
}

func (h *testHarness) invoke(allowClean bool) int {
	h.t.Helper()
	rc, err := h.runner.Run(-1, allowClean)
	if err != nil {
		h.t.Fatalf("unexpected error from Run: %v", err)
	}
	return rc
}

func TestRealGitStagedUnstagedUntrackedAndIgnored(t *testing.T) {
	h := newTestHarness(t)
	h.runner.RunCmd = h.runner.defaultCommand

	git := func(args ...string) string {
		t.Helper()
		full := append([]string{
			"-C", h.repo,
			"-c", "core.hooksPath=/dev/null",
			"-c", "commit.gpgsign=false",
		}, args...)
		cmd := exec.Command("git", full...)
		cmd.Env = append(os.Environ(), "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null")
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("git %v failed: %v\n%s", args, err, out)
		}
		return string(out)
	}

	git("init", "-q")
	tracked := filepath.Join(h.repo, "tracked")
	if err := os.WriteFile(tracked, []byte("baseline"), 0o644); err != nil {
		t.Fatal(err)
	}
	git("add", "tracked")
	dirty, err := h.runner.Dirty()
	if err != nil || !dirty {
		t.Fatalf("expected dirty after git add, got dirty=%v err=%v", dirty, err)
	}
	git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "baseline")
	if dirty, err := h.runner.Dirty(); err != nil || dirty {
		t.Fatalf("expected clean after commit, got dirty=%v err=%v", dirty, err)
	}
	if err := os.WriteFile(tracked, []byte("changed"), 0o644); err != nil {
		t.Fatal(err)
	}
	if dirty, err := h.runner.Dirty(); err != nil || !dirty {
		t.Fatalf("expected dirty after edit, got dirty=%v err=%v", dirty, err)
	}
	git("checkout", "--", "tracked")
	untracked := filepath.Join(h.repo, "untracked")
	if err := os.WriteFile(untracked, []byte("new"), 0o644); err != nil {
		t.Fatal(err)
	}
	if dirty, err := h.runner.Dirty(); err != nil || !dirty {
		t.Fatalf("expected dirty with untracked file, got dirty=%v err=%v", dirty, err)
	}
	if diff := git("diff", "--cached"); diff != "" {
		t.Fatalf("expected empty cached diff, got %q", diff)
	}
	_ = os.Remove(untracked)
	if err := os.WriteFile(filepath.Join(h.repo, ".git", "info", "exclude"), []byte("ignored\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(h.repo, "ignored"), []byte("scratch"), 0o644); err != nil {
		t.Fatal(err)
	}
	if dirty, err := h.runner.Dirty(); err != nil || dirty {
		t.Fatalf("expected clean with ignored file, got dirty=%v err=%v", dirty, err)
	}
}

func TestSuccessBuildsBeforeGUIAuthAndAppliesOnlyBuiltPath(t *testing.T) {
	h := newTestHarness(t)
	if rc := h.invoke(false); rc != 0 {
		t.Fatalf("expected rc=0, got %d", rc)
	}
	nixIdx, elevIdx := -1, -1
	for i, c := range h.calls {
		if c.name == "nix" && nixIdx == -1 {
			nixIdx = i
		}
		if c.name == "osascript" && hasAdminPrivileges(c.args) && elevIdx == -1 {
			elevIdx = i
		}
	}
	if nixIdx < 0 || elevIdx < 0 || nixIdx >= elevIdx {
		t.Fatalf("expected nix (%d) before elevated osascript (%d)", nixIdx, elevIdx)
	}
	nixArgs := h.calls[nixIdx].args
	if !strings.Contains(strings.Join(nixArgs, " "), "--no-write-lock-file") {
		t.Fatalf("expected --no-write-lock-file in %v", nixArgs)
	}
	wantTarget := h.repo + "#darwinConfigurations.mac-work.system"
	if nixArgs[len(nixArgs)-1] != wantTarget {
		t.Fatalf("got nix target %q, want %q", nixArgs[len(nixArgs)-1], wantTarget)
	}
	elevArgs := h.calls[elevIdx].args
	shellCmd := elevArgs[len(elevArgs)-2]
	if !strings.Contains(shellCmd, h.runner.Config.Activator) || !strings.Contains(shellCmd, testSystem) {
		t.Fatalf("expected activator and system in %q", shellCmd)
	}
	if strings.Contains(shellCmd, "--flake") {
		t.Fatalf("unexpected --flake in %q", shellCmd)
	}
	state := h.runner.ReadState()
	if state["phase"] != "done" || state["system"] != testSystem {
		t.Fatalf("unexpected state: %v", state)
	}
}

func TestBuildFailureOrInvalidOutputNeverAuthenticates(t *testing.T) {
	cases := []struct {
		code int
		out  string
	}{
		{1, `[{"outputs":{"out":"` + testSystem + `"}}]`},
		{0, "malformed"},
		{0, "[]"},
		{0, `[{"outputs":{"out":"/tmp/unsafe"}}]`},
		{0, `[{"outputs":{"out":"/nix/store/` + strings.Repeat("0", 32) + `-nixos-system-x"}}]`},
	}
	for _, tc := range cases {
		h := newTestHarness(t)
		h.buildCode = tc.code
		h.buildJSON = tc.out
		if rc := h.invoke(false); rc != 1 {
			t.Fatalf("case (%d, %q): expected rc=1, got %d", tc.code, tc.out, rc)
		}
		if len(h.elevatedCalls()) != 0 {
			t.Fatalf("case (%d, %q): expected no elevated osascript call", tc.code, tc.out)
		}
		if h.runner.ReadState()["phase"] != "failed" {
			t.Fatalf("case (%d, %q): expected failed phase", tc.code, tc.out)
		}
	}
}

func TestMissingAquaSessionNeverAuthenticates(t *testing.T) {
	h := newTestHarness(t)
	h.aqua = false
	if rc := h.invoke(false); rc != 1 {
		t.Fatalf("expected rc=1, got %d", rc)
	}
	if len(h.elevatedCalls()) != 0 {
		t.Fatalf("expected no elevated osascript call")
	}
	state := h.runner.ReadState()
	if state["phase"] != "failed" || !strings.Contains(state["message"].(string), "Aqua") {
		t.Fatalf("unexpected state: %v", state)
	}
}

func TestUserCancelRecordsCancelledAndReturnsZero(t *testing.T) {
	h := newTestHarness(t)
	h.authCode = 1
	h.authStderr = "35:105: execution error: User canceled. (-128)\n"
	if rc := h.invoke(false); rc != 0 {
		t.Fatalf("expected rc=0, got %d", rc)
	}
	state := h.runner.ReadState()
	if state["phase"] != "cancelled" || state["system"] != testSystem {
		t.Fatalf("unexpected state: %v", state)
	}
}

func TestActivationFailureRecordsFailed(t *testing.T) {
	h := newTestHarness(t)
	h.authCode = 1
	h.authStderr = "activation failed: boom\n"
	if rc := h.invoke(false); rc != 1 {
		t.Fatalf("expected rc=1, got %d", rc)
	}
	if h.runner.ReadState()["phase"] != "failed" {
		t.Fatalf("expected failed phase")
	}
}

func TestZeroExitWithoutSelectingBuiltSystemIsPartialFailure(t *testing.T) {
	h := newTestHarness(t)
	h.switchesSystem = false
	if rc := h.invoke(false); rc != 1 {
		t.Fatalf("expected rc=1, got %d", rc)
	}
	state := h.runner.ReadState()
	if state["phase"] != "failed" || !strings.Contains(state["message"].(string), "partial") {
		t.Fatalf("unexpected state: %v", state)
	}
}

func TestStatusDetectsInterruptedAndActiveLock(t *testing.T) {
	h := newTestHarness(t)
	if err := h.runner.Save("building", "Building...", nil); err != nil {
		t.Fatal(err)
	}
	status := h.runner.Status()
	if status["busy"] != false || status["phase"] != "interrupted" {
		t.Fatalf("expected interrupted non-busy status, got %v", status)
	}

	held, err := os.OpenFile(h.runner.RunLockFile, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	defer held.Close()
	if err := syscall.Flock(int(held.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		t.Fatal(err)
	}
	defer syscall.Flock(int(held.Fd()), syscall.LOCK_UN)

	busyStatus := h.runner.Status()
	if busyStatus["busy"] != true || busyStatus["phase"] != "building" {
		t.Fatalf("expected busy building status, got %v", busyStatus)
	}
	startRes, err := h.runner.Start(false)
	if err != nil {
		t.Fatal(err)
	}
	if startRes["started"] != false || startRes["busy"] != true {
		t.Fatalf("expected started=false busy=true, got %v", startRes)
	}
}

func TestStartRefusesCleanCheckoutUnlessAllowClean(t *testing.T) {
	h := newTestHarness(t)
	h.gitDirty = false
	res, err := h.runner.Start(false)
	if err != nil {
		t.Fatal(err)
	}
	if res["started"] != false || res["busy"] != false {
		t.Fatalf("expected clean refusal, got %v", res)
	}

	var spawned []bool
	h.runner.SpawnRunner = func(readyW *os.File, allowClean bool) (*exec.Cmd, error) {
		spawned = append(spawned, allowClean)
		_, _ = readyW.Write([]byte("ok"))
		return &exec.Cmd{}, nil
	}
	res, err = h.runner.Start(true)
	if err != nil {
		t.Fatal(err)
	}
	if res["started"] != true || res["busy"] != true {
		t.Fatalf("expected started=true busy=true, got %v", res)
	}
	if len(spawned) != 1 || !spawned[0] {
		t.Fatalf("expected spawned with allowClean=true, got %v", spawned)
	}

	h.calls = nil
	if rc := h.invoke(true); rc != 0 {
		t.Fatalf("expected rc=0, got %d", rc)
	}
	if h.runner.ReadState()["phase"] != "done" {
		t.Fatalf("expected done phase")
	}
}

func TestTimestampLogSplitsCarriageReturns(t *testing.T) {
	var buf bytes.Buffer
	fixed := time.Date(2026, 12, 9, 19, 0, 0, 0, time.UTC)
	log := NewTimestampLog(&buf, func() time.Time { return fixed })
	log.WriteString("line 1\rline 2\r\nline 3\n")
	want := "[2026-12-09T19:00:00Z] line 1\n[2026-12-09T19:00:00Z] line 2\n[2026-12-09T19:00:00Z] line 3\n"
	if buf.String() != want {
		t.Fatalf("got %q, want %q", buf.String(), want)
	}
}

func TestTimestampLogAndLoggedRunPreserveJSONStdout(t *testing.T) {
	var buf bytes.Buffer
	fixed := time.Date(2026, 11, 25, 11, 0, 0, 0, time.UTC)
	log := NewTimestampLog(&buf, func() time.Time { return fixed })
	res, err := loggedRun(
		[]string{"sh", "-c", `printf '{"ok":true}'; printf 'step 1\nstep 2\n' >&2`},
		log,
		CmdOptions{CaptureStdout: true, CaptureStderr: true},
	)
	if err != nil {
		t.Fatal(err)
	}
	if res.Stdout != `{"ok":true}` {
		t.Fatalf("got stdout %q", res.Stdout)
	}
	if res.Stderr != "step 1\nstep 2\n" {
		t.Fatalf("got stderr %q", res.Stderr)
	}
	logged := buf.String()
	if !strings.Contains(logged, "] step 1\n") || !strings.Contains(logged, "] step 2\n") {
		t.Fatalf("missing timestamped stderr lines in %q", logged)
	}
	if strings.Contains(logged, `{"ok":true}`) {
		t.Fatalf("stdout leaked into log: %q", logged)
	}
}

func TestBrewfileParsingAndSudoCaskDetection(t *testing.T) {
	base := t.TempDir()
	brewfile := filepath.Join(base, "Brewfile")
	content := "# Created by nix-darwin\n" +
		"tap \"nikitabobko/tap\", trusted: true\n" +
		"brew \"borders\"\n" +
		"cask \"ghostty\", trusted: true\n" +
		"cask \"google-drive\", trusted: true\n" +
		"cask 'google-drive'\n"
	if err := os.WriteFile(brewfile, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	activate := filepath.Join(base, "activate")
	if err := os.WriteFile(activate, []byte("#!/bin/sh\n# brew bundle --file='/ignored'\nsudo --user=aragao env brew bundle --file='"+brewfile+"' --zap --force-cleanup\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	casks, upgrades := brewfileSpecFromActivate(activate)
	if strings.Join(casks, ",") != "ghostty,google-drive" || !upgrades {
		t.Fatalf("got casks=%v upgrades=%v", casks, upgrades)
	}

	if err := os.WriteFile(activate, []byte("brew bundle --file=\""+brewfile+"\" --no-upgrade\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	casks, upgrades = brewfileSpecFromActivate(activate)
	if strings.Join(casks, ",") != "ghostty,google-drive" || upgrades {
		t.Fatalf("expected upgrades=false, got casks=%v upgrades=%v", casks, upgrades)
	}

	mustCask := func(raw string) brewCaskInfo {
		t.Helper()
		var c brewCaskInfo
		if err := json.Unmarshal([]byte(raw), &c); err != nil {
			t.Fatal(err)
		}
		return c
	}

	if !caskRequiresSudo(mustCask(`{"artifacts":[{"pkg":["GoogleDrive.pkg"]}]}`)) {
		t.Fatal("expected pkg artifact to require sudo")
	}
	if !caskRequiresSudo(mustCask(`{"artifacts":[{"installer":[{"script":{"executable":"setup","sudo":true}}]}]}`)) {
		t.Fatal("expected sudo installer script to require sudo")
	}
	if !caskRequiresSudo(mustCask(`{"artifacts":[{"postflight_steps":[{"steps":[{"sudo":true}]}]}]}`)) {
		t.Fatal("expected sudo postflight_steps to require sudo")
	}
	if caskRequiresSudo(mustCask(`{"artifacts":[{"uninstall":[{"pkgutil":"com.example.pkg"}]},{"app":["Example.app"]},{"postflight_steps":[{"steps":[{"type":"run"}]}]},{"zap":[{"trash":["~/Library/Example"]}]}]}`)) {
		t.Fatal("expected normal app cask not to require sudo")
	}
}

func TestPreflightBlocksUninstalledAndOutdatedSudoCasksBeforeGUIAuth(t *testing.T) {
	h := newTestHarness(t)
	h.brewStdout = `{
		"casks": [
			{"token": "google-drive", "installed": null, "outdated": false, "artifacts": [{"pkg": ["GoogleDrive.pkg"]}]},
			{"token": "parallels", "installed": "26.0", "outdated": true, "artifacts": [{"postflight_steps": [{"steps": [{"sudo": true}]}]}]},
			{"token": "already-ok", "installed": "1.0", "outdated": false, "artifacts": [{"pkg": ["AlreadyOk.pkg"]}]},
			{"token": "ghostty", "installed": null, "outdated": false, "artifacts": [{"app": ["Ghostty.app"]}]}
		]
	}`
	h.runner.BrewfileSpec = func(string) ([]string, bool) {
		return []string{"google-drive", "parallels", "already-ok", "ghostty"}, true
	}
	if rc := h.invoke(false); rc != 1 {
		t.Fatalf("expected rc=1, got %d", rc)
	}
	if len(h.elevatedCalls()) != 0 {
		t.Fatalf("expected no elevated osascript call when preflight blocks")
	}
	state := h.runner.ReadState()
	msg, _ := state["message"].(string)
	if state["phase"] != "failed" {
		t.Fatalf("expected failed phase, got %v", state)
	}
	if !strings.Contains(msg, "brew install --cask google-drive") || !strings.Contains(msg, "brew upgrade --cask parallels") {
		t.Fatalf("unexpected message: %q", msg)
	}
	if strings.Contains(msg, "already-ok") || strings.Contains(msg, "ghostty") {
		t.Fatalf("unexpected non-blocking cask in message: %q", msg)
	}
}

func TestPreflightAllowsInstalledSudoCaskAndRespectsNoUpgrade(t *testing.T) {
	h := newTestHarness(t)
	h.brewStdout = `{
		"casks": [
			{"token": "google-drive", "installed": "135.0.1", "outdated": true, "artifacts": [{"pkg": ["GoogleDrive.pkg"]}]}
		]
	}`
	h.runner.BrewfileSpec = func(string) ([]string, bool) {
		return []string{"google-drive"}, false
	}
	if rc := h.invoke(false); rc != 0 {
		t.Fatalf("expected rc=0, got %d", rc)
	}
	if h.runner.ReadState()["phase"] != "done" {
		t.Fatalf("expected done phase")
	}
}

func TestPreflightBrewErrorIsNonFatalWarning(t *testing.T) {
	h := newTestHarness(t)
	h.brewCode = 1
	h.brewStderr = "Error: Cask 'custom' is unavailable\n"
	h.runner.BrewfileSpec = func(string) ([]string, bool) {
		return []string{"custom"}, true
	}
	if rc := h.invoke(false); rc != 0 {
		t.Fatalf("expected rc=0, got %d", rc)
	}
	if h.runner.ReadState()["phase"] != "done" {
		t.Fatalf("expected done phase")
	}
	logBytes, err := os.ReadFile(h.runner.LogFile)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(logBytes), "Homebrew cask preflight skipped") {
		t.Fatalf("expected warning in log, got %q", string(logBytes))
	}
}

func TestParseCLIArgsAcceptsFlagsBeforeOrAfterAction(t *testing.T) {
	a, err := parseCLIArgs([]string{"--config", "/tmp/c.json", "start", "--allow-clean"})
	if err != nil || a.configPath != "/tmp/c.json" || a.action != "start" || !a.allowClean {
		t.Fatalf("unexpected parse result: %+v err=%v", a, err)
	}
	b, err := parseCLIArgs([]string{"--config=/tmp/c.json", "--allow-clean", "run", "--ready-fd", "3"})
	if err != nil || b.action != "run" || !b.allowClean || b.readyFD != 3 {
		t.Fatalf("unexpected parse result: %+v err=%v", b, err)
	}
}

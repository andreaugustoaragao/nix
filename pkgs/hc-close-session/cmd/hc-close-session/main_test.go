package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"
)

func TestRefusesOwnTerminalAncestorAndOwnTab(t *testing.T) {
	run := func(name string, args ...string) (cmdResult, error) {
		if name == "hc" && len(args) == 2 && args[0] == "get" {
			switch args[1] {
			case "t58f":
				return cmdResult{stdout: `{"address":"t58f","state":"live","keep":true,"parent":"t-root"}`}, nil
			case "t-root":
				return cmdResult{stdout: `{"address":"t-root","state":"live","keep":true,"parent":null}`}, nil
			}
		}
		if name == "herdr-app" && len(args) == 1 && args[0] == "ls" {
			return cmdResult{stdout: `{"spaces":[{"name":"fulcrum","tabs":[` +
				`{"id":"tb-lead","name":"lead","terminals":[{"terminal":"t58f"}]},` +
				`{"id":"tb-root","name":"root","terminals":[{"terminal":"t-root"}]}` +
				`]}]}`}, nil
		}
		t.Fatalf("unexpected command executed before self/ancestor guard: %s %v", name, args)
		return cmdResult{}, nil
	}

	var out, errBuf bytes.Buffer
	if code := runCLI([]string{"t58f"}, "t58f", &out, &errBuf, run, func(time.Duration) {}); code == 0 {
		t.Fatalf("expected non-zero exit when targeting own terminal")
	}
	if !strings.Contains(errBuf.String(), "refusing to close own terminal") {
		t.Fatalf("unexpected error: %s", errBuf.String())
	}

	errBuf.Reset()
	if code := runCLI([]string{"--tab", "tb-lead"}, "t58f", &out, &errBuf, run, func(time.Duration) {}); code == 0 {
		t.Fatalf("expected non-zero exit when targeting tab containing own terminal")
	}
	if !strings.Contains(errBuf.String(), "containing own terminal") {
		t.Fatalf("unexpected error: %s", errBuf.String())
	}

	errBuf.Reset()
	if code := runCLI([]string{"t-root"}, "t58f", &out, &errBuf, run, func(time.Duration) {}); code == 0 {
		t.Fatalf("expected non-zero exit when targeting ancestor terminal")
	}
	if !strings.Contains(errBuf.String(), "ancestor terminal") {
		t.Fatalf("unexpected error: %s", errBuf.String())
	}

	errBuf.Reset()
	if code := runCLI([]string{"--tab", "tb-root"}, "t58f", &out, &errBuf, run, func(time.Duration) {}); code == 0 {
		t.Fatalf("expected non-zero exit when targeting tab containing ancestor terminal")
	}
	if !strings.Contains(errBuf.String(), "ancestor terminal") {
		t.Fatalf("unexpected error: %s", errBuf.String())
	}
}

func TestExplicitTabFailsClosedWhenDiscoveryFailsAndRejectsBadIDs(t *testing.T) {
	run := func(name string, args ...string) (cmdResult, error) {
		if name == "hc" && len(args) == 2 && args[0] == "get" && args[1] == "t58f" {
			return cmdResult{stdout: `{"address":"t58f","state":"live","keep":true,"parent":null}`}, nil
		}
		if name == "herdr-app" && len(args) == 1 && args[0] == "ls" {
			return cmdResult{stderr: "socket unavailable"}, errors.New("exit 1")
		}
		t.Fatalf("must not invoke destructive command when herdr-app ls fails: %s %v", name, args)
		return cmdResult{}, nil
	}

	var out, errBuf bytes.Buffer
	if code := runCLI([]string{"--tab", "tb-worker"}, "t58f", &out, &errBuf, run, func(time.Duration) {}); code == 0 {
		t.Fatalf("expected failure when herdr-app ls fails for explicit --tab")
	}
	if !strings.Contains(errBuf.String(), "cannot verify explicit --tab targets") {
		t.Fatalf("unexpected error: %s", errBuf.String())
	}

	errBuf.Reset()
	if code := runCLI([]string{"--terminal", "--all"}, "t58f", &out, &errBuf, run, func(time.Duration) {}); code == 0 {
		t.Fatalf("expected rejection of leading-dash terminal ID")
	}
	if !strings.Contains(errBuf.String(), "invalid terminal identifier") {
		t.Fatalf("unexpected error: %s", errBuf.String())
	}
}

func TestClosesExplicitTabWithSeparateArgsAndKillsKeepTrueTerminals(t *testing.T) {
	killed := map[string]bool{}
	var tabCloseArgs [][]string

	run := func(name string, args ...string) (cmdResult, error) {
		switch name {
		case "herdr-app":
			if len(args) == 1 && args[0] == "ls" {
				return cmdResult{stdout: `{"spaces":[{"name":"fulcrum","tabs":[` +
					`{"id":"tb-lead","name":"lead","terminals":[{"terminal":"t58f"}]},` +
					`{"id":"tb-worker","name":"worker","terminals":[{"terminal":"t58c"}]},` +
					`{"id":"tb-gone","name":"gone","terminals":[{"terminal":"t58g"}]}` +
					`]}]}`}, nil
			}
			if len(args) == 6 && args[0] == "do" && args[1] == "tab.close" && args[2] == "--id" && args[4] == "--confirmed" && args[5] == "true" {
				tabCloseArgs = append(tabCloseArgs, append([]string{}, args...))
				if args[3] == "tb-gone" {
					return cmdResult{stdout: `{"error":"no tab \"tb-gone\""}`, exitCode: 1}, errors.New("exit 1")
				}
				return cmdResult{stdout: `{"ok":true}`}, nil
			}
			return cmdResult{}, errors.New("unexpected herdr-app args: " + strings.Join(args, " "))
		case "hc":
			if len(args) == 2 && args[0] == "get" {
				switch args[1] {
				case "t58f":
					return cmdResult{stdout: `{"address":"t58f","state":"live","keep":true,"parent":null}`}, nil
				case "t58c":
					state := "live"
					if killed["t58c"] {
						state = "finished"
					}
					return cmdResult{stdout: `{"address":"t58c","state":"` + state + `","keep":true,"parent":null}`}, nil
				case "t58d":
					return cmdResult{stdout: `{"error":{"kind":"not_found","message":"no terminal \"t58d\""}}`, exitCode: 3}, errors.New("exit 3")
				case "t58g":
					return cmdResult{stdout: `{"address":"t58g","state":"finished","keep":false,"parent":null}`}, nil
				}
			}
			if len(args) == 2 && args[0] == "kill" {
				killed[args[1]] = true
				return cmdResult{stdout: `{}`}, nil
			}
		}
		return cmdResult{}, errors.New("unexpected command: " + name + " " + strings.Join(args, " "))
	}

	var out, errBuf bytes.Buffer
	code := runCLI([]string{"--tab", "tb-worker", "--tab", "tb-gone", "t58d"}, "t58f", &out, &errBuf, run, func(time.Duration) {})
	if code != 0 {
		t.Fatalf("expected exit 0, got %d: %s", code, errBuf.String())
	}
	if len(tabCloseArgs) != 2 {
		t.Fatalf("expected 2 explicit tab.close calls with alternating --id <val> args, got %v", tabCloseArgs)
	}

	var rep closeReport
	if err := json.Unmarshal(out.Bytes(), &rep); err != nil {
		t.Fatalf("invalid JSON report: %v (%s)", err, out.String())
	}
	if len(rep.ClosedTabs) != 1 || rep.ClosedTabs[0] != "tb-worker" {
		t.Fatalf("unexpected closedTabs: %+v", rep.ClosedTabs)
	}
	if len(rep.KilledTerminals) != 1 || rep.KilledTerminals[0] != "t58c" {
		t.Fatalf("unexpected killedTerminals: %+v", rep.KilledTerminals)
	}
	if len(rep.VerifiedGone) != 3 {
		t.Fatalf("unexpected verifiedGone: %+v", rep.VerifiedGone)
	}
}

func TestTerminalOnlyModeDoesNotImplicitlyCloseDesktopTabs(t *testing.T) {
	run := func(name string, args ...string) (cmdResult, error) {
		if name == "herdr-app" {
			t.Fatalf("terminal-only mode must not call herdr-app (could close non-terminal viewer panes): %v", args)
		}
		if name == "hc" && len(args) == 2 && args[0] == "get" {
			switch args[1] {
			case "t58f":
				return cmdResult{stdout: `{"address":"t58f","state":"live","keep":true,"parent":null}`}, nil
			case "t58c":
				return cmdResult{stdout: `{"address":"t58c","state":"finished","keep":false,"parent":null}`}, nil
			}
		}
		return cmdResult{}, errors.New("unexpected command")
	}

	var out, errBuf bytes.Buffer
	if code := runCLI([]string{"t58c"}, "t58f", &out, &errBuf, run, func(time.Duration) {}); code != 0 {
		t.Fatalf("expected exit 0, got %d: %s", code, errBuf.String())
	}
}

func TestFailsClosedOnUnreachableCoreDuringGetVerification(t *testing.T) {
	run := func(name string, args ...string) (cmdResult, error) {
		if name == "hc" && len(args) == 2 && args[0] == "get" {
			if args[1] == "t58f" {
				return cmdResult{stdout: `{"address":"t58f","state":"live","keep":true,"parent":null}`}, nil
			}
			return cmdResult{stdout: `{"error":{"kind":"timeout","message":"remote machine unreachable"}}`, exitCode: 1}, errors.New("exit 1")
		}
		return cmdResult{}, errors.New("unexpected command")
	}

	var out, errBuf bytes.Buffer
	code := runCLI([]string{"--timeout-ms", "20", "t99"}, "t58f", &out, &errBuf, run, func(time.Duration) {
		time.Sleep(15 * time.Millisecond)
	})
	if code == 0 {
		t.Fatalf("expected failure when owning core lookup times out")
	}
	if !strings.Contains(errBuf.String(), "timeout") {
		t.Fatalf("unexpected error: %s", errBuf.String())
	}
}

func TestFailsIfTerminalRemainsLiveAfterTimeout(t *testing.T) {
	run := func(name string, args ...string) (cmdResult, error) {
		if name == "hc" {
			if len(args) == 2 && args[0] == "get" {
				if args[1] == "t58f" {
					return cmdResult{stdout: `{"address":"t58f","state":"live","keep":true,"parent":null}`}, nil
				}
				return cmdResult{stdout: `{"address":"t99","state":"live","keep":true,"parent":null}`}, nil
			}
			if len(args) == 2 && args[0] == "kill" {
				return cmdResult{stdout: `{}`}, nil
			}
		}
		return cmdResult{}, errors.New("unexpected command")
	}

	var out, errBuf bytes.Buffer
	code := runCLI([]string{"--timeout-ms", "20", "t99"}, "t58f", &out, &errBuf, run, func(time.Duration) {
		time.Sleep(15 * time.Millisecond)
	})
	if code == 0 {
		t.Fatalf("expected non-zero exit when terminal remains live")
	}
	if !strings.Contains(errBuf.String(), "terminals still live in herdr-core") {
		t.Fatalf("unexpected error: %s", errBuf.String())
	}
}

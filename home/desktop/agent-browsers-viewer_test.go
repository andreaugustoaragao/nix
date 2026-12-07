package main

import (
	"context"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

type viewerHarness struct {
	t         *testing.T
	root      string
	binDir    string
	runDir    string
	toggleBin string
	viewerBin string
	tasksFile string
	failFlag  string
	hyprLog   string
	niriLog   string
	vncLog    string
	vncSock   string
}

func newViewerHarness(t *testing.T) *viewerHarness {
	t.Helper()
	toggleSrc := os.Getenv("AGENT_BROWSER_TOGGLE")
	viewerSrc := os.Getenv("AGENT_BROWSER_VIEWER")
	if toggleSrc == "" || viewerSrc == "" {
		t.Fatal("AGENT_BROWSER_TOGGLE and AGENT_BROWSER_VIEWER must be set")
	}
	root, err := os.MkdirTemp("", "abv-*")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(root) })

	bashBin, err := exec.LookPath("bash")
	if err != nil {
		t.Fatalf("bash not found in PATH: %v", err)
	}
	shebang := "#!" + bashBin + "\n"

	binDir := filepath.Join(root, "bin")
	runDir := filepath.Join(root, "run")
	profDir := filepath.Join(runDir, "agent-browsers", "accounts")
	if err := os.MkdirAll(binDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(profDir, 0o700); err != nil {
		t.Fatal(err)
	}

	h := &viewerHarness{
		t:         t,
		root:      root,
		binDir:    binDir,
		runDir:    runDir,
		toggleBin: filepath.Join(root, "toggle"),
		viewerBin: filepath.Join(root, "viewer"),
		tasksFile: filepath.Join(root, "tasks.json"),
		failFlag:  filepath.Join(root, "bt.fail"),
		hyprLog:   filepath.Join(root, "hypr.log"),
		niriLog:   filepath.Join(root, "niri.log"),
		vncLog:    filepath.Join(root, "vnc.log"),
		vncSock:   filepath.Join(profDir, "vnc.sock"),
	}

	// Create a real Unix socket at vnc.sock so `-S "$vnc_sock"` succeeds.
	ln, err := net.Listen("unix", h.vncSock)
	if err != nil {
		t.Fatalf("bind fake vnc.sock: %v", err)
	}
	t.Cleanup(func() { _ = ln.Close() })

	writeExec := func(path, content string) {
		if err := os.WriteFile(path, []byte(content), 0o755); err != nil {
			t.Fatalf("write %s: %v", path, err)
		}
	}

	writeExec(filepath.Join(binDir, "browser-task"), shebang+`if [ -f "$BT_FAIL_FILE" ]; then exit 1; fi
cat "$BT_LIST_FILE"
`)
	writeExec(filepath.Join(binDir, "systemctl"), shebang+`exit 0
`)
	writeExec(filepath.Join(binDir, "hypr-dropdown"), shebang+`printf '%s\n' "$*" >> "$HYPR_LOG"
`)
	writeExec(filepath.Join(binDir, "niri-dropdown"), shebang+`printf '%s\n' "$*" >> "$NIRI_LOG"
`)
	writeExec(filepath.Join(binDir, "vncviewer"), shebang+`printf '%s\n' "$*" >> "$VNC_LOG"
if [ -n "${VNC_HOLD_FILE:-}" ]; then
  printf '%s\n' "$$" > "${VNC_HOLD_FILE}.tmp"
  mv "${VNC_HOLD_FILE}.tmp" "$VNC_HOLD_FILE"
  i=0
  while [ "$i" -lt "${VNC_HOLD_TICKS:-75}" ]; do
    sleep 0.2
    i=$((i + 1))
  done
fi
`)
	// the real Nix runtimeInputs (jq, flock, coreutils remain available).
	pathRe := regexp.MustCompile(`(?m)^export PATH=(.*)$`)
	rewrite := func(src, dst string) {
		raw, err := os.ReadFile(src)
		if err != nil {
			t.Fatalf("read %s: %v", src, err)
		}
		out := pathRe.ReplaceAllString(string(raw), fmt.Sprintf(`export PATH=%q:$1`, binDir))
		writeExec(dst, out)
	}
	rewrite(toggleSrc, h.toggleBin)
	rewrite(viewerSrc, h.viewerBin)

	h.setTasks(`[]`)
	return h
}

func (h *viewerHarness) setTasks(jsonBody string) {
	h.t.Helper()
	if err := os.WriteFile(h.tasksFile, []byte(jsonBody), 0o600); err != nil {
		h.t.Fatal(err)
	}
}

func (h *viewerHarness) env(extra ...string) []string {
	base := []string{
		"PATH=" + h.binDir + ":" + os.Getenv("PATH"),
		"XDG_RUNTIME_DIR=" + h.runDir,
		"BT_LIST_FILE=" + h.tasksFile,
		"BT_FAIL_FILE=" + h.failFlag,
		"HYPR_LOG=" + h.hyprLog,
		"NIRI_LOG=" + h.niriLog,
		"VNC_LOG=" + h.vncLog,
	}
	return append(base, extra...)
}

func (h *viewerHarness) run(bin string, args []string, extraEnv ...string) (string, error) {
	return h.runTimeout(10*time.Second, bin, args, extraEnv...)
}

func (h *viewerHarness) runTimeout(timeout time.Duration, bin string, args []string, extraEnv ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, bin, args...)
	cmd.Env = h.env(extraEnv...)
	out, err := cmd.CombinedOutput()
	if ctx.Err() == context.DeadlineExceeded {
		return string(out), fmt.Errorf("command timed out after %s: %w", timeout, err)
	}
	return string(out), err
}

func TestCompositorRoutingAndViewOnlyFlags(t *testing.T) {
	h := newViewerHarness(t)

	// 1. Hyprland empty workspace routes through hypr-dropdown.
	if out, err := h.run(h.toggleBin, []string{"accounts"}, "HYPRLAND_INSTANCE_SIGNATURE=sig", "NIRI_SOCKET="); err != nil {
		t.Fatalf("hyprland toggle failed: %v (%s)", err, out)
	}
	hyprRaw, err := os.ReadFile(h.hyprLog)
	if err != nil || !strings.Contains(string(hyprRaw), "--special agent-browser-accounts") {
		t.Fatalf("expected hypr-dropdown special workspace call, got %q (%v)", string(hyprRaw), err)
	}

	// 2. Niri routes through niri-dropdown with `-- agent-browser-viewer --view-only accounts`.
	if out, err := h.run(h.toggleBin, []string{"accounts"}, "NIRI_SOCKET=/tmp/niri.sock", "HYPRLAND_INSTANCE_SIGNATURE="); err != nil {
		t.Fatalf("niri toggle failed: %v (%s)", err, out)
	}
	niriRaw, err := os.ReadFile(h.niriLog)
	if err != nil || !strings.Contains(string(niriRaw), "-- agent-browser-viewer --view-only accounts") {
		t.Fatalf("expected niri-dropdown view-only call, got %q (%v)", string(niriRaw), err)
	}

	// 3. View-only viewer enforces -ViewOnly=1 and clipboard off, and records viewer.mode=view-only.
	if out, err := h.run(h.viewerBin, []string{"--view-only", "accounts"}); err != nil {
		t.Fatalf("view-only viewer failed: %v (%s)", err, out)
	}
	vncRaw, err := os.ReadFile(h.vncLog)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(vncRaw), "-ViewOnly=1 -AcceptClipboard=0 -SendClipboard=0") {
		t.Fatalf("expected view-only & no-clipboard flags, got: %s", string(vncRaw))
	}
	modeRaw, err := os.ReadFile(filepath.Join(h.runDir, "agent-browsers", "accounts", "viewer.mode"))
	if err != nil || strings.TrimSpace(string(modeRaw)) != "view-only" {
		t.Fatalf("expected viewer.mode=view-only, got %q (%v)", string(modeRaw), err)
	}

	// 4. Interactive viewer enables clipboard without -ViewOnly=1 and records viewer.mode=interactive.
	_ = os.Remove(h.vncLog)
	if out, err := h.run(h.viewerBin, []string{"accounts"}); err != nil {
		t.Fatalf("interactive viewer failed: %v (%s)", err, out)
	}
	vncRaw, err = os.ReadFile(h.vncLog)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(vncRaw), "-ViewOnly=1") || !strings.Contains(string(vncRaw), "-AcceptClipboard=1 -SendClipboard=1") {
		t.Fatalf("expected interactive clipboard flags, got: %s", string(vncRaw))
	}
	modeRaw, err = os.ReadFile(filepath.Join(h.runDir, "agent-browsers", "accounts", "viewer.mode"))
	if err != nil || strings.TrimSpace(string(modeRaw)) != "interactive" {
		t.Fatalf("expected viewer.mode=interactive, got %q (%v)", string(modeRaw), err)
	}
}

func TestToggleReplacesLiveInteractiveViewer(t *testing.T) {
	h := newViewerHarness(t)
	profDir := filepath.Join(h.runDir, "agent-browsers", "accounts")

	fake := exec.Command("sh", "-c", "while true; do sleep 1; done", "vncviewer", h.vncSock)
	if err := fake.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		_ = fake.Process.Kill()
		_ = fake.Wait()
	}()
	time.Sleep(80 * time.Millisecond)

	if err := os.WriteFile(filepath.Join(profDir, "viewer.pid"), []byte(fmt.Sprintf("%d\n", fake.Process.Pid)), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(profDir, "viewer.mode"), []byte("interactive\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	if out, err := h.run(h.toggleBin, []string{"accounts"}, "HYPRLAND_INSTANCE_SIGNATURE=sig", "NIRI_SOCKET="); err != nil {
		t.Fatalf("toggle with live interactive viewer failed: %v (%s)", err, out)
	}
	if err := fake.Wait(); err == nil {
		t.Fatal("expected live interactive viewer to be terminated before toggle")
	}
	if _, err := os.Stat(filepath.Join(profDir, "viewer.mode")); !os.IsNotExist(err) {
		t.Fatalf("expected viewer.mode removed after replacing interactive viewer, got err=%v", err)
	}
}

func TestFailClosedOnAssistingUnknownBusyAndIncompleteRows(t *testing.T) {
	cases := []struct {
		name      string
		failList  bool
		tasksJSON string
	}{
		{name: "active_assisting", tasksJSON: `[{"task":"t1","profile":"accounts","state":"assisting","assistance":{"prompt":"Sign in"}}]`},
		{name: "list_exit_1", failList: true, tasksJSON: `[]`},
		{name: "malformed_json", tasksJSON: `not-json`},
		{name: "non_array_json", tasksJSON: `{"not":"array"}`},
		{name: "busy_error_row", tasksJSON: `[{"task":"t1","error":"Task is busy"}]`},
		{name: "missing_profile_state", tasksJSON: `[{"task":"t2"}]`},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h := newViewerHarness(t)
			if tc.failList {
				if err := os.WriteFile(h.failFlag, []byte("1"), 0o600); err != nil {
					t.Fatal(err)
				}
			} else {
				h.setTasks(tc.tasksJSON)
			}

			if out, err := h.run(h.viewerBin, []string{"--view-only", "accounts"}); err == nil {
				t.Fatalf("viewer should fail closed for %s, output=%s", tc.name, out)
			}
			if out, err := h.run(h.toggleBin, []string{"accounts"}, "HYPRLAND_INSTANCE_SIGNATURE=sig", "NIRI_SOCKET="); err == nil {
				t.Fatalf("toggle should fail closed for %s, output=%s", tc.name, out)
			}
			if _, err := os.Stat(h.vncLog); !os.IsNotExist(err) {
				t.Fatalf("vncviewer must not be invoked on %s", tc.name)
			}
			if _, err := os.Stat(h.hyprLog); !os.IsNotExist(err) {
				t.Fatalf("hypr-dropdown must not be invoked on %s", tc.name)
			}
		})
	}
}

func runAssistGateSection(h *viewerHarness, gatePath, pidFile, modeFile string) (int, error) {
	f, err := os.OpenFile(gatePath, os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return 0, fmt.Errorf("open gate: %w", err)
	}
	defer f.Close()
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX); err != nil {
		return 0, fmt.Errorf("flock gate: %w", err)
	}
	defer func() { _ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN) }()

	h.setTasks(`[{"task":"t1","profile":"accounts","state":"assisting","assistance":{"prompt":"Sign in"}}]`)
	killedPID := 0
	if raw, err := os.ReadFile(pidFile); err == nil {
		var pid int
		if _, err := fmt.Sscanf(strings.TrimSpace(string(raw)), "%d", &pid); err == nil && pid > 1 {
			killedPID = pid
			_ = syscall.Kill(pid, syscall.SIGTERM)
			deadline := time.Now().Add(2 * time.Second)
			for time.Now().Before(deadline) {
				if syscall.Kill(pid, 0) != nil {
					break
				}
				time.Sleep(25 * time.Millisecond)
			}
			if syscall.Kill(pid, 0) == nil {
				_ = syscall.Kill(pid, syscall.SIGKILL)
			}
		}
		_ = os.Remove(pidFile)
		_ = os.Remove(modeFile)
	}
	return killedPID, nil
}

func readPIDFile(path string) (int, bool) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return 0, false
	}
	var pid int
	if _, err := fmt.Sscanf(strings.TrimSpace(string(raw)), "%d", &pid); err != nil || pid <= 1 {
		return 0, false
	}
	return pid, true
}

func TestConcurrentViewerAndAssistGateRace(t *testing.T) {
	const expectedRefusal = "private browser-assist session is active"

	t.Run("assist_first_refuses_viewer", func(t *testing.T) {
		h := newViewerHarness(t)
		profDir := filepath.Join(h.runDir, "agent-browsers", "accounts")
		gatePath := filepath.Join(profDir, "viewer-gate.lock")
		pidFile := filepath.Join(profDir, "viewer.pid")
		modeFile := filepath.Join(profDir, "viewer.mode")
		holdFile := filepath.Join(h.root, "vnc.started.pid")

		// Hold the assist gate while transitioning to assisting, then launch viewer
		// concurrently while the lock is held so viewer must serialize behind the gate.
		f, err := os.OpenFile(gatePath, os.O_CREATE|os.O_WRONLY, 0o600)
		if err != nil {
			t.Fatalf("open gate: %v", err)
		}
		if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX); err != nil {
			f.Close()
			t.Fatalf("flock gate: %v", err)
		}
		h.setTasks(`[{"task":"t1","profile":"accounts","state":"assisting","assistance":{"prompt":"Sign in"}}]`)

		type viewerRes struct {
			out string
			err error
		}
		done := make(chan viewerRes, 1)
		go func() {
			out, err := h.runTimeout(5*time.Second, h.viewerBin, []string{"--view-only", "accounts"}, "VNC_HOLD_FILE="+holdFile)
			done <- viewerRes{out: out, err: err}
		}()

		time.Sleep(100 * time.Millisecond)
		_ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
		_ = f.Close()

		res := <-done
		if res.err == nil {
			t.Fatalf("assist-first: expected viewer refusal, got exit 0 (out=%q)", res.out)
		}
		if !strings.Contains(strings.ToLower(res.out), expectedRefusal) {
			t.Fatalf("assist-first: expected refusal mentioning %q, got err=%v out=%q", expectedRefusal, res.err, res.out)
		}
		if _, err := os.Stat(holdFile); !os.IsNotExist(err) {
			t.Fatalf("assist-first: vncviewer stub must not start")
		}
		if _, err := os.Stat(h.vncLog); !os.IsNotExist(err) {
			t.Fatalf("assist-first: vnc.log must not be written")
		}
		_ = os.Remove(pidFile)
		_ = os.Remove(modeFile)
	})

	t.Run("viewer_first_terminated_by_assist", func(t *testing.T) {
		h := newViewerHarness(t)
		profDir := filepath.Join(h.runDir, "agent-browsers", "accounts")
		gatePath := filepath.Join(profDir, "viewer-gate.lock")
		pidFile := filepath.Join(profDir, "viewer.pid")
		modeFile := filepath.Join(profDir, "viewer.mode")
		holdFile := filepath.Join(h.root, "vnc.started.pid")

		type viewerRes struct {
			out string
			err error
		}
		done := make(chan viewerRes, 1)
		go func() {
			out, err := h.runTimeout(5*time.Second, h.viewerBin, []string{"--view-only", "accounts"}, "VNC_HOLD_FILE="+holdFile)
			done <- viewerRes{out: out, err: err}
		}()

		// Synchronize strictly on vnc.started.pid so viewer is guaranteed live before assist runs.
		deadline := time.Now().Add(3 * time.Second)
		var vncPID int
		for time.Now().Before(deadline) {
			if p, ok := readPIDFile(holdFile); ok {
				vncPID = p
				break
			}
			time.Sleep(20 * time.Millisecond)
		}
		if vncPID == 0 {
			select {
			case res := <-done:
				t.Fatalf("viewer-first: viewer exited before starting vncviewer: err=%v out=%q", res.err, res.out)
			default:
				t.Fatalf("viewer-first: timed out waiting for %s", holdFile)
			}
		}

		if killedPID, err := runAssistGateSection(h, gatePath, pidFile, modeFile); err != nil {
			t.Fatalf("viewer-first assist gate: %v", err)
		} else if killedPID != vncPID {
			t.Fatalf("viewer-first: expected assist to terminate registered PID %d, got %d", vncPID, killedPID)
		}

		res := <-done
		if strings.Contains(fmt.Sprint(res.err), "timed out") {
			_ = syscall.Kill(vncPID, syscall.SIGKILL)
			t.Fatalf("viewer-first: viewer survived assist until command timeout (pid=%d out=%q)", vncPID, res.out)
		}
		if syscall.Kill(vncPID, 0) == nil {
			_ = syscall.Kill(vncPID, syscall.SIGKILL)
			t.Fatalf("viewer-first: vncviewer PID %d still alive after assist", vncPID)
		}

		// Subsequent viewer invocation must now fail closed.
		out, err := h.runTimeout(5*time.Second, h.viewerBin, []string{"--view-only", "accounts"})
		if err == nil || !strings.Contains(strings.ToLower(out), expectedRefusal) {
			t.Fatalf("viewer-first post-assist: expected refusal mentioning %q, got err=%v out=%q", expectedRefusal, err, out)
		}
	})

	t.Run("concurrent_race_bounded", func(t *testing.T) {
		h := newViewerHarness(t)
		profDir := filepath.Join(h.runDir, "agent-browsers", "accounts")
		gatePath := filepath.Join(profDir, "viewer-gate.lock")
		pidFile := filepath.Join(profDir, "viewer.pid")
		modeFile := filepath.Join(profDir, "viewer.mode")
		holdFile := filepath.Join(h.root, "vnc.started.pid")

		for iter := range 10 {
			h.setTasks(`[]`)
			_ = os.Remove(holdFile)
			_ = os.Remove(pidFile)
			_ = os.Remove(modeFile)

			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			cmd := exec.CommandContext(ctx, h.viewerBin, "--view-only", "accounts")
			cmd.Env = h.env("VNC_HOLD_FILE=" + holdFile)
			var outBuf strings.Builder
			cmd.Stdout = &outBuf
			cmd.Stderr = &outBuf

			var (
				wg        sync.WaitGroup
				childPID  int
				viewerErr error
				killedPID int
				assistErr error
			)
			if err := cmd.Start(); err != nil {
				cancel()
				t.Fatalf("iter %d start viewer: %v", iter, err)
			}
			childPID = cmd.Process.Pid

			wg.Add(2)
			go func() {
				defer wg.Done()
				viewerErr = cmd.Wait()
				if ctx.Err() == context.DeadlineExceeded {
					viewerErr = fmt.Errorf("command timed out after 5s: %w", viewerErr)
				}
			}()
			go func() {
				defer wg.Done()
				killedPID, assistErr = runAssistGateSection(h, gatePath, pidFile, modeFile)
			}()

			wg.Wait()
			cancel()
			viewerOut := outBuf.String()

			if assistErr != nil {
				t.Fatalf("iter %d assist gate error: %v", iter, assistErr)
			}
			if strings.Contains(fmt.Sprint(viewerErr), "timed out") {
				if spid, ok := readPIDFile(holdFile); ok {
					_ = syscall.Kill(spid, syscall.SIGKILL)
				}
				t.Fatalf("iter %d: viewer survived assist and hit command timeout (out=%q)", iter, viewerOut)
			}
			if spid, ok := readPIDFile(holdFile); ok {
				if syscall.Kill(spid, 0) == nil {
					_ = syscall.Kill(spid, syscall.SIGKILL)
					t.Fatalf("iter %d: race failure — vncviewer PID %d survived assist", iter, spid)
				}
			} else if killedPID > 0 && killedPID == childPID {
				// Viewer won the gate, registered viewer.pid, unlocked, and assist terminated
				// that exact child PID before the vncviewer stub wrote vnc.started.pid.
				if syscall.Kill(childPID, 0) == nil {
					_ = syscall.Kill(childPID, syscall.SIGKILL)
					t.Fatalf("iter %d: terminated viewer PID %d still alive", iter, childPID)
				}
			} else {
				// Assist won the gate first; viewer must have been cleanly refused for assisting.
				if viewerErr == nil || !strings.Contains(strings.ToLower(viewerOut), expectedRefusal) {
					t.Fatalf("iter %d: unexpected outcome (childPID=%d killedPID=%d err=%v out=%q)",
						iter, childPID, killedPID, viewerErr, viewerOut)
				}
			}
		}
	})
}

func TestHyprlandConfigRoutesModF10ThroughGuardedViewOnlyPath(t *testing.T) {
	cfgPath := os.Getenv("HYPRLAND_CONF")
	if cfgPath == "" {
		t.Skip("HYPRLAND_CONF not provided")
	}
	raw, err := os.ReadFile(cfgPath)
	if err != nil {
		t.Fatalf("read hyprland.lua: %v", err)
	}
	text := string(raw)
	if !strings.Contains(text, `hl.bind((mainMod .. " + F10"), (hl.dsp.exec_cmd("agent-browser-toggle accounts")))`) {
		t.Fatalf("hyprland.lua must route Mod+F10 through agent-browser-toggle accounts")
	}
	if !strings.Contains(text, `hl.on("workspace.created"`) ||
		!strings.Contains(text, `ws.is_empty`) ||
		!strings.Contains(text, `["special:agent-browser-accounts"] = "agent-browser-viewer --view-only accounts"`) {
		t.Fatalf("hyprland.lua special:agent-browser-accounts must launch --view-only viewer on empty workspace")
	}
}

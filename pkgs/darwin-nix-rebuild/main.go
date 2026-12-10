// User-triggered nix-darwin build, followed by macOS GUI-authorized activation.
package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

var (
	runningPhases = map[string]bool{
		"starting": true,
		"building": true,
		"applying": true,
	}
	systemPathRE  = regexp.MustCompile(`^/nix/store/[0-9a-z]{32}-darwin-system-[^/\s]+$`)
	brewCaskRE    = regexp.MustCompile(`^\s*cask\s+["']([^"']+)["']`)
	brewFileArgRE = regexp.MustCompile(`--file=(?:'([^']+)'|"([^"]+)"|(\S+))`)
	safeShellRE   = regexp.MustCompile(`^[A-Za-z0-9_@%+=:,./-]+$`)
)

type Config struct {
	Repository string `json:"repository"`
	Hostname   string `json:"hostname"`
	Git        string `json:"git"`
	Nix        string `json:"nix"`
	Activator  string `json:"activator"`
	Osascript  string `json:"osascript"`
	Launchctl  string `json:"launchctl"`
	Brew       string `json:"brew"`
}

func (c Config) toolPath(name string) (string, error) {
	switch name {
	case "git":
		return c.Git, nil
	case "nix":
		return c.Nix, nil
	case "activator":
		return c.Activator, nil
	case "osascript":
		return c.Osascript, nil
	case "launchctl":
		return c.Launchctl, nil
	case "brew":
		if c.Brew != "" {
			return c.Brew, nil
		}
		return "/opt/homebrew/bin/brew", nil
	default:
		return "", fmt.Errorf("unknown configured tool: %s", name)
	}
}

type CmdOptions struct {
	Log           *TimestampLog
	CaptureStdout bool
	CaptureStderr bool
	Timeout       time.Duration
	Env           []string
}

type CmdResult struct {
	ReturnCode int
	Stdout     string
	Stderr     string
}

type TimestampLog struct {
	mu     sync.Mutex
	stream io.Writer
	now    func() time.Time
}

func NewTimestampLog(stream io.Writer, now func() time.Time) *TimestampLog {
	if now == nil {
		now = time.Now
	}
	return &TimestampLog{stream: stream, now: now}
}

func (t *TimestampLog) WriteString(text string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	normalized := strings.ReplaceAll(text, "\r\n", "\n")
	normalized = strings.ReplaceAll(normalized, "\r", "\n")
	lines := strings.Split(normalized, "\n")
	if len(lines) > 0 && lines[len(lines)-1] == "" {
		lines = lines[:len(lines)-1]
	}
	for _, line := range lines {
		if line != "" {
			stamp := t.now().Format(time.RFC3339)
			_, _ = fmt.Fprintf(t.stream, "[%s] %s\n", stamp, line)
		} else {
			_, _ = io.WriteString(t.stream, "\n")
		}
	}
	if f, ok := t.stream.(*os.File); ok {
		_ = f.Sync()
	}
}

func shellQuote(s string) string {
	if s == "" {
		return "''"
	}
	if safeShellRE.MatchString(s) {
		return s
	}
	return "'" + strings.ReplaceAll(s, "'", `'"'"'`) + "'"
}

func loggedRun(argv []string, log *TimestampLog, opts CmdOptions) (CmdResult, error) {
	ctx := context.Background()
	var cancel context.CancelFunc
	if opts.Timeout > 0 {
		ctx, cancel = context.WithTimeout(ctx, opts.Timeout)
		defer cancel()
	}
	cmd := exec.CommandContext(ctx, argv[0], argv[1:]...)
	if len(opts.Env) > 0 {
		cmd.Env = opts.Env
	}
	stdoutPipe, err := cmd.StdoutPipe()
	if err != nil {
		return CmdResult{}, err
	}
	stderrPipe, err := cmd.StderrPipe()
	if err != nil {
		return CmdResult{}, err
	}
	if err := cmd.Start(); err != nil {
		return CmdResult{}, err
	}

	var outBuf, errBuf bytes.Buffer
	var wg sync.WaitGroup
	wg.Add(2)

	go func() {
		defer wg.Done()
		if opts.CaptureStdout {
			_, _ = io.Copy(&outBuf, stdoutPipe)
			return
		}
		streamLines(stdoutPipe, log, nil)
	}()

	go func() {
		defer wg.Done()
		var capture *bytes.Buffer
		if opts.CaptureStderr {
			capture = &errBuf
		}
		streamLines(stderrPipe, log, capture)
	}()

	wg.Wait()
	waitErr := cmd.Wait()
	code := 0
	if waitErr != nil {
		var exitErr *exec.ExitError
		if errors.As(waitErr, &exitErr) {
			code = exitErr.ExitCode()
		} else {
			return CmdResult{}, waitErr
		}
	}
	return CmdResult{
		ReturnCode: code,
		Stdout:     outBuf.String(),
		Stderr:     errBuf.String(),
	}, nil
}

func streamLines(r io.Reader, log *TimestampLog, capture *bytes.Buffer) {
	br := bufio.NewReaderSize(r, 65536)
	for {
		line, err := br.ReadString('\n')
		if line != "" {
			if capture != nil {
				capture.WriteString(line)
			}
			if log != nil {
				log.WriteString(line)
			}
		}
		if err != nil {
			return
		}
	}
}

func runPlain(argv []string, opts CmdOptions) (CmdResult, error) {
	ctx := context.Background()
	var cancel context.CancelFunc
	if opts.Timeout > 0 {
		ctx, cancel = context.WithTimeout(ctx, opts.Timeout)
		defer cancel()
	}
	cmd := exec.CommandContext(ctx, argv[0], argv[1:]...)
	if len(opts.Env) > 0 {
		cmd.Env = opts.Env
	}
	var outBuf, errBuf bytes.Buffer
	cmd.Stdout = &outBuf
	cmd.Stderr = &errBuf
	err := cmd.Run()
	code := 0
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			code = exitErr.ExitCode()
		} else {
			return CmdResult{}, err
		}
	}
	return CmdResult{
		ReturnCode: code,
		Stdout:     outBuf.String(),
		Stderr:     errBuf.String(),
	}, nil
}

func parseBrewfileCasks(brewfilePath string) []string {
	data, err := os.ReadFile(brewfilePath)
	if err != nil {
		return nil
	}
	var casks []string
	seen := make(map[string]bool)
	for _, line := range strings.Split(string(data), "\n") {
		match := brewCaskRE.FindStringSubmatch(line)
		if len(match) < 2 {
			continue
		}
		token := match[1]
		if !seen[token] {
			seen[token] = true
			casks = append(casks, token)
		}
	}
	return casks
}

func brewfileSpecFromActivate(activatePath string) ([]string, bool) {
	data, err := os.ReadFile(activatePath)
	if err != nil {
		return nil, false
	}
	for _, line := range strings.Split(string(data), "\n") {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "#") || !strings.Contains(line, "brew bundle") {
			continue
		}
		match := brewFileArgRE.FindStringSubmatch(line)
		if len(match) < 4 {
			continue
		}
		brewfile := match[1]
		if brewfile == "" {
			brewfile = match[2]
		}
		if brewfile == "" {
			brewfile = match[3]
		}
		upgradesEnabled := !strings.Contains(line, "--no-upgrade")
		return parseBrewfileCasks(brewfile), upgradesEnabled
	}
	return nil, false
}

type brewInfoPayload struct {
	Casks []brewCaskInfo `json:"casks"`
}

type brewCaskInfo struct {
	Token     string                   `json:"token"`
	Installed any                      `json:"installed"`
	Outdated  bool                     `json:"outdated"`
	Artifacts []map[string]json.RawMessage `json:"artifacts"`
}

func caskRequiresSudo(cask brewCaskInfo) bool {
	for _, artifact := range cask.Artifacts {
		if raw, ok := artifact["pkg"]; ok && len(raw) > 0 && string(raw) != "null" && string(raw) != "[]" {
			return true
		}
		if raw, ok := artifact["installer"]; ok {
			var installers []struct {
				Script *struct {
					Sudo bool `json:"sudo"`
				} `json:"script"`
			}
			if json.Unmarshal(raw, &installers) == nil {
				for _, inst := range installers {
					if inst.Script != nil && inst.Script.Sudo {
						return true
					}
				}
			}
		}
		for _, key := range []string{"preflight_steps", "postflight_steps"} {
			if raw, ok := artifact[key]; ok {
				var blocks []struct {
					Steps []struct {
						Sudo bool `json:"sudo"`
					} `json:"steps"`
				}
				if json.Unmarshal(raw, &blocks) == nil {
					for _, block := range blocks {
						for _, step := range block.Steps {
							if step.Sudo {
								return true
							}
						}
					}
				}
			}
		}
	}
	return false
}

func builtSystem(stdout string) (string, error) {
	var outputs []struct {
		Outputs map[string]string `json:"outputs"`
	}
	if err := json.Unmarshal([]byte(stdout), &outputs); err != nil || len(outputs) != 1 {
		return "", errors.New("Build did not return exactly one darwin system closure for this host.")
	}
	path := outputs[0].Outputs["out"]
	if !systemPathRE.MatchString(path) {
		return "", errors.New("Build did not return exactly one darwin system closure for this host.")
	}
	return path, nil
}

type DarwinRebuilder struct {
	Config        Config
	ConfigPath    string
	Repository    string
	StateDir      string
	StateFile     string
	LogFile       string
	RunLockFile   string
	CurrentSystem string

	// Hooks for testing.
	RunCmd        func(name string, args []string, opts CmdOptions) (CmdResult, error)
	SpawnRunner   func(readyW *os.File, allowClean bool) (*exec.Cmd, error)
	BrewfileSpec  func(system string) ([]string, bool)
	GetEuid       func() int
}

func NewDarwinRebuilder(cfg Config, configPath, stateDir string) (*DarwinRebuilder, error) {
	if cfg.Brew == "" {
		cfg.Brew = "/opt/homebrew/bin/brew"
	}
	if stateDir == "" {
		xdg := os.Getenv("XDG_STATE_HOME")
		if xdg == "" {
			home, err := os.UserHomeDir()
			if err != nil {
				return nil, err
			}
			xdg = filepath.Join(home, ".local", "state")
		}
		stateDir = filepath.Join(xdg, "darwin-nix-rebuild")
	}
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		return nil, err
	}
	r := &DarwinRebuilder{
		Config:        cfg,
		ConfigPath:    configPath,
		Repository:    cfg.Repository,
		StateDir:      stateDir,
		StateFile:     filepath.Join(stateDir, "status.json"),
		LogFile:       filepath.Join(stateDir, "rebuild.log"),
		RunLockFile:   filepath.Join(stateDir, "run.lock"),
		CurrentSystem: "/run/current-system",
		GetEuid:       os.Geteuid,
	}
	r.RunCmd = r.defaultCommand
	r.SpawnRunner = r.defaultSpawnRunner
	r.BrewfileSpec = func(system string) ([]string, bool) {
		return brewfileSpecFromActivate(filepath.Join(system, "activate"))
	}
	return r, nil
}

func (r *DarwinRebuilder) defaultCommand(name string, args []string, opts CmdOptions) (CmdResult, error) {
	bin, err := r.Config.toolPath(name)
	if err != nil {
		return CmdResult{}, err
	}
	argv := append([]string{bin}, args...)
	if opts.Log != nil {
		return loggedRun(argv, opts.Log, opts)
	}
	return runPlain(argv, opts)
}

func (r *DarwinRebuilder) command(name string, opts CmdOptions, args ...string) (CmdResult, error) {
	return r.RunCmd(name, args, opts)
}

func (r *DarwinRebuilder) Dirty() (bool, error) {
	res, err := r.command(
		"git",
		CmdOptions{
			Timeout: 10 * time.Second,
			Env:     append(os.Environ(), "GIT_OPTIONAL_LOCKS=0"),
		},
		"-C", r.Repository,
		"status",
		"--porcelain=v1",
		"-z",
		"--untracked-files=normal",
	)
	if err != nil {
		return false, err
	}
	if res.ReturnCode != 0 {
		return false, errors.New("Cannot read the Nix checkout's Git status.")
	}
	return len(res.Stdout) > 0, nil
}

func (r *DarwinRebuilder) JobActive() (bool, error) {
	f, err := os.OpenFile(r.RunLockFile, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return false, err
	}
	defer f.Close()
	err = syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
	if err != nil {
		if errors.Is(err, syscall.EWOULDBLOCK) || errors.Is(err, syscall.EAGAIN) {
			return true, nil
		}
		return false, err
	}
	_ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
	return false, nil
}

func (r *DarwinRebuilder) guiSessionAvailable() bool {
	res, err := r.command("launchctl", CmdOptions{Timeout: 10 * time.Second}, "managername")
	return err == nil && res.ReturnCode == 0 && strings.TrimSpace(res.Stdout) == "Aqua"
}

func (r *DarwinRebuilder) preflightHomebrewCasks(system string, log *TimestampLog) error {
	casks, upgradesEnabled := r.BrewfileSpec(system)
	if len(casks) == 0 {
		return nil
	}
	brewPath, _ := r.Config.toolPath("brew")
	if strings.HasPrefix(brewPath, "/") {
		if _, err := os.Stat(brewPath); err != nil {
			return nil
		}
	}
	args := append([]string{"info", "--json=v2", "--cask"}, casks...)
	res, err := r.command(
		"brew",
		CmdOptions{
			Timeout: 30 * time.Second,
			Env:     append(os.Environ(), "HOMEBREW_NO_AUTO_UPDATE=1"),
		},
		args...,
	)
	if err != nil {
		log.WriteString(fmt.Sprintf("Warning: Homebrew cask preflight skipped (%v).\n", err))
		return nil
	}
	if res.ReturnCode != 0 {
		detail := strings.TrimSpace(res.Stderr)
		if detail == "" {
			detail = strings.TrimSpace(res.Stdout)
		}
		reason := fmt.Sprintf("exit %d", res.ReturnCode)
		if detail != "" {
			lines := strings.Split(detail, "\n")
			reason = lines[len(lines)-1]
		}
		log.WriteString(fmt.Sprintf("Warning: Homebrew cask preflight skipped (%s).\n", reason))
		return nil
	}
	var payload brewInfoPayload
	if err := json.Unmarshal([]byte(res.Stdout), &payload); err != nil {
		log.WriteString(fmt.Sprintf("Warning: Homebrew cask preflight skipped (invalid JSON: %v).\n", err))
		return nil
	}
	var needsInstall, needsUpgrade []string
	for _, cask := range payload.Casks {
		if cask.Token == "" || !caskRequiresSudo(cask) {
			continue
		}
		if cask.Installed == nil {
			needsInstall = append(needsInstall, cask.Token)
		} else if upgradesEnabled && cask.Outdated {
			needsUpgrade = append(needsUpgrade, cask.Token)
		}
	}
	var commands []string
	if len(needsInstall) > 0 {
		quoted := make([]string, len(needsInstall))
		for i, t := range needsInstall {
			quoted[i] = shellQuote(t)
		}
		commands = append(commands, "brew install --cask "+strings.Join(quoted, " "))
	}
	if len(needsUpgrade) > 0 {
		quoted := make([]string, len(needsUpgrade))
		for i, t := range needsUpgrade {
			quoted[i] = shellQuote(t)
		}
		commands = append(commands, "brew upgrade --cask "+strings.Join(quoted, " "))
	}
	if len(commands) > 0 {
		return errors.New(
			"Homebrew casks require interactive sudo before unattended activation. " +
				"Run in a terminal, then retry: " + strings.Join(commands, " && "),
		)
	}
	return nil
}

func (r *DarwinRebuilder) ReadState() map[string]any {
	data, err := os.ReadFile(r.StateFile)
	if err != nil {
		return map[string]any{}
	}
	var state map[string]any
	if err := json.Unmarshal(data, &state); err != nil || state == nil {
		return map[string]any{}
	}
	return state
}

func (r *DarwinRebuilder) Save(phase, message string, extra map[string]any) error {
	payload := map[string]any{
		"phase":   phase,
		"message": message,
	}
	for k, v := range extra {
		payload[k] = v
	}
	data, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	tmp := filepath.Join(r.StateDir, "status.json.tmp")
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, r.StateFile)
}

func (r *DarwinRebuilder) notify(message string, isError bool) {
	title := "nix-darwin rebuild"
	if isError {
		title = "nix-darwin rebuild failed"
	}
	_, _ = r.command(
		"osascript",
		CmdOptions{Timeout: 10 * time.Second},
		"-e", "on run argv",
		"-e", "display notification (item 1 of argv) with title (item 2 of argv)",
		"-e", "end run",
		"--",
		message,
		title,
	)
}

func (r *DarwinRebuilder) Status() map[string]any {
	state := r.ReadState()
	var errVal any
	dirty, err := r.Dirty()
	if err != nil {
		dirty = false
		errVal = err.Error()
	}
	busy, err := r.JobActive()
	if err != nil {
		busy = true
		if errVal == nil {
			errVal = err.Error()
		}
	}
	phase, _ := state["phase"].(string)
	if busy && !runningPhases[phase] {
		state = map[string]any{
			"phase":   "starting",
			"message": "Rebuild job is starting or finishing.",
		}
	} else if !busy && runningPhases[phase] {
		state = map[string]any{
			"phase":   "interrupted",
			"message": "Rebuild job stopped; inspect the log before retrying.",
		}
	}
	out := make(map[string]any, len(state)+5)
	for k, v := range state {
		out[k] = v
	}
	out["dirty"] = dirty
	out["busy"] = busy
	out["error"] = errVal
	out["repository"] = r.Repository
	out["log"] = r.LogFile
	return out
}

func (r *DarwinRebuilder) defaultSpawnRunner(readyW *os.File, allowClean bool) (*exec.Cmd, error) {
	exe, err := os.Executable()
	if err != nil {
		return nil, err
	}
	args := []string{"--config", r.ConfigPath, "run", "--ready-fd", "3"}
	if allowClean {
		args = append(args, "--allow-clean")
	}
	cmd := exec.Command(exe, args...)
	cmd.ExtraFiles = []*os.File{readyW}
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	return cmd, nil
}

func (r *DarwinRebuilder) Start(allowClean bool) (map[string]any, error) {
	lockFile, err := os.OpenFile(filepath.Join(r.StateDir, "launch.lock"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return nil, err
	}
	defer lockFile.Close()
	if err := syscall.Flock(int(lockFile.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		if errors.Is(err, syscall.EWOULDBLOCK) || errors.Is(err, syscall.EAGAIN) {
			return map[string]any{"started": false, "busy": true}, nil
		}
		return nil, err
	}
	defer syscall.Flock(int(lockFile.Fd()), syscall.LOCK_UN)

	busy, err := r.JobActive()
	if err != nil {
		return nil, err
	}
	if busy {
		return map[string]any{"started": false, "busy": true}, nil
	}
	if !allowClean {
		dirty, err := r.Dirty()
		if err != nil {
			return nil, err
		}
		if !dirty {
			return map[string]any{
				"started": false,
				"busy":    false,
				"message": "Nix checkout is clean.",
			}, nil
		}
	}

	readyR, readyW, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	cmd, err := r.SpawnRunner(readyW, allowClean)
	if err != nil {
		_ = readyR.Close()
		_ = readyW.Close()
		return nil, err
	}
	_ = readyW.Close()

	buf := make([]byte, 16)
	n, _ := io.ReadFull(readyR, buf[:2])
	_ = readyR.Close()
	if string(buf[:n]) != "ok" {
		rc := "<running>"
		if cmd != nil && cmd.Process != nil {
			if waitErr := cmd.Wait(); waitErr != nil {
				var exitErr *exec.ExitError
				if errors.As(waitErr, &exitErr) {
					rc = strconv.Itoa(exitErr.ExitCode())
				} else {
					rc = waitErr.Error()
				}
			} else {
				rc = "0"
			}
		}
		return nil, fmt.Errorf("Could not start the rebuild job (child exited with %s).", rc)
	}
	return map[string]any{"started": true, "busy": true}, nil
}

func (r *DarwinRebuilder) activateCommandString(system string) string {
	return fmt.Sprintf("%s %s 2>&1", shellQuote(r.Config.Activator), shellQuote(system))
}

func (r *DarwinRebuilder) Run(readyFD int, allowClean bool) (int, error) {
	if r.GetEuid() == 0 {
		return 1, errors.New("Run the build as your normal user, not root.")
	}
	lockFile, err := os.OpenFile(r.RunLockFile, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return 1, err
	}
	defer lockFile.Close()
	if err := syscall.Flock(int(lockFile.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		if errors.Is(err, syscall.EWOULDBLOCK) || errors.Is(err, syscall.EAGAIN) {
			return 0, syscall.EWOULDBLOCK
		}
		return 1, err
	}
	defer syscall.Flock(int(lockFile.Fd()), syscall.LOCK_UN)

	if readyFD >= 0 {
		rf := os.NewFile(uintptr(readyFD), "ready-fd")
		if rf != nil {
			_, _ = rf.Write([]byte("ok"))
			_ = rf.Close()
		}
	}

	logStream, err := os.OpenFile(r.LogFile, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return 1, err
	}
	defer logStream.Close()
	log := NewTimestampLog(logStream, nil)

	fail := func(err error) int {
		msg := err.Error()
		log.WriteString("\nERROR: " + msg + "\n")
		_ = r.Save("failed", msg, nil)
		r.notify(msg, true)
		return 1
	}

	if !allowClean {
		dirty, err := r.Dirty()
		if err != nil {
			return fail(err), nil
		}
		if !dirty {
			_ = r.Save("idle", "Nix checkout is clean; nothing was started.", nil)
			return 0, nil
		}
	}

	_ = r.Save("building", "Building the nix-darwin system as your normal user.", nil)
	log.WriteString("Building the current tracked Nix checkout. Untracked files are NOT staged automatically.\n")

	host := r.Config.Hostname
	res, err := r.command(
		"nix",
		CmdOptions{Log: log, CaptureStdout: true},
		"build",
		"--json",
		"--no-write-lock-file",
		"--print-build-logs",
		"--out-link",
		filepath.Join(r.StateDir, "result"),
		r.Repository+"#darwinConfigurations."+host+".system",
	)
	if err != nil {
		return fail(err), nil
	}
	if res.ReturnCode != 0 {
		return fail(errors.New("System build failed. Inspect the rebuild log.")), nil
	}
	system, err := builtSystem(res.Stdout)
	if err != nil {
		return fail(err), nil
	}
	if !r.guiSessionAvailable() {
		return fail(errors.New("No macOS Aqua GUI session is available for administrator authentication.")), nil
	}
	if err := r.preflightHomebrewCasks(system, log); err != nil {
		return fail(err), nil
	}

	_ = r.Save(
		"applying",
		"Authenticate in the macOS GUI dialog to apply the built system.",
		map[string]any{"system": system},
	)
	log.WriteString("\nApplying the exact built closure: " + system + "\n")
	r.notify("Build ready. Authenticate in the GUI dialog to apply it; cancel to keep the current system.", false)

	prompt := fmt.Sprintf("Apply nix-darwin configuration (%s)", host)
	res, err = r.command(
		"osascript",
		CmdOptions{Log: log, CaptureStderr: true},
		"-e", "on run argv",
		"-e", "do shell script (item 1 of argv) with administrator privileges with prompt (item 2 of argv)",
		"-e", "end run",
		"--",
		r.activateCommandString(system),
		prompt,
	)
	if err != nil {
		return fail(err), nil
	}
	if res.ReturnCode != 0 && strings.Contains(res.Stderr, "(-128)") {
		msg := "Authentication cancelled; the built system was not applied."
		_ = r.Save("cancelled", msg, map[string]any{"system": system})
		r.notify(msg, false)
		return 0, nil
	}
	if res.ReturnCode != 0 {
		return fail(errors.New("System activation failed and may be partial. Inspect the log and current system.")), nil
	}
	resolved, err := filepath.EvalSymlinks(r.CurrentSystem)
	if err != nil {
		// Fall back to Readlink if symlink target does not exist on disk (e.g. in tests).
		target, linkErr := os.Readlink(r.CurrentSystem)
		if linkErr != nil {
			return fail(errors.New("System activation returned success but did not select the built system; activation is partial. Inspect the log and current system.")), nil
		}
		resolved = target
	}
	if filepath.Clean(resolved) != filepath.Clean(system) {
		return fail(errors.New("System activation returned success but did not select the built system; activation is partial. Inspect the log and current system.")), nil
	}

	msg := "System rebuilt and activated. Git changes remain uncommitted."
	_ = r.Save("done", msg, map[string]any{"system": system})
	r.notify(msg, false)
	return 0, nil
}

func (r *DarwinRebuilder) ShowLog(stdout, stderr io.Writer) int {
	data, err := os.ReadFile(r.LogFile)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			_, _ = fmt.Fprintln(stderr, "No rebuild log yet.")
			return 0
		}
		_, _ = fmt.Fprintln(stderr, err)
		return 1
	}
	_, _ = stdout.Write(data)
	return 0
}

type cliArgs struct {
	configPath string
	allowClean bool
	readyFD    int
	action     string
}

func parseCLIArgs(args []string) (cliArgs, error) {
	parsed := cliArgs{readyFD: -1}
	for i := 0; i < len(args); i++ {
		arg := args[i]
		switch {
		case arg == "--config":
			i++
			if i >= len(args) {
				return parsed, errors.New("--config requires a path")
			}
			parsed.configPath = args[i]
		case strings.HasPrefix(arg, "--config="):
			parsed.configPath = strings.TrimPrefix(arg, "--config=")
		case arg == "--allow-clean":
			parsed.allowClean = true
		case arg == "--ready-fd":
			i++
			if i >= len(args) {
				return parsed, errors.New("--ready-fd requires an integer")
			}
			fd, err := strconv.Atoi(args[i])
			if err != nil {
				return parsed, fmt.Errorf("invalid --ready-fd: %w", err)
			}
			parsed.readyFD = fd
		case strings.HasPrefix(arg, "--ready-fd="):
			fd, err := strconv.Atoi(strings.TrimPrefix(arg, "--ready-fd="))
			if err != nil {
				return parsed, fmt.Errorf("invalid --ready-fd: %w", err)
			}
			parsed.readyFD = fd
		case arg == "status" || arg == "start" || arg == "run" || arg == "log":
			if parsed.action != "" {
				return parsed, fmt.Errorf("unexpected extra action: %s", arg)
			}
			parsed.action = arg
		default:
			return parsed, fmt.Errorf("unknown argument: %s", arg)
		}
	}
	if parsed.configPath == "" {
		return parsed, errors.New("--config is required")
	}
	if parsed.action == "" {
		return parsed, errors.New("action is required (status, start, run, log)")
	}
	return parsed, nil
}

func writeJSON(w io.Writer, value any) error {
	enc := json.NewEncoder(w)
	enc.SetEscapeHTML(false)
	return enc.Encode(value)
}

func main() {
	syscall.Umask(0o077)
	args, err := parseCLIArgs(os.Args[1:])
	if err != nil {
		_, _ = fmt.Fprintln(os.Stderr, err)
		os.Exit(2)
	}
	rawCfg, err := os.ReadFile(args.configPath)
	if err != nil {
		_, _ = fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	var cfg Config
	if err := json.Unmarshal(rawCfg, &cfg); err != nil {
		_, _ = fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	rebuilder, err := NewDarwinRebuilder(cfg, args.configPath, "")
	if err != nil {
		_, _ = fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	switch args.action {
	case "status":
		if err := writeJSON(os.Stdout, rebuilder.Status()); err != nil {
			_, _ = fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
	case "start":
		res, err := rebuilder.Start(args.allowClean)
		if err != nil {
			_, _ = fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		if err := writeJSON(os.Stdout, res); err != nil {
			_, _ = fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
	case "run":
		rc, err := rebuilder.Run(args.readyFD, args.allowClean)
		if err != nil {
			if errors.Is(err, syscall.EWOULDBLOCK) || errors.Is(err, syscall.EAGAIN) {
				_ = writeJSON(os.Stdout, map[string]any{"started": false, "busy": true})
				os.Exit(0)
			}
			_, _ = fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		os.Exit(rc)
	case "log":
		os.Exit(rebuilder.ShowLog(os.Stdout, os.Stderr))
	}
}

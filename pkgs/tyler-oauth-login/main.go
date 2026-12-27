// tyler-oauth-login captures a local CLI tool's loopback OAuth URL over a
// private 0600 Unix socket (via $BROWSER and an xdg-open shim) and drives the
// login through Tyler's shared desktop task + blind Agent Vault steps.
// Never logs raw OAuth URLs, query parameters, codes, or tokens.
package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const captureSockEnv = "TYLER_OAUTH_CAPTURE_SOCKET"

type config struct {
	profile       string
	account       string
	app           string
	label         string
	timeout       time.Duration
	mcpBin        string
	maxSteps      int
	urlFromOutput bool
	cmdArgs       []string
}

type result struct {
	Status  string `json:"status"`
	Profile string `json:"profile,omitempty"`
	Reason  string `json:"reason,omitempty"`
	Origin  string `json:"origin,omitempty"`
	Steps   int    `json:"steps,omitempty"`
	Detail  string `json:"detail,omitempty"`
}

type hint struct {
	ID    int
	Tag   string
	Label string
}

type parsedObservation struct {
	URL         string
	Origin      string
	Title       string
	Hints       []hint
	VisibleText string
}

var (
	urlAttrRe  = regexp.MustCompile(`<untrusted_page_content\s+url="([^"]+)"`)
	titleRe    = regexp.MustCompile(`title="([^"]*)"`)
	hintLineRe = regexp.MustCompile(`^\[(\d+)\]\s+<([^>]+)>\s*(?:"([^"]*)")?`)
	redactQRe  = regexp.MustCompile(`(https?://[^\s"'<>?]+)\?[^\s"'<>]+`)
)

func main() {
	if sock := os.Getenv(captureSockEnv); sock != "" {
		if err := runBrowserCapture(sock, os.Args[1:]); err != nil {
			fmt.Fprintf(os.Stderr, "tyler-oauth-login: %v\n", err)
			os.Exit(1)
		}
		return
	}
	os.Exit(runCLI(os.Args[1:], os.Stdout, os.Stderr))
}

func runBrowserCapture(sockPath string, args []string) error {
	var raw string
	for _, a := range args {
		if strings.HasPrefix(a, "https://") || strings.HasPrefix(a, "http://") {
			raw = a
			break
		}
	}
	if raw == "" {
		return errors.New("no URL argument received")
	}
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || u.Host == "" || strings.ContainsAny(raw, "\r\n") {
		return errors.New("refused non-HTTPS or malformed OAuth URL")
	}
	conn, err := net.DialTimeout("unix", sockPath, 5*time.Second)
	if err != nil {
		return err
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
	_, err = io.WriteString(conn, raw+"\n")
	return err
}

func resolveProfile(flagVal, cwd, home string) (string, error) {
	switch strings.TrimSpace(strings.ToLower(flagVal)) {
	case "work", "automation-work":
		return "work", nil
	case "personal", "automation-personal":
		return "personal", nil
	case "":
		cleanCwd := filepath.Clean(cwd)
		workRoot := filepath.Join(home, "projects", "work")
		personalRoot := filepath.Join(home, "projects", "personal")
		if cleanCwd == workRoot || strings.HasPrefix(cleanCwd, workRoot+string(filepath.Separator)) {
			return "work", nil
		}
		if cleanCwd == personalRoot || strings.HasPrefix(cleanCwd, personalRoot+string(filepath.Separator)) {
			return "personal", nil
		}
		return "", errors.New("specify --profile work|personal (cannot infer from current directory)")
	default:
		return "", fmt.Errorf("invalid --profile %q (expected work or personal)", flagVal)
	}
}

func redactOutput(s string) string {
	return redactQRe.ReplaceAllString(s, "$1?[REDACTED]")
}

func writeJSON(w io.Writer, r result) {
	enc := json.NewEncoder(w)
	_ = enc.Encode(r)
}

func parseArgs(args []string, cwd, home string) (config, error) {
	fs := flag.NewFlagSet("tyler-oauth-login", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	var cfg config
	fs.StringVar(&cfg.profile, "profile", "", "automation profile: work or personal")
	fs.StringVar(&cfg.account, "account", "", "expected account email/label on chooser and consent screens")
	fs.StringVar(&cfg.app, "app", "", "expected OAuth application name substring on consent screen")
	fs.StringVar(&cfg.label, "label", "", "desktop task label")
	fs.DurationVar(&cfg.timeout, "timeout", 120*time.Second, "overall timeout")
	fs.StringVar(&cfg.mcpBin, "mcp-bin", "tyler-mcp", "tyler-mcp binary path")
	fs.IntVar(&cfg.maxSteps, "max-steps", 12, "maximum automated browser steps")
	fs.BoolVar(&cfg.urlFromOutput, "url-from-output", false, "capture HTTPS loopback OAuth URL from command stdout/stderr when the CLI prints a link instead of invoking $BROWSER")
	if err := fs.Parse(args); err != nil {
		return cfg, err
	}
	cfg.cmdArgs = fs.Args()
	if len(cfg.cmdArgs) == 0 {
		return cfg, errors.New("usage: tyler-oauth-login [--profile work|personal] [--account email] [--app name] [--url-from-output] -- <command> [args...]")
	}
	p, err := resolveProfile(cfg.profile, cwd, home)
	if err != nil {
		return cfg, err
	}
	cfg.profile = p
	if cfg.label == "" {
		cfg.label = "OAuth " + filepath.Base(cfg.cmdArgs[0])
		if len(cfg.label) > 64 {
			cfg.label = cfg.label[:64]
		}
	}
	if cfg.maxSteps < 1 {
		cfg.maxSteps = 12
	}
	return cfg, nil
}

func runCLI(args []string, stdout, stderr io.Writer) int {
	cwd, _ := os.Getwd()
	home, _ := os.UserHomeDir()
	cfg, err := parseArgs(args, cwd, home)
	if err != nil {
		writeJSON(stdout, result{Status: "invalid_args", Reason: err.Error()})
		return 2
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	ctx, cancel := context.WithTimeout(ctx, cfg.timeout)
	defer cancel()

	res, code := execute(ctx, cfg)
	writeJSON(stdout, res)
	if code != 0 && res.Detail != "" {
		fmt.Fprintln(stderr, redactOutput(res.Detail))
	}
	return code
}

func randomHex(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

type urlCapturingWriter struct {
	mu      sync.Mutex
	buf     bytes.Buffer
	capture bool
	urlCh   chan<- string
	sent    bool
}

func (w *urlCapturingWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	n, err := w.buf.Write(p)
	if w.capture && !w.sent && w.urlCh != nil {
		if u := extractLoopbackOAuthURL(w.buf.String()); u != "" {
			w.sent = true
			select {
			case w.urlCh <- u:
			default:
			}
		}
	}
	return n, err
}

func (w *urlCapturingWriter) String() string {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.buf.String()
}

func isLoopbackURL(raw string) bool {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "http" || u.Port() == "" {
		return false
	}
	host := strings.ToLower(u.Hostname())
	return host == "127.0.0.1" || host == "localhost" || host == "::1"
}

func extractLoopbackOAuthURL(output string) string {
	for _, tok := range strings.Fields(output) {
		idx := strings.Index(tok, "https://")
		if idx < 0 {
			continue
		}
		candidate := strings.TrimRight(tok[idx:], ")>.,\"';")
		u, err := url.Parse(candidate)
		if err != nil || u.Scheme != "https" || u.Host == "" || strings.ContainsAny(candidate, "\r\n") {
			continue
		}
		redirect := u.Query().Get("redirect_uri")
		if redirect != "" && isLoopbackURL(redirect) {
			return candidate
		}
	}
	return ""
}

func execute(ctx context.Context, cfg config) (result, int) {
	tmpDir, err := os.MkdirTemp("", "tyler-oauth-")
	if err != nil {
		return result{Status: "error", Profile: cfg.profile, Reason: "tempdir_failed"}, 1
	}
	defer os.RemoveAll(tmpDir)
	_ = os.Chmod(tmpDir, 0700)

	sockPath := filepath.Join(tmpDir, "capture.sock")
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		return result{Status: "error", Profile: cfg.profile, Reason: "socket_failed"}, 1
	}
	defer ln.Close()
	_ = os.Chmod(sockPath, 0600)

	selfExe, err := os.Executable()
	if err != nil {
		return result{Status: "error", Profile: cfg.profile, Reason: "executable_path_failed"}, 1
	}
	binDir := filepath.Join(tmpDir, "bin")
	if err := os.MkdirAll(binDir, 0700); err != nil {
		return result{Status: "error", Profile: cfg.profile, Reason: "shim_dir_failed"}, 1
	}
	_ = os.Symlink(selfExe, filepath.Join(binDir, "xdg-open"))

	urlCh := make(chan string, 1)
	go func() {
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
		line, err := bufio.NewReader(io.LimitReader(conn, 16384)).ReadString('\n')
		if err != nil {
			return
		}
		u := strings.TrimSpace(line)
		if strings.HasPrefix(u, "https://") {
			select {
			case urlCh <- u:
			default:
			}
		}
	}()

	cmd := exec.CommandContext(ctx, cfg.cmdArgs[0], cfg.cmdArgs[1:]...)
	childOut := &urlCapturingWriter{capture: cfg.urlFromOutput, urlCh: urlCh}
	cmd.Stdout = childOut
	cmd.Stderr = childOut
	cmd.Env = append(
		filterEnv(os.Environ(), "BROWSER", "PATH", captureSockEnv),
		"BROWSER="+selfExe,
		captureSockEnv+"="+sockPath,
		"PATH="+binDir+":"+os.Getenv("PATH"),
	)
	if err := cmd.Start(); err != nil {
		return result{Status: "error", Profile: cfg.profile, Reason: "command_start_failed", Detail: err.Error()}, 1
	}

	childDone := make(chan error, 1)
	go func() { childDone <- cmd.Wait() }()
	defer func() {
		if cmd.Process != nil {
			_ = cmd.Process.Signal(syscall.SIGTERM)
		}
	}()

	var oauthURL string
	detachedCallback := false
	select {
	case err := <-childDone:
		if cfg.urlFromOutput {
			if u := extractLoopbackOAuthURL(childOut.String()); u != "" {
				oauthURL = u
				detachedCallback = true
				break
			}
		}
		if err == nil {
			return result{Status: "authenticated", Profile: cfg.profile, Reason: "already_completed"}, 0
		}
		return result{Status: "failed", Profile: cfg.profile, Reason: "command_exited_before_oauth", Detail: redactOutput(childOut.String())}, 1
	case u := <-urlCh:
		oauthURL = u
		if cfg.urlFromOutput {
			detachedCallback = true
		}
	case <-time.After(25 * time.Second):
		return result{Status: "timeout", Profile: cfg.profile, Reason: "oauth_url_not_captured", Detail: redactOutput(childOut.String())}, 1
	case <-ctx.Done():
		return result{Status: "timeout", Profile: cfg.profile, Reason: "context_cancelled"}, 1
	}

	taskKey := fmt.Sprintf("tyler-oauth-%d-%s", os.Getpid(), randomHex(6))
	mcp := &mcpClient{bin: cfg.mcpBin, profile: "automation-" + cfg.profile, taskKey: taskKey}

	startRaw, err := mcp.call(ctx, "desktop_task", map[string]any{
		"op":    "start",
		"label": cfg.label,
		"url":   oauthURL,
	})
	if err != nil {
		return result{Status: "error", Profile: cfg.profile, Reason: "desktop_task_start_failed", Detail: redactOutput(err.Error())}, 1
	}
	defer func() {
		finCtx, finCancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer finCancel()
		_, _ = mcp.call(finCtx, "desktop_task", map[string]any{"op": "finish"})
	}()

	var started struct {
		TabID int `json:"tab_id"`
	}
	if err := json.Unmarshal(startRaw, &started); err != nil || started.TabID < 1 {
		return result{Status: "error", Profile: cfg.profile, Reason: "invalid_desktop_task_response"}, 1
	}

	var waitChild <-chan error = childDone
	if detachedCallback {
		waitChild = nil
	}
	res, code := driveOAuth(ctx, cfg, mcp, started.TabID, waitChild)
	if code != 0 && res.Detail == "" {
		res.Detail = redactOutput(childOut.String())
	}
	return res, code
}

func filterEnv(env []string, drop ...string) []string {
	out := make([]string, 0, len(env))
	for _, entry := range env {
		key, _, _ := strings.Cut(entry, "=")
		skip := false
		for _, d := range drop {
			if key == d {
				skip = true
				break
			}
		}
		if !skip {
			out = append(out, entry)
		}
	}
	return out
}

type mcpCaller interface {
	call(ctx context.Context, tool string, args map[string]any) ([]byte, error)
}

type mcpClient struct {
	bin     string
	profile string
	taskKey string
}

func (m *mcpClient) call(ctx context.Context, tool string, args map[string]any) ([]byte, error) {
	payload, err := json.Marshal(args)
	if err != nil {
		return nil, err
	}
	cmd := exec.CommandContext(ctx, m.bin, "--profile", m.profile, "--auto-spawn", "--background", "call", tool, string(payload))
	cmd.Env = append(filterEnv(os.Environ(), "TYLER_TASK_KEY"), "TYLER_TASK_KEY="+m.taskKey)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return nil, fmt.Errorf("%s failed: %s", tool, redactOutput(strings.TrimSpace(string(out))))
	}
	return out, nil
}

func parseObservation(raw []byte) (parsedObservation, error) {
	var envelope struct {
		Observation string `json:"observation"`
	}
	if err := json.Unmarshal(raw, &envelope); err != nil || envelope.Observation == "" {
		return parsedObservation{}, errors.New("invalid observe_page response")
	}
	text := envelope.Observation
	var obs parsedObservation
	if m := urlAttrRe.FindStringSubmatch(text); len(m) == 2 {
		obs.URL = m[1]
		if u, err := url.Parse(obs.URL); err == nil && u.Scheme != "" && u.Host != "" {
			obs.Origin = u.Scheme + "://" + u.Host
		}
	}
	if m := titleRe.FindStringSubmatch(text); len(m) == 2 {
		obs.Title = m[1]
	}
	inHints := false
	inVisible := false
	var visLines []string
	for _, line := range strings.Split(text, "\n") {
		if line == "interactive_elements:" {
			inHints = true
			inVisible = false
			continue
		}
		if line == "visible_text:" {
			inHints = false
			inVisible = true
			continue
		}
		if strings.HasPrefix(line, "</untrusted_page_content>") {
			break
		}
		if inHints {
			if m := hintLineRe.FindStringSubmatch(line); len(m) >= 3 {
				id, err := strconv.Atoi(m[1])
				if err == nil {
					obs.Hints = append(obs.Hints, hint{ID: id, Tag: m[2], Label: m[3]})
				}
			}
		} else if inVisible {
			visLines = append(visLines, line)
		}
	}
	obs.VisibleText = strings.Join(visLines, "\n")
	return obs, nil
}

func driveOAuth(ctx context.Context, cfg config, mcp mcpCaller, tabID int, childDone <-chan error) (result, int) {
	usedVaultStep := map[string]bool{}
	consentClicked := false
	consentHydrateRetries := 0
	disambigClicked := false
	chooserClicked := false

	for step := 1; step <= cfg.maxSteps; step++ {
		select {
		case err := <-childDone:
			if err == nil {
				return result{Status: "authenticated", Profile: cfg.profile, Steps: step - 1}, 0
			}
			return result{Status: "failed", Profile: cfg.profile, Reason: "command_failed", Steps: step - 1}, 1
		case <-ctx.Done():
			return result{Status: "timeout", Profile: cfg.profile, Reason: "context_cancelled", Steps: step - 1}, 1
		default:
		}

		var obsRaw []byte
		var err error
		for attempt := 0; attempt < 3; attempt++ {
			obsRaw, err = mcp.call(ctx, "observe_page", map[string]any{"tab_id": tabID})
			if err == nil {
				break
			}
			sleepStep(ctx, 400*time.Millisecond)
		}
		if err != nil {
			return result{Status: "error", Profile: cfg.profile, Reason: "observe_failed", Steps: step, Detail: redactOutput(err.Error())}, 1
		}
		obs, err := parseObservation(obsRaw)
		if err != nil {
			return result{Status: "error", Profile: cfg.profile, Reason: "parse_observation_failed", Steps: step}, 1
		}

		lowerText := strings.ToLower(obs.VisibleText)
		lowerURL := strings.ToLower(obs.URL)

		// 1. Success landing page: wait for child CLI process to finish loopback exchange
		// (or return immediately when detachedCallback set childDone to nil).
		if isAuthSuccessPage(lowerURL, lowerText) {
			if childDone == nil {
				return result{Status: "authenticated", Profile: cfg.profile, Origin: obs.Origin, Steps: step}, 0
			}
			select {
			case err := <-childDone:
				if err == nil {
					return result{Status: "authenticated", Profile: cfg.profile, Origin: obs.Origin, Steps: step}, 0
				}
				return result{Status: "failed", Profile: cfg.profile, Reason: "command_failed_after_callback", Origin: obs.Origin, Steps: step}, 1
			case <-time.After(15 * time.Second):
				return result{Status: "timeout", Profile: cfg.profile, Reason: "command_did_not_exit_after_callback", Origin: obs.Origin, Steps: step}, 1
			case <-ctx.Done():
				return result{Status: "timeout", Profile: cfg.profile, Reason: "context_cancelled", Steps: step}, 1
			}
		}

		// 2. Shadow account disambiguation (Workspace vs Personal).
		if strings.Contains(lowerURL, "/shadowdisambiguate") && !disambigClicked {
			target := "personal google account"
			if cfg.profile == "work" {
				target = "google workspace account"
			}
			if id, ok := findHintContains(obs.Hints, target); ok {
				disambigClicked = true
				if _, err := mcp.call(ctx, "click_hint", map[string]any{"tab_id": tabID, "hint_id": id}); err != nil {
					return result{Status: "error", Profile: cfg.profile, Reason: "disambiguation_click_failed", Origin: obs.Origin, Steps: step}, 1
				}
				sleepStep(ctx, 400*time.Millisecond)
				continue
			}
		}

		// 3. WebAuthn passkey challenge.
		if strings.Contains(lowerURL, "/challenge/pk") || strings.Contains(lowerText, "complete sign-in using your passkey") || strings.Contains(lowerText, "use your passkey") {
			if usedVaultStep["passkey"] {
				// Google's server may still be validating the WebAuthn assertion; wait before declaring stuck.
				if waitLeftURL(ctx, mcp, tabID, "/challenge/pk", 6*time.Second) {
					continue
				}
				return result{Status: "needs_attention", Profile: cfg.profile, Reason: "passkey_challenge_persisted", Origin: obs.Origin, Steps: step}, 1
			}
			var status, reason, detail string
			var ok bool
			passkeyBtnClicked := false
			for attempt := 0; attempt < 4; attempt++ {
				status, reason, detail, ok = runVaultLoginStep(ctx, mcp, tabID, "passkey")
				if ok {
					break
				}
				low := strings.ToLower(reason + " " + detail)
				if strings.Contains(low, "no_pending_webauthn_prompt") ||
					strings.Contains(low, "no pending webauthn") ||
					strings.Contains(low, "no available passkey request") {
					if !passkeyBtnClicked && strings.Contains(low, "no available passkey request") {
						if id, found := findPasskeyTriggerButton(obs.Hints, strings.Contains(lowerURL, "/challenge/pk")); found {
							passkeyBtnClicked = true
							if _, err := mcp.call(ctx, "click_hint", map[string]any{"tab_id": tabID, "hint_id": id}); err != nil {
								return result{Status: "error", Profile: cfg.profile, Reason: "passkey_trigger_click_failed", Origin: obs.Origin, Steps: step}, 1
							}
						}
					}
					sleepStep(ctx, 500*time.Millisecond)
					continue
				}
				break
			}
			usedVaultStep["passkey"] = true
			if !ok {
				return result{Status: "needs_attention", Profile: cfg.profile, Reason: firstNonEmpty(reason, status, "passkey_failed"), Origin: obs.Origin, Steps: step, Detail: detail}, 1
			}
			_ = waitLeftURL(ctx, mcp, tabID, "/challenge/pk", 6*time.Second)
			continue
		}

		// 4. OAuth consent screen.
		if isOAuthConsentPage(lowerURL, lowerText) {
			if consentClicked {
				sleepStep(ctx, 500*time.Millisecond)
				continue
			}
			consentID, hasConsentBtn := findConsentButton(obs.Hints)
			if (!hasConsentBtn || strings.TrimSpace(obs.VisibleText) == "") && consentHydrateRetries < 3 {
				consentHydrateRetries++
				sleepStep(ctx, 500*time.Millisecond)
				continue
			}
			if cfg.app != "" && !matchesConsentApp(obs, cfg.app) {
				detail := fmt.Sprintf("expected_app=%q visible_text_empty=%t title=%q", cfg.app, strings.TrimSpace(obs.VisibleText) == "", obs.Title)
				return result{Status: "needs_attention", Profile: cfg.profile, Reason: "consent_app_mismatch", Origin: obs.Origin, Steps: step, Detail: detail}, 1
			}
			if cfg.account != "" && !strings.Contains(lowerText, strings.ToLower(cfg.account)) {
				return result{Status: "needs_attention", Profile: cfg.profile, Reason: "consent_account_mismatch", Origin: obs.Origin, Steps: step}, 1
			}
			if hasConsentBtn {
				consentClicked = true
				if _, err := mcp.call(ctx, "click_hint", map[string]any{"tab_id": tabID, "hint_id": consentID}); err != nil {
					return result{Status: "error", Profile: cfg.profile, Reason: "consent_click_failed", Origin: obs.Origin, Steps: step}, 1
				}
				sleepStep(ctx, 600*time.Millisecond)
				continue
			}
		}

		// 5. Account chooser (signed-in account picker).
		if strings.Contains(lowerURL, "/accountchooser") || strings.Contains(lowerText, "choose an account") {
			if chooserClicked {
				sleepStep(ctx, 400*time.Millisecond)
				continue
			}
			id, reason := pickAccountHint(obs.Hints, cfg.account)
			if id < 1 {
				return result{Status: "needs_attention", Profile: cfg.profile, Reason: reason, Origin: obs.Origin, Steps: step}, 1
			}
			chooserClicked = true
			if _, err := mcp.call(ctx, "click_hint", map[string]any{"tab_id": tabID, "hint_id": id}); err != nil {
				return result{Status: "error", Profile: cfg.profile, Reason: "account_click_failed", Origin: obs.Origin, Steps: step}, 1
			}
			sleepStep(ctx, 500*time.Millisecond)
			continue
		}

		// 6. Standard blind login / password_step / totp form steps.
		if vaultStep := detectFormStep(obs); vaultStep != "" {
			if usedVaultStep[vaultStep] {
				return result{Status: "needs_attention", Profile: cfg.profile, Reason: vaultStep + "_persisted", Origin: obs.Origin, Steps: step}, 1
			}
			usedVaultStep[vaultStep] = true
			if status, reason, detail, ok := runVaultLoginStep(ctx, mcp, tabID, vaultStep); !ok {
				return result{Status: "needs_attention", Profile: cfg.profile, Reason: firstNonEmpty(reason, status, vaultStep+"_failed"), Origin: obs.Origin, Steps: step, Detail: detail}, 1
			}
			sleepStep(ctx, 500*time.Millisecond)
			continue
		}

		// Brief pause for redirects / SPA transitions before retrying observe_page.
		sleepStep(ctx, 500*time.Millisecond)
	}

	select {
	case err := <-childDone:
		if err == nil {
			return result{Status: "authenticated", Profile: cfg.profile, Steps: cfg.maxSteps}, 0
		}
	default:
	}
	return result{Status: "needs_attention", Profile: cfg.profile, Reason: "max_steps_reached", Steps: cfg.maxSteps}, 1
}

func runVaultLoginStep(ctx context.Context, mcp mcpCaller, tabID int, step string) (string, string, string, bool) {
	raw, err := mcp.call(ctx, "request_vault_login", map[string]any{
		"tab_id": tabID,
		"step":   step,
	})
	if err != nil {
		msg := redactOutput(err.Error())
		if strings.Contains(strings.ToLower(msg), "agent vault locked") {
			return "locked", "vault_locked", msg, false
		}
		return "error", "request_vault_login_failed", msg, false
	}
	var resp struct {
		Status  string `json:"status"`
		Reason  string `json:"reason"`
		Error   string `json:"error"`
		Message string `json:"message"`
	}
	if err := json.Unmarshal(raw, &resp); err != nil {
		return "error", "invalid_vault_response", "", false
	}
	ok := resp.Status == "filled_and_submitted" || resp.Status == "passkey_signed" || resp.Status == "filled"
	return resp.Status, resp.Reason, firstNonEmpty(resp.Error, resp.Message), ok
}

func isAuthSuccessPage(lowerURL, lowerText string) bool {
	if strings.Contains(lowerURL, "/auth_success") ||
		strings.Contains(lowerText, "you are now authenticated") ||
		strings.Contains(lowerText, "authentication successful") ||
		strings.Contains(lowerText, "you may close this window") {
		return true
	}
	return isLoopbackURL(lowerURL) && (strings.Contains(lowerText, "signed in") ||
		strings.Contains(lowerText, "you can close") ||
		strings.Contains(lowerText, "authentication complete") ||
		strings.Contains(lowerText, "authorization complete") ||
		strings.Contains(lowerText, "logged in") ||
		strings.Contains(lowerText, "success"))
}

func isOAuthConsentPage(lowerURL, lowerText string) bool {
	return strings.Contains(lowerURL, "/oauth/") && strings.Contains(lowerURL, "consent") ||
		strings.Contains(lowerText, "wants access to your google account") ||
		strings.Contains(lowerText, "wants to access your") ||
		strings.Contains(lowerText, "authorize application")
}

func normalizeMatchText(s string) string {
	s = strings.ToLower(s)
	s = strings.ReplaceAll(s, "-", " ")
	s = strings.ReplaceAll(s, "_", " ")
	return strings.Join(strings.Fields(s), " ")
}

func matchesConsentApp(obs parsedObservation, app string) bool {
	needle := normalizeMatchText(app)
	if needle == "" {
		return true
	}
	parts := make([]string, 0, 2+len(obs.Hints))
	parts = append(parts, obs.VisibleText, obs.Title)
	for _, h := range obs.Hints {
		if h.Label != "" {
			parts = append(parts, h.Label)
		}
	}
	return strings.Contains(normalizeMatchText(strings.Join(parts, " ")), needle)
}

func findPasskeyTriggerButton(hints []hint, isChallengePK bool) (int, bool) {
	patterns := []string{
		"use your passkey",
		"sign in with a passkey",
		"log in with a passkey",
		"try again",
	}
	if isChallengePK {
		patterns = append(patterns, "continue")
	}
	for _, want := range patterns {
		for _, h := range hints {
			tag := strings.ToLower(h.Tag)
			if !strings.Contains(tag, "button") && !strings.Contains(tag, "role=button") {
				continue
			}
			label := strings.ToLower(strings.TrimSpace(h.Label))
			if want == "continue" {
				if label == "continue" {
					return h.ID, true
				}
			} else if strings.Contains(label, want) {
				return h.ID, true
			}
		}
	}
	return 0, false
}

func findConsentButton(hints []hint) (int, bool) {
	for _, want := range []string{"allow", "authorize", "continue", "accept"} {
		for _, h := range hints {
			if strings.Contains(h.Tag, "button") && strings.EqualFold(strings.TrimSpace(h.Label), want) {
				return h.ID, true
			}
		}
	}
	return 0, false
}

func findHintContains(hints []hint, substr string) (int, bool) {
	needle := strings.ToLower(substr)
	for _, h := range hints {
		if strings.Contains(strings.ToLower(h.Label), needle) {
			return h.ID, true
		}
	}
	return 0, false
}

func pickAccountHint(hints []hint, account string) (int, string) {
	var active, signedOut []hint
	useAnotherID := 0
	for _, h := range hints {
		tag := strings.ToLower(h.Tag)
		if !strings.Contains(tag, "role=link") && !strings.Contains(tag, "button") {
			continue
		}
		l := strings.ToLower(h.Label)
		if strings.Contains(l, "use another account") {
			useAnotherID = h.ID
			continue
		}
		if !strings.Contains(l, "@") {
			continue
		}
		if strings.Contains(l, "remove an account") || strings.Contains(l, "switch account") {
			continue
		}
		if strings.Contains(l, "signed out") {
			signedOut = append(signedOut, h)
			continue
		}
		active = append(active, h)
	}
	if account != "" {
		needle := strings.ToLower(strings.TrimSpace(account))
		for _, h := range active {
			if strings.Contains(strings.ToLower(h.Label), needle) {
				return h.ID, ""
			}
		}
		for _, h := range signedOut {
			if strings.Contains(strings.ToLower(h.Label), needle) {
				return h.ID, ""
			}
		}
		if useAnotherID > 0 {
			return useAnotherID, ""
		}
		return 0, "requested_account_not_found"
	}
	if len(active) == 1 {
		return active[0].ID, ""
	}
	if len(active) > 1 {
		return 0, "ambiguous_account_chooser"
	}
	if len(signedOut) == 1 {
		return signedOut[0].ID, ""
	}
	if useAnotherID > 0 {
		return useAnotherID, ""
	}
	return 0, "no_signed_in_account"
}

func detectFormStep(obs parsedObservation) string {
	hasPassword := false
	hasText := false
	hasOTP := false
	for _, h := range obs.Hints {
		tag := strings.ToLower(h.Tag)
		label := strings.ToLower(h.Label)
		if !strings.HasPrefix(tag, "input") {
			continue
		}
		if strings.Contains(tag, "type=password") || strings.Contains(tag, "sensitive-password") {
			hasPassword = true
		} else if strings.Contains(label, "code") || strings.Contains(label, "authenticator") || strings.Contains(label, "otp") {
			hasOTP = true
		} else if strings.Contains(tag, "type=text") || strings.Contains(tag, "type=email") || strings.Contains(tag, "role=textbox") {
			hasText = true
		}
	}
	switch {
	case hasOTP:
		return "totp"
	case hasPassword && !hasText:
		return "password_step"
	case hasText:
		return "login"
	default:
		return ""
	}
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if strings.TrimSpace(v) != "" {
			return v
		}
	}
	return ""
}

func waitLeftURL(ctx context.Context, mcp mcpCaller, tabID int, needle string, maxWait time.Duration) bool {
	deadline := time.Now().Add(maxWait)
	for time.Now().Before(deadline) {
		sleepStep(ctx, 400*time.Millisecond)
		if ctx.Err() != nil {
			return false
		}
		raw, err := mcp.call(ctx, "observe_page", map[string]any{"tab_id": tabID})
		if err != nil {
			continue
		}
		obs, err := parseObservation(raw)
		if err != nil {
			continue
		}
		if !strings.Contains(strings.ToLower(obs.URL), needle) {
			return true
		}
	}
	return false
}

func sleepStep(ctx context.Context, d time.Duration) {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
	case <-t.C:
	}
}

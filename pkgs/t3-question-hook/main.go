// t3-question-hook is a fail-open Antigravity PreToolUse hook that notifies
// Grok Bot (via t3-notify-grokbot on workstation) whenever a thread is about
// to block on user input (ask_question, interactive request_secret card, or
// interactive tern_interact elevate without passwordFile).
//
// Secret-bearing fields (such as value, password, or token) are structurally
// ignored and never stored, formatted, or emitted.
package main

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
	"unicode"
	"unicode/utf8"
)

const (
	defaultEnvID     = "58fedfc7-f5e9-4da0-970a-0aeee15d22c1"
	defaultTimeout   = 4 * time.Second
	maxStdinBytes    = 4 * 1024 * 1024
	maxMessageBytes  = 1500
	maxThreadNameLen = 120
	allowDecision    = "{\"decision\":\"allow\"}\n"
	sqliteTimeout    = 1 * time.Second
	maxCaptureBytes  = 64 * 1024
)

// nonEmptyStringPresent records only whether a JSON string field is present
// and non-whitespace, discarding the raw value immediately during unmarshaling.
type nonEmptyStringPresent bool

func (p *nonEmptyStringPresent) UnmarshalJSON(data []byte) error {
	var s string
	if err := json.Unmarshal(data, &s); err != nil {
		// Ignore non-string/null values without failing metadata parsing.
		*p = false
		return nil
	}
	*p = nonEmptyStringPresent(strings.TrimSpace(s) != "")
	return nil
}

type hookInput struct {
	ToolCall struct {
		Name string          `json:"name"`
		Args json.RawMessage `json:"args"`
	} `json:"toolCall"`
	CWD            string   `json:"cwd"`
	WorkspacePaths []string `json:"workspacePaths"`
}

type t3ToolCallEnvelope struct {
	Name      string          `json:"name"`
	Arguments json.RawMessage `json:"arguments"`
}

type callMCPToolEnvelope struct {
	ServerName string          `json:"ServerName"`
	ToolName   string          `json:"ToolName"`
	Arguments  json.RawMessage `json:"Arguments"`
}

type askQuestionMeta struct {
	Question  string `json:"question"`
	Questions []struct {
		Question string `json:"question"`
	} `json:"questions"`
}

type requestSecretMeta struct {
	Label  string `json:"label"`
	Reason string `json:"reason"`
	Fields []struct {
		Label string `json:"label"`
	} `json:"fields"`
	Value nonEmptyStringPresent `json:"value"`
}

type elevateMeta struct {
	Reason       string                `json:"reason"`
	PasswordFile nonEmptyStringPresent `json:"passwordFile"`
}

type promptEvent struct {
	Kind   string
	Detail string
}

type config struct {
	envID              string
	notifier           string
	secretFile         string
	secretFileExplicit bool
	sqliteBin          string
	dbPath             string
	timeout            time.Duration
	dryRun             bool
}

func defaultConfig() config {
	home, _ := os.UserHomeDir()
	notifier := ""
	if home != "" {
		notifier = filepath.Join(home, ".local", "bin", "t3-notify-grokbot")
	}

	secretFile := strings.TrimSpace(os.Getenv("GROKBOT_WEBHOOK_SECRET_FILE"))
	if secretFile == "" && home != "" {
		secretFile = filepath.Join(home, ".config", "grokbot", "t3-webhook-secret")
	}

	t3Home := strings.TrimSpace(os.Getenv("T3CODE_HOME"))
	if t3Home == "" && home != "" {
		t3Home = filepath.Join(home, ".t3")
	}
	dbPath := ""
	if t3Home != "" {
		dbPath = filepath.Join(t3Home, "userdata", "statev2.sqlite")
	}

	return config{
		envID:      defaultEnvID,
		notifier:   notifier,
		secretFile: secretFile,
		sqliteBin:  "sqlite3",
		dbPath:     dbPath,
		timeout:    defaultTimeout,
	}
}

func parseConfig(args []string) (config, bool) {
	cfg := defaultConfig()
	fs := flag.NewFlagSet("t3-question-hook", flag.ContinueOnError)
	fs.SetOutput(io.Discard)

	secretFlag := ""
	fs.StringVar(&cfg.envID, "env-id", cfg.envID, "T3 environment ID for thread links")
	fs.StringVar(&cfg.notifier, "notifier", cfg.notifier, "path to t3-notify-grokbot binary")
	fs.StringVar(&secretFlag, "secret-file", "", "path to webhook signing secret file")
	fs.StringVar(&cfg.sqliteBin, "sqlite-bin", cfg.sqliteBin, "path or name of sqlite3 binary")
	fs.StringVar(&cfg.dbPath, "db-path", cfg.dbPath, "path to T3 statev2.sqlite database")
	fs.DurationVar(&cfg.timeout, "timeout", cfg.timeout, "notifier execution timeout")
	fs.BoolVar(&cfg.dryRun, "dry-run", false, "pass --dry-run to notifier and log summary to stderr")

	if err := fs.Parse(args); err != nil {
		return cfg, false
	}
	if strings.TrimSpace(secretFlag) != "" {
		cfg.secretFile = strings.TrimSpace(secretFlag)
		cfg.secretFileExplicit = true
	}
	if strings.TrimSpace(cfg.envID) == "" {
		cfg.envID = defaultEnvID
	}
	if cfg.timeout <= 0 {
		cfg.timeout = defaultTimeout
	}
	return cfg, true
}

func extractPromptEvent(raw []byte) (promptEvent, string, bool) {
	var in hookInput
	if err := json.Unmarshal(raw, &in); err != nil || strings.TrimSpace(in.ToolCall.Name) == "" {
		return promptEvent{}, "", false
	}

	project := strings.TrimSpace(in.CWD)
	if project == "" && len(in.WorkspacePaths) > 0 {
		project = strings.TrimSpace(in.WorkspacePaths[0])
	}
	if project == "" {
		if cwd, err := os.Getwd(); err == nil {
			project = cwd
		} else {
			project = "."
		}
	}

	name := in.ToolCall.Name
	switch name {
	case "ask_question":
		ev, ok := parseAskQuestion(in.ToolCall.Args)
		return ev, project, ok

	case "request_secret", "mcp_t3-code_request_secret", "mcp__t3-code__request_secret":
		ev, ok := parseRequestSecret(in.ToolCall.Args)
		return ev, project, ok

	case "mcp_t3-code_tool_call":
		var env t3ToolCallEnvelope
		if err := json.Unmarshal(in.ToolCall.Args, &env); err != nil {
			return promptEvent{}, project, false
		}
		if env.Name == "request_secret" {
			ev, ok := parseRequestSecret(env.Arguments)
			return ev, project, ok
		}
		return promptEvent{}, project, false

	case "tern_interact_elevate":
		ev, ok := parseElevate(in.ToolCall.Args)
		return ev, project, ok

	case "call_mcp_tool":
		var env callMCPToolEnvelope
		if err := json.Unmarshal(in.ToolCall.Args, &env); err != nil {
			return promptEvent{}, project, false
		}
		if env.ServerName == "t3-code" && env.ToolName == "request_secret" {
			ev, ok := parseRequestSecret(env.Arguments)
			return ev, project, ok
		}
		if env.ServerName == "tern_interact" && env.ToolName == "elevate" {
			ev, ok := parseElevate(env.Arguments)
			return ev, project, ok
		}
		return promptEvent{}, project, false

	default:
		return promptEvent{}, project, false
	}
}

func parseAskQuestion(raw json.RawMessage) (promptEvent, bool) {
	var meta askQuestionMeta
	_ = json.Unmarshal(raw, &meta)

	detail := ""
	for _, q := range meta.Questions {
		if t := sanitizeInline(q.Question); t != "" {
			detail = t
			break
		}
	}
	if detail == "" {
		detail = sanitizeInline(meta.Question)
	}
	if detail == "" {
		detail = "user input needed"
	}
	return promptEvent{Kind: "question", Detail: detail}, true
}

func parseRequestSecret(raw json.RawMessage) (promptEvent, bool) {
	var meta requestSecretMeta
	_ = json.Unmarshal(raw, &meta)

	// Skip inline-pasted secrets (no interactive user card is displayed).
	if bool(meta.Value) {
		return promptEvent{}, false
	}

	label := sanitizeInline(meta.Label)
	reason := sanitizeInline(meta.Reason)
	var fieldLabels []string
	for _, f := range meta.Fields {
		if fl := sanitizeInline(f.Label); fl != "" {
			fieldLabels = append(fieldLabels, fl)
		}
	}

	detail := ""
	switch {
	case label != "" && reason != "":
		detail = label + " — " + reason
	case label != "":
		detail = label
	case reason != "":
		detail = reason
	}
	if len(fieldLabels) > 0 {
		fl := strings.Join(fieldLabels, ", ")
		if detail != "" {
			detail += " [fields: " + fl + "]"
		} else {
			detail = "fields: " + fl
		}
	}
	if detail == "" {
		detail = "secret input needed"
	}
	return promptEvent{Kind: "secret_request", Detail: detail}, true
}

func parseElevate(raw json.RawMessage) (promptEvent, bool) {
	var meta elevateMeta
	_ = json.Unmarshal(raw, &meta)

	// Skip non-interactive calls that already supply a password file path.
	if bool(meta.PasswordFile) {
		return promptEvent{}, false
	}

	detail := sanitizeInline(meta.Reason)
	if detail == "" {
		detail = "interactive privilege elevation"
	}
	return promptEvent{Kind: "elevate", Detail: detail}, true
}

func sanitizeInline(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	lastSpace := true
	for _, r := range s {
		if unicode.IsSpace(r) || unicode.IsControl(r) {
			if !lastSpace {
				b.WriteByte(' ')
				lastSpace = true
			}
			continue
		}
		b.WriteRune(r)
		lastSpace = false
	}
	return strings.TrimSpace(b.String())
}

func sanitizeLinkLabel(s string) string {
	replacer := strings.NewReplacer("[", "", "]", "")
	return sanitizeInline(replacer.Replace(s))
}

func truncateUTF8(s string, maxBytes int) string {
	if maxBytes <= 0 {
		return ""
	}
	if len(s) <= maxBytes {
		return s
	}
	if maxBytes <= 3 {
		return s[:maxBytes]
	}
	limit := maxBytes - 3
	for limit > 0 && !utf8.RuneStart(s[limit]) {
		limit--
	}
	return strings.TrimRight(s[:limit], " ") + "..."
}

func resolveThreadID() string {
	if tid := strings.TrimSpace(os.Getenv("T3CODE_THREAD_ID")); tid != "" {
		return tid
	}
	if tid := strings.TrimSpace(os.Getenv("T3_THREAD_ID")); tid != "" {
		return tid
	}
	return "unknown"
}

func escapeSQLiteURIPath(path string) string {
	var b strings.Builder
	b.Grow(len(path))
	for i := range len(path) {
		switch path[i] {
		case '%':
			b.WriteString("%25")
		case '?':
			b.WriteString("%3f")
		case '#':
			b.WriteString("%23")
		default:
			b.WriteByte(path[i])
		}
	}
	return b.String()
}

func configureCommandTimeout(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error {
		if cmd.Process == nil {
			return nil
		}
		return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
	}
	cmd.WaitDelay = 250 * time.Millisecond
}

func lookupThreadTitle(ctx context.Context, cfg config, threadID string) string {
	if threadID == "" || threadID == "unknown" || cfg.dbPath == "" || cfg.sqliteBin == "" {
		return ""
	}
	info, err := os.Stat(cfg.dbPath)
	if err != nil || info.IsDir() {
		return ""
	}

	queryCtx, cancel := context.WithTimeout(ctx, sqliteTimeout)
	defer cancel()

	// Hex-encode threadID so the query is immune to SQL or dot-command injection.
	hexID := hex.EncodeToString([]byte(threadID))
	query := "SELECT title FROM orchestration_v2_projection_threads WHERE thread_id = CAST(X'" + hexID + "' AS TEXT) LIMIT 1;"
	uri := "file:" + escapeSQLiteURIPath(cfg.dbPath) + "?mode=ro"

	cmd := exec.CommandContext(
		queryCtx,
		cfg.sqliteBin,
		"-noinit",
		"-readonly",
		"-batch",
		"-noheader",
		uri,
		"-cmd", ".timeout 300",
		query,
	)
	var out boundedBuffer
	out.limit = 4096
	cmd.Stdout = &out
	cmd.Stderr = io.Discard
	configureCommandTimeout(cmd)
	if err := cmd.Run(); err != nil {
		return ""
	}
	title := sanitizeInline(out.String())
	if title == "" {
		return ""
	}
	return title
}

func resolveThreadName(ctx context.Context, cfg config, threadID, project string) string {
	if title := lookupThreadTitle(ctx, cfg, threadID); title != "" {
		return title
	}
	if project != "" {
		base := sanitizeInline(filepath.Base(filepath.Clean(project)))
		if base != "" && base != "." && base != "/" {
			return base
		}
	}
	if threadID != "" {
		return sanitizeInline(threadID)
	}
	return "unknown"
}

func formatMessage(threadName, envID, threadID string, ev promptEvent) string {
	name := truncateUTF8(sanitizeInline(threadName), maxThreadNameLen)
	if name == "" {
		name = "unknown"
	}
	linkLabel := truncateUTF8(sanitizeLinkLabel(threadName), maxThreadNameLen)
	if linkLabel == "" {
		linkLabel = name
	}

	prefix := fmt.Sprintf("%s is waiting on %s: ", name, ev.Kind)
	suffix := fmt.Sprintf("\nLink: [%s](t3-thread://v2/%s/%s)", linkLabel, envID, threadID)
	detail := sanitizeInline(ev.Detail)

	available := maxMessageBytes - len(prefix) - len(suffix)
	if available <= 0 {
		// Preserve the full verbatim link even under extreme thread ID lengths.
		return prefix + suffix
	}
	if len(detail) > available {
		detail = truncateUTF8(detail, available)
	}
	return prefix + detail + suffix
}

func isExecutableFile(path string) bool {
	if path == "" {
		return false
	}
	info, err := os.Stat(path)
	if err != nil || info.IsDir() {
		return false
	}
	return info.Mode().Perm()&0o111 != 0
}

func isReadableFile(path string) bool {
	if path == "" {
		return false
	}
	f, err := os.Open(path)
	if err != nil {
		return false
	}
	_ = f.Close()
	return true
}

type boundedBuffer struct {
	buf   bytes.Buffer
	limit int
}

func (b *boundedBuffer) Write(p []byte) (int, error) {
	n := len(p)
	if b.limit <= 0 {
		return n, nil
	}
	rem := b.limit - b.buf.Len()
	if rem > 0 {
		if len(p) > rem {
			p = p[:rem]
		}
		_, _ = b.buf.Write(p)
	}
	return n, nil
}

func (b *boundedBuffer) String() string {
	return b.buf.String()
}

func run(ctx context.Context, args []string, stdin io.Reader, stderr io.Writer) {
	cfg, ok := parseConfig(args)
	if !ok {
		return
	}

	raw, err := io.ReadAll(io.LimitReader(stdin, maxStdinBytes))
	if err != nil || len(raw) == 0 {
		return
	}

	ev, project, matched := extractPromptEvent(raw)
	if !matched {
		return
	}

	if !isExecutableFile(cfg.notifier) || !isReadableFile(cfg.secretFile) {
		return
	}

	threadID := resolveThreadID()
	threadName := resolveThreadName(ctx, cfg, threadID, project)
	msg := formatMessage(threadName, cfg.envID, threadID, ev)

	notifyArgs := []string{
		"--kind", "question",
		"--thread", threadID,
		"--project", project,
		"--message", "-",
	}
	if cfg.secretFileExplicit {
		notifyArgs = append(notifyArgs, "--secret-file", cfg.secretFile)
	}
	if cfg.dryRun {
		notifyArgs = append(notifyArgs, "--dry-run")
	}

	runCtx, cancel := context.WithTimeout(ctx, cfg.timeout)
	defer cancel()

	cmd := exec.CommandContext(runCtx, cfg.notifier, notifyArgs...)
	cmd.Stdin = strings.NewReader(msg)
	var outBuf, errBuf boundedBuffer
	outBuf.limit = maxCaptureBytes
	errBuf.limit = maxCaptureBytes
	cmd.Stdout = &outBuf
	cmd.Stderr = &errBuf
	configureCommandTimeout(cmd)
	err = cmd.Run()

	if cfg.dryRun && stderr != nil {
		status := "ok"
		if err != nil {
			status = err.Error()
		}
		fmt.Fprintf(stderr, "t3-question-hook dry-run: status=%s thread=%s kind=%s bytes=%d\n", status, threadID, ev.Kind, len(msg))
		fmt.Fprintf(stderr, "%s\n", msg)
		if s := strings.TrimSpace(outBuf.String()); s != "" {
			fmt.Fprintf(stderr, "notifier-stdout: %s\n", s)
		}
		if s := strings.TrimSpace(errBuf.String()); s != "" {
			fmt.Fprintf(stderr, "notifier-stderr: %s\n", s)
		}
	}
}

func main() {
	run(context.Background(), os.Args[1:], os.Stdin, os.Stderr)
	_, _ = io.WriteString(os.Stdout, allowDecision)
}

package main

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const (
	defaultWebhookURL = "https://api2.cursor.sh/automations/webhook/f177f317-3631-5c51-ae7d-955094133f6f"
	signatureHeader   = "X-T3-Signature"
	maxMessageBytes   = 1 << 20
	maxSecretBytes    = 4096
	minSecretBytes    = 32
)

var validKinds = map[string]struct{}{
	"result":   {},
	"question": {},
	"request":  {},
	"alert":    {},
}

type payload struct {
	Thread  string `json:"thread"`
	Project string `json:"project"`
	Kind    string `json:"kind"`
	Message string `json:"message"`
}

func defaultSecretPath() (string, error) {
	if env := strings.TrimSpace(os.Getenv("GROKBOT_WEBHOOK_SECRET_FILE")); env != "" {
		return env, nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("resolve home directory: %w", err)
	}
	return filepath.Join(home, ".config", "grokbot", "t3-webhook-secret"), nil
}

func readBounded(r io.Reader, limit int64) ([]byte, error) {
	b, err := io.ReadAll(io.LimitReader(r, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(b)) > limit {
		return nil, fmt.Errorf("input exceeds maximum allowed size of %d bytes", limit)
	}
	return b, nil
}

func loadSecret(path string) ([]byte, error) {
	linfo, err := os.Lstat(path)
	if err != nil {
		return nil, fmt.Errorf("lstat secret file %s: %w", path, err)
	}
	if linfo.Mode()&os.ModeSymlink != 0 {
		return nil, fmt.Errorf("secret file %s must not be a symlink", path)
	}
	if !linfo.Mode().IsRegular() {
		return nil, fmt.Errorf("secret file %s must be a regular file", path)
	}
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return nil, fmt.Errorf("open secret file %s: %w", path, err)
	}
	defer func() { _ = f.Close() }()

	finfo, err := f.Stat()
	if err != nil {
		return nil, fmt.Errorf("stat secret file %s: %w", path, err)
	}
	if !finfo.Mode().IsRegular() {
		return nil, fmt.Errorf("secret file %s must be a regular file", path)
	}
	if finfo.Mode().Perm()&0o077 != 0 {
		return nil, fmt.Errorf("secret file %s permissions %04o are too permissive (expected 0600 or stricter)", path, finfo.Mode().Perm())
	}
	if !os.SameFile(linfo, finfo) {
		return nil, fmt.Errorf("secret file %s changed during open", path)
	}

	raw, err := readBounded(f, maxSecretBytes)
	defer clear(raw)
	if err != nil {
		return nil, fmt.Errorf("read secret file %s: %w", path, err)
	}
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) < minSecretBytes {
		return nil, fmt.Errorf("secret file %s must contain at least %d bytes", path, minSecretBytes)
	}
	secret := make([]byte, len(trimmed))
	copy(secret, trimmed)
	return secret, nil
}

func signBody(secret []byte, ts int64, rawBody []byte) string {
	mac := hmac.New(sha256.New, secret)
	mac.Write([]byte(strconv.FormatInt(ts, 10)))
	mac.Write([]byte("."))
	mac.Write(rawBody)
	sum := mac.Sum(nil)
	return fmt.Sprintf("t=%d,v1=%s", ts, hex.EncodeToString(sum))
}

func run(args []string, stdin io.Reader, stdout, stderr io.Writer, now func() time.Time) int {
	if !strings.HasPrefix(defaultWebhookURL, "https://") {
		fmt.Fprintln(stderr, "t3-notify-grokbot: built-in webhook URL must use https://")
		return 1
	}
	return runWithURL(args, defaultWebhookURL, stdin, stdout, stderr, now)
}

func runWithURL(args []string, webhookURL string, stdin io.Reader, stdout, stderr io.Writer, now func() time.Time) int {
	fs := flag.NewFlagSet("t3-notify-grokbot", flag.ContinueOnError)
	fs.SetOutput(stderr)

	var (
		kind        string
		message     string
		messageFile string
		thread      string
		project     string
		secretFile  string
		dryRun      bool
	)

	fs.StringVar(&kind, "kind", "", "notification kind: result|question|request|alert")
	fs.StringVar(&message, "message", "", "message text (use '-' to read from stdin)")
	fs.StringVar(&messageFile, "message-file", "", "path to file containing message text")
	fs.StringVar(&thread, "thread", "", "T3 thread id (defaults to T3_THREAD_ID or T3CODE_THREAD_ID)")
	fs.StringVar(&project, "project", "", "project path (defaults to current working directory)")
	fs.StringVar(&secretFile, "secret-file", "", "path to 0600 signing secret file (defaults to GROKBOT_WEBHOOK_SECRET_FILE or ~/.config/grokbot/t3-webhook-secret)")
	fs.BoolVar(&dryRun, "dry-run", false, "validate inputs, secret file, and signing offline without sending HTTP POST")

	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return 0
		}
		return 2
	}

	pos := fs.Args()
	if len(pos) > 2 {
		fmt.Fprintf(stderr, "t3-notify-grokbot: expected at most 2 positional arguments (<kind> <message>), got %d\n", len(pos))
		return 2
	}
	if len(pos) >= 1 {
		if kind != "" {
			fmt.Fprintln(stderr, "t3-notify-grokbot: do not mix --kind with positional <kind>")
			return 2
		}
		kind = pos[0]
	}
	if len(pos) == 2 {
		if message != "" || messageFile != "" {
			fmt.Fprintln(stderr, "t3-notify-grokbot: do not mix --message/--message-file with positional <message>")
			return 2
		}
		message = pos[1]
	}

	kind = strings.TrimSpace(kind)
	if _, ok := validKinds[kind]; !ok {
		fmt.Fprintf(stderr, "t3-notify-grokbot: invalid kind %q (expected result|question|request|alert)\n", kind)
		return 2
	}

	if message != "" && messageFile != "" {
		fmt.Fprintln(stderr, "t3-notify-grokbot: specify only one of --message or --message-file")
		return 2
	}
	if messageFile != "" {
		f, err := os.Open(messageFile)
		if err != nil {
			fmt.Fprintf(stderr, "t3-notify-grokbot: open --message-file: %v\n", err)
			return 2
		}
		defer func() { _ = f.Close() }()
		b, err := readBounded(f, maxMessageBytes)
		if err != nil {
			fmt.Fprintf(stderr, "t3-notify-grokbot: read --message-file: %v\n", err)
			return 2
		}
		message = string(b)
	} else if message == "-" {
		b, err := readBounded(stdin, maxMessageBytes)
		if err != nil {
			fmt.Fprintf(stderr, "t3-notify-grokbot: read stdin: %v\n", err)
			return 2
		}
		message = string(b)
	}

	if strings.TrimSpace(message) == "" {
		fmt.Fprintln(stderr, "t3-notify-grokbot: message must be non-empty")
		return 2
	}

	if thread == "" {
		if t := strings.TrimSpace(os.Getenv("T3_THREAD_ID")); t != "" {
			thread = t
		} else if t := strings.TrimSpace(os.Getenv("T3CODE_THREAD_ID")); t != "" {
			thread = t
		}
	}

	if project == "" {
		cwd, err := os.Getwd()
		if err != nil {
			fmt.Fprintf(stderr, "t3-notify-grokbot: determine working directory: %v\n", err)
			return 1
		}
		project = cwd
	}

	if webhookURL == "" {
		fmt.Fprintln(stderr, "t3-notify-grokbot: webhook URL must be non-empty")
		return 1
	}

	if secretFile == "" {
		p, err := defaultSecretPath()
		if err != nil {
			fmt.Fprintf(stderr, "t3-notify-grokbot: %v\n", err)
			return 1
		}
		secretFile = p
	}

	secret, err := loadSecret(secretFile)
	if err != nil {
		fmt.Fprintf(stderr, "t3-notify-grokbot: %v\n", err)
		return 1
	}

	rawBody, err := json.Marshal(payload{
		Thread:  thread,
		Project: project,
		Kind:    kind,
		Message: message,
	})
	if err != nil {
		fmt.Fprintf(stderr, "t3-notify-grokbot: marshal JSON: %v\n", err)
		return 1
	}

	sig := signBody(secret, now().Unix(), rawBody)
	clear(secret)

	if dryRun {
		fmt.Fprintf(stdout, "DRY_RUN kind=%s bytes=%d\n", kind, len(rawBody))
		return 0
	}

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, webhookURL, bytes.NewReader(rawBody))
	if err != nil {
		fmt.Fprintf(stderr, "t3-notify-grokbot: build request: %v\n", err)
		return 1
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set(signatureHeader, sig)

	client := &http.Client{
		Timeout: 15 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	resp, err := client.Do(req)
	if err != nil {
		fmt.Fprintf(stderr, "t3-notify-grokbot: send webhook: %v\n", err)
		return 1
	}
	defer func() {
		_, _ = io.Copy(io.Discard, resp.Body)
		_ = resp.Body.Close()
	}()

	fmt.Fprintf(stdout, "%d\n", resp.StatusCode)
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return 1
	}
	return 0
}

func main() {
	os.Exit(run(os.Args[1:], os.Stdin, os.Stdout, os.Stderr, time.Now))
}

package main

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unicode/utf8"
)

func writeExecutable(t *testing.T, dir, name, content string) string {
	t.Helper()
	p := filepath.Join(dir, name)
	if err := os.WriteFile(p, []byte(content), 0o755); err != nil {
		t.Fatalf("write %s: %v", p, err)
	}
	return p
}

func writeSecretFile(t *testing.T, dir string) string {
	t.Helper()
	p := filepath.Join(dir, "t3-webhook-secret")
	if err := os.WriteFile(p, []byte(strings.Repeat("a", 64)), 0o600); err != nil {
		t.Fatalf("write secret file: %v", err)
	}
	return p
}

func makeFakeNotifier(t *testing.T, dir string) (notifierPath, argsPath, msgPath string) {
	t.Helper()
	argsPath = filepath.Join(dir, "notifier.args")
	msgPath = filepath.Join(dir, "notifier.msg")
	script := "#!/bin/sh\n" +
		"printf '%s\\n' \"$@\" > " + shellQuote(argsPath) + "\n" +
		"cat > " + shellQuote(msgPath) + "\n" +
		"echo '200'\n"
	notifierPath = writeExecutable(t, dir, "fake-notifier", script)
	return notifierPath, argsPath, msgPath
}

func shellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", "'\\''") + "'"
}

func mustJSON(t *testing.T, v any) []byte {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatalf("marshal json: %v", err)
	}
	return b
}

func readFileOrEmpty(t *testing.T, path string) string {
	t.Helper()
	b, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return ""
	}
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	return string(b)
}

func TestRequestSecretCardNotifiesAndNeverLeaksSecrets(t *testing.T) {
	cases := []struct {
		name    string
		payload map[string]any
	}{
		{
			name: "direct request_secret",
			payload: map[string]any{
				"cwd": "/home/aragao/projects/personal/nix",
				"toolCall": map[string]any{
					"name": "request_secret",
					"args": map[string]any{
						"label":       "prl-dev-vm sudo password",
						"reason":      "Activate built closure",
						"placeholder": "DECOY_PLACEHOLDER_SECRET",
						"password":    "DECOY_PASSWORD_SECRET",
						"token":       "DECOY_TOKEN_SECRET",
						"secret":      "DECOY_RAW_SECRET",
						"fields": []map[string]any{
							{"name": "pw", "label": "Sudo password", "secret": true},
							{"name": "otp", "label": "2FA code", "secret": true},
						},
					},
				},
			},
		},
		{
			name: "wrapped mcp_t3-code_tool_call request_secret",
			payload: map[string]any{
				"cwd": "/home/aragao/projects/personal/nix",
				"toolCall": map[string]any{
					"name": "mcp_t3-code_tool_call",
					"args": map[string]any{
						"name": "request_secret",
						"arguments": map[string]any{
							"label":       "prl-dev-vm sudo password",
							"reason":      "Activate built closure",
							"placeholder": "DECOY_PLACEHOLDER_SECRET",
							"password":    "DECOY_PASSWORD_SECRET",
							"token":       "DECOY_TOKEN_SECRET",
							"secret":      "DECOY_RAW_SECRET",
							"fields": []map[string]any{
								{"name": "pw", "label": "Sudo password", "secret": true},
								{"name": "otp", "label": "2FA code", "secret": true},
							},
						},
					},
				},
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			secretPath := writeSecretFile(t, dir)
			notifierPath, argsPath, msgPath := makeFakeNotifier(t, dir)
			t.Setenv("T3CODE_THREAD_ID", "mcp:47c878c0-2f17-4a87-8534-ecb47b5af73f")
			t.Setenv("T3_THREAD_ID", "")

			var stderr bytes.Buffer
			run(context.Background(), []string{
				"--notifier", notifierPath,
				"--secret-file", secretPath,
				"--db-path", filepath.Join(dir, "missing.sqlite"),
				"--env-id", "env-123",
			}, bytes.NewReader(mustJSON(t, tc.payload)), &stderr)

			gotArgs := readFileOrEmpty(t, argsPath)
			gotMsg := readFileOrEmpty(t, msgPath)
			if gotArgs == "" || gotMsg == "" {
				t.Fatalf("expected notifier invocation, got args=%q msg=%q", gotArgs, gotMsg)
			}
			for _, want := range []string{"--kind\nquestion\n", "--thread\nmcp:47c878c0-2f17-4a87-8534-ecb47b5af73f\n", "--project\n/home/aragao/projects/personal/nix\n", "--message\n-\n", "--secret-file\n" + secretPath + "\n"} {
				if !strings.Contains(gotArgs, want) {
					t.Errorf("args missing %q:\n%s", want, gotArgs)
				}
			}
			if !strings.Contains(gotMsg, "nix is waiting on secret_request: prl-dev-vm sudo password — Activate built closure [fields: Sudo password, 2FA code]") {
				t.Errorf("unexpected message:\n%s", gotMsg)
			}
			if !strings.Contains(gotMsg, "\nLink: [nix](t3-thread://v2/env-123/mcp:47c878c0-2f17-4a87-8534-ecb47b5af73f)") {
				t.Errorf("missing expected link:\n%s", gotMsg)
			}
			if len(gotMsg) > maxMessageBytes {
				t.Errorf("message too long: %d > %d", len(gotMsg), maxMessageBytes)
			}
			combined := gotArgs + gotMsg + stderr.String()
			for _, leak := range []string{"DECOY_PLACEHOLDER_SECRET", "DECOY_PASSWORD_SECRET", "DECOY_TOKEN_SECRET", "DECOY_RAW_SECRET"} {
				if strings.Contains(combined, leak) {
					t.Fatalf("secret leaked %q into output: %s", leak, combined)
				}
			}
		})
	}
}

func TestRequestSecretInlineValueSkipped(t *testing.T) {
	dir := t.TempDir()
	secretPath := writeSecretFile(t, dir)
	notifierPath, argsPath, msgPath := makeFakeNotifier(t, dir)
	t.Setenv("T3CODE_THREAD_ID", "thread-inline")

	payload := map[string]any{
		"cwd": "/home/aragao/projects/personal/nix",
		"toolCall": map[string]any{
			"name": "mcp_t3-code_tool_call",
			"args": map[string]any{
				"name": "request_secret",
				"arguments": map[string]any{
					"label":  "API token",
					"reason": "Forward inline pasted secret",
					"value":  "SUPER_SECRET_INLINE_VALUE",
				},
			},
		},
	}

	var stderr bytes.Buffer
	run(context.Background(), []string{
		"--notifier", notifierPath,
		"--secret-file", secretPath,
		"--db-path", filepath.Join(dir, "missing.sqlite"),
	}, bytes.NewReader(mustJSON(t, payload)), &stderr)

	if readFileOrEmpty(t, argsPath) != "" || readFileOrEmpty(t, msgPath) != "" {
		t.Fatalf("expected inline request_secret to be skipped")
	}
	if strings.Contains(stderr.String(), "SUPER_SECRET_INLINE_VALUE") {
		t.Fatalf("inline secret leaked to stderr")
	}
}

func TestAskQuestion(t *testing.T) {
	dir := t.TempDir()
	secretPath := writeSecretFile(t, dir)
	notifierPath, argsPath, msgPath := makeFakeNotifier(t, dir)
	t.Setenv("T3CODE_THREAD_ID", "")
	t.Setenv("T3_THREAD_ID", "fallback-tid")

	payload := map[string]any{
		"cwd": "/home/aragao/projects/personal/hq",
		"toolCall": map[string]any{
			"name": "ask_question",
			"args": map[string]any{
				"questions": []map[string]any{
					{"question": "Which host should be activated first?"},
					{"question": "Second question ignored?"},
				},
			},
		},
	}

	run(context.Background(), []string{
		"--notifier", notifierPath,
		"--secret-file", secretPath,
		"--db-path", filepath.Join(dir, "missing.sqlite"),
	}, bytes.NewReader(mustJSON(t, payload)), nil)

	if !strings.Contains(readFileOrEmpty(t, argsPath), "--thread\nfallback-tid\n") {
		t.Fatalf("expected fallback T3_THREAD_ID, got args:\n%s", readFileOrEmpty(t, argsPath))
	}
	gotMsg := readFileOrEmpty(t, msgPath)
	if !strings.Contains(gotMsg, "hq is waiting on question: Which host should be activated first?") {
		t.Fatalf("unexpected message:\n%s", gotMsg)
	}
}

func TestElevate(t *testing.T) {
	cases := []struct {
		name       string
		payload    map[string]any
		wantNotify bool
	}{
		{
			name: "direct tern_interact_elevate without passwordFile notifies",
			payload: map[string]any{
				"cwd": "/home/aragao/projects/personal/nix",
				"toolCall": map[string]any{
					"name": "tern_interact_elevate",
					"args": map[string]any{
						"argv":   []string{"/run/current-system/sw/bin/nixos-rebuild", "switch"},
						"reason": "Switch workstation closure",
					},
				},
			},
			wantNotify: true,
		},
		{
			name: "call_mcp_tool tern_interact elevate without passwordFile notifies",
			payload: map[string]any{
				"cwd": "/home/aragao/projects/personal/nix",
				"toolCall": map[string]any{
					"name": "call_mcp_tool",
					"args": map[string]any{
						"ServerName": "tern_interact",
						"ToolName":   "elevate",
						"Arguments": map[string]any{
							"reason":       "Switch workstation closure",
							"passwordFile": "",
						},
					},
				},
			},
			wantNotify: true,
		},
		{
			name: "call_mcp_tool tern_interact elevate with passwordFile skipped",
			payload: map[string]any{
				"cwd": "/home/aragao/projects/personal/nix",
				"toolCall": map[string]any{
					"name": "call_mcp_tool",
					"args": map[string]any{
						"ServerName": "tern_interact",
						"ToolName":   "elevate",
						"Arguments": map[string]any{
							"reason":       "Switch workstation closure",
							"passwordFile": "/home/aragao/.t3/userdata/secrets/files/abc",
						},
					},
				},
			},
			wantNotify: false,
		},
		{
			name: "call_mcp_tool other server skipped",
			payload: map[string]any{
				"cwd": "/home/aragao/projects/personal/nix",
				"toolCall": map[string]any{
					"name": "call_mcp_tool",
					"args": map[string]any{
						"ServerName": "other",
						"ToolName":   "elevate",
						"Arguments":  map[string]any{"reason": "Not tern_interact"},
					},
				},
			},
			wantNotify: false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			secretPath := writeSecretFile(t, dir)
			notifierPath, argsPath, msgPath := makeFakeNotifier(t, dir)
			t.Setenv("T3CODE_THREAD_ID", "tid-elevate")

			run(context.Background(), []string{
				"--notifier", notifierPath,
				"--secret-file", secretPath,
				"--db-path", filepath.Join(dir, "missing.sqlite"),
			}, bytes.NewReader(mustJSON(t, tc.payload)), nil)

			got := readFileOrEmpty(t, msgPath)
			if tc.wantNotify {
				if got == "" || !strings.Contains(got, "is waiting on elevate: Switch workstation closure") {
					t.Fatalf("expected elevate notification, got args=%q msg=%q", readFileOrEmpty(t, argsPath), got)
				}
			} else if got != "" {
				t.Fatalf("expected no notification, got %q", got)
			}
		})
	}
}

func TestNonMatchingToolsNoOp(t *testing.T) {
	dir := t.TempDir()
	secretPath := writeSecretFile(t, dir)
	notifierPath, argsPath, _ := makeFakeNotifier(t, dir)

	payloads := []map[string]any{
		{"toolCall": map[string]any{"name": "run_command", "args": map[string]any{"CommandLine": "ls"}}},
		{"toolCall": map[string]any{"name": "mcp_t3-code_tool_call", "args": map[string]any{"name": "t3_thread_read", "arguments": map[string]any{"threadId": "abc"}}}},
	}
	for _, p := range payloads {
		run(context.Background(), []string{
			"--notifier", notifierPath,
			"--secret-file", secretPath,
			"--db-path", filepath.Join(dir, "missing.sqlite"),
		}, bytes.NewReader(mustJSON(t, p)), nil)
	}
	if readFileOrEmpty(t, argsPath) != "" {
		t.Fatalf("expected non-matching tools to be no-op")
	}
}

func TestMissingSecretOrNotifierNoOp(t *testing.T) {
	dir := t.TempDir()
	notifierPath, argsPath, _ := makeFakeNotifier(t, dir)
	nonExec := filepath.Join(dir, "not-exec")
	if err := os.WriteFile(nonExec, []byte("#!/bin/sh\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	secretPath := writeSecretFile(t, dir)

	payload := mustJSON(t, map[string]any{
		"cwd":      "/home/aragao/projects/personal/nix",
		"toolCall": map[string]any{"name": "ask_question", "args": map[string]any{"questions": []map[string]any{{"question": "Proceed?"}}}},
	})

	// Missing secret file -> no-op.
	run(context.Background(), []string{
		"--notifier", notifierPath,
		"--secret-file", filepath.Join(dir, "missing-secret"),
		"--db-path", filepath.Join(dir, "missing.sqlite"),
	}, bytes.NewReader(payload), nil)
	if readFileOrEmpty(t, argsPath) != "" {
		t.Fatalf("expected missing secret file to skip notification")
	}

	// Non-executable notifier -> no-op.
	run(context.Background(), []string{
		"--notifier", nonExec,
		"--secret-file", secretPath,
		"--db-path", filepath.Join(dir, "missing.sqlite"),
	}, bytes.NewReader(payload), nil)

	// Missing notifier -> no-op.
	run(context.Background(), []string{
		"--notifier", filepath.Join(dir, "no-such-notifier"),
		"--secret-file", secretPath,
		"--db-path", filepath.Join(dir, "missing.sqlite"),
	}, bytes.NewReader(payload), nil)
}

func TestSQLiteTitleLookupAndInjectionSafety(t *testing.T) {
	dir := t.TempDir()
	secretPath := writeSecretFile(t, dir)
	notifierPath, _, msgPath := makeFakeNotifier(t, dir)
	dbPath := filepath.Join(dir, "statev2.sqlite")
	if err := os.WriteFile(dbPath, []byte("stub"), 0o600); err != nil {
		t.Fatal(err)
	}
	sqliteArgsPath := filepath.Join(dir, "sqlite.args")
	fakeSQLite := writeExecutable(t, dir, "fake-sqlite3",
		"#!/bin/sh\n"+
			"printf '%s\\n' \"$@\" > "+shellQuote(sqliteArgsPath)+"\n"+
			"printf 'Infra [ops]\\n'\n",
	)

	maliciousTID := "mcp:1' OR 1=1; DROP TABLE x; --"
	t.Setenv("T3CODE_THREAD_ID", maliciousTID)

	payload := mustJSON(t, map[string]any{
		"cwd":      "/home/aragao/projects/personal/nix",
		"toolCall": map[string]any{"name": "ask_question", "args": map[string]any{"questions": []map[string]any{{"question": "Ready?"}}}},
	})
	run(context.Background(), []string{
		"--notifier", notifierPath,
		"--secret-file", secretPath,
		"--sqlite-bin", fakeSQLite,
		"--db-path", dbPath,
	}, bytes.NewReader(payload), nil)

	gotSQLArgs := readFileOrEmpty(t, sqliteArgsPath)
	for _, want := range []string{"-noinit", "-readonly", "-batch", "-noheader", "mode=ro", ".timeout 300", hex.EncodeToString([]byte(maliciousTID))} {
		if !strings.Contains(gotSQLArgs, want) {
			t.Errorf("sqlite args missing %q:\n%s", want, gotSQLArgs)
		}
	}
	if strings.Contains(gotSQLArgs, "DROP TABLE") {
		t.Fatalf("raw threadID was not hex-encoded in sqlite query:\n%s", gotSQLArgs)
	}
	gotMsg := readFileOrEmpty(t, msgPath)
	if !strings.Contains(gotMsg, "Infra [ops] is waiting on question: Ready?") {
		t.Errorf("expected SQLite title in message, got:\n%s", gotMsg)
	}
	if !strings.Contains(gotMsg, "\nLink: [Infra ops](t3-thread://v2/"+defaultEnvID+"/"+maliciousTID+")") {
		t.Errorf("expected bracket-sanitized link label, got:\n%s", gotMsg)
	}

	// Failing sqlite3 falls back cleanly to basename(cwd).
	failingSQLite := writeExecutable(t, dir, "fail-sqlite3", "#!/bin/sh\nexit 1\n")
	msgPath2 := filepath.Join(dir, "notifier2.msg")
	notifier2 := writeExecutable(t, dir, "fake-notifier2", "#!/bin/sh\ncat > "+shellQuote(msgPath2)+"\n")
	run(context.Background(), []string{
		"--notifier", notifier2,
		"--secret-file", secretPath,
		"--sqlite-bin", failingSQLite,
		"--db-path", dbPath,
	}, bytes.NewReader(payload), nil)
	if !strings.Contains(readFileOrEmpty(t, msgPath2), "nix is waiting on question: Ready?") {
		t.Fatalf("expected basename(cwd) fallback, got:\n%s", readFileOrEmpty(t, msgPath2))
	}

	// Empty cwd falls back to threadID.
	t.Setenv("T3CODE_THREAD_ID", "plain-tid")
	msgPath3 := filepath.Join(dir, "notifier3.msg")
	notifier3 := writeExecutable(t, dir, "fake-notifier3", "#!/bin/sh\ncat > "+shellQuote(msgPath3)+"\n")
	emptyCWDPayload := mustJSON(t, map[string]any{
		"cwd":      "/",
		"toolCall": map[string]any{"name": "ask_question", "args": map[string]any{"questions": []map[string]any{{"question": "Ready?"}}}},
	})
	run(context.Background(), []string{
		"--notifier", notifier3,
		"--secret-file", secretPath,
		"--sqlite-bin", failingSQLite,
		"--db-path", dbPath,
	}, bytes.NewReader(emptyCWDPayload), nil)
	if !strings.Contains(readFileOrEmpty(t, msgPath3), "plain-tid is waiting on question: Ready?") {
		t.Fatalf("expected threadID fallback, got:\n%s", readFileOrEmpty(t, msgPath3))
	}
}

func TestMessageByteCapPreservesUTF8AndLink(t *testing.T) {
	longDetail := strings.Repeat("áéíóú ", 400)
	msg := formatMessage("Infra", defaultEnvID, "mcp:47c878c0-2f17-4a87-8534-ecb47b5af73f", promptEvent{
		Kind:   "secret_request",
		Detail: longDetail,
	})
	if len(msg) > maxMessageBytes {
		t.Fatalf("message exceeded %d bytes: %d", maxMessageBytes, len(msg))
	}
	if !utf8.ValidString(msg) {
		t.Fatalf("truncated message is not valid UTF-8")
	}
	if !strings.HasSuffix(msg, "\nLink: [Infra](t3-thread://v2/"+defaultEnvID+"/mcp:47c878c0-2f17-4a87-8534-ecb47b5af73f)") {
		t.Fatalf("truncated message did not preserve full link:\n%s", msg)
	}
}

func TestFailOpenBinaryContract(t *testing.T) {
	dir := t.TempDir()
	secretPath := writeSecretFile(t, dir)
	bin := filepath.Join(dir, "t3-question-hook")
	build := exec.Command("go", "build", "-o", bin, ".")
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("build hook binary: %v\n%s", err, out)
	}

	failNotifier := writeExecutable(t, dir, "fail-notifier", "#!/bin/sh\necho 'NOISY_STDOUT'\nexit 1\n")
	slowNotifier := writeExecutable(t, dir, "slow-notifier", "#!/bin/sh\necho 'NOISY_SLOW'\nsleep 5\n")

	validPayload := mustJSON(t, map[string]any{
		"cwd":      "/home/aragao/projects/personal/nix",
		"toolCall": map[string]any{"name": "ask_question", "args": map[string]any{"questions": []map[string]any{{"question": "Go?"}}}},
	})

	cases := []struct {
		name  string
		args  []string
		stdin []byte
	}{
		{
			name:  "malformed json",
			args:  []string{"--notifier", failNotifier, "--secret-file", secretPath},
			stdin: []byte("{bad"),
		},
		{
			name:  "notifier exits 1 with noisy stdout",
			args:  []string{"--notifier", failNotifier, "--secret-file", secretPath, "--db-path", filepath.Join(dir, "missing.sqlite")},
			stdin: validPayload,
		},
		{
			name:  "notifier times out",
			args:  []string{"--notifier", slowNotifier, "--secret-file", secretPath, "--db-path", filepath.Join(dir, "missing.sqlite"), "--timeout", "150ms"},
			stdin: validPayload,
		},
		{
			name:  "bad flag",
			args:  []string{"--no-such-flag"},
			stdin: validPayload,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			cmd := exec.CommandContext(ctx, bin, tc.args...)
			cmd.Stdin = bytes.NewReader(tc.stdin)
			var stdout, stderr bytes.Buffer
			cmd.Stdout = &stdout
			cmd.Stderr = &stderr
			err := cmd.Run()
			if err != nil {
				t.Fatalf("expected exit 0 fail-open, got err=%v stderr=%s", err, stderr.String())
			}
			if stdout.String() != allowDecision {
				t.Fatalf("expected exact stdout %q, got %q", allowDecision, stdout.String())
			}
		})
	}
}

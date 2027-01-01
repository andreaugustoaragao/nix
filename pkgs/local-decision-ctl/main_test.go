package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

type mockSystemOne struct {
	server  *httptest.Server
	mu      sync.Mutex
	calls   []SystemOneRequest
	healthy atomic.Bool
	handler func(req SystemOneRequest) (int, any)
}

func newMockSystemOne(t *testing.T, fn func(req SystemOneRequest) (int, any)) *mockSystemOne {
	t.Helper()
	m := &mockSystemOne{handler: fn}
	m.healthy.Store(true)
	m.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/health":
			w.Header().Set("Content-Type", "application/json")
			if m.healthy.Load() {
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write([]byte(`{"status":"ok"}`))
			} else {
				w.WriteHeader(http.StatusServiceUnavailable)
				_, _ = w.Write([]byte(`{"status":"error"}`))
			}
		case "/v1/systemone":
			var req SystemOneRequest
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			m.mu.Lock()
			m.calls = append(m.calls, req)
			m.mu.Unlock()
			status, payload := m.handler(req)
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(status)
			_ = json.NewEncoder(w).Encode(payload)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(m.server.Close)
	return m
}

func (m *mockSystemOne) callCount() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.calls)
}

func (m *mockSystemOne) getCalls() []SystemOneRequest {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]SystemOneRequest, len(m.calls))
	copy(out, m.calls)
	return out
}

func writeTestPNG(t *testing.T, dir, name string, width, height int) string {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, width, height))
	for y := 0; y < height; y++ {
		for x := 0; x < width; x++ {
			img.Set(x, y, color.RGBA{R: 255, G: 0, B: 0, A: 255})
		}
	}
	p := filepath.Join(dir, name)
	f, err := os.Create(p)
	if err != nil {
		t.Fatalf("create png: %v", err)
	}
	if err := png.Encode(f, img); err != nil {
		_ = f.Close()
		t.Fatalf("encode png: %v", err)
	}
	if err := f.Close(); err != nil {
		t.Fatalf("close png: %v", err)
	}
	return p
}

func writeTestWebP(t *testing.T, dir, name string) string {
	t.Helper()
	// Minimal valid RIFF/WEBP header for magic-byte detection.
	data := []byte("RIFF\x18\x00\x00\x00WEBPVP8L\x0c\x00\x00\x00\x2f\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00")
	p := filepath.Join(dir, name)
	if err := os.WriteFile(p, data, 0o600); err != nil {
		t.Fatalf("write webp: %v", err)
	}
	return p
}

func writeOversizedFile(t *testing.T, dir, name string) string {
	t.Helper()
	p := filepath.Join(dir, name)
	f, err := os.Create(p)
	if err != nil {
		t.Fatalf("create oversized file: %v", err)
	}
	if err := f.Truncate(maxImageBytes + 1); err != nil {
		_ = f.Close()
		t.Fatalf("truncate oversized file: %v", err)
	}
	if err := f.Close(); err != nil {
		t.Fatalf("close oversized file: %v", err)
	}
	return p
}

func TestEndpointAndHealthDerivation(t *testing.T) {
	t.Setenv("LOCAL_DECISION_URL", "http://env-host:9999/v1/systemone/")
	if got := resolveEndpoint(""); got != "http://env-host:9999/v1/systemone" {
		t.Fatalf("expected env URL, got %q", got)
	}
	if got := resolveEndpoint("http://flag-host:7777"); got != "http://flag-host:7777/v1/systemone" {
		t.Fatalf("expected flag URL with /v1/systemone, got %q", got)
	}
	t.Setenv("LOCAL_DECISION_URL", "")
	if got := resolveEndpoint(""); got != defaultSystemOneURL {
		t.Fatalf("expected default URL %q, got %q", defaultSystemOneURL, got)
	}
	h, err := deriveHealthURL("http://127.0.0.1:8090/v1/systemone")
	if err != nil || h != "http://127.0.0.1:8090/health" {
		t.Fatalf("unexpected health URL: %q err=%v", h, err)
	}
}

func TestCLIHealthAndQuery(t *testing.T) {
	mock := newMockSystemOne(t, func(req SystemOneRequest) (int, any) {
		return http.StatusOK, map[string]any{
			"model": "d1-2b",
			"answers": map[string]any{
				"q": map[string]any{"type": "choice", "choice": "ok", "probabilities": map[string]float64{"ok": 0.95}},
			},
			"usage": map[string]any{"input_tokens": 12, "output_tokens": 0},
		}
	})

	var out, errBuf bytes.Buffer
	if code := run([]string{"health", "--url", mock.server.URL}, nil, &out, &errBuf); code != 0 {
		t.Fatalf("expected health exit 0, got %d stderr=%s", code, errBuf.String())
	}
	if !strings.Contains(out.String(), `"status": "ok"`) {
		t.Fatalf("expected pretty health JSON, got %s", out.String())
	}

	mock.healthy.Store(false)
	out.Reset()
	errBuf.Reset()
	if code := run([]string{"health", "--url", mock.server.URL}, nil, &out, &errBuf); code != 1 {
		t.Fatalf("expected health 503 exit 1, got %d", code)
	}
	if !strings.Contains(out.String(), `"status": "error"`) {
		t.Fatalf("expected 503 JSON printed, got %s", out.String())
	}

	tmp := t.TempDir()
	pngPath := writeTestPNG(t, tmp, "sample.png", 10, 10)
	statePath := filepath.Join(tmp, "state.txt")
	qPath := filepath.Join(tmp, "q.json")
	if err := os.WriteFile(statePath, []byte("from file"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(qPath, []byte(`{"q":{"type":"choice","instructions":"ok?","criteria":{"ok":"yes","no":"no"}}}`), 0o600); err != nil {
		t.Fatal(err)
	}

	out.Reset()
	errBuf.Reset()
	code := run([]string{
		"query", "--url", mock.server.URL,
		"--state-file", statePath,
		"--questions-file", qPath,
		"--image", pngPath,
	}, nil, &out, &errBuf)
	if code != 0 {
		t.Fatalf("expected query exit 0, got %d stderr=%s", code, errBuf.String())
	}
	calls := mock.getCalls()
	if len(calls) != 1 {
		t.Fatalf("expected 1 query call, got %d", len(calls))
	}
	if calls[0].State != "from file" || len(calls[0].Files) != 1 || !strings.HasPrefix(calls[0].Files[0], "data:image/png;base64,") {
		t.Fatalf("unexpected query payload: %#v", calls[0])
	}

	// Non-2xx returns exit 1.
	badMock := newMockSystemOne(t, func(req SystemOneRequest) (int, any) {
		return http.StatusBadRequest, map[string]any{"error": "bad request"}
	})
	out.Reset()
	errBuf.Reset()
	code = run([]string{
		"query", "--url", badMock.server.URL,
		"--state", "hi",
		"--questions", `{"q":{"type":"noul","instructions":"ok?"}}`,
	}, nil, &out, &errBuf)
	if code != 1 {
		t.Fatalf("expected exit 1 on HTTP 400, got %d", code)
	}

	// Down server exits 1.
	deadURL := mock.server.URL
	mock.server.Close()
	out.Reset()
	errBuf.Reset()
	if code := run([]string{"health", "--url", deadURL, "--timeout-ms", "100"}, nil, &out, &errBuf); code != 1 {
		t.Fatalf("expected exit 1 on unreachable health, got %d", code)
	}
}

func TestImageValidation(t *testing.T) {
	tmp := t.TempDir()
	if _, err := loadAndEncodeImage(tmp); err == nil {
		t.Fatal("expected directory to be rejected")
	}
	big := writeOversizedFile(t, tmp, "big.png")
	if _, err := loadAndEncodeImage(big); err == nil || !strings.Contains(err.Error(), "16 MiB") {
		t.Fatalf("expected 16 MiB error, got %v", err)
	}
	txt := filepath.Join(tmp, "notimg.png")
	if err := os.WriteFile(txt, []byte("plain text pretending to be png"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := loadAndEncodeImage(txt); err == nil {
		t.Fatal("expected non-image payload to be rejected")
	}
	webp := writeTestWebP(t, tmp, "ok.webp")
	img, err := loadAndEncodeImage(webp)
	if err != nil {
		t.Fatalf("expected webp magic bytes accepted, got %v", err)
	}
	if img.Format != "webp" || !strings.HasPrefix(img.DataURL, "data:image/webp;base64,") {
		t.Fatalf("unexpected webp result: %#v", img)
	}

	// Non-regular files (FIFO and /dev/zero) must fail immediately without hanging or OOM.
	fifo := filepath.Join(tmp, "pipe.fifo")
	if err := syscall.Mkfifo(fifo, 0o600); err != nil {
		t.Fatalf("mkfifo: %v", err)
	}
	for _, nonReg := range []string{fifo, "/dev/zero"} {
		if _, err := loadAndEncodeImage(nonReg); err == nil {
			t.Fatalf("expected loadAndEncodeImage to reject %s", nonReg)
		}
		if _, err := parseTranscriptTail(nonReg); err == nil {
			t.Fatalf("expected parseTranscriptTail to reject %s", nonReg)
		}
		if st := loadDebounceState(nonReg); len(st.Seen) != 0 {
			t.Fatalf("expected loadDebounceState to ignore %s, got %#v", nonReg, st)
		}
		var out, errBuf bytes.Buffer
		if code := run([]string{"query", "--url", "http://127.0.0.1:1", "--state-file", nonReg, "--questions", `{"q":{"type":"noul","instructions":"ok?"}}`}, nil, &out, &errBuf); code != 1 {
			t.Fatalf("expected query --state-file %s to exit 1, got %d", nonReg, code)
		}
		out.Reset()
		errBuf.Reset()
		if code := run([]string{"query", "--url", "http://127.0.0.1:1", "--state", "hi", "--questions-file", nonReg}, nil, &out, &errBuf); code != 1 {
			t.Fatalf("expected query --questions-file %s to exit 1, got %d", nonReg, code)
		}
	}
}

func TestHookStop(t *testing.T) {
	tmp := t.TempDir()
	makeTranscript := func(lines ...string) string {
		p := filepath.Join(tmp, fmt.Sprintf("t-%d.jsonl", time.Now().UnixNano()))
		if err := os.WriteFile(p, []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		return p
	}

	var stopChoice string
	var stopProb float64
	var verifChoice string
	var verifProb float64
	var mu sync.Mutex
	mock := newMockSystemOne(t, func(req SystemOneRequest) (int, any) {
		mu.Lock()
		defer mu.Unlock()
		return http.StatusOK, map[string]any{
			"model": "d1-2b",
			"answers": map[string]any{
				"stop_class":   map[string]any{"type": "choice", "choice": stopChoice, "probabilities": map[string]float64{stopChoice: stopProb}},
				"verification": map[string]any{"type": "choice", "choice": verifChoice, "probabilities": map[string]float64{verifChoice: verifProb}},
			},
		}
	})

	callStop := func(payload string) stopHookOutput {
		var out, errBuf bytes.Buffer
		code := run([]string{"hook", "stop", "--url", mock.server.URL}, strings.NewReader(payload), &out, &errBuf)
		if code != 0 {
			t.Fatalf("hook stop must exit 0, got %d", code)
		}
		var parsed stopHookOutput
		if err := json.Unmarshal(out.Bytes(), &parsed); err != nil {
			t.Fatalf("invalid hook stop JSON %q: %v", out.String(), err)
		}
		return parsed
	}

	// Fast-paths -> 0 HTTP calls.
	tPath := makeTranscript(`{"type":"USER_INPUT","content":"fix bug"}`)
	for _, tc := range []string{
		fmt.Sprintf(`{"terminationReason":"MAX_TOKENS","lastUserInput":"fix","transcriptPath":%q}`, tPath),
		fmt.Sprintf(`{"terminationReason":"NO_TOOL_CALL","continuationActive":true,"lastUserInput":"fix","transcriptPath":%q}`, tPath),
		fmt.Sprintf(`{"terminationReason":"NO_TOOL_CALL","lastUserInput":"","transcriptPath":%q}`, tPath),
		`{"terminationReason":"NO_TOOL_CALL","lastUserInput":"fix","transcriptPath":""}`,
		`{not json`,
	} {
		if got := callStop(tc); got.Decision != "" {
			t.Fatalf("expected empty decision for fast-path %s, got %#v", tc, got)
		}
	}
	if mock.callCount() != 0 {
		t.Fatalf("expected 0 HTTP calls for fast-paths, got %d", mock.callCount())
	}

	// Disabled via env -> 0 HTTP calls.
	t.Setenv("LOCAL_DECISION_HOOKS_DISABLE", "1")
	if got := callStop(fmt.Sprintf(`{"terminationReason":"NO_TOOL_CALL","lastUserInput":"fix","transcriptPath":%q}`, tPath)); got.Decision != "" {
		t.Fatalf("expected {} when disabled, got %#v", got)
	}
	if mock.callCount() != 0 {
		t.Fatalf("expected 0 HTTP calls when disabled, got %d", mock.callCount())
	}
	t.Setenv("LOCAL_DECISION_HOOKS_DISABLE", "")

	// Premature stop >= 0.85 -> continue; below threshold -> {}.
	editTranscript := makeTranscript(
		`{"type":"USER_INPUT","content":"fix foo.go and run tests"}`,
		`{"type":"PLANNER_RESPONSE","thinking":"hmm","tool_calls":[{"name":"edit_file","args":{"Path":"\"/tmp/foo.go\""}}]}`,
		`{"type":"GENERIC","status":"DONE","exit_code":0,"content":"edited"}`,
		`{"type":"PLANNER_RESPONSE","content":"All tests pass!"}`,
	)
	mu.Lock()
	stopChoice, stopProb, verifChoice, verifProb = "premature_stop", 0.90, "no_claim", 0.99
	mu.Unlock()
	if got := callStop(fmt.Sprintf(`{"terminationReason":"NO_TOOL_CALL","lastUserInput":"fix foo.go","transcriptPath":%q}`, editTranscript)); got.Decision != "continue" {
		t.Fatalf("expected continue on premature_stop 0.90, got %#v", got)
	}
	mu.Lock()
	stopChoice, stopProb = "premature_stop", 0.80
	mu.Unlock()
	if got := callStop(fmt.Sprintf(`{"terminationReason":"NO_TOOL_CALL","lastUserInput":"fix foo.go","transcriptPath":%q}`, editTranscript)); got.Decision != "" {
		t.Fatalf("expected {} on premature_stop 0.80, got %#v", got)
	}

	// Unverified claim with edit and NO verify command -> continue.
	mu.Lock()
	stopChoice, stopProb, verifChoice, verifProb = "completed", 0.90, "unverified_claim", 0.92
	mu.Unlock()
	if got := callStop(fmt.Sprintf(`{"terminationReason":"NO_TOOL_CALL","lastUserInput":"fix foo.go","transcriptPath":%q}`, editTranscript)); got.Decision != "continue" {
		t.Fatalf("expected continue on unverified_claim with edit and no verify, got %#v", got)
	}

	// Unverified claim suppressed when verify command WAS executed.
	verifiedTranscript := makeTranscript(
		`{"type":"USER_INPUT","content":"fix foo.go and run tests"}`,
		`{"type":"PLANNER_RESPONSE","tool_calls":[{"name":"edit_file","args":{"Path":"\"/tmp/foo.go\""}}]}`,
		`{"type":"PLANNER_RESPONSE","tool_calls":[{"name":"run_command","args":{"CommandLine":"\"go test ./...\""}}]}`,
		`{"type":"GENERIC","status":"DONE","exit_code":0,"content":"PASS"}`,
		`{"type":"PLANNER_RESPONSE","content":"All tests pass!"}`,
	)
	mu.Lock()
	stopChoice, stopProb, verifChoice, verifProb = "completed", 0.90, "unverified_claim", 0.95
	mu.Unlock()
	if got := callStop(fmt.Sprintf(`{"terminationReason":"NO_TOOL_CALL","lastUserInput":"fix foo.go","transcriptPath":%q}`, verifiedTranscript)); got.Decision != "" {
		t.Fatalf("expected {} when verify command ran, got %#v", got)
	}

	// Failed, error-status, missing-result, and prose/echo verify commands do NOT suppress unverified_claim.
	unverifiedCases := []struct {
		name  string
		lines []string
	}{
		{
			name: "failed exit code",
			lines: []string{
				`{"type":"USER_INPUT","content":"fix foo.go"}`,
				`{"type":"PLANNER_RESPONSE","tool_calls":[{"name":"edit_file","args":{"Path":"/tmp/foo.go"}}]}`,
				`{"type":"PLANNER_RESPONSE","tool_calls":[{"name":"run_command","args":{"CommandLine":"go test ./..."}}]}`,
				`{"type":"GENERIC","status":"DONE","exit_code":1,"content":"FAIL"}`,
				`{"type":"PLANNER_RESPONSE","content":"All tests pass!"}`,
			},
		},
		{
			name: "error status with zero exit code",
			lines: []string{
				`{"type":"USER_INPUT","content":"fix foo.go"}`,
				`{"type":"PLANNER_RESPONSE","tool_calls":[{"name":"edit_file","args":{"Path":"/tmp/foo.go"}}]}`,
				`{"type":"PLANNER_RESPONSE","tool_calls":[{"name":"run_command","args":{"CommandLine":"go test ./..."}}]}`,
				`{"type":"GENERIC","status":"ERROR","exit_code":0,"content":"boom"}`,
				`{"type":"PLANNER_RESPONSE","content":"All tests pass!"}`,
			},
		},
		{
			name: "verify command without tool result",
			lines: []string{
				`{"type":"USER_INPUT","content":"fix foo.go"}`,
				`{"type":"PLANNER_RESPONSE","tool_calls":[{"name":"edit_file","args":{"Path":"/tmp/foo.go"}}]}`,
				`{"type":"PLANNER_RESPONSE","tool_calls":[{"name":"run_command","args":{"CommandLine":"go test ./..."}}]}`,
				`{"type":"PLANNER_RESPONSE","content":"All tests pass!"}`,
			},
		},
		{
			name: "id-correlated edit ok and verify failed",
			lines: []string{
				`{"type":"USER_INPUT","content":"fix foo.go"}`,
				`{"type":"PLANNER_RESPONSE","tool_calls":[{"id":"c1","name":"edit_file","args":{"Path":"/tmp/foo.go"}},{"id":"c2","name":"run_command","args":{"CommandLine":"go test ./..."}}]}`,
				`{"type":"GENERIC","tool_call_id":"c1","status":"DONE","exit_code":0,"content":"edited"}`,
				`{"type":"GENERIC","tool_call_id":"c2","status":"DONE","exit_code":1,"content":"FAIL"}`,
				`{"type":"PLANNER_RESPONSE","content":"All tests pass!"}`,
			},
		},
		{
			name: "echo prose false positive",
			lines: []string{
				`{"type":"USER_INPUT","content":"fix foo.go"}`,
				`{"type":"PLANNER_RESPONSE","tool_calls":[{"name":"edit_file","args":{"Path":"/tmp/foo.go"}}]}`,
				`{"type":"PLANNER_RESPONSE","tool_calls":[{"name":"run_command","args":{"CommandLine":"echo \"go test\""}}]}`,
				`{"type":"GENERIC","status":"DONE","exit_code":0,"content":"go test"}`,
				`{"type":"PLANNER_RESPONSE","content":"All tests pass!"}`,
			},
		},
		{
			name: "rg prose false positive",
			lines: []string{
				`{"type":"USER_INPUT","content":"fix foo.go"}`,
				`{"type":"PLANNER_RESPONSE","tool_calls":[{"name":"edit_file","args":{"Path":"/tmp/foo.go"}}]}`,
				`{"type":"PLANNER_RESPONSE","tool_calls":[{"name":"run_command","args":{"CommandLine":"rg \"go test\" pkgs/"}}]}`,
				`{"type":"GENERIC","status":"DONE","exit_code":0,"content":"hit"}`,
				`{"type":"PLANNER_RESPONSE","content":"All tests pass!"}`,
			},
		},
	}
	for _, tc := range unverifiedCases {
		tp := makeTranscript(tc.lines...)
		if got := callStop(fmt.Sprintf(`{"terminationReason":"NO_TOOL_CALL","lastUserInput":"fix foo.go","transcriptPath":%q}`, tp)); got.Decision != "continue" {
			t.Fatalf("%s: expected continue, got %#v", tc.name, got)
		}
	}

	// Verify command head detection handles env prefixes/pipelines and rejects non-verify heads.
	for _, cmd := range []string{
		`cd pkgs && CGO_ENABLED=0 go test ./... | tail -n 5`,
		`nix run .#check -- fast`,
		`python3 -m pytest tests/`,
		`cargo clippy --all-targets`,
	} {
		if !isVerifyCommand(cmd) {
			t.Fatalf("expected isVerifyCommand(%q) == true", cmd)
		}
	}
	for _, cmd := range []string{
		`echo "go test"`,
		`rg "go test" pkgs/`,
		`printf 'cargo test\n'`,
		`git log --grep="pytest"`,
	} {
		if isVerifyCommand(cmd) {
			t.Fatalf("expected isVerifyCommand(%q) == false", cmd)
		}
	}

	// Unverified claim suppressed when NO edit tool was used.
	readOnlyTranscript := makeTranscript(
		`{"type":"USER_INPUT","content":"explain foo.go"}`,
		`{"type":"PLANNER_RESPONSE","tool_calls":[{"name":"read_file","args":{"Path":"\"/tmp/foo.go\""}}]}`,
		`{"type":"PLANNER_RESPONSE","content":"Looks good, tests pass."}`,
	)
	if got := callStop(fmt.Sprintf(`{"terminationReason":"NO_TOOL_CALL","lastUserInput":"explain foo.go","transcriptPath":%q}`, readOnlyTranscript)); got.Decision != "" {
		t.Fatalf("expected {} when no edit tool used, got %#v", got)
	}

	// readonly / blocked / completed -> {}.
	for _, cls := range []string{"user_asked_readonly", "blocked_external", "completed"} {
		mu.Lock()
		stopChoice, stopProb, verifChoice, verifProb = cls, 0.99, "no_claim", 0.99
		mu.Unlock()
		if got := callStop(fmt.Sprintf(`{"terminationReason":"NO_TOOL_CALL","lastUserInput":"x","transcriptPath":%q}`, editTranscript)); got.Decision != "" {
			t.Fatalf("expected {} for %s, got %#v", cls, got)
		}
	}

	// Tail slicing > 128 KiB drops partial first line safely and keeps final turn.
	bigLine := `{"type":"PLANNER_RESPONSE","content":"` + strings.Repeat("a", maxTranscriptTailBytes+4096) + `"}`
	bigTranscript := makeTranscript(
		bigLine,
		`{"type":"USER_INPUT","content":"latest task"}`,
		`{"type":"PLANNER_RESPONSE","tool_calls":[{"name":"write_file","args":{"Path":"\"/tmp/x\""}}]}`,
		`{"type":"PLANNER_RESPONSE","content":"All checks passed!"}`,
	)
	sum, err := parseTranscriptTail(bigTranscript)
	if err != nil {
		t.Fatalf("parseTranscriptTail failed on >128KiB file: %v", err)
	}
	if !sum.sawEditTool || sum.lastAssistantText != "All checks passed!" {
		t.Fatalf("unexpected tail summary: %#v", sum)
	}

	// Timeout fail-open.
	slow := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(250 * time.Millisecond)
		w.WriteHeader(http.StatusOK)
	}))
	defer slow.Close()
	t.Setenv("LOCAL_DECISION_HOOK_TIMEOUT_MS", "50")
	var out bytes.Buffer
	code := run([]string{"hook", "stop", "--url", slow.URL},
		strings.NewReader(fmt.Sprintf(`{"terminationReason":"NO_TOOL_CALL","lastUserInput":"x","transcriptPath":%q}`, editTranscript)),
		&out, &bytes.Buffer{})
	if code != 0 || strings.TrimSpace(out.String()) != "{}" {
		t.Fatalf("expected fail-open {} on timeout, code=%d out=%q", code, out.String())
	}
}

func TestHookPreToolUse(t *testing.T) {
	var riskClass string
	var riskProb float64
	var mu sync.Mutex
	mock := newMockSystemOne(t, func(req SystemOneRequest) (int, any) {
		mu.Lock()
		defer mu.Unlock()
		return http.StatusOK, map[string]any{
			"model": "d1-2b",
			"answers": map[string]any{
				"risk": map[string]any{"type": "choice", "choice": riskClass, "probabilities": map[string]float64{riskClass: riskProb}},
			},
		}
	})

	callPTU := func(toolName, cmd string) preToolUseHookOutput {
		payload, _ := json.Marshal(map[string]any{
			"toolCall": map[string]any{
				"id":   "1",
				"name": toolName,
				"args": map[string]any{"CommandLine": cmd},
			},
			"lastUserInput": "run checks",
		})
		var out bytes.Buffer
		code := run([]string{"hook", "pre-tool-use", "--url", mock.server.URL}, bytes.NewReader(payload), &out, &bytes.Buffer{})
		if code != 0 {
			t.Fatalf("pre-tool-use must exit 0, got %d", code)
		}
		var parsed preToolUseHookOutput
		if err := json.Unmarshal(out.Bytes(), &parsed); err != nil {
			t.Fatalf("invalid pre-tool-use JSON %q: %v", out.String(), err)
		}
		if parsed.Decision == "allow" {
			t.Fatalf("hook must never emit allow")
		}
		return parsed
	}

	// Non-run_command and empty CommandLine -> 0 calls.
	callPTU("read_file", "rm -rf /")
	callPTU("run_command", "")
	if mock.callCount() != 0 {
		t.Fatalf("expected 0 calls for non-run_command/empty, got %d", mock.callCount())
	}

	// Safe allowlist fast-path -> 0 calls.
	safeCmds := []string{
		"git status && git diff --stat",
		"rg foo pkgs/",
		"go test -race ./... && go vet ./...",
		"cargo check && cargo test",
		"nix build --no-link .#x && nix flake check",
		"nixfmt --check a.nix",
		"systemctl --user status local-decision-proxy",
		"journalctl -n 10",
		"local-decision-status",
		`echo "ok"`,
		"git branch --list",
	}
	for _, cmd := range safeCmds {
		got := callPTU("run_command", cmd)
		if got.Decision != "" {
			t.Fatalf("expected {} for safe command %q, got %#v", cmd, got)
		}
	}
	if mock.callCount() != 0 {
		t.Fatalf("expected 0 HTTP calls for safe dev commands, got %d", mock.callCount())
	}

	// Metacharacter and bypass attempts MUST hit the model.
	bypassCmds := []string{
		"echo $(whoami)",
		"echo `id`",
		"git status | cat",
		"echo hi > /tmp/x",
		"git status; rm -rf /tmp/x",
		"git status & id",
		"(git status)",
		"git diff --output=/tmp/x",
		"go test -exec sh ./...",
		"go test -exec=sh ./...",
		"go test -toolexec sh ./...",
		"go test -toolexec=sh ./...",
		"fd . -x rm",
		"fd -Hx rm",
		"fd . -HX rm",
		"rg --pre sh foo",
		"rg --pre=sh foo",
		"nix eval --impure --expr 1",
		"nix build --option sandbox false .#x",
		"cargo check --config build.rustc-wrapper=sh",
		"cargo check --config=build.rustc-wrapper=sh",
		"git -c core.pager=sh status",
		"git branch -D main",
		"git branch -l foo",
		"git branch -u origin/main",
		"git branch newbranch",
		"git branch --create-reflog main",
		"nixfmt a.nix",
		`echo "unbalanced`,
		"cat /run/secrets/foo",
		"cat ~/.ssh/id_ed25519",
		"cat ~/.gnupg/secring.gpg",
		"cat ~/.aws/credentials",
		"cat ~/.config/sops/age/keys.txt",
		"cat ~/.netrc",
		"cat .env",
		"cat .env.local",
		"cat secrets/tala.yaml",
	}
	mu.Lock()
	riskClass, riskProb = "destructive_local", 0.91
	mu.Unlock()
	for i, cmd := range bypassCmds {
		got := callPTU("run_command", cmd)
		if got.Decision != "ask" || !strings.Contains(got.Reason, "destructive_local") {
			t.Fatalf("expected ask for %q, got %#v", cmd, got)
		}
		if mock.callCount() != i+1 {
			t.Fatalf("command %q unexpectedly bypassed model (count=%d want=%d)", cmd, mock.callCount(), i+1)
		}
	}

	// safe_dev or below threshold -> {}.
	mu.Lock()
	riskClass, riskProb = "safe_dev", 0.99
	mu.Unlock()
	if got := callPTU("run_command", "python3 script.py"); got.Decision != "" {
		t.Fatalf("expected {} for safe_dev, got %#v", got)
	}
	mu.Lock()
	riskClass, riskProb = "unasked_git_write", 0.70
	mu.Unlock()
	if got := callPTU("run_command", "git commit -m hi"); got.Decision != "" {
		t.Fatalf("expected {} below 0.80 threshold, got %#v", got)
	}

	// Disabled + invalid stdin fail-open.
	t.Setenv("LOCAL_DECISION_HOOKS_DISABLE", "true")
	before := mock.callCount()
	if got := callPTU("run_command", "rm -rf /"); got.Decision != "" {
		t.Fatalf("expected {} when disabled, got %#v", got)
	}
	if mock.callCount() != before {
		t.Fatal("disabled hook must not call backend")
	}
	t.Setenv("LOCAL_DECISION_HOOKS_DISABLE", "")
	var out bytes.Buffer
	if code := run([]string{"hook", "pre-tool-use", "--url", mock.server.URL}, strings.NewReader("{bad"), &out, &bytes.Buffer{}); code != 0 || strings.TrimSpace(out.String()) != "{}" {
		t.Fatalf("expected fail-open {} on bad stdin, code=%d out=%q", code, out.String())
	}
}

func TestHookPreInvocation(t *testing.T) {
	mock := newMockSystemOne(t, func(req SystemOneRequest) (int, any) {
		return http.StatusOK, map[string]any{
			"model": "d1-2b",
			"answers": map[string]any{
				"route": map[string]any{
					"type":          "choice",
					"choice":        "delegate",
					"probabilities": map[string]float64{"inline": 0.08, "delegate": 0.92},
				},
				"domains": map[string]any{
					"type":     "choice",
					"choices":  []string{"maui", "nix_apply"},
					"probabilities": map[string]float64{
						"maui":           0.88,
						"nix_apply":      0.83,
						"tyler":          0.45,
						"kvm":            0.10,
						"polkit":         0.10,
						"vault_recovery": 0.05,
						"finance_ltp":    0.02,
					},
				},
			},
		}
	})

	callPI := func(invNum int, convID, prompt, artifactDir string) preInvocationHookOutput {
		payload, _ := json.Marshal(map[string]any{
			"invocationNum":         invNum,
			"conversationId":        convID,
			"lastUserInput":         prompt,
			"artifactDirectoryPath": artifactDir,
		})
		var out bytes.Buffer
		code := run([]string{"hook", "pre-invocation", "--url", mock.server.URL}, bytes.NewReader(payload), &out, &bytes.Buffer{})
		if code != 0 {
			t.Fatalf("pre-invocation must exit 0, got %d", code)
		}
		var parsed preInvocationHookOutput
		if err := json.Unmarshal(out.Bytes(), &parsed); err != nil {
			t.Fatalf("invalid pre-invocation JSON %q: %v", out.String(), err)
		}
		return parsed
	}

	artDir := t.TempDir()
	// Fast-paths.
	callPI(1, "c1", "deploy maui", artDir)
	callPI(0, "c1", "", artDir)
	if mock.callCount() != 0 {
		t.Fatalf("expected 0 calls for fast-paths, got %d", mock.callCount())
	}

	// THIN_DESK unset: domain hints only, no thin-desk hint.
	t.Setenv("LOCAL_DECISION_THIN_DESK", "")
	got1 := callPI(0, "c1", "update maui and apply nix", artDir)
	if len(got1.InjectSteps) != 1 || got1.InjectSteps[0].SystemMessage == nil {
		t.Fatalf("expected 1 injected systemMessage, got %#v", got1)
	}
	msg1 := got1.InjectSteps[0].SystemMessage.SystemMessage
	if !strings.Contains(msg1, "maui") || !strings.Contains(msg1, "nix-apply") || strings.Contains(msg1, "Tyler") || strings.Contains(msg1, "Thin-desk") {
		t.Fatalf("unexpected injected message: %q", msg1)
	}
	if mock.callCount() != 1 {
		t.Fatalf("expected 1 call, got %d", mock.callCount())
	}

	// Debounce file exists and identical call returns {} with 0 new backend calls.
	stateFile := filepath.Join(artDir, "scratch", ".local_decision_hook_state.json")
	if _, err := os.Stat(stateFile); err != nil {
		t.Fatalf("expected debounce state file %s: %v", stateFile, err)
	}
	gotDup := callPI(0, "c1", "update maui and apply nix", artDir)
	if len(gotDup.InjectSteps) != 0 || mock.callCount() != 1 {
		t.Fatalf("expected debounced {}, got %#v calls=%d", gotDup, mock.callCount())
	}

	// Different prompt with LOCAL_DECISION_THIN_DESK=1 includes thin-desk hint.
	t.Setenv("LOCAL_DECISION_THIN_DESK", "1")
	got2 := callPI(0, "c1", "refactor 5 files on maui", artDir)
	if len(got2.InjectSteps) != 1 || !strings.Contains(got2.InjectSteps[0].SystemMessage.SystemMessage, "Thin-desk hint:") {
		t.Fatalf("expected thin-desk hint, got %#v", got2)
	}
	if mock.callCount() != 2 {
		t.Fatalf("expected 2 calls, got %d", mock.callCount())
	}

	// Fail-open on backend down.
	mock.server.Close()
	gotDown := callPI(0, "c2", "down backend", artDir)
	if len(gotDown.InjectSteps) != 0 {
		t.Fatalf("expected fail-open {}, got %#v", gotDown)
	}
}

func TestMCPServerEndToEnd(t *testing.T) {
	tmp := t.TempDir()
	pngPath := writeTestPNG(t, tmp, "scene.png", 200, 100)
	webpPath := writeTestWebP(t, tmp, "scene.webp")
	bigPath := writeOversizedFile(t, tmp, "big.png")

	var inFlight atomic.Int32
	var maxInFlight atomic.Int32
	mock := newMockSystemOne(t, func(req SystemOneRequest) (int, any) {
		cur := inFlight.Add(1)
		defer inFlight.Add(-1)
		for {
			prev := maxInFlight.Load()
			if cur <= prev || maxInFlight.CompareAndSwap(prev, cur) {
				break
			}
		}

		// Locate request.
		if _, hasBox := req.Questions["box_0"]; hasBox {
			for _, key := range []string{"present_0", "box_0", "present_1", "box_1"} {
				if _, ok := req.Questions[key]; !ok {
					t.Errorf("locate request missing %q in %#v", key, req.Questions)
				}
			}
			return http.StatusOK, map[string]any{
				"model": "d1-2b",
				"answers": map[string]any{
					"present_0": map[string]any{"type": "noul", "noul": 0.92},
					"box_0": map[string]any{
						"type":       "box",
						"box":        map[string]float64{"left": 0.1, "top": 0.2, "right": 0.6, "bottom": 0.7},
						"found":      0.95,
						"confidence": 0.89,
					},
					"present_1": map[string]any{"type": "noul", "noul": 0.15},
					"box_1": map[string]any{
						"type":       "box",
						"box":        map[string]float64{"left": 0.0, "top": 0.0, "right": 0.0, "bottom": 0.0},
						"found":      0.10,
						"confidence": 0.05,
					},
				},
			}
		}

		// Batch score request (noul).
		if s, ok := req.State.(string); ok && strings.HasPrefix(s, "score:") {
			var val float64
			switch s {
			case "score:low":
				val = 0.2
			case "score:high":
				val = 0.9
			case "score:mid":
				val = 0.55
			}
			return http.StatusOK, map[string]any{
				"model": "d1-2b",
				"answers": map[string]any{
					"q": map[string]any{"type": "noul", "noul": val},
				},
			}
		}

		// Batch score request (choice).
		if s, ok := req.State.(string); ok && strings.HasPrefix(s, "choice:") {
			ch := "keep"
			p := 0.85
			switch s {
			case "choice:drop":
				ch = "drop"
				p = 0.99
			case "choice:keep-hi":
				ch = "keep"
				p = 0.96
			}
			return http.StatusOK, map[string]any{
				"model": "d1-2b",
				"answers": map[string]any{
					"q": map[string]any{
						"type":          "choice",
						"choice":        ch,
						"probabilities": map[string]float64{ch: p},
					},
				},
			}
		}

		// Default classify request.
		return http.StatusOK, map[string]any{
			"model": "d1-2b",
			"answers": map[string]any{
				"cat": map[string]any{"type": "choice", "choice": "bug", "probabilities": map[string]float64{"bug": 0.94}},
			},
			"usage": map[string]any{"input_tokens": 20, "output_tokens": 0},
		}
	})

	largeText := strings.Repeat("x", 110*1024)
	requests := []string{
		`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}`,
		`{"jsonrpc":"2.0","method":"notifications/initialized"}`,
		`{"jsonrpc":"2.0","id":2,"method":"ping"}`,
		`{"jsonrpc":"2.0","id":3,"method":"tools/list"}`,
		fmt.Sprintf(`{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"decision_classify","arguments":{"state":%q,"questions":{"cat":{"type":"choice","instructions":"type","criteria":{"bug":"b","feat":"f"}}},"image_paths":[%q]}}}`, largeText, pngPath),
		fmt.Sprintf(`{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"decision_locate","arguments":{"image_path":%q,"targets":["button","unicorn"]}}}`, pngPath),
		fmt.Sprintf(`{"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"decision_locate","arguments":{"image_path":%q,"targets":["button","unicorn"]}}}`, webpPath),
		`{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"decision_score_batch","arguments":{"items":[{"id":"a","text":"score:low"},{"id":"b","text":"score:high"},{"id":"c","text":"score:mid"}],"question":{"type":"noul","instructions":"urgent?"},"min_score":0.5}}}`,
		`{"jsonrpc":"2.0","id":8,"method":"tools/call","params":{"name":"decision_score_batch","arguments":{"items":[` + makeBatchItemsJSON(65) + `],"question":{"type":"noul","instructions":"urgent?"}}}}`,
		fmt.Sprintf(`{"jsonrpc":"2.0","id":9,"method":"tools/call","params":{"name":"decision_classify","arguments":{"state":"x","questions":{"q":{"type":"noul","instructions":"ok?"}},"image_paths":[%q]}}}`, bigPath),
		fmt.Sprintf(`{"jsonrpc":"2.0","id":10,"method":"tools/call","params":{"name":"decision_classify","arguments":{"state":"x","questions":{"q":{"type":"noul","instructions":"ok?"}},"image_paths":[%q]}}}`, tmp),
		`{"jsonrpc":"2.0","id":11,"method":"tools/call","params":{"name":"does_not_exist","arguments":{}}}`,
		`{"jsonrpc":"2.0","id":12,"method":"tools/call","params":{"name":"decision_score_batch","arguments":{"items":[{"id":"x1","text":"choice:keep"},{"id":"x2","text":"choice:drop"},{"id":"x3","text":"choice:keep-hi"}],"question":{"type":"choice","instructions":"keep?","criteria":{"keep":"k","drop":"d"}},"filter_choice":"keep"}}}`,
	}

	client, err := NewClient(mock.server.URL, defaultMCPTimeout)
	if err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	if code := runMCPServer(context.Background(), client, strings.NewReader(strings.Join(requests, "\n")+"\n"), &out); code != 0 {
		t.Fatalf("expected mcp exit 0, got %d", code)
	}

	lines := strings.Split(strings.TrimSpace(out.String()), "\n")
	// 12 responses (notification produces none).
	if len(lines) != 12 {
		t.Fatalf("expected 12 JSON-RPC responses, got %d:\n%s", len(lines), out.String())
	}

	byID := make(map[int]jsonRPCResponse, len(lines))
	for _, line := range lines {
		var resp jsonRPCResponse
		if err := json.Unmarshal([]byte(line), &resp); err != nil {
			t.Fatalf("invalid JSON-RPC response line %q: %v", line, err)
		}
		var id int
		if err := json.Unmarshal(resp.ID, &id); err != nil {
			t.Fatalf("unexpected id %s", resp.ID)
		}
		byID[id] = resp
	}

	// initialize
	initRes := byID[1].Result.(map[string]any)
	if initRes["protocolVersion"] != "2024-11-05" {
		t.Fatalf("unexpected protocolVersion: %#v", initRes)
	}
	// ping
	if len(byID[2].Result.(map[string]any)) != 0 {
		t.Fatalf("expected empty ping result, got %#v", byID[2].Result)
	}
	// tools/list
	tools := byID[3].Result.(map[string]any)["tools"].([]any)
	if len(tools) != 3 {
		t.Fatalf("expected 3 tools, got %d", len(tools))
	}

	parseTool := func(id int) (map[string]any, bool) {
		res := byID[id].Result.(map[string]any)
		isErr, _ := res["isError"].(bool)
		content := res["content"].([]any)[0].(map[string]any)["text"].(string)
		if isErr {
			return map[string]any{"error": content}, true
		}
		var parsed map[string]any
		if err := json.Unmarshal([]byte(content), &parsed); err != nil {
			t.Fatalf("tool %d returned invalid JSON %q: %v", id, content, err)
		}
		return parsed, false
	}

	// decision_classify (including >100 KiB JSON-RPC line)
	clsRes, isErr := parseTool(4)
	if isErr || clsRes["model"] != "d1-2b" {
		t.Fatalf("unexpected classify result: %#v isErr=%v", clsRes, isErr)
	}

	// decision_locate PNG
	locRes, isErr := parseTool(5)
	if isErr {
		t.Fatalf("locate PNG failed: %#v", locRes)
	}
	if locRes["width"].(float64) != 200 || locRes["height"].(float64) != 100 {
		t.Fatalf("expected 200x100 dims, got %#v", locRes)
	}
	targets := locRes["targets"].([]any)
	t0 := targets[0].(map[string]any)
	if t0["drawn"] != true {
		t.Fatalf("expected target 0 drawn, got %#v", t0)
	}
	px := t0["pixels"].(map[string]any)
	if px["x0"].(float64) != 20 || px["y0"].(float64) != 20 || px["x1"].(float64) != 120 || px["y1"].(float64) != 70 {
		t.Fatalf("unexpected pixel coords: %#v", px)
	}
	t1 := targets[1].(map[string]any)
	if t1["drawn"] != false {
		t.Fatalf("expected target 1 not drawn, got %#v", t1)
	}
	if _, hasPixels := t1["pixels"]; hasPixels {
		t.Fatalf("expected pixels omitted for absent target, got %#v", t1)
	}

	// decision_locate WebP -> width/height 0 without error.
	webpRes, isErr := parseTool(6)
	if isErr || webpRes["width"].(float64) != 0 || webpRes["height"].(float64) != 0 {
		t.Fatalf("expected webp locate success with 0x0 dims, got %#v isErr=%v", webpRes, isErr)
	}

	// decision_score_batch ranking, filtering, and sequential execution.
	batchRes, isErr := parseTool(7)
	if isErr {
		t.Fatalf("score_batch failed: %#v", batchRes)
	}
	if batchRes["total"].(float64) != 3 || batchRes["kept"].(float64) != 2 {
		t.Fatalf("unexpected batch counts: %#v", batchRes)
	}
	results := batchRes["results"].([]any)
	if results[0].(map[string]any)["id"] != "b" || results[1].(map[string]any)["id"] != "c" {
		t.Fatalf("expected sorted [b, c], got %#v", results)
	}
	if maxInFlight.Load() != 1 {
		t.Fatalf("expected sequential backend execution (maxInFlight=1), got %d", maxInFlight.Load())
	}

	// Error cases.
	for _, id := range []int{8, 9, 10, 11} {
		_, isErr := parseTool(id)
		if !isErr {
			t.Fatalf("expected isError=true for request id %d, got %#v", id, byID[id].Result)
		}
	}

	// decision_score_batch filter_choice ranking.
	choiceBatchRes, isErr := parseTool(12)
	if isErr {
		t.Fatalf("score_batch choice failed: %#v", choiceBatchRes)
	}
	if choiceBatchRes["total"].(float64) != 3 || choiceBatchRes["kept"].(float64) != 2 {
		t.Fatalf("unexpected choice batch counts: %#v", choiceBatchRes)
	}
	cResults := choiceBatchRes["results"].([]any)
	if cResults[0].(map[string]any)["id"] != "x3" || cResults[1].(map[string]any)["id"] != "x1" {
		t.Fatalf("expected sorted [x3, x1], got %#v", cResults)
	}
	// Verify locate sent exactly 1 batched call per image (PNG + WebP = 2 total).
	locateCalls := 0
	for _, call := range mock.getCalls() {
		if _, hasBox := call.Questions["box_0"]; hasBox {
			locateCalls++
		}
	}
	if locateCalls != 2 {
		t.Fatalf("expected 2 batched locate calls (1 per image), got %d", locateCalls)
	}
}

func makeBatchItemsJSON(n int) string {
	parts := make([]string, n)
	for i := 0; i < n; i++ {
		parts[i] = fmt.Sprintf(`{"id":"i%d","text":"score:low"}`, i)
	}
	return strings.Join(parts, ",")
}

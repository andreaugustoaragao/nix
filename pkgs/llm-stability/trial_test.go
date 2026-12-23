package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestTrialAdaptiveLimits(t *testing.T) {
	for _, tt := range []struct {
		body string
		want int
	}{
		{`{"messages":[{"role":"user","content":"List my notes"}]}`, 96},
		{`{"messages":[{"role":"user","content":"Calculate the probability"}],"max_tokens":768}`, 680},
		{`{"messages":[{"role":"user","content":"x = 8; x += 2; print(x)"}]}`, 680},
		{`{"messages":[{"role":"user","content":"What is 987 / 21?"}]}`, 680},
		{`{"messages":[{"role":"user","content":"Read the latest note from 03/10/2026"}]}`, 96},
		{`{"messages":[{"role":"user","content":"Implement a queue"}],"max_tokens":300}`, 212},
		{`{"messages":[{"role":"user","content":"Debug a loop"}],"max_completion_tokens":32}`, 16},
		{`{"messages":[{"role":"user","content":"OK"}],"max_tokens":1}`, 0},
		{`{"messages":[{"role":"system","content":"Solve this"},{"role":"user","content":"list dates 2026-12-01"}]}`, 96},
		{`{"messages":[{"role":"tool","content":"debug trace"}]}`, 96},
		{`{"messages":[{"role":"user","content":[{"type":"text","text":"prove a theorem"}]}]}`, 680},
		{`{"messages":[{"role":"user","content":"solve"}],"chat_template_kwargs":{"enable_thinking":false}}`, 96},
		{`{"messages":[{"role":"user","content":"solve"}],"reasoning_budget_tokens":25}`, -1},
		{`{"messages":[{"role":"user","content":"solve"}],"thinking_budget_tokens":0}`, -1},
		{`{"messages":[{"role":"user","content":"solve"}],"reasoning_effort":"max"}`, -1},
	} {
		got, n, err := budgetBody([]byte(tt.body))
		if err != nil || n != tt.want || !json.Valid(got) || n < 0 && string(got) != tt.body {
			t.Errorf("%s: got %s (%d) %v", tt.body, got, n, err)
		}
	}
	if _, _, err := budgetBody([]byte("BAD")); err == nil {
		t.Fatal("malformed JSON accepted")
	}
}

func TestTrialProxy(t *testing.T) {
	var calls int
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/health" {
			w.Write([]byte("healthy"))
			return
		}
		calls++
		b, err := io.ReadAll(r.Body)
		if err != nil || !bytes.Contains(b, []byte(`"stream":true`)) || !bytes.Contains(b, []byte(`"reasoning_budget_tokens":680`)) ||
			!bytes.Contains(b, []byte(`"tools":[{"name":"tool"}]`)) || !bytes.Contains(b, []byte("9007199254740993")) || r.URL.RawQuery != "a=b" {
			t.Errorf("incorrect upstream request: %s, %v", b, err)
		}
		w.Header().Set("Content-Type", "text/event-stream")
		io.WriteString(w, "data: done\n\n")
	}))
	defer upstream.Close()
	u, _ := url.Parse(upstream.URL)
	handler := trialHandler(u)
	for _, tt := range []struct {
		path, body string
		status     int
		reply      string
	}{
		{"/health", "", 200, "healthy"},
		{chatPath + "?a=b", `{"messages":[{"role":"user","content":"debug this"}],"tools":[{"name":"tool"}],"seed":9007199254740993,"stream":true}`, 200, "data: done\n\n"},
		{chatPath, "{", 400, "invalid chat request\n"},
	} {
		w := httptest.NewRecorder()
		req := httptest.NewRequest("POST", tt.path, strings.NewReader(tt.body))
		handler.ServeHTTP(w, req)
		if w.Code != tt.status || w.Body.String() != tt.reply {
			t.Fatalf("%d %q", w.Code, w.Body.String())
		}
	}
	upstream.Close()
	if calls != 1 {
		t.Fatal(calls)
	}
}

func TestTrialGate(t *testing.T) {
	cases := trialCases([]byte("sample"))
	var rows []trialResult
	for _, tt := range cases {
		r := trialResult{Task: tt.name, Group: tt.group, OK: true, Seconds: 5, Stop: "stop"}
		if tt.call != "" {
			r.Stop = "tool_calls"
		}
		rows = append(rows, r)
	}
	if err := trialTotals(rows).approve(); err != nil {
		t.Fatal(err)
	}
	for _, change := range []func([]trialResult){
		func(rs []trialResult) { rs[1].OK = false },
		func(rs []trialResult) { rs[0].Error = "timeout" },
		func(rs []trialResult) { rs[3].Seconds = 65 },
		func(rs []trialResult) { rs[2].Seconds = 46; rs[3].Seconds = 48 },
		func(rs []trialResult) { rs[24].OK = false },
		func(rs []trialResult) { rs[4].Stop = "length" },
		func(rs []trialResult) {
			for i := 12; i < 16; i++ {
				rs[i].OK = false
			}
		},
	} {
		rs := append([]trialResult{}, rows...)
		change(rs)
		if trialTotals(rs).approve() == nil {
			t.Fatal("accepted broken candidate")
		}
	}
}

func TestTrialToolValidation(t *testing.T) {
	task := trialCases(nil)[1]
	for _, args := range []string{`{"name":"Hugo Estrela"}`, `{"name":"Other"}`, `{"name":"Hugo Estrela","extra":true}`, "null"} {
		var response trialReply
		if err := json.Unmarshal([]byte(`{"model":"candidate","usage":{"prompt_tokens":120,"completion_tokens":12},"choices":[{"finish_reason":"tool_calls","message":{"tool_calls":[{"function":{"name":"find_notes"}}]}}]}`), &response); err != nil {
			t.Fatal(err)
		}
		response.Choices[0].Message.Calls[0].Function.Arguments = args
		var result trialResult
		result.score(task, response, "candidate")
		if result.OK != (args == task.expected) {
			t.Fatal(args, result)
		}
	}
}

func TestTrialWaitsForBusyPort(t *testing.T) {
	holder, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer holder.Close()
	addr := holder.Addr().String()
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	if _, err := listenTrial(ctx, addr); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("bind not canceled: %v", err)
	}
	time.AfterFunc(100*time.Millisecond, func() { holder.Close() })
	ctx, cancel = context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	ln, err := listenTrial(ctx, addr)
	if err != nil {
		t.Fatal(err)
	}
	ln.Close()
}

func TestTrialApproval(t *testing.T) {
	f := filepath.Join(t.TempDir(), "approved")
	for _, tt := range []struct {
		id      string
		advance time.Duration
		ok      bool
	}{{"wrong", 0, false}, {"same", 11 * time.Minute, false}, {"same", time.Minute, true}} {
		if err := os.WriteFile(f, []byte("same"), 0600); err != nil {
			t.Fatal(err)
		}
		now := time.Now().Add(tt.advance)
		if consumeReceipt(f, tt.id, now) != tt.ok || consumeReceipt(f, tt.id, now) {
			t.Fatal(tt)
		}
	}
	// An occupied port would return EADDRINUSE if binding preceded the gate.
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	rejected := errors.New("rejected")
	err = serveTrial(context.Background(), ln.Addr().String(), http.NotFoundHandler(), func(context.Context) error { return rejected })
	if !errors.Is(err, rejected) {
		t.Fatal(err)
	}
}

func TestCodingReferences(t *testing.T) {
	for _, tc := range codingTasks() {
		t.Run(tc.name, func(t *testing.T) {
			ok, status := runGoTest(tc.ref, tc.tests)
			if !ok || status != "ok" {
				t.Fatalf("reference %s failed: ok=%v status=%s", tc.name, ok, status)
			}
		})
	}
}

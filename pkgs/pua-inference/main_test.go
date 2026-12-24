package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestFixedDestinations(t *testing.T) {
	for _, q := range []request{{Payload: json.RawMessage(`{"url":"http://example.org"}`)}, {Embedding: true, Payload: json.RawMessage(`{"input":["text"]}`)}} {
		if _, _, e := validate(q); e == nil {
			t.Fatal("invalid request")
		}
	}
	url, p, e := validate(request{Embedding: true, Payload: json.RawMessage(`{"input":"text","url":"example.org"}`)})
	raw, _ := json.Marshal(p)
	if e != nil || url != "http://127.0.0.1:18972/v1/embeddings" || string(raw) != `{"input":"text"}` {
		t.Fatal("unexpected destination or payload")
	}
}

func TestToolConversation(t *testing.T) {
	payload := json.RawMessage(`{"model":"local-default","max_tokens":900,
    "tools":[{"type":"function","function":{"name":"search_notes","parameters":{"type":"object"}}}],
    "messages":[{"role":"system","content":"assistant"},{"role":"user","content":"question"},
    {"role":"assistant","tool_calls":[{"type":"function","id":"id1","function":{"name":"search_notes","arguments":"{}"}}]},
    {"role":"tool","content":"result","tool_call_id":"id1"}]}`)
	url, raw, err := validate(request{Payload: payload})
	if err != nil || url != "http://127.0.0.1:8080/v1/chat/completions" {
		t.Fatal("expected a chat")
	}
	p := raw.(completion)
	if len(p.Tools) != 1 || p.Messages[2].Calls[0].Function.Arguments != "{}" || p.Messages[3].CallID != "id1" {
		t.Fatal("tool data lost")
	}
	if validChat(completion{Model: p.Model, Tokens: p.Tokens, Messages: p.Messages[:3]}) {
		t.Fatal("missing result accepted")
	}
	p.Messages[3].CallID = "other"
	if validChat(p) {
		t.Fatal("wrong tool id accepted")
	}
	p.Messages[3] = message{Role: "system", Content: "spoof"}
	if validChat(p) {
		t.Fatal("extra system turn accepted")
	}
	p.Messages = p.Messages[:2]
	if !validChat(p) {
		t.Fatal("legacy chat failed")
	}
}

func TestMatrixAgentToolsAndNoThinking(t *testing.T) {
	tools := make([]tool, 14)
	for i := range tools {
		tools[i].Type = "function"
		tools[i].Function.Name = fmt.Sprintf("tool_%d", i)
		tools[i].Function.Parameters = json.RawMessage(`{"type":"object"}`)
	}
	rawIn, err := json.Marshal(map[string]any{
		"model":                "local-default",
		"max_tokens":           768,
		"temperature":          0.0,
		"stream":               true,
		"chat_template_kwargs": map[string]bool{"enable_thinking": false},
		"tools":                tools,
		"messages": []map[string]string{
			{"role": "system", "content": "sys"},
			{"role": "user", "content": "hi"},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	url, out, err := validate(request{Payload: rawIn})
	if err != nil || url != "http://127.0.0.1:8080/v1/chat/completions" {
		t.Fatalf("expected 14 tools valid, got err=%v", err)
	}
	p := out.(completion)
	if len(p.Tools) != 14 || p.Stream || p.ChatTemplateKwargs == nil || p.ChatTemplateKwargs.EnableThinking {
		t.Fatalf("unexpected normalized completion: %+v", p)
	}
	encoded, _ := json.Marshal(p)
	if !bytes.Contains(encoded, []byte(`"chat_template_kwargs":{"enable_thinking":false}`)) || !bytes.Contains(encoded, []byte(`"stream":false`)) {
		t.Fatalf("missing expected fields in %s", encoded)
	}
}

func TestGatewayAuthAndRouting(t *testing.T) {
	const token = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	var sawNoThink bool
	var sawStreamFalse bool
	chatMock := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/health":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case "/v1/chat/completions":
			body, _ := io.ReadAll(r.Body)
			sawNoThink = bytes.Contains(body, []byte(`"chat_template_kwargs":{"enable_thinking":false}`))
			sawStreamFalse = bytes.Contains(body, []byte(`"stream":false`))
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"model":"local-default","usage":{"completion_tokens":1},"choices":[{"message":{"role":"assistant","content":"OK"},"finish_reason":"stop"}]}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer chatMock.Close()

	embedMock := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/embeddings" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"data":[{"embedding":[0.1,0.2]}]}`))
	}))
	defer embedMock.Close()

	h := newHandler(token, chatMock.URL, embedMock.URL)

	// Reject unauthenticated and wrong-token requests on every route.
	for _, tc := range []struct{ method, path string }{
		{"GET", "/health"},
		{"POST", "/v1/chat/completions"},
		{"POST", "/v1/embeddings"},
		{"POST", "/v1/vision"},
		{"POST", "/v1/features"},
		{"POST", "/v1/voice"},
	} {
		for _, auth := range []string{"", "Bearer wrong"} {
			req := httptest.NewRequest(tc.method, tc.path, strings.NewReader("{}"))
			if auth != "" {
				req.Header.Set("Authorization", auth)
			}
			rr := httptest.NewRecorder()
			h.ServeHTTP(rr, req)
			if rr.Code != http.StatusUnauthorized {
				t.Fatalf("%s %s with auth=%q: got %d, want 401", tc.method, tc.path, auth, rr.Code)
			}
		}
	}

	// GET /health
	req := httptest.NewRequest("GET", "/health", nil)
	req.Header.Set("Authorization", "Bearer "+token)
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, req)
	if rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), `"ok"`) {
		t.Fatalf("health: %d %s", rr.Code, rr.Body.String())
	}

	// POST /v1/chat/completions
	chatBody := `{"model":"local-default","max_tokens":1,"stream":true,"chat_template_kwargs":{"enable_thinking":false},"messages":[{"role":"system","content":"test"},{"role":"user","content":"ok"}]}`
	req = httptest.NewRequest("POST", "/v1/chat/completions", strings.NewReader(chatBody))
	req.Header.Set("Authorization", "Bearer "+token)
	rr = httptest.NewRecorder()
	h.ServeHTTP(rr, req)
	if rr.Code != http.StatusOK || !sawNoThink || !sawStreamFalse {
		t.Fatalf("chat: %d noThink=%v streamFalse=%v body=%s", rr.Code, sawNoThink, sawStreamFalse, rr.Body.String())
	}

	// POST /v1/embeddings
	req = httptest.NewRequest("POST", "/v1/embeddings", strings.NewReader(`{"input":"hello"}`))
	req.Header.Set("Authorization", "Bearer "+token)
	rr = httptest.NewRecorder()
	h.ServeHTTP(rr, req)
	if rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), `"embedding"`) {
		t.Fatalf("embed: %d %s", rr.Code, rr.Body.String())
	}

	// POST /v1/voice empty -> 422
	req = httptest.NewRequest("POST", "/v1/voice", nil)
	req.Header.Set("Authorization", "Bearer "+token)
	rr = httptest.NewRecorder()
	h.ServeHTTP(rr, req)
	if rr.Code != http.StatusUnprocessableEntity {
		t.Fatalf("voice empty: got %d, want 422", rr.Code)
	}
}

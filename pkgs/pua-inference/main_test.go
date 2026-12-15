package main

import (
	"encoding/json"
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
	payload := json.RawMessage(`{"model":"qwen4-35b-a3b-local","max_tokens":900,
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

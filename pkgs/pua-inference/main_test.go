package main

import (
	"encoding/json"
	"testing"
)

func TestFixedDestinations(t *testing.T) {
	for _, q := range []request{{false, json.RawMessage(`{"url":"http://example.org"}`)}, {true, json.RawMessage(`{"input":["text"]}`)}} {
		if _, _, e := validate(q); e == nil {
			t.Fatal("invalid request")
		}
	}
	url, p, e := validate(request{true, json.RawMessage(`{"input":"text","url":"example.org"}`)})
	raw, _ := json.Marshal(p)
	if e != nil || url != "http://127.0.0.1:18972/v1/embeddings" || string(raw) != `{"input":"text"}` {
		t.Fatal("unexpected destination or payload")
	}
}

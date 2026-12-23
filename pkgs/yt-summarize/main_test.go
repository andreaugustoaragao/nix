package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestParseVTT(t *testing.T) {
	raw := `WEBVTT
Kind: captions
Language: en

00:00:01.000 --> 00:00:03.000
Hello <c>world</c>

00:00:03.000 --> 00:00:05.000
Hello world

00:00:35.000 --> 00:00:38.000
Next section starts here.
`
	got := parseVTT(raw)
	if !strings.Contains(got, "[00:01] Hello world") {
		t.Fatalf("missing first cue: %q", got)
	}
	if strings.Count(got, "Hello world") != 1 {
		t.Fatalf("expected deduplicated cue: %q", got)
	}
	if !strings.Contains(got, "[00:35] Next section starts here.") {
		t.Fatalf("missing second cue: %q", got)
	}
}

func TestBuildContent(t *testing.T) {
	v := buildContent("hi", []byte("mp4"), nil)
	if len(v) != 2 || v[0]["type"] != "video_url" || v[1]["type"] != "text" {
		t.Fatalf("unexpected video parts: %#v", v)
	}
	f := buildContent("hi", nil, [][]byte{[]byte("jpg1"), []byte("jpg2")})
	if len(f) != 3 || f[0]["type"] != "image_url" || f[1]["type"] != "image_url" || f[2]["type"] != "text" {
		t.Fatalf("unexpected frame parts: %#v", f)
	}
}

func TestCallLLM(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Fatal(err)
		}
		if body["model"] != "test-model" || body["reasoning_effort"] != "low" {
			t.Fatalf("unexpected body: %#v", body)
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"choices": []map[string]any{{"message": map[string]string{"content": "ok summary"}}},
			"usage":   map[string]int{"prompt_tokens": 10, "completion_tokens": 5},
		})
	}))
	defer srv.Close()

	cfg := config{endpoint: srv.URL, model: "test-model", reasoningEffort: "low", maxTokens: 128}
	got, inTok, outTok, err := callLLM(context.Background(), cfg, buildContent("hi", []byte("x"), nil))
	if err != nil || got != "ok summary" || inTok != 10 || outTok != 5 {
		t.Fatalf("got=%q in=%d out=%d err=%v", got, inTok, outTok, err)
	}
}

func TestSupportsVideo(t *testing.T) {
	mk := func(mods []string) *httptest.Server {
		return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/v1/models" {
				http.NotFound(w, r)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"data": []map[string]any{
					{"architecture": map[string]any{"input_modalities": mods}},
				},
			})
		}))
	}
	muse := mk([]string{"text", "image", "video"})
	defer muse.Close()
	if !supportsVideo(context.Background(), muse.URL+"/v1/chat/completions") {
		t.Fatal("expected video support for muse")
	}
	qwen := mk([]string{"text", "image"})
	defer qwen.Close()
	if supportsVideo(context.Background(), qwen.URL+"/v1/chat/completions") {
		t.Fatal("expected no video support for qwen")
	}
}

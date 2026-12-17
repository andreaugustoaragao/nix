package main

import (
	"bytes"
	"context"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
)

func TestVoiceBoundaries(t *testing.T) {
	for _, n := range []int{0, audioLimit + 1} {
		r := httptest.NewRequest("POST", "/v1/voice", bytes.NewReader(make([]byte, n)))
		if _, e := readRequest(httptest.NewRecorder(), r); e == nil {
			t.Fatal("accepted oversized or empty input")
		}
	}
	if infer(nil, request{Audio: []byte("x"), Focus: "x"}) != nil {
		t.Fatal("mixed request")
	}
}
func TestLocalVoice(t *testing.T) {
	path := os.Getenv("SYNTHETIC_VOICE_TEST")
	if path == "" {
		t.Skip("local speech model")
	}
	audio, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	text, err := transcribe(context.Background(), audio)
	if err != nil || !strings.Contains(strings.ToLower(text), "network") {
		t.Fatalf("synthetic voice mismatch (%v)", err)
	}
}

package chatops

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"faragao.net/matrix-ops/internal/matrix"
)

func TestTypingRefreshAndStop(t *testing.T) {
	type update struct {
		Typing  bool
		Timeout int
	}
	requests := make(chan update, 8)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "PUT" || r.URL.Path != "/_matrix/client/v3/rooms/!r:home/typing/@bot:home" || r.Header.Get("Authorization") != "Bearer fake" || r.Header.Get("Content-Type") != "application/json" {
			t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
		}
		var body update
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Error(err)
		}
		requests <- body
		// A rate-limited notification must not trigger rapid retries.
		if len(requests) == 1 {
			w.WriteHeader(429)
		}
	}))
	defer srv.Close()
	a := NewAssistant(t.Context(), []string{"!r:home", "!idle:home"})
	mx := matrix.NewClient(srv.URL, "fake")
	sent := map[string]time.Time{}
	now := time.Now()
	active := map[string]bool{"!r:home": true, "other": true}
	for _, elapsed := range []time.Duration{0, time.Second, 14 * time.Second, 15 * time.Second} {
		a.updateTyping(mx, "@bot:home", active, sent, now.Add(elapsed))
	}
	a.updateTyping(mx, "@bot:home", nil, sent, now.Add(16*time.Second))
	a.updateTyping(mx, "@bot:home", nil, sent, now.Add(17*time.Second))
	if len(requests) != 3 || len(sent) != 0 {
		t.Fatalf("got %d updates, pending: %d", len(requests), len(sent))
	}
	for _, want := range []update{{true, 30000}, {true, 30000}, {false, 0}} {
		if got := <-requests; got != want {
			t.Fatalf("got %+v want %+v", got, want)
		}
	}
}

func TestTypingWorker(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	a := NewAssistant(ctx, []string{"console", "alerts", "briefings", "changes"})
	var pending atomic.Bool
	a.client.Transport = transportFunc(func(r *http.Request) (*http.Response, error) {
		switch r.URL.Path {
		case "/event":
			pending.Store(true)
			return &http.Response{StatusCode: 202, Body: http.NoBody}, nil
		case "/typing":
			body := `["other"]`
			if pending.Load() {
				body = `["alerts","other"]`
			}
			return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body))}, nil
		default:
			t.Error("unexpected agent request")
			return nil, io.EOF
		}
	})
	updates := make(chan bool, 8)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/_matrix/client/v3/rooms/alerts/typing/bot" {
			t.Error("typing leaked outside active room")
		}
		var state struct{ Typing bool }
		if err := json.NewDecoder(r.Body).Decode(&state); err != nil {
			t.Error(err)
		}
		updates <- state.Typing
	}))
	defer srv.Close()
	mx := matrix.NewClient(srv.URL, "fake")
	b := Bot{Ask: a, Sender: mx, AllowedUser: "andre", BotMXID: "bot"}
	done := make(chan struct{})
	go func() { defer close(done); a.RunTyping(mx, "bot") }()
	defer func() { cancel(); <-done }()
	now := time.Now()
	ev := matrix.RoomEvent{RoomID: "alerts", EventID: "$request", Sender: "guest", OriginServerTS: now.UnixMilli(), MsgType: "m.text", Body: "Any outages?"}
	b.HandleEvent(ctx, ev, now)
	if pending.Load() {
		t.Fatal("unauthorized request admitted")
	}
	ev.Sender = "andre"
	b.HandleEvent(ctx, ev, now)
	expect := func(on bool) {
		t.Helper()
		select {
		case got := <-updates:
			if got != on {
				t.Fatalf("typing=%v want %v", got, on)
			}
		case <-time.After(3 * time.Second):
			t.Fatal("no update")
		}
	}
	expect(true)
	a.typing.figure("alerts", 1)
	a.typing.figure("alerts", 1)
	pending.Store(false)
	a.typing.figure("alerts", -1)
	if !a.typingRooms()["alerts"] {
		t.Fatal("pending figure must keep typing active")
	}
	a.typing.figure("alerts", -1)
	expect(false)
}

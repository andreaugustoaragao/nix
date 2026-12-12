package chatops

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"faragao.net/matrix-ops/internal/clients"
	"faragao.net/matrix-ops/internal/matrix"
)

type notices chan string

func (n notices) SendMessage(_ context.Context, room, kind, plain, html, root string) (string, error) {
	n <- room + " " + kind + " " + root + " " + html + plain
	return "$sent", nil
}

func TestAskRooms(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v2/alerts":
			io.WriteString(w, `[{"labels":{"alertname":"APDown","device":"upstairs"},"annotations":{"summary":"excluded"}}]`)
		case "/infer":
			raw, _ := io.ReadAll(r.Body)
			if !strings.Contains(string(raw), "APDown") || strings.Contains(string(raw), "excluded") || r.Header.Get("Authorization") != "" {
				t.Error("unexpected model input")
			}
			io.WriteString(w, `{"choices":[{"finish_reason":"stop","message":{"content":"Check AP"}}]}`)
		default:
			http.Error(w, "offline", 503)
		}
	}))
	defer srv.Close()
	rooms := []string{"alerts", "briefings", "changes", "console"}
	now := time.Now()
	for _, room := range rooms {
		n := make(notices, 2)
		a := NewAssistant(t.Context(), rooms)
		a.endpoint = srv.URL + "/infer"
		b := Bot{Ask: a, Sender: n, AllowedUser: "andre", ConsoleRoomID: "console", Backend: clients.NewBackend(srv.URL, srv.URL, srv.URL, "test", srv.URL, "test")}
		ev := matrix.RoomEvent{RoomID: room, Sender: "andre", EventID: "$q", OriginServerTS: now.UnixMilli(), MsgType: "m.text", Body: "!ask status?"}
		if room == "changes" {
			ev.ThreadRoot = "$root"
			ev.Body = "> <bot> excluded\n\n!ask status?"
		}
		if room == "console" {
			a.endpoint = srv.URL + "/offline"
		}
		b.HandleEvent(t.Context(), ev, now)
		select {
		case msg := <-n:
			root, want := "$q", "Check AP"
			if room == "changes" {
				root = "$root"
			}
			if room == "console" {
				want = "Local model unavailable"
			}
			if !strings.HasPrefix(msg, room+" m.notice "+root+" ") || !strings.Contains(msg, want) {
				t.Error(msg)
			}
		case <-time.After(3 * time.Second):
			t.Fatal("missing answer")
		}
	}
}

func TestAskGuards(t *testing.T) {
	now := time.Now()
	b := Bot{Ask: NewAssistant(t.Context(), []string{"alerts", "console"}), AllowedUser: "andre", ConsoleRoomID: "console"}
	for _, ev := range []matrix.RoomEvent{
		{RoomID: "alerts", Sender: "other", Body: "!ask status"},
		{RoomID: "family", Sender: "andre", Body: "!ask status"},
		{RoomID: "alerts", Sender: "andre", Body: "!maint 5"},
		{RoomID: "alerts", Sender: "andre", Body: "!ask status", OriginServerTS: 1},
	} {
		ev.MsgType = "m.text"
		ev.EventID = "$q"
		if ev.OriginServerTS == 0 {
			ev.OriginServerTS = now.UnixMilli()
		}
		b.HandleEvent(t.Context(), ev, now)
	}
	if len(b.cmdHistory) != 0 {
		t.Fatal("unauthorized dispatch")
	}
}

func TestWorkstationModel(t *testing.T) {
	if os.Getenv("TEST_WORKSTATION_MODEL") != "1" {
		t.Skip("opt-in synthetic model test")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 45*time.Second)
	defer cancel()
	a := NewAssistant(ctx, nil)
	a.endpoint = "http://127.0.0.1:8080/v1/chat/completions"
	answer := a.complete(ctx, "Did the update break the internet?", "Synthetic 09:15 MST. Prometheus from maui: WAN probe passed, upstairs AP scrape failed. Alertmanager APDown. Loki unavailable.")
	if answer == "" {
		t.Fatal("missing model response")
	}
	t.Log(answer)
}

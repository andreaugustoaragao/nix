package chatops

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"faragao.net/matrix-ops/internal/clients"
	"faragao.net/matrix-ops/internal/matrix"
)

type notices chan string

func (n notices) SendMessage(_ context.Context, room, kind, plain, html, root string) (string, error) {
	n <- room + " " + kind + " " + root + " " + plain
	return "$sent", nil
}

type transportFunc func(*http.Request) (*http.Response, error)

func (f transportFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestAskRooms(t *testing.T) {
	rooms := []string{"console", "alerts", "briefings", "changes"}
	now := time.Now()
	n := make(notices, 4)
	a := NewAssistant(t.Context(), rooms)
	b := Bot{Ask: a, Sender: n, AllowedUser: "andre", BotMXID: "bot", ConsoleRoomID: "console"}
	for _, room := range rooms {
		called := false
		a.client.Transport = transportFunc(func(r *http.Request) (*http.Response, error) {
			called = true
			var job struct{ Room, Root, Question, Kind string }
			if json.NewDecoder(r.Body).Decode(&job) != nil || job.Room != room || job.Root != "$root" || job.Question != "status?" || job.Kind != "ask" {
				t.Errorf("bad job %+v", job)
			}
			return &http.Response{StatusCode: 202, Body: http.NoBody}, nil
		})
		ev := matrix.RoomEvent{RoomID: room, Sender: "andre", EventID: "$q", ThreadRoot: "$root", OriginServerTS: now.UnixMilli(), MsgType: "m.text", Body: "> <bot> ignored\n\n!ask status?"}
		if room == "changes" {
			ev.Body = "status?"
		}
		b.HandleEvent(t.Context(), ev, now)
		if !called {
			t.Errorf("no admission for %s", room)
		}
	}
	a.client.Transport = transportFunc(func(*http.Request) (*http.Response, error) { return nil, io.EOF })
	b.HandleEvent(t.Context(), matrix.RoomEvent{RoomID: "alerts", Sender: "andre", EventID: "$q", OriginServerTS: now.UnixMilli(), MsgType: "m.text", Body: "!ask test"}, now)
	select {
	case m := <-n:
		if !strings.Contains(m, "alerts m.notice $q Assistant unavailable") {
			t.Error(m)
		}
	case <-time.After(time.Second):
		t.Fatal("no fallback")
	}
}
func TestEvidenceBoundary(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v2/alerts":
			io.WriteString(w, `[{"labels":{"alertname":"APDown"},"startsAt":"2026-12-10T02:14:55Z","annotations":{"summary":"excluded"}}]`)
		case "/loki/api/v1/query_range":
			if !strings.Contains(r.URL.Query().Get("query"), `\\.\\*`) {
				t.Error("unescaped search")
			}
			io.WriteString(w, `{"status":"success","data":{"result":[]}}`)
		default:
			t.Error("unexpected request")
		}
	}))
	defer srv.Close()
	b := Bot{Backend: clients.NewBackend(srv.URL, srv.URL, srv.URL, "test", srv.URL, ""), Timezone: "America/Denver"}
	run := func(name, q string) string { return b.lookup(t.Context(), name, q, time.Now()) }
	if answer := run("get_active_alerts", ""); !strings.Contains(answer, "APDown") || !strings.Contains(answer, "2026-12-09 19:14:55 MST") || strings.Contains(answer, "excluded") {
		t.Fatal(answer)
	}
	if run("execute", "") != "Unknown tool" || !strings.Contains(run("search_logs", "all test"), "Supply") {
		t.Fatal("unsafe dispatch")
	}
	if !strings.Contains(run("search_logs", "maui .*"), "0 matches") {
		t.Fatal("Loki search")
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

func TestChangesContext(t *testing.T) {
	a := NewAssistant(t.Context(), []string{"console", "alerts", "briefings", "changes"})
	b := Bot{Ask: a, AllowedUser: "andre", BotMXID: "bot", ConsoleRoomID: "console", ChangesRoomID: "changes"}
	now := time.Now()
	for _, tc := range []struct{ body, reply, kind, root string }{
		{"!ask explain the last update on maui", "", "changes", "$question"},
		{"> <bot> package list\n\nWhat does this mean?", "$report", "changes", "$report"},
		{"!packages", "$report", "packages", "$report"},
	} {
		calls := 0
		a.client.Transport = transportFunc(func(r *http.Request) (*http.Response, error) {
			calls++
			var j struct{ Kind, Root string }
			if json.NewDecoder(r.Body).Decode(&j) != nil || j.Kind != tc.kind || j.Root != tc.root {
				t.Errorf("%+v", j)
			}
			return &http.Response{StatusCode: 202, Body: http.NoBody}, nil
		})
		b.HandleEvent(t.Context(), matrix.RoomEvent{RoomID: "changes", Sender: "andre", OriginServerTS: now.UnixMilli(), MsgType: "m.text", EventID: "$question", Body: tc.body, ReplyTo: tc.reply}, now)
		if calls != 1 {
			t.Errorf("missed %q", tc.body)
		}
	}
}

func TestSearchBoundary(t *testing.T) {
	for _, q := range []string{"maui logs", "192.168.40.3", "status faragao.net", "abc@corp", "token abc", "fd00::5", "https://example.com", "teka status", "10.0.0.1 logs"} {
		if validSearch(q) {
			t.Errorf("unexpected public search %s", q)
		}
	}
	if !validSearch("NixOS 26.11 release notes site:nixos.org") {
		t.Fatal("public query blocked")
	}
	hits := parseSearch("event: message\ndata: " + `{"result":{"content":[{"text":"Title: Notes\nURL: https://example.org/\nHighlights: version\n---\nTitle: Bad\nURL: javascript:bad\nx"}]}}` + "\n")
	if len(hits) != 1 || hits[0].Title != "Notes" {
		t.Fatal(hits)
	}
}
func TestSingleNetworkRoom(t *testing.T) {
	a := NewAssistant(t.Context(), []string{"network"})
	b := Bot{Ask: a, AllowedUser: "andre", BotMXID: "bot", ConsoleRoomID: "network", ChangesRoomID: "network"}
	now := time.Now()
	var kinds []string
	a.client.Transport = transportFunc(func(r *http.Request) (*http.Response, error) {
		var job struct{ Kind, Role string }
		if json.NewDecoder(r.Body).Decode(&job) != nil || job.Role != "Console" {
			t.Errorf("unexpected admission: %+v", job)
		}
		kinds = append(kinds, job.Kind)
		return &http.Response{StatusCode: 202, Body: http.NoBody}, nil
	})
	ev := matrix.RoomEvent{RoomID: "network", Sender: "andre", OriginServerTS: now.UnixMilli(), MsgType: "m.text", EventID: "$q", Body: "testing"}
	b.HandleEvent(t.Context(), ev, now)
	ev.Body = "!packages"
	b.HandleEvent(t.Context(), ev, now)
	ev.Sender, ev.MsgType, ev.Body = "bot", "m.notice", "[FIRING:1] host"
	b.HandleEvent(t.Context(), ev, now)
	ev.Body = "Ordinary assistant reply"
	b.HandleEvent(t.Context(), ev, now)
	if strings.Join(kinds, ",") != "ask,packages,card,digest" {
		t.Fatal(kinds)
	}
}

func TestPlainRooms(t *testing.T) {
	rooms := []string{"console", "alerts", "briefings", "changes"}
	a := NewAssistant(t.Context(), rooms)
	b := Bot{Ask: a, AllowedUser: "andre", BotMXID: "bot", ConsoleRoomID: "console", ChangesRoomID: "changes"}
	now := time.Now()
	var jobs []map[string]any
	a.client.Transport = transportFunc(func(r *http.Request) (*http.Response, error) {
		var j map[string]any
		json.NewDecoder(r.Body).Decode(&j)
		jobs = append(jobs, j)
		return &http.Response{StatusCode: 202, Body: http.NoBody}, nil
	})
	ev := matrix.RoomEvent{Sender: "andre", OriginServerTS: now.UnixMilli(), MsgType: "m.text", EventID: "$q", Body: "What just happened?"}
	for _, room := range rooms {
		ev.RoomID = room
		b.HandleEvent(t.Context(), ev, now)
		if len(jobs) == 0 || strings.ToLower(jobs[len(jobs)-1]["role"].(string)) != room {
			t.Fatal(jobs)
		}
	}
	ev.Sender = "bot"
	ev.Body = "nixos-upgrade complete on maui:\nupdate"
	ev.MsgType = "m.notice"
	b.HandleEvent(t.Context(), ev, now)
	ev.Body = "Changes · Local AI\nexample"
	b.HandleEvent(t.Context(), ev, now)
	if len(jobs) != 5 || jobs[4]["kind"] != "digest" {
		t.Fatal(jobs)
	}
}

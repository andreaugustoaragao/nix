package chatops

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"faragao.net/matrix-ops/internal/clients"
	"faragao.net/matrix-ops/internal/config"
	"faragao.net/matrix-ops/internal/matrix"
	"faragao.net/matrix-ops/internal/metrics"
)

type spySender struct {
	mu   sync.Mutex
	msgs []struct {
		room  string
		plain string
		html  string
	}
}

func (s *spySender) SendMessage(_ context.Context, roomID, _ string, plain, htmlBody, _ string) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.msgs = append(s.msgs, struct {
		room  string
		plain string
		html  string
	}{room: roomID, plain: plain, html: htmlBody})
	return "$reply", nil
}

func TestBotSecurityGuards(t *testing.T) {
	spy := &spySender{}
	reg := metrics.New()
	bot := &Bot{
		Sender:        spy,
		Metrics:       reg,
		BotMXID:       "@alertbot:matrix.faragao.net",
		AllowedUser:   "@andre:matrix.faragao.net",
		ConsoleRoomID: "!console:matrix.faragao.net",
		ChangesRoomID: "!changes:matrix.faragao.net",
	}

	now := time.Now().UTC()
	// 1. Unauthorized sender rejected
	bot.HandleEvent(context.Background(), matrix.RoomEvent{
		RoomID:         "!console:matrix.faragao.net",
		Sender:         "@intruder:matrix.faragao.net",
		OriginServerTS: now.UnixMilli(),
		MsgType:        "m.text",
		Body:           "!help",
	}, now)
	if len(spy.msgs) != 0 {
		t.Fatalf("expected 0 messages for unauthorized sender, got %d", len(spy.msgs))
	}
	if !strings.Contains(reg.Render(), "matrix_ops_unauthorized_total 1") {
		t.Fatalf("expected unauthorized counter = 1")
	}

	// 2. Non-console room ignored even from AllowedUser
	bot.HandleEvent(context.Background(), matrix.RoomEvent{
		RoomID:         "!family:matrix.faragao.net",
		Sender:         "@andre:matrix.faragao.net",
		OriginServerTS: now.UnixMilli(),
		MsgType:        "m.text",
		Body:           "!help",
	}, now)
	if len(spy.msgs) != 0 {
		t.Fatalf("expected 0 messages from wrong room")
	}

	// 3. Stale backlog event (>5m) ignored
	bot.HandleEvent(context.Background(), matrix.RoomEvent{
		RoomID:         "!console:matrix.faragao.net",
		Sender:         "@andre:matrix.faragao.net",
		OriginServerTS: now.Add(-10 * time.Minute).UnixMilli(),
		MsgType:        "m.text",
		Body:           "!help",
	}, now)
	if len(spy.msgs) != 0 {
		t.Fatalf("expected stale command ignored")
	}

	// 4. Valid event handled
	bot.HandleEvent(context.Background(), matrix.RoomEvent{
		RoomID:         "!console:matrix.faragao.net",
		Sender:         "@andre:matrix.faragao.net",
		OriginServerTS: now.UnixMilli(),
		MsgType:        "m.text",
		Body:           "!help",
	}, now)
	if len(spy.msgs) != 1 || spy.msgs[0].room != "!console:matrix.faragao.net" {
		t.Fatalf("expected 1 reply in console room, got %+v", spy.msgs)
	}
}

func TestLogsSafetyAndDurationCap(t *testing.T) {
	var capturedQuery string
	lokiSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		capturedQuery = r.URL.Query().Get("query")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"status": "success",
			"data":   map[string]any{"result": []any{}},
		})
	}))
	defer lokiSrv.Close()

	spy := &spySender{}
	bot := &Bot{
		Sender:        spy,
		Backend:       clients.NewBackend("", "", lokiSrv.URL, "loki-tok", "", ""),
		BotMXID:       "@alertbot:matrix.faragao.net",
		AllowedUser:   "@andre:matrix.faragao.net",
		ConsoleRoomID: "!console:matrix.faragao.net",
	}

	now := time.Now().UTC()
	// >24h window rejected
	bot.HandleEvent(context.Background(), matrix.RoomEvent{
		RoomID: "!console:matrix.faragao.net", Sender: "@andre:matrix.faragao.net",
		OriginServerTS: now.UnixMilli(), MsgType: "m.text", Body: "!logs chief-tui-opn unbound 48h",
	}, now)
	if len(spy.msgs) == 0 || !strings.Contains(spy.msgs[len(spy.msgs)-1].plain, "<=24h") {
		t.Fatalf("expected >24h rejection, got %+v", spy.msgs)
	}

	// Unknown device rejected
	bot.HandleEvent(context.Background(), matrix.RoomEvent{
		RoomID: "!console:matrix.faragao.net", Sender: "@andre:matrix.faragao.net",
		OriginServerTS: now.UnixMilli(), MsgType: "m.text", Body: "!logs evilhost",
	}, now)
	if !strings.Contains(spy.msgs[len(spy.msgs)-1].plain, "unknown device") {
		t.Fatalf("expected unknown device error")
	}

	// Injection attempt sanitized via QuoteMeta
	bot.HandleEvent(context.Background(), matrix.RoomEvent{
		RoomID: "!console:matrix.faragao.net", Sender: "@andre:matrix.faragao.net",
		OriginServerTS: now.UnixMilli(), MsgType: "m.text", Body: `!logs maui foo"}|bad(pat 15m`,
	}, now)
	if !strings.Contains(capturedQuery, `{device="maui"} |~ "(?i)foo`) || strings.Contains(capturedQuery, `"}|bad`) {
		t.Fatalf("LogQL injection was not sanitized: %s", capturedQuery)
	}
}

func TestPhaseCCommandsAndAudit(t *testing.T) {
	var createdSilence bool
	var deletedSilence string
	var maintMinutes int
	var gotMaintCall bool

	amSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/api/v2/silences":
			createdSilence = true
			_ = json.NewEncoder(w).Encode(map[string]string{"silenceID": "sil-12345678"})
		case r.Method == http.MethodDelete && strings.HasPrefix(r.URL.Path, "/api/v2/silence/"):
			deletedSilence = strings.TrimPrefix(r.URL.Path, "/api/v2/silence/")
			w.WriteHeader(http.StatusOK)
		default:
			http.Error(w, "unexpected", http.StatusBadRequest)
		}
	}))
	defer amSrv.Close()

	nwSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/maintenance" && r.Method == http.MethodPost {
			gotMaintCall = true
			raw, _ := io.ReadAll(r.Body)
			var req struct {
				Minutes int `json:"minutes"`
			}
			_ = json.Unmarshal(raw, &req)
			maintMinutes = req.Minutes
			_ = json.NewEncoder(w).Encode(map[string]any{
				"ok":                 true,
				"maintenance_active": req.Minutes > 0,
				"maintenance_until":  "2026-11-28T20:00:00Z",
				"note":               "router upgrade",
			})
			return
		}
		http.Error(w, "unexpected", http.StatusBadRequest)
	}))
	defer nwSrv.Close()

	spy := &spySender{}
	bot := &Bot{
		Sender:        spy,
		Backend:       clients.NewBackend("", amSrv.URL, "", "", nwSrv.URL, "fleet-tok"),
		Timezone:      "America/Denver",
		BotMXID:       "@alertbot:matrix.faragao.net",
		AllowedUser:   "@andre:matrix.faragao.net",
		ConsoleRoomID: "!console:matrix.faragao.net",
		ChangesRoomID: "!changes:matrix.faragao.net",
		WoLTargets: map[string]config.WoLTarget{
			"workstation": {Name: "workstation", MAC: "98:b7:85:1f:58:48", Broadcasts: []string{"127.0.0.1:9"}, Note: "test note"},
		},
	}

	now := time.Now().UTC()
	sendCmd := func(body string) {
		bot.HandleEvent(context.Background(), matrix.RoomEvent{
			RoomID: "!console:matrix.faragao.net", Sender: "@andre:matrix.faragao.net",
			OriginServerTS: now.UnixMilli(), MsgType: "m.text", Body: body,
		}, now)
	}

	// >24h silence rejected
	sendCmd("!silence TargetDown 48h too long")
	if createdSilence {
		t.Fatalf("expected >24h silence to be rejected")
	}

	// Valid silence creates silence AND audits #ops-changes
	sendCmd("!silence TargetDown 2h planned reboot")
	if !createdSilence {
		t.Fatalf("expected silence creation")
	}
	if len(spy.msgs) < 2 || spy.msgs[len(spy.msgs)-1].room != "!changes:matrix.faragao.net" {
		t.Fatalf("expected audit log to #ops-changes")
	}

	// Unsilence
	sendCmd("!unsilence sil-12345678")
	if deletedSilence != "sil-12345678" {
		t.Fatalf("deletedSilence=%q want sil-12345678", deletedSilence)
	}

	// >8h maint rejected
	sendCmd("!maint 12h invalid")
	if gotMaintCall {
		t.Fatalf("expected >8h maint rejected")
	}

	// Valid maint + off
	sendCmd("!maint 30m router upgrade")
	if !gotMaintCall || maintMinutes != 30 {
		t.Fatalf("maintMinutes=%d want 30", maintMinutes)
	}
	reply, audit := spy.msgs[len(spy.msgs)-2], spy.msgs[len(spy.msgs)-1]
	for _, content := range []string{reply.plain, reply.html, audit.plain} {
		if !strings.Contains(content, "2026-11-28 13:00:00 MST") {
			t.Fatalf("maintenance time not localized: %s", content)
		}
	}
	sendCmd("!maint off")
	if maintMinutes != 0 {
		t.Fatalf("maintMinutes=%d want 0", maintMinutes)
	}

	// WoL allowlist & packet
	sendCmd("!wol router")
	if !strings.Contains(spy.msgs[len(spy.msgs)-1].plain, "not allowlisted") {
		t.Fatalf("expected non-allowlisted WoL rejection")
	}
	pkt, err := BuildMagicPacket("98:b7:85:1f:58:48")
	if err != nil || len(pkt) != 102 {
		t.Fatalf("BuildMagicPacket len=%d err=%v", len(pkt), err)
	}
	for i := 0; i < 6; i++ {
		if pkt[i] != 0xff {
			t.Fatalf("magic packet header byte %d = %x want ff", i, pkt[i])
		}
	}
}

package changes

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"faragao.net/matrix-ops/internal/clients"
	"faragao.net/matrix-ops/internal/metrics"
	"faragao.net/matrix-ops/internal/state"
)

type spySender struct {
	mu   sync.Mutex
	msgs []string
}

func (s *spySender) SendMessage(_ context.Context, _, _, plain, _, _ string) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.msgs = append(s.msgs, plain)
	return "$chg", nil
}

func TestWatcherCursorAndDedupe(t *testing.T) {
	now := time.Now().UTC()
	var returnLines bool
	lokiSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !returnLines {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"status": "success",
				"data":   map[string]any{"result": []any{}},
			})
			return
		}
		ts := fmt.Sprintf("%d", now.Add(2*time.Second).UnixNano())
		_ = json.NewEncoder(w).Encode(map[string]any{
			"status": "success",
			"data": map[string]any{
				"result": []map[string]any{
					{
						"stream": map[string]string{"device": "tamatoa", "service": "syslog"},
						"values": [][]string{{ts, "System: running-config saved by andre"}},
					},
				},
			},
		})
	}))
	defer lokiSrv.Close()

	st, _ := state.Load("")
	spy := &spySender{}
	w := &Watcher{
		Backend:       clients.NewBackend("", "", lokiSrv.URL, "tok", "", ""),
		Sender:        spy,
		Store:         st,
		Metrics:       metrics.New(),
		ChangesRoomID: "!changes:matrix.faragao.net",
		Timezone:      "America/Denver",
	}

	// First poll initializes cursor without historical backfill.
	if err := w.PollOnce(context.Background(), now); err != nil {
		t.Fatal(err)
	}
	if st.LastChangeNS() != now.UnixNano() {
		t.Fatalf("cursor=%d want %d", st.LastChangeNS(), now.UnixNano())
	}

	returnLines = true
	if err := w.PollOnce(context.Background(), now.Add(5*time.Second)); err != nil {
		t.Fatal(err)
	}
	if len(spy.msgs) != 1 {
		t.Fatalf("expected 1 change notification, got %d", len(spy.msgs))
	}

	// Repeating same line within dedupe TTL must not repost.
	if err := w.PollOnce(context.Background(), now.Add(10*time.Second)); err != nil {
		t.Fatal(err)
	}
	if len(spy.msgs) != 1 {
		t.Fatalf("expected dedupe to suppress repeat, got %d", len(spy.msgs))
	}

	// Advancing past dedupeTTL + pollOverlap must never replay old event, even across fresh Watcher/restarts.
	later := now.Add(20 * time.Minute)
	if err := w.PollOnce(context.Background(), later); err != nil {
		t.Fatal(err)
	}
	if len(spy.msgs) != 1 {
		t.Fatalf("expected no replay after dedupeTTL elapsed, got %d", len(spy.msgs))
	}

	wRestarted := &Watcher{
		Backend:       clients.NewBackend("", "", lokiSrv.URL, "tok", "", ""),
		Sender:        spy,
		Store:         st,
		Metrics:       metrics.New(),
		ChangesRoomID: "!changes:matrix.faragao.net",
		Timezone:      "America/Denver",
	}
	if err := wRestarted.PollOnce(context.Background(), later.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	if len(spy.msgs) != 1 {
		t.Fatalf("expected restarted watcher not to replay old event, got %d", len(spy.msgs))
	}
}

type flappingSender struct {
	fail bool
	msgs []string
}

func (f *flappingSender) SendMessage(_ context.Context, _, _, plain, _, _ string) (string, error) {
	if f.fail {
		return "", fmt.Errorf("temporary 503")
	}
	f.msgs = append(f.msgs, plain)
	return "$ok", nil
}

func TestWatcherSteadyAdvanceAndRetrySafety(t *testing.T) {
	now := time.Now().UTC()
	var returnOld bool
	var newTS int64
	lokiSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var res []map[string]any
		if returnOld {
			res = append(res, map[string]any{
				"stream": map[string]string{"device": "tamatoa", "service": "syslog"},
				"values": [][]string{{fmt.Sprintf("%d", now.Add(2*time.Second).UnixNano()), "System: running-config saved by andre"}},
			})
		}
		if newTS > 0 {
			res = append(res, map[string]any{
				"stream": map[string]string{"device": "chief-tui-opn", "service": "configd"},
				"values": [][]string{{fmt.Sprintf("%d", newTS), "config.xml reloaded by andre"}},
			})
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"status": "success",
			"data":   map[string]any{"result": res},
		})
	}))
	defer lokiSrv.Close()

	st, _ := state.Load("")
	sender := &flappingSender{fail: true}
	w := &Watcher{
		Backend:       clients.NewBackend("", "", lokiSrv.URL, "tok", "", ""),
		Sender:        sender,
		Store:         st,
		Metrics:       metrics.New(),
		ChangesRoomID: "!changes:matrix.faragao.net",
		Timezone:      "America/Denver",
	}

	if err := w.PollOnce(context.Background(), now); err != nil {
		t.Fatal(err)
	}
	initCursor := st.LastChangeNS()

	// Send failure must NOT advance cursor or mark entries seen.
	returnOld = true
	if err := w.PollOnce(context.Background(), now.Add(5*time.Second)); err == nil {
		t.Fatal("expected error from failing sender")
	}
	if st.LastChangeNS() != initCursor {
		t.Fatalf("cursor advanced on send failure: got %d want %d", st.LastChangeNS(), initCursor)
	}

	// Retry succeeds and delivers the event.
	sender.fail = false
	if err := w.PollOnce(context.Background(), now.Add(10*time.Second)); err != nil {
		t.Fatal(err)
	}
	if len(sender.msgs) != 1 {
		t.Fatalf("expected 1 delivered message on retry, got %d", len(sender.msgs))
	}

	// Regular 60s ticks for 15 minutes past dedupeTTL must never replay the old line.
	for step := 1; step <= 15; step++ {
		if err := w.PollOnce(context.Background(), now.Add(time.Duration(step)*time.Minute)); err != nil {
			t.Fatal(err)
		}
	}
	if len(sender.msgs) != 1 {
		t.Fatalf("expected zero replays over 15m of 60s polls, got %d", len(sender.msgs))
	}

	// Genuinely newer event emitted during the next tick must still be delivered.
	newTS = now.Add(15*time.Minute + 20*time.Second).UnixNano()
	if err := w.PollOnce(context.Background(), now.Add(16*time.Minute)); err != nil {
		t.Fatal(err)
	}
	if len(sender.msgs) != 2 {
		t.Fatalf("expected genuinely newer event to be delivered (len=2), got %d", len(sender.msgs))
	}
}

func TestTekaSystemQueryExcludesConnectionSMBNoise(t *testing.T) {
	for _, q := range changeQueries {
		if q.Name != "teka-system" {
			continue
		}
		if !containsAll(q.LogQL, `device="teka"`, `service!="Connection"`, "Hyper Backup", "Snapshot Replication") {
			t.Fatalf("unexpected teka-system LogQL: %s", q.LogQL)
		}
		if containsAny(q.LogQL, "|backup", "backup)") {
			t.Fatalf("teka-system LogQL must not match bare backup: %s", q.LogQL)
		}
		return
	}
	t.Fatal("missing teka-system change query")
}

func TestOPNsenseAndNixosQueriesExcludeRoutineChatter(t *testing.T) {
	byName := make(map[string]string, len(changeQueries))
	for _, q := range changeQueries {
		byName[q.Name] = q.LogQL
	}

	opn, ok := byName["opnsense-config"]
	if !ok {
		t.Fatal("missing opnsense-config query")
	}
	if containsAny(opn, "|reconfigure", "|backup", "|reload") || !containsAny(opn, "config\\.xml", "configuration changed") {
		t.Fatalf("opnsense-config LogQL still matches routine chatter or misses config changes: %s", opn)
	}
	if !containsAll(opn, "audit-export", "pkg audit", "check_reload_status") {
		t.Fatalf("opnsense-config LogQL missing negative filters: %s", opn)
	}

	nix, ok := byName["nixos-upgrade"]
	if !ok {
		t.Fatal("missing nixos-upgrade query")
	}
	if containsAny(nix, "activating", "Succeeded", "Finished") || !containsAny(nix, "Failed", "rollback") {
		t.Fatalf("nixos-upgrade LogQL should match failures/rollbacks only: %s", nix)
	}
}

func containsAll(s string, subs ...string) bool {
	for _, sub := range subs {
		if !containsAny(s, sub) {
			return false
		}
	}
	return true
}

func containsAny(s string, subs ...string) bool {
	for _, sub := range subs {
		for i := 0; i+len(sub) <= len(s); i++ {
			if s[i:i+len(sub)] == sub {
				return true
			}
		}
	}
	return false
}

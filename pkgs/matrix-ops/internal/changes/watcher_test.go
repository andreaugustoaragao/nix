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
}

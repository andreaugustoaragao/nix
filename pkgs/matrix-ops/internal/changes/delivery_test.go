package changes_test

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"faragao.net/matrix-ops/internal/changes"
	"faragao.net/matrix-ops/internal/clients"
	"faragao.net/matrix-ops/internal/matrix"
	"faragao.net/matrix-ops/internal/state"
)

type feed struct {
	sync.Mutex
	start             time.Time
	endpoint, path    string
	outage, refuse    bool
	events            int
	attempts, notices []string
}

func (f *feed) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.Lock()
	defer f.Unlock()
	if r.Method == "PUT" && strings.Contains(r.URL.Path, "/send/m.room.message/") {
		var body struct{ Body string }
		if json.NewDecoder(r.Body).Decode(&body) != nil {
			w.WriteHeader(400)
			return
		}
		f.attempts = append(f.attempts, r.URL.Path)
		if f.refuse {
			w.WriteHeader(503)
			return
		}
		f.notices = append(f.notices, body.Body)
		fmt.Fprint(w, `{"event_id":"$sent"}`)
		return
	}
	if r.URL.Path != "/loki/api/v1/query_range" {
		w.WriteHeader(404)
		return
	}
	q := r.URL.Query()
	first := strings.Contains(q.Get("query"), "tamatoa")
	if !first && f.outage {
		w.WriteHeader(503)
		return
	}
	begin, _ := strconv.ParseInt(q.Get("start"), 10, 64)
	end, _ := strconv.ParseInt(q.Get("end"), 10, 64)
	limit, _ := strconv.Atoi(q.Get("limit"))
	var lines [][]string
	for i := 1; first && i <= f.events && len(lines) < limit; i++ {
		ts := f.start.Add(time.Duration(i) * time.Second).UnixNano()
		if ts >= begin && ts < end {
			lines = append(lines, []string{strconv.FormatInt(ts, 10), fmt.Sprintf("configuration changed %02d", i)})
		}
	}
	json.NewEncoder(w).Encode(map[string]any{"status": "success", "data": map[string]any{"result": []any{map[string]any{"stream": map[string]string{"device": "tamatoa", "service": "syslog"}, "values": lines}}}})
}

func (f *feed) reopen(t *testing.T) *changes.Watcher {
	t.Helper()
	s, err := state.Load(f.path)
	if err != nil {
		t.Fatal(err)
	}
	return &changes.Watcher{Backend: clients.NewBackend("", "", f.endpoint, "synthetic", "", ""), Sender: matrix.NewClient(f.endpoint, "synthetic"), Store: s, ChangesRoomID: "!room:example.org", Timezone: "America/Denver"}
}
func newFeed(t *testing.T) *feed {
	t.Helper()
	f := &feed{start: time.Unix(1800000000, 0).UTC(), path: filepath.Join(t.TempDir(), "state.json")}
	srv := httptest.NewServer(f)
	t.Cleanup(srv.Close)
	f.endpoint = srv.URL
	if err := f.reopen(t).PollOnce(t.Context(), f.start); err != nil {
		t.Fatal(err)
	}
	if f.reopen(t).Store.LastChangeNS() != f.start.UnixNano() {
		t.Fatal("first poll did not initialize its cursor")
	}
	return f
}
func (f *feed) poll(t *testing.T, elapsed time.Duration) {
	t.Helper()
	if err := f.reopen(t).PollOnce(t.Context(), f.start.Add(elapsed)); err != nil {
		t.Fatal(err)
	}
}
func TestOverlapAfterRestart(t *testing.T) {
	f := newFeed(t)
	f.events = 1
	f.poll(t, 5*time.Second)
	f.poll(t, 10*time.Second)
	if len(f.notices) != 1 {
		t.Fatalf("one event generated %d notices after disk reload", len(f.notices))
	}
	f.events = 2
	f.poll(t, 12*time.Second)
	if len(f.notices) != 2 || !strings.Contains(f.notices[1], "changed 02") || strings.Contains(f.notices[1], "changed 01") {
		t.Fatal("late arrival lost or earlier notice repeated")
	}
	raw, err := os.ReadFile(f.path)
	if err != nil || strings.Contains(string(raw), "configuration changed") {
		t.Fatal("state unavailable or contains raw log text")
	}
}
func TestIncompletePoll(t *testing.T) {
	f := newFeed(t)
	f.events, f.outage = 1, true
	err := f.reopen(t).PollOnce(t.Context(), f.start.Add(time.Minute))
	if err == nil || f.reopen(t).Store.LastChangeNS() != f.start.UnixNano() || len(f.notices) != 0 {
		t.Fatalf("incomplete Loki read consumed the batch, sent=%d error=%v", len(f.notices), err)
	}
	f.outage = false
	f.poll(t, 2*time.Minute)
	if len(f.notices) != 1 {
		t.Fatal("retry lost notification")
	}
}
func TestRetryTransaction(t *testing.T) {
	f := newFeed(t)
	f.events, f.refuse = 1, true
	if err := f.reopen(t).PollOnce(t.Context(), f.start.Add(5*time.Second)); err == nil {
		t.Fatal("expected delivery failure")
	}
	if f.reopen(t).Store.LastChangeNS() != f.start.UnixNano() {
		t.Fatal("cursor advanced before delivery")
	}
	f.refuse = false
	f.poll(t, 10*time.Second)
	if len(f.attempts) != 2 || f.attempts[0] != f.attempts[1] || len(f.notices) != 1 {
		t.Fatalf("same notice retried with different Matrix identities: %v", f.attempts)
	}
	for i := 1; i <= 15; i++ {
		f.poll(t, time.Duration(i)*time.Minute)
	}
	if len(f.notices) != 1 {
		t.Fatal("notice replayed after expiry")
	}
	f.start = f.start.Add(15*time.Minute + 20*time.Second)
	f.poll(t, 40*time.Second)
	if len(f.notices) != 2 {
		t.Fatal("new notice after expiry was suppressed")
	}
}
func TestBusyPoll(t *testing.T) {
	f := newFeed(t)
	f.events = 14
	f.poll(t, time.Minute)
	f.poll(t, 2*time.Minute)
	all := strings.Join(f.notices, "\n")
	for i := 1; i <= f.events; i++ {
		if strings.Count(all, fmt.Sprintf("changed %02d", i)) != 1 {
			t.Fatalf("event %d lost or duplicated across bounded notices", i)
		}
	}
}
func TestConcurrentPolls(t *testing.T) {
	f := newFeed(t)
	f.events = 1
	w := f.reopen(t)
	var calls sync.WaitGroup
	for range 4 {
		calls.Go(func() {
			if err := w.PollOnce(t.Context(), f.start.Add(time.Minute)); err != nil {
				t.Error(err)
			}
		})
	}
	calls.Wait()
	if len(f.notices) != 1 {
		t.Fatalf("concurrent polls posted %d times", len(f.notices))
	}
}
func TestFailedCheckpointCanRetry(t *testing.T) {
	f := newFeed(t)
	w := f.reopen(t)
	if err := os.Remove(f.path); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(f.path, 0700); err != nil {
		t.Fatal(err)
	}
	if err := w.PollOnce(t.Context(), f.start.Add(time.Minute)); err == nil || w.Store.LastChangeNS() != f.start.UnixNano() {
		t.Fatalf("failed state write consumed cursor: %v", err)
	}
	if err := os.Remove(f.path); err != nil {
		t.Fatal(err)
	}
	if err := w.PollOnce(t.Context(), f.start.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	if f.reopen(t).Store.LastChangeNS() <= f.start.UnixNano() {
		t.Fatal("retry did not checkpoint")
	}
}

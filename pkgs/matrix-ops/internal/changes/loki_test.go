package changes_test

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"faragao.net/matrix-ops/internal/clients"
)

func TestUnusableLokiReadKeepsCursor(t *testing.T) {
	for name, body := range map[string]string{
		"error":     `{"status":"error","error":"unavailable"}`,
		"missing":   `{"status":"success"}`,
		"truncated": `{"status":"success","data":{"result":[{"values":[["1"]]}]}}`,
		"timestamp": `{"status":"success","data":{"result":[{"values":[["not-a-time","log"]]}]}}`,
	} {
		t.Run(name, func(t *testing.T) {
			f := newFeed(t)
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { fmt.Fprint(w, body) }))
			defer server.Close()
			watcher := f.reopen(t)
			watcher.Backend = clients.NewBackend("", "", server.URL, "synthetic", "", "")
			if err := watcher.PollOnce(t.Context(), f.start.Add(time.Minute)); err == nil || f.reopen(t).Store.LastChangeNS() != f.start.UnixNano() {
				t.Fatal("unusable Loki response committed as an empty poll")
			}
		})
	}
}

func TestStructuredLokiMetadata(t *testing.T) {
	f := newFeed(t)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		fmt.Fprintf(w, `{"status":"success","data":{"result":[{"stream":{"device":"tamatoa"},"values":[["%d","configuration changed",{"source":"syslog"}]]}]}}`, f.start.Add(time.Second).UnixNano())
	}))
	defer server.Close()
	watcher := f.reopen(t)
	watcher.Backend = clients.NewBackend("", "", server.URL, "synthetic", "", "")
	if err := watcher.PollOnce(t.Context(), f.start.Add(time.Minute)); err != nil || len(f.notices) != 1 {
		t.Fatalf("valid metadata blocked a change: %v", err)
	}
}

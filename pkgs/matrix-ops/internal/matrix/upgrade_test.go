package matrix

import (
	"encoding/json"
	"faragao.net/matrix-ops/internal/upgrade"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestUpgradeReport(t *testing.T) {
	event := func(sender, host, raw string) reportEvent {
		return reportEvent{Type: "m.room.message", Sender: sender, Content: upgrade.Render(host, raw)}
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.URL.Path, "/_matrix/client/v3/rooms/!changes/") {
			t.Error("unexpected room")
		}
		if strings.HasSuffix(r.URL.Path, "/event/$root") {
			e := event("bot", "maui", "")
			e.Content.Body = "nixos-upgrade complete on maui:\n\n[R.]  #05  matrix-agent  1.0.0"
			json.NewEncoder(w).Encode(e)
			return
		}
		if r.URL.Query().Get("from") == "next" {
			json.NewEncoder(w).Encode(map[string]any{"chunk": []reportEvent{event("bot", "maui", "newer")}})
			return
		}
		json.NewEncoder(w).Encode(map[string]any{"chunk": []reportEvent{event("other", "maui", "forged"), event("bot", "tala", "other host")}, "end": "next"})
	}))
	defer server.Close()
	c := NewClient(server.URL, "test")
	for _, tc := range []struct{ root, host, want string }{{"$root", "", "matrix-agent"}, {"", "maui", "newer"}, {"", "", "other host"}} {
		r, err := c.UpgradeReport(t.Context(), "!changes", "bot", tc.root, tc.host)
		if err != nil || r == nil || !strings.Contains(r.Diff, tc.want) {
			t.Fatalf("%+v %v", r, err)
		}
	}
}

package matrix

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"faragao.net/matrix-ops/internal/clients"
	"faragao.net/matrix-ops/internal/visual"
)

func TestMediaAndThread(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer test" {
			t.Error("missing authentication")
		}
		switch r.Method {
		case http.MethodPost:
			if r.URL.Path != "/_matrix/media/v3/upload" || r.Header.Get("Content-Type") != "image/png" {
				t.Error("incorrect media request")
			}
			if r.URL.Query().Get("filename") == "network-map.png" {
				io.WriteString(w, `{"content_uri":"mxc://example.net/abc"}`)
			} else {
				io.WriteString(w, `{"content_uri":"https://example.net/img"}`)
			}
		case http.MethodPut:
			var p map[string]any
			if err := json.NewDecoder(r.Body).Decode(&p); err != nil {
				t.Error(err)
				return
			}
			info := p["info"].(map[string]any)
			rel := p["m.relates_to"].(map[string]any)
			if p["url"] != "mxc://example.net/abc" || p["msgtype"] != "m.image" || info["w"] != 1200.0 || info["size"] != 3.0 || rel["event_id"] != "$thread" || rel["m.in_reply_to"].(map[string]any)["event_id"] != "$question" || !strings.HasPrefix(p["body"].(string), "[PREVIEW] Network map") {
				t.Error("invalid figure")
			}
			io.WriteString(w, `{"event_id":"$sent"}`)
		default:
			t.Error("unexpected method")
		}
	}))
	defer srv.Close()
	c := NewClient(srv.URL, "test")
	f := visual.Topology(nil, time.Now())
	m, err := c.uploadPNG(t.Context(), f.Name, []byte("png"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := c.uploadPNG(t.Context(), "other.png", []byte("png")); err == nil {
		t.Error("accepted non-Matrix URL")
	}
	id, err := c.SendFigure(t.Context(), "!room", "$question", "$thread", "stable", "[PREVIEW] ", f, m)
	if err != nil || id != "$sent" {
		t.Fatal(err)
	}
}
func TestNoDataKeepsScorecard(t *testing.T) {
	srv := httptest.NewServer(http.NotFoundHandler())
	defer srv.Close()
	p, h, err := NewClient(srv.URL, "test").AttachTraffic(t.Context(), clients.NewBackend(srv.URL, "", "", "", "", ""), "plain", "rich")
	if err == nil || p != "plain" || h != "rich" {
		t.Error("lost scorecard")
	}
}

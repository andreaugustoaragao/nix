package matrix

import (
	"bytes"
	"encoding/json"
	"image"
	"image/png"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestVerifyPreview(t *testing.T) {
	var pngBytes bytes.Buffer
	if err := png.Encode(&pngBytes, image.NewGray(image.Rect(0, 0, 1200, 810))); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []string{"valid", "truncated", "spoofed", "missing", "external", "no table", "wrong room", "redacted", "redirect"} {
		t.Run(tc, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method != "GET" || r.Header.Get("Authorization") != "Bearer fake" {
					t.Error("expected authenticated GET")
				}
				if r.URL.Path == "/_matrix/client/v1/media/download/example.net/abc" {
					b := pngBytes.Bytes()
					if tc == "truncated" {
						b = b[:100]
					}
					w.Write(b)
					return
				}
				if !strings.HasSuffix(r.URL.Path, "/rooms/!r/event/"+previewIDs["briefings"]) {
					t.Error("unexpected request")
					http.NotFound(w, r)
					return
				}
				if tc == "redirect" {
					http.Redirect(w, r, "/unexpected", 302)
					return
				}
				if tc == "missing" {
					http.NotFound(w, r)
					return
				}
				p := previewEvent{Sender: "bot", ID: previewIDs["briefings"], Room: "!r", Type: "m.room.message"}
				p.Content.Body = "[PREVIEW] Briefing"
				p.Content.MsgType = "m.notice"
				p.Content.Format = "org.matrix.custom.html"
				p.Content.HTML = `<strong>[PREVIEW]</strong><span data-mx-color="#000000">info</span><table><tr><td>up</td></tr></table><details>details</details><img src="mxc://example.net/abc">`
				switch tc {
				case "spoofed":
					p.Sender = "other"
				case "wrong room":
					p.Room = "!other"
				case "external":
					p.Content.HTML = strings.Replace(p.Content.HTML, "mxc:", "https:", 1)
				case "no table":
					p.Content.HTML = strings.Replace(p.Content.HTML, "<table>", "", 1)
				case "redacted":
					p.Content.Body = ""
				}
				json.NewEncoder(w).Encode(p)
			}))
			defer srv.Close()
			c := NewClient(srv.URL, "fake")
			if c.VerifyPreview(t.Context(), "briefings", "!r", "bot") != (tc == "valid") {
				t.Fatal(tc)
			}
		})
	}
}

func TestVerifyNetwork(t *testing.T) {
	state := `[{"type":"m.room.create","content":{"m.federate":false}},
	{"type":"m.room.join_rules","content":{"join_rule":"invite"}},
	{"type":"m.room.member","state_key":"owner","content":{"membership":"join"}},
	{"type":"m.room.member","state_key":"bot","content":{"membership":"join"}}]`
	for _, body := range []string{state, strings.Replace(state, "false", "true", 1), strings.Replace(state, "owner", "stranger", 1), strings.Replace(state, "invite", "public", 1), strings.Replace(state, `"join"`, `"invite"`, 1), strings.TrimSuffix(state, "]") + `,{"type":"m.room.encryption"}]`} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method != "GET" || r.URL.Path != "/_matrix/client/v3/rooms/!network/state" || r.Header.Get("Authorization") != "Bearer fake" {
				t.Error("unexpected request")
			}
			w.Write([]byte(body))
		}))
		ok := NewClient(srv.URL, "fake").VerifyNetwork(t.Context(), "!network", "bot", "owner")
		srv.Close()
		if ok != (body == state) {
			t.Fatal("incorrect Network room verification")
		}
	}
}

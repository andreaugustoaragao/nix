package matrix

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestAnswerHeaderSpacing(t *testing.T) {
	for _, role := range []string{"Console", "Alerts", "Briefings", "Changes"} {
		plain, rich := renderAnswer(Presentation{Role: role, Answer: "\n**Summary**"})
		if !strings.Contains(plain, role+" · Local AI\n\n**Summary**") ||
			!strings.Contains(rich, role+" · Local AI</strong><br><br><p><strong>Summary</strong>") {
			t.Fatalf("missing answer spacing in %s", role)
		}
	}
}

func TestPresentation(t *testing.T) {
	var payload map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == "GET" {
			json.NewEncoder(w).Encode(map[string]any{"type": "m.room.message", "sender": "bot", "content": map[string]any{"body": "[FIRING:1] ProbeDown\nEvidence", "msgtype": "m.text"}})
			return
		}
		json.NewDecoder(r.Body).Decode(&payload)
		w.Write([]byte(`{"event_id":"$sent"}`))
	}))
	defer srv.Close()
	c := NewClient(srv.URL, "test")
	p := Presentation{Role: "Alerts", Room: "!r", Root: "$root", Answer: "**Status**\n- <unsafe>\n- check", Sources: []Source{{"Public & current", "https://example.org/"}, {"hidden", "javascript:alert(1)"}}}
	if err := c.Present(t.Context(), p, "txn", "bot"); err != nil {
		t.Fatal(err)
	}
	html := payload["formatted_body"].(string)
	if !strings.Contains(html, "<ul>") || strings.Contains(html, "<unsafe>") || strings.Contains(html, "javascript:") || !strings.Contains(html, "Public &amp; current") || payload["m.relates_to"].(map[string]any)["m.in_reply_to"] == nil {
		t.Fatal(html)
	}
	p.Edit = "$root"
	if err := c.Present(t.Context(), p, "edit", "bot"); err != nil {
		t.Fatal(err)
	}
	if payload["m.relates_to"].(map[string]any)["rel_type"] != "m.replace" || !strings.Contains(payload["m.new_content"].(map[string]any)["body"].(string), "Evidence") {
		t.Fatal(payload)
	}
	payload = nil
	if err := c.Present(t.Context(), p, "other", "foreign"); err != nil || payload != nil {
		t.Fatal("edited another sender")
	}
}

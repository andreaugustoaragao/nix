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

func TestSharedFormatting(t *testing.T) {
	markup := `<ul><li><strong><span data-mx-color="#16847A">WAN</span></strong> <code>up</code></li></ul>`
	p := Presentation{Answer: "WAN up", Formatted: markup, Role: "Console"}
	plain, rich := renderAnswer(p)
	if !strings.Contains(rich, markup) || !strings.HasSuffix(plain, "WAN up") {
		t.Fatal(plain, rich)
	}
	for _, s := range []string{`<a href="https://example.test">Link</a>`, `<span onclick="bad">text</span>`, `<img src="x">`, `<p><script>x</script></p>`, `<em`} {
		p.Formatted = s
		_, rich = renderAnswer(p)
		if strings.Contains(rich, s) || !strings.Contains(rich, "WAN up") {
			t.Fatal(rich)
		}
	}
}

func TestProgressEditsOnlyMatchingNotices(t *testing.T) {
	count := 0
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == "GET" {
			json.NewEncoder(w).Encode(map[string]any{"sender": "@bot:test", "type": "m.room.message", "content": map[string]string{"net.faragao.progress": "$job", "msgtype": "m.notice"}})
			return
		}
		var v map[string]any
		if json.NewDecoder(r.Body).Decode(&v) != nil {
			t.Error("decode")
		}
		if count == 0 && v["net.faragao.progress"] != "$job" {
			t.Error("missing progress marker")
		}
		if count == 1 && v["m.new_content"] == nil {
			t.Error("missing replacement")
		}
		count++
		json.NewEncoder(w).Encode(map[string]string{"event_id": "$progress"})
	}))
	defer s.Close()
	c := NewClient(s.URL, "synthetic")
	p := Presentation{Room: "!r:test", Root: "$root", ID: "$job", Thread: true}
	id, err := c.Progress(t.Context(), p, "progress")
	if err != nil || id != "$progress" {
		t.Fatalf("send %v", err)
	}
	p.Edit = id
	p.Progress = p.ID
	p.Answer = "Done"
	if err := c.Present(t.Context(), p, "final", "@bot:test"); err != nil {
		t.Fatal(err)
	}
	p.Progress = "$different"
	if c.Present(t.Context(), p, "wrong", "@bot:test") == nil || count != 2 {
		t.Fatal("wrong replacement allowed")
	}
}
func TestVoiceRequiresLocalIdentifier(t *testing.T) {
	for _, s := range []string{"mxc://lab.how/f", "mxc://faragao.net/a/b", "file:///a", "mxc://faragao.net/../../test"} {
		if localVoice.MatchString(s) {
			t.Fatal("invalid media id")
		}
	}
	if !localVoice.MatchString("mxc://faragao.net/voice-c2_3") {
		t.Fatal("valid media id rejected")
	}
}

func TestVoiceAndReactionSync(t *testing.T) {
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.Contains(r.URL.Query().Get("filter"), "m.reaction") {
			t.Error("missing reaction filter")
		}
		w.Write([]byte(`{"next_batch":"next","rooms":{"join":{"!a:test":{"timeline":{"events":[
 {"event_id":"$a","type":"m.room.message","content":{"msgtype":"m.audio","url":"mxc://faragao.net/clip"}},
 {"event_id":"$b","type":"m.reaction","content":{"m.relates_to":{"rel_type":"m.annotation","event_id":"$a","key":"👍"}}},
 {"event_id":"$c","type":"m.room.message","content":{"m.relates_to":{"rel_type":"m.replace","event_id":"$a"}}}
 ]}}}}}`))
	}))
	defer s.Close()
	next, events, err := NewClient(s.URL, "synthetic").SyncOnce(t.Context(), "since", []string{"!a:test"}, 1)
	if err != nil || next != "next" || len(events) != 2 || events[0].AudioURL != "mxc://faragao.net/clip" || events[1].Reaction != "👍" || events[1].ReplyTo != "$a" {
		t.Fatalf("sync metadata: %v", err)
	}
}

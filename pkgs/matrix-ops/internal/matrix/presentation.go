package matrix

import (
	"context"
	"encoding/json"
	"faragao.net/matrix-ops/internal/cards"
	"fmt"
	"html"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
)

// Room names and source links come from the application, never model HTML.
type Presentation struct {
	Progress                           string
	Receipt                            *string `json:"-"`
	Room, Root, ID, Answer, Edit, Role string
	Formatted                          string
	Thread                             bool
	Sources                            []Source
}
type Source struct{ Title, URL string }

var bold = regexp.MustCompile(`\*\*([^*\n]+)\*\*`)
var codeSpan = regexp.MustCompile("\x60([^\x60\n]+)\x60")

func inline(s string) string {
	s = html.EscapeString(s)
	s = bold.ReplaceAllString(s, "<strong>$1</strong>")
	return codeSpan.ReplaceAllString(s, "<code>$1</code>")
}

// The Rust renderer never supplies links for Network. Keep the broker
// authoritative for links, headings and delivery. Accept only our small
// formatting vocabulary, even if the Unix peer returns unexpected markup.
var formatTag = regexp.MustCompile(`^(?:/?(?:p|h[1-6]|em|strong|del|ul|ol|li|blockquote|pre|code)|br ?/?|hr ?/?|span data-mx-color="#(?:16847A|8173D2|B47720)"|/span)$`)

func safeFormatted(text string) bool {
	if text == "" || len(text) > 20000 {
		return false
	}
	for {
		_, rest, ok := strings.Cut(text, "<")
		if !ok {
			return true
		}
		tag, after, ok := strings.Cut(rest, ">")
		if !ok || !formatTag.MatchString(tag) {
			return false
		}
		text = after
	}
}

func renderAnswer(p Presentation) (string, string) {
	label := map[string]string{"Changes": "🛠️ ", "Console": "🧭 ", "Briefings": "📋 ", "Alerts": "🔔 "}[p.Role] + p.Role + " · Local AI"
	plain := label + "\n\n" + strings.TrimLeft(p.Answer, "\r\n")
	var rich strings.Builder
	rich.WriteString("<strong>" + html.EscapeString(label) + "</strong><br><br>")
	if safeFormatted(p.Formatted) {
		rich.WriteString(p.Formatted)
	} else {
		list := false
		for _, line := range strings.Split(p.Answer, "\n") {
			line = strings.TrimSpace(line)
			bullet := strings.HasPrefix(line, "- ") || strings.HasPrefix(line, "* ") || strings.HasPrefix(line, "• ")
			if list && !bullet {
				rich.WriteString("</ul>")
				list = false
			}
			if bullet {
				if !list {
					rich.WriteString("<ul>")
					list = true
				}
				rich.WriteString("<li>" + inline(strings.SplitN(line, " ", 2)[1]) + "</li>")
			} else if line != "" {
				rich.WriteString("<p>" + inline(line) + "</p>")
			}
		}
		if list {
			rich.WriteString("</ul>")
		}
	}
	for i, s := range p.Sources {
		u, err := url.Parse(s.URL)
		if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil {
			continue
		}
		plain += fmt.Sprintf("\n[%d] %s — %s", i+1, s.Title, s.URL)
		fmt.Fprintf(&rich, `<br>[%d] <a href="%s">%s</a>`, i+1, html.EscapeString(s.URL), html.EscapeString(s.Title))
	}
	return plain, rich.String()
}

func (c *Client) Progress(ctx context.Context, p Presentation, txn string) (string, error) {
	content := map[string]any{"msgtype": "m.notice", "body": "Investigating… React with 🛑 to cancel.", "net.faragao.progress": p.ID}
	rel := map[string]any{"m.in_reply_to": map[string]string{"event_id": p.Root}}
	if p.Thread {
		rel["rel_type"] = "m.thread"
		rel["event_id"] = p.Root
		rel["is_falling_back"] = true
	}
	content["m.relates_to"] = rel
	return c.sendContent(ctx, p.Room, txn, content)
}

func (c *Client) Present(ctx context.Context, p Presentation, txn, bot string) error {
	plain, rich := renderAnswer(p)
	if p.Thread && p.Edit == "" {
		id, err := c.SendTransaction(ctx, p.Room, "m.notice", plain, rich, p.Root, txn)
		if p.Receipt != nil {
			*p.Receipt = id
		}
		return err
	}
	payload := map[string]any{"msgtype": "m.notice", "body": plain, "format": "org.matrix.custom.html", "formatted_body": rich}
	if p.Edit == "" {
		payload["m.relates_to"] = map[string]any{"m.in_reply_to": map[string]string{"event_id": p.Root}}
	} else {
		// Edit the original event only after checking ownership and type. Preserve
		// its exact plain evidence, formatted links and machine-readable diff.
		if !strings.HasPrefix(p.Edit, "$") || strings.Contains(p.Edit, "/") {
			return nil
		}
		endpoint := c.baseURL + "/_matrix/client/v3/rooms/" + url.PathEscape(p.Room) + "/event/" + url.PathEscape(p.Edit)
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
		if err != nil {
			return err
		}
		req.Header.Set("Authorization", "Bearer "+c.token)
		res, err := c.http.Do(req)
		if err != nil {
			return err
		}
		defer res.Body.Close()
		if res.StatusCode == 404 && p.Progress == "" {
			return nil
		}
		if res.StatusCode != 200 {
			return fmt.Errorf("source event HTTP %d", res.StatusCode)
		}
		var e struct {
			Sender, Type string
			Content      map[string]any
		}
		if err := json.NewDecoder(io.LimitReader(res.Body, 128<<10)).Decode(&e); err != nil {
			return err
		}
		body, _ := e.Content["body"].(string)
		if p.Progress != "" {
			if bot == "" || e.Sender != bot || e.Type != "m.room.message" || e.Content["net.faragao.progress"] != p.Progress || e.Content["msgtype"] != "m.notice" {
				return fmt.Errorf("progress identity mismatch")
			}
			_, err := c.sendContent(ctx, p.Room, txn, map[string]any{"body": "* " + plain, "msgtype": "m.notice", "m.new_content": payload, "m.relates_to": map[string]string{"rel_type": "m.replace", "event_id": p.Edit}})
			return err
		}
		if bot == "" || e.Sender != bot || e.Type != "m.room.message" || !Automated(body) {
			return nil
		}
		detail, _ := e.Content["formatted_body"].(string)
		if detail == "" {
			detail = "<pre>" + html.EscapeString(body) + "</pre>"
		}
		head, rest, _ := strings.Cut(body, "\n")
		plain = head + "\n" + plain
		if strings.HasPrefix(body, "nixos-upgrade complete on ") {
			plain += "\nReply with !packages for details."
			diff, _ := e.Content["net.faragao.nvd"].(string)
			if diff == "" {
				diff = rest
			}
			detail = cards.Details("Package changes", diff) + "<em>Reply with <code>!packages</code> for the package list.</em>"
		} else {
			plain += "\n\n" + rest
		}
		rich = "<strong>" + html.EscapeString(head) + "</strong><br>" + rich + "<hr>" + detail
		content := map[string]any{"msgtype": e.Content["msgtype"], "body": plain, "format": "org.matrix.custom.html", "formatted_body": rich}
		if diff, ok := e.Content["net.faragao.nvd"]; ok {
			content["net.faragao.nvd"] = diff
		}
		payload = map[string]any{"body": "* " + plain, "msgtype": e.Content["msgtype"], "m.new_content": content, "m.relates_to": map[string]string{"rel_type": "m.replace", "event_id": p.Edit}}
	}
	id, err := c.sendContent(ctx, p.Room, txn, payload)
	if p.Receipt != nil {
		*p.Receipt = id
	}
	return err
}

func Automated(body string) bool {
	for _, prefix := range []string{"[FIRING:", "[RESOLVED", "[UNIT FAILED]", "[URGENT]", "[NETWATCH]", "[ATTENTION] faragao.net Fleet Scorecard", "[DAILY SECURITY]", "[WEEKLY DIGEST]", "[Changes] Detected", "nixos-upgrade complete on ", "flake.lock updated on "} {
		if strings.HasPrefix(body, prefix) {
			return true
		}
	}
	return false
}

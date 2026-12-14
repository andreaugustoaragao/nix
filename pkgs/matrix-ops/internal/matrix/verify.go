package matrix

import (
	"bytes"
	"context"
	"encoding/json"
	"html"
	"image/png"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
)

// These receipts are the four operator-approved presentation previews. Fetch
// them directly so verification is independent of traffic and timeline paging.
// No request parameters, message text or access tokens leave the service.
var previewIDs = map[string]string{
	"alerts":    "$A2x-XsLi5SFdrxrdpgiGiPE9wWSdgOVloYfyDIS_XeA",
	"briefings": "$OJArAhpuu__8JZqqviFFscRq_n2bIgk7AKhcXKD0hq4",
	"changes":   "$vmmo4Px_p4D1u4PmCkTr2YGG_alcR-B6ViaLjolkVpk",
	"console":   "$LiLR0YSC1E0c7dLukgxg_v5-rMhM9ycldBUrqHIcCkA",
}
var chartSrc = regexp.MustCompile(`<img src="([^"]+)"`)

type previewEvent struct {
	ID           string `json:"event_id"`
	Room         string `json:"room_id"`
	Sender, Type string
	Content      struct {
		MsgType, Body, Format, URL string
		HTML                       string `json:"formatted_body"`
		Info                       struct {
			Mimetype   string
			W, H, Size int
		}
	}
}

func (c *Client) readCheck(ctx context.Context, path string, limit int64) []byte {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.baseURL+path, nil)
	if err != nil {
		return nil
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	client := *c.http
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	res, err := client.Do(req)
	if err != nil {
		return nil
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return nil
	}
	data, err := io.ReadAll(io.LimitReader(res.Body, limit+1))
	if err != nil || int64(len(data)) > limit {
		return nil
	}
	return data
}

func (c *Client) verifyPNG(ctx context.Context, uri string, w, h, size int) bool {
	if !mediaURI.MatchString(uri) {
		return false
	}
	parts := strings.Split(strings.TrimPrefix(uri, "mxc://"), "/")
	if parts[1] == "." || parts[1] == ".." {
		return false
	}
	data := c.readCheck(ctx, "/_matrix/client/v1/media/download/"+url.PathEscape(parts[0])+"/"+url.PathEscape(parts[1]), 4<<20)
	if size > 0 && size != len(data) {
		return false
	}
	cfg, err := png.DecodeConfig(bytes.NewReader(data))
	if err != nil || cfg.Width != w || cfg.Height != h {
		return false
	}
	_, err = png.Decode(bytes.NewReader(data))
	return err == nil
}

func (c *Client) VerifyPreview(ctx context.Context, key, room, bot string) bool {
	id := previewIDs[key]
	if id == "" || room == "" || bot == "" {
		return false
	}
	var ev previewEvent
	data := c.readCheck(ctx, "/_matrix/client/v3/rooms/"+url.PathEscape(room)+"/event/"+url.PathEscape(id), 128<<10)
	if json.Unmarshal(data, &ev) != nil || ev.ID != id || ev.Room != room || ev.Type != "m.room.message" || ev.Sender != bot {
		return false
	}
	p := ev.Content
	if !strings.HasPrefix(p.Body, "[PREVIEW] ") || len(p.Body) <= 10 {
		return false
	}
	if key == "console" {
		return p.MsgType == "m.image" && p.Info.Mimetype == "image/png" && p.Info.W == 1200 && p.Info.H == 906 && p.Info.Size > 0 && c.verifyPNG(ctx, p.URL, 1200, 906, p.Info.Size)
	}
	if p.MsgType != "m.notice" || p.Format != "org.matrix.custom.html" || !strings.Contains(p.HTML, "[PREVIEW]") || !strings.Contains(p.HTML, `data-mx-color="#`) {
		return false
	}
	if key == "changes" {
		return strings.Contains(p.HTML, "<details><summary>Package changes</summary>") && strings.Contains(p.HTML, "</details>")
	}
	if !strings.Contains(p.HTML, "<table>") || !strings.Contains(p.HTML, "<td>") || !strings.Contains(p.HTML, "</table>") {
		return false
	}
	if key == "alerts" {
		return true
	}
	match := chartSrc.FindStringSubmatch(p.HTML)
	return len(match) == 2 && strings.Contains(p.HTML, "<details>") && c.verifyPNG(ctx, html.UnescapeString(match[1]), 1200, 810, 0)
}

// VerifyNetwork tests one dedicated room without depending on event IDs
// from a previous homeserver or sending a synthetic alert.
func (c *Client) VerifyNetwork(ctx context.Context, room, bot, operator string) bool {
	if room == "" || bot == "" || operator == "" || bot == operator {
		return false
	}
	var events []struct {
		Type    string `json:"type"`
		Key     string `json:"state_key"`
		Content struct {
			Federate   *bool  `json:"m.federate"`
			Rule       string `json:"join_rule"`
			Membership string `json:"membership"`
		} `json:"content"`
	}
	if json.Unmarshal(c.readCheck(ctx, "/_matrix/client/v3/rooms/"+url.PathEscape(room)+"/state", 1<<20), &events) != nil {
		return false
	}
	var isolated, private, agent, owner bool
	for _, e := range events {
		switch e.Type {
		case "m.room.create":
			isolated = e.Content.Federate != nil && !*e.Content.Federate
		case "m.room.join_rules":
			private = e.Content.Rule == "invite"
		case "m.room.encryption":
			return false // The Ops client cannot process ciphertext.
		case "m.room.member":
			if e.Content.Membership == "join" || e.Content.Membership == "invite" {
				if e.Key == bot {
					agent = e.Content.Membership == "join"
				} else if e.Key == operator {
					owner = e.Content.Membership == "join"
				} else {
					return false
				}
			}
		}
	}
	return isolated && private && agent && owner
}

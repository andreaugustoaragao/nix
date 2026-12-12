package matrix

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"faragao.net/matrix-ops/internal/upgrade"
)

type reportEvent struct {
	Sender  string         `json:"sender"`
	Type    string         `json:"type"`
	TS      int64          `json:"origin_server_ts"`
	Content upgrade.Notice `json:"content"`
}

type Report struct {
	Host      string
	Timestamp time.Time
	Diff      string
}

func (e reportEvent) report(bot, host string) *Report {
	header, raw, ok := strings.Cut(e.Content.Body, "\n")
	if !ok || bot == "" || e.Sender != bot || e.Type != "m.room.message" || e.Content.MsgType != "m.notice" || !strings.HasPrefix(header, upgrade.Prefix) || !strings.HasSuffix(header, ":") {
		return nil
	}
	name := strings.TrimSuffix(strings.TrimPrefix(header, upgrade.Prefix), ":")
	if name == "" || (host != "" && host != name) {
		return nil
	}
	if e.Content.Diff != "" {
		raw = e.Content.Diff
	}
	if len(raw) > 32000 {
		raw = raw[:32000] + "\n(truncated)"
	}
	return &Report{name, time.UnixMilli(e.TS).UTC(), strings.TrimSpace(raw)}
}

// UpgradeReport only returns the configured bot's notices in the Changes room.
// A selected event takes priority, even when it predates the history window.
func (c *Client) UpgradeReport(ctx context.Context, room, bot, root, host string) (*Report, error) {
	base := c.baseURL + "/_matrix/client/v3/rooms/" + url.PathEscape(room)
	get := func(path string, out any) error {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, base+path, nil)
		if err != nil {
			return err
		}
		req.Header.Set("Authorization", "Bearer "+c.token)
		res, err := c.http.Do(req)
		if err != nil {
			return err
		}
		defer res.Body.Close()
		if res.StatusCode != 200 {
			return fmt.Errorf("Matrix history HTTP %d", res.StatusCode)
		}
		return json.NewDecoder(io.LimitReader(res.Body, 4<<20)).Decode(out)
	}
	if root != "" {
		if !strings.HasPrefix(root, "$") || strings.Contains(root, "/") {
			return nil, fmt.Errorf("invalid thread")
		}
		var event reportEvent
		if err := get("/event/"+url.PathEscape(root), &event); err != nil {
			return nil, err
		}
		if r := event.report(bot, ""); r != nil {
			return r, nil
		}
		// Never substitute a different update for a redacted or unrelated bot notice.
		if event.Sender == bot && !strings.HasPrefix(event.Content.Body, "Local AI ·") {
			return nil, nil
		}
	}
	params := url.Values{"dir": {"b"}, "limit": {"50"}}
	for range 4 {
		var page struct {
			Chunk []reportEvent
			End   string
		}
		if err := get("/messages?"+params.Encode(), &page); err != nil {
			return nil, err
		}
		for _, event := range page.Chunk {
			if r := event.report(bot, host); r != nil {
				return r, nil
			}
		}
		if page.End == "" || params.Get("from") == page.End || len(page.Chunk) == 0 {
			break
		}
		params.Set("from", page.End)
	}
	return nil, nil
}

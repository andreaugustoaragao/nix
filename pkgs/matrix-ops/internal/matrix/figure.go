package matrix

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"html"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"time"

	"faragao.net/matrix-ops/internal/clients"
	"faragao.net/matrix-ops/internal/visual"
)

type Media struct {
	URI  string
	Size int
}

var mediaURI = regexp.MustCompile(`^mxc://[a-zA-Z0-9.-]+(:[0-9]+)?/[a-zA-Z0-9._~-]+$`)

func (c *Client) UploadFigure(ctx context.Context, f visual.Figure) (Media, error) {
	data, err := f.PNG(ctx)
	if err != nil {
		return Media{}, err
	}
	return c.uploadPNG(ctx, f.Name, data)
}
func (c *Client) uploadPNG(ctx context.Context, name string, data []byte) (Media, error) {
	if len(data) == 0 || len(data) > 4<<20 {
		return Media{}, fmt.Errorf("invalid PNG size")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.baseURL+"/_matrix/media/v3/upload?filename="+url.QueryEscape(name), bytes.NewReader(data))
	if err != nil {
		return Media{}, err
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	req.Header.Set("Content-Type", "image/png")
	resp, err := c.http.Do(req)
	if err != nil {
		return Media{}, err
	}
	defer resp.Body.Close()
	var result struct {
		URI string `json:"content_uri"`
	}
	if resp.StatusCode/100 != 2 || json.NewDecoder(io.LimitReader(resp.Body, 8192)).Decode(&result) != nil || !mediaURI.MatchString(result.URI) {
		return Media{}, fmt.Errorf("invalid media response (HTTP %d)", resp.StatusCode)
	}
	return Media{result.URI, len(data)}, nil
}

// AttachTraffic keeps the chart and the scorecard in a single event.
func (c *Client) AttachTraffic(ctx context.Context, be *clients.Backend, plain, rich string) (string, string, error) {
	ctx, cancel := context.WithTimeout(ctx, 7*time.Second)
	defer cancel()
	t, err := visual.ReadTraffic(ctx, be, time.Now())
	if err != nil {
		return plain, rich, err
	}
	f := visual.Chart(t)
	m, err := c.UploadFigure(ctx, f)
	if err != nil {
		return plain, rich, err
	}
	return plain + "\n" + f.Caption, rich + fmt.Sprintf(`<p><img src="%s" width="%d" height="%d" alt="%s"></p><p>%s</p>`, m.URI, f.Width/2, f.Height/2, html.EscapeString(f.Caption), html.EscapeString(f.Caption)), nil
}

func (c *Client) SendFigure(ctx context.Context, room, reply, thread, txn, label string, f visual.Figure, m Media) (string, error) {
	if room == "" || !mediaURI.MatchString(m.URI) {
		return "", fmt.Errorf("invalid image destination or URI")
	}
	content := map[string]any{"msgtype": "m.image", "filename": f.Name, "body": label + f.Caption, "url": m.URI, "info": map[string]any{"mimetype": "image/png", "w": f.Width, "h": f.Height, "size": m.Size}}
	if reply != "" {
		rel := map[string]any{"m.in_reply_to": map[string]string{"event_id": reply}}
		if thread != "" {
			rel["rel_type"] = "m.thread"
			rel["event_id"] = thread
			rel["is_falling_back"] = true
		}
		content["m.relates_to"] = rel
	}
	return c.sendContent(ctx, room, txn, content)
}

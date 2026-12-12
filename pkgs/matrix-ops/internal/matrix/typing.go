package matrix

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"time"
)

// SetTyping sends an ephemeral room notification, never a timeline event.
// The homeserver clears it automatically if the worker disappears.
func (c *Client) SetTyping(ctx context.Context, room, bot string, active bool) error {
	if room == "" || bot == "" {
		return fmt.Errorf("missing typing identity")
	}
	payload := struct {
		Typing  bool `json:"typing"`
		Timeout int  `json:"timeout,omitempty"`
	}{Typing: active}
	if active {
		payload.Timeout = 30000
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	endpoint := c.baseURL + "/_matrix/client/v3/rooms/" + url.PathEscape(room) + "/typing/" + url.PathEscape(bot)
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, endpoint, bytes.NewReader(raw))
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	req.Header.Set("Content-Type", "application/json")
	res, err := c.http.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return fmt.Errorf("typing HTTP %d", res.StatusCode)
	}
	return nil
}

// Package matrix implements a zero-dependency Matrix Client-Server v3 client for Continuwuity.
package matrix

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

// Sender posts Markdown/HTML messages (with optional m.thread relation) to Matrix rooms.
type Sender interface {
	SendMessage(ctx context.Context, roomID, msgType, plain, htmlBody, threadRootEventID string) (string, error)
}

// RoomEvent represents an inbound m.room.message timeline event returned by /sync.
type RoomEvent struct {
	AudioURL       string
	Reaction       string
	ThreadRoot     string
	ReplyTo        string
	RoomID         string
	EventID        string
	Sender         string
	OriginServerTS int64
	MsgType        string
	Body           string
}

// Client talks directly to Continuwuity over local loopback HTTP.
type Client struct {
	baseURL    string
	token      string
	http       *http.Client
	syncHTTP   *http.Client
	txnCounter atomic.Uint64
}

// NewClient constructs a Matrix CS API client with separate short and long-poll HTTP timeouts.
func NewClient(baseURL, token string) *Client {
	return &Client{
		baseURL: strings.TrimRight(baseURL, "/"),
		token:   strings.TrimSpace(token),
		http: &http.Client{
			Timeout: 15 * time.Second,
		},
		syncHTTP: &http.Client{
			Timeout: 45 * time.Second,
		},
	}
}

// WhoAmI resolves the bot's authenticated MXID via GET /account/whoami.
func (c *Client) WhoAmI(ctx context.Context) (string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.baseURL+"/_matrix/client/v3/account/whoami", nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	resp, err := c.http.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return "", err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return "", fmt.Errorf("whoami HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	var out struct {
		UserID string `json:"user_id"`
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return "", err
	}
	if out.UserID == "" {
		return "", fmt.Errorf("whoami returned empty user_id")
	}
	return out.UserID, nil
}

// SendMessage delivers plain + HTML formatted message content to roomID and returns its event_id.
func (c *Client) SendMessage(ctx context.Context, roomID, msgType, plain, htmlBody, threadRootEventID string) (string, error) {
	return c.SendTransaction(ctx, roomID, msgType, plain, htmlBody, threadRootEventID, c.nextTxnID())
}

// SendTransaction lets a durable outbox retry the same Matrix transaction.
func (c *Client) SendTransaction(ctx context.Context, roomID, msgType, plain, htmlBody, threadRootEventID, txnID string) (string, error) {
	if strings.TrimSpace(roomID) == "" {
		return "", fmt.Errorf("empty target roomID")
	}
	if msgType == "" {
		msgType = "m.notice"
	}
	payload := map[string]any{
		"msgtype": msgType,
		"body":    plain,
	}
	if htmlBody != "" {
		payload["format"] = "org.matrix.custom.html"
		payload["formatted_body"] = htmlBody
	}
	if threadRootEventID != "" {
		payload["m.relates_to"] = map[string]any{
			"rel_type":        "m.thread",
			"event_id":        threadRootEventID,
			"is_falling_back": true,
			"m.in_reply_to": map[string]any{
				"event_id": threadRootEventID,
			},
		}
	}

	return c.sendContent(ctx, roomID, txnID, payload)
}
func (c *Client) sendContent(ctx context.Context, roomID, txnID string, payload map[string]any) (string, error) {
	rawBody, err := json.Marshal(payload)
	if err != nil {
		return "", err
	}
	endpoint := fmt.Sprintf("%s/_matrix/client/v3/rooms/%s/send/m.room.message/%s",
		c.baseURL, url.PathEscape(roomID), url.PathEscape(txnID))

	req, err := http.NewRequestWithContext(ctx, http.MethodPut, endpoint, bytes.NewReader(rawBody))
	if err != nil {
		return "", err
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	req.Header.Set("Content-Type", "application/json")

	resp, err := c.http.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	rawResp, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return "", err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return "", fmt.Errorf("matrix send %s HTTP %d: %s", roomID, resp.StatusCode, strings.TrimSpace(string(rawResp)))
	}
	var out struct {
		EventID string `json:"event_id"`
	}
	_ = json.Unmarshal(rawResp, &out)
	return out.EventID, nil
}

// SyncOnce long-polls /_matrix/client/v3/sync filtered to configured Ops rooms.
func (c *Client) SyncOnce(ctx context.Context, since string, rooms []string, timeoutMS int) (string, []RoomEvent, error) {
	filterObj := map[string]any{
		"presence":     map[string]any{"types": []string{}},
		"account_data": map[string]any{"types": []string{}},
		"room": map[string]any{
			"rooms":        rooms,
			"account_data": map[string]any{"types": []string{}},
			"ephemeral":    map[string]any{"types": []string{}},
			"state":        map[string]any{"types": []string{}},
			"timeline": map[string]any{
				"types": []string{"m.room.message", "m.reaction"},
				"limit": 25,
			},
		},
	}
	filterJSON, err := json.Marshal(filterObj)
	if err != nil {
		return "", nil, err
	}

	q := url.Values{}
	q.Set("timeout", strconv.Itoa(timeoutMS))
	q.Set("filter", string(filterJSON))
	if since != "" {
		q.Set("since", since)
	}

	endpoint := c.baseURL + "/_matrix/client/v3/sync?" + q.Encode()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return "", nil, err
	}
	req.Header.Set("Authorization", "Bearer "+c.token)

	resp, err := c.syncHTTP.Do(req)
	if err != nil {
		return "", nil, err
	}
	defer resp.Body.Close()

	rawResp, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return "", nil, err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return "", nil, fmt.Errorf("matrix sync HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(rawResp)))
	}

	var decoded struct {
		NextBatch string `json:"next_batch"`
		Rooms     struct {
			Join map[string]struct {
				Timeline struct {
					Events []struct {
						Type           string `json:"type"`
						EventID        string `json:"event_id"`
						Sender         string `json:"sender"`
						OriginServerTS int64  `json:"origin_server_ts"`
						Content        struct {
							AudioURL string `json:"url"`
							MsgType  string `json:"msgtype"`
							Body     string `json:"body"`
							Relation struct {
								Key   string `json:"key"`
								Type  string `json:"rel_type"`
								Reply struct {
									ID string `json:"event_id"`
								} `json:"m.in_reply_to"`
								ID string `json:"event_id"`
							} `json:"m.relates_to"`
						} `json:"content"`
					} `json:"events"`
				} `json:"timeline"`
			} `json:"join"`
		} `json:"rooms"`
	}
	if err := json.Unmarshal(rawResp, &decoded); err != nil {
		return "", nil, fmt.Errorf("decode matrix sync: %w", err)
	}

	var events []RoomEvent
	for rID, rm := range decoded.Rooms.Join {
		for _, ev := range rm.Timeline.Events {
			if ev.Type == "m.reaction" && ev.Content.Relation.Type == "m.annotation" {
				events = append(events, RoomEvent{RoomID: rID, EventID: ev.EventID, Sender: ev.Sender, OriginServerTS: ev.OriginServerTS, ReplyTo: ev.Content.Relation.ID, Reaction: ev.Content.Relation.Key, MsgType: "m.reaction"})
				continue
			}
			if ev.Type != "m.room.message" || ev.Content.Relation.Type == "m.replace" {
				continue
			}
			root := ""
			if ev.Content.Relation.Type == "m.thread" {
				root = ev.Content.Relation.ID
			}
			events = append(events, RoomEvent{
				AudioURL:       ev.Content.AudioURL,
				ThreadRoot:     root,
				ReplyTo:        ev.Content.Relation.Reply.ID,
				RoomID:         rID,
				EventID:        ev.EventID,
				Sender:         ev.Sender,
				OriginServerTS: ev.OriginServerTS,
				MsgType:        ev.Content.MsgType,
				Body:           ev.Content.Body,
			})
		}
	}
	return decoded.NextBatch, events, nil
}

func (c *Client) nextTxnID() string {
	seq := c.txnCounter.Add(1)
	var b [4]byte
	_, _ = rand.Read(b[:])
	return fmt.Sprintf("mo-%d-%d-%s", time.Now().UnixNano(), seq, hex.EncodeToString(b[:]))
}

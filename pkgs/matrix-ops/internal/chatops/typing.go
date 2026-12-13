package chatops

import (
	"context"
	"encoding/json"
	"io"
	"log"
	"net/http"
	"sync"
	"time"

	"faragao.net/matrix-ops/internal/matrix"
)

// A room may have several queued questions and locally rendered figures.
// Wakeups can coalesce because the worker reads the current state each time.
type typingState struct {
	wake    chan struct{}
	mu      sync.Mutex
	figures map[string]int
}

func (t *typingState) changed() {
	select {
	case t.wake <- struct{}{}:
	default:
	}
}
func (t *typingState) figure(room string, delta int) {
	t.mu.Lock()
	t.figures[room] += delta
	if t.figures[room] == 0 {
		delete(t.figures, room)
	}
	t.mu.Unlock()
	t.changed()
}

func (a *Assistant) typingRooms() map[string]bool {
	active := make(map[string]bool)
	req, _ := http.NewRequestWithContext(a.ctx, http.MethodGet, "http://agent/typing", nil)
	if res, err := a.client.Do(req); err == nil {
		defer res.Body.Close()
		var rooms []string
		if res.StatusCode == http.StatusOK && json.NewDecoder(io.LimitReader(res.Body, 8192)).Decode(&rooms) == nil {
			for _, room := range rooms {
				if a.rooms[room] {
					active[room] = true
				}
			}
		}
	}
	a.typing.mu.Lock()
	defer a.typing.mu.Unlock()
	for room := range a.typing.figures {
		if a.rooms[room] {
			active[room] = true
		}
	}
	return active
}

const typingRefresh = 15 * time.Second

// RunTyping is separate from sync, inference and reply delivery. A single
// writer preserves ordering even if a new question arrives during a stop.
func (a *Assistant) RunTyping(mx *matrix.Client, bot string) {
	sent := make(map[string]time.Time)
	for a.ctx.Err() == nil {
		active := a.typingRooms()
		if bot == "" && len(active) > 0 {
			ctx, cancel := context.WithTimeout(a.ctx, 2*time.Second)
			bot, _ = mx.WhoAmI(ctx)
			cancel()
		}
		if bot != "" {
			a.updateTyping(mx, bot, active, sent, time.Now())
		}
		// Check for completion on the private agent socket. The slow idle
		// check recovers pending jobs after either service restarts.
		delay := typingRefresh
		if len(active) > 0 {
			delay = 500 * time.Millisecond
		}
		select {
		case <-a.ctx.Done():
			return
		case <-a.typing.wake:
		case <-time.After(delay):
		}
	}
}

func (a *Assistant) updateTyping(mx *matrix.Client, bot string, active map[string]bool, sent map[string]time.Time, now time.Time) {
	for room := range a.rooms {
		last, shown := sent[room]
		if active[room] == shown && (!shown || now.Sub(last) < typingRefresh) {
			continue
		}
		if err := mx.SetTyping(a.ctx, room, bot, active[room]); err != nil && a.ctx.Err() == nil {
			log.Print("Matrix typing notification unavailable")
		}
		// Back off until the next refresh on error. A timed-out start may
		// still have reached the server, so always attempt the matching stop.
		if active[room] {
			sent[room] = now
		} else {
			delete(sent, room)
		}
	}
}

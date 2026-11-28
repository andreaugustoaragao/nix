// Package changes polls authenticated Loki for high-signal configuration,
// upgrade, and backup events and posts deduplicated audit lines to #ops-changes.
package changes

import (
	"context"
	"fmt"
	"html"
	"log"
	"sort"
	"strings"
	"sync"
	"time"

	"faragao.net/matrix-ops/internal/clients"
	"faragao.net/matrix-ops/internal/matrix"
	"faragao.net/matrix-ops/internal/metrics"
	"faragao.net/matrix-ops/internal/state"
)

const (
	maxEventsPerPoll = 10
	dedupeTTL        = 10 * time.Minute
)

var changeQueries = []struct {
	Name  string
	LogQL string
}{
	{
		Name:  "tamatoa-config",
		LogQL: `{device="tamatoa"} |~ "(?i)(running-config|write memory|configuration changed|startup-config)" !~ "CANARY_OK"`,
	},
	{
		Name:  "opnsense-config",
		LogQL: `{device="chief-tui-opn",service=~"configd.*|opnsense.*|audit.*"} |~ "(?i)(config\\.xml|reconfigure|backup|firmware|upgrade|reload)" !~ "CANARY_OK"`,
	},
	{
		Name:  "teka-system",
		LogQL: `{device="teka"} |~ "(?i)(User .* changed|System .* updated|Package .* (installed|updated|started|stopped)|DSM .* updated|Hyper Backup|backup)" !~ "CANARY_OK"`,
	},
	{
		Name:  "nixos-upgrade",
		LogQL: `{device=~"maui|tala",service="nixos-upgrade.service"} |~ "(?i)(activating|upgraded|finished|failed|Succeeded|Finished)"`,
	},
}

// Watcher periodically queries Loki since the persisted nanosecond cursor.
type Watcher struct {
	Backend       *clients.Backend
	Sender        matrix.Sender
	Store         *state.Store
	Metrics       *metrics.Registry
	ChangesRoomID string
	Interval      time.Duration
	Timezone      string

	mu     sync.Mutex
	recent map[string]time.Time
}

// Run polls Loki until ctx cancels.
func (w *Watcher) Run(ctx context.Context) {
	if w.Interval <= 0 {
		w.Interval = 60 * time.Second
	}
	if w.recent == nil {
		w.recent = make(map[string]time.Time)
	}
	if w.Store != nil && w.Store.LastChangeNS() == 0 {
		if err := w.Store.SetLastChangeNS(time.Now().UTC().UnixNano()); err != nil {
			log.Printf("warn initializing change cursor: %v", err)
		}
	}

	ticker := time.NewTicker(w.Interval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			pollCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
			if err := w.PollOnce(pollCtx, time.Now().UTC()); err != nil {
				log.Printf("warn changes poll: %v", err)
			}
			cancel()
		}
	}
}

// PollOnce checks Loki for new config-change lines since LastChangeNS and posts a concise summary.
func (w *Watcher) PollOnce(ctx context.Context, now time.Time) error {
	lastNS := int64(0)
	if w.Store != nil {
		lastNS = w.Store.LastChangeNS()
	}
	if lastNS == 0 {
		if w.Store != nil {
			return w.Store.SetLastChangeNS(now.UnixNano())
		}
		return nil
	}

	// Small 15s overlap covers slightly delayed syslog arrival; recent map dedupes repeats.
	startNS := lastNS - int64(15*time.Second)
	if startNS < 0 {
		startNS = 0
	}
	endNS := now.UnixNano()
	if endNS <= startNS {
		return nil
	}

	var collected []clients.LogEntry
	maxSeenNS := lastNS

	for _, q := range changeQueries {
		entries, err := w.Backend.QueryLokiRange(ctx, q.LogQL, startNS, endNS, maxEventsPerPoll, "forward")
		if err != nil {
			log.Printf("warn loki change query (%s): %v", q.Name, err)
			continue
		}
		for _, e := range entries {
			if e.UnixNS > maxSeenNS {
				maxSeenNS = e.UnixNS
			}
			if w.seenRecently(e, now) {
				continue
			}
			collected = append(collected, e)
		}
	}

	if w.Store != nil && maxSeenNS > lastNS {
		if err := w.Store.SetLastChangeNS(maxSeenNS + 1); err != nil {
			log.Printf("warn saving change cursor: %v", err)
		}
	}

	if len(collected) == 0 {
		return nil
	}

	sort.Slice(collected, func(i, j int) bool { return collected[i].UnixNS < collected[j].UnixNS })
	if len(collected) > maxEventsPerPoll {
		collected = collected[len(collected)-maxEventsPerPoll:]
	}

	loc := time.UTC
	if l, err := time.LoadLocation(w.Timezone); err == nil {
		loc = l
	}

	plainLines := []string{fmt.Sprintf("[Changes] Detected %d configuration/upgrade event(s):", len(collected))}
	var h strings.Builder
	fmt.Fprintf(&h, "<strong>[Changes]</strong> Detected %d configuration/upgrade event(s):<ul>", len(collected))

	for _, e := range collected {
		dev := e.Stream["device"]
		if dev == "" {
			dev = "unknown"
		}
		svc := e.Stream["service"]
		if svc == "" {
			svc = "system"
		}
		line := strings.TrimSpace(e.Line)
		if len(line) > 220 {
			line = line[:217] + "..."
		}
		ts := e.Timestamp.In(loc).Format("15:04:05 MST")
		plainLines = append(plainLines, fmt.Sprintf("• %s [%s/%s] %s", ts, dev, svc, line))
		fmt.Fprintf(&h, "<li><code>%s</code> <b>%s/%s</b>: <code>%s</code></li>",
			html.EscapeString(ts), html.EscapeString(dev), html.EscapeString(svc), html.EscapeString(line))
	}
	h.WriteString("</ul>")

	if _, err := w.Sender.SendMessage(ctx, w.ChangesRoomID, "m.notice", strings.Join(plainLines, "\n"), h.String(), ""); err != nil {
		return fmt.Errorf("send changes room: %w", err)
	}
	if w.Metrics != nil {
		w.Metrics.IncMessageSent("changes")
		w.Metrics.AddChangesPosted(len(collected))
	}
	return nil
}

func (w *Watcher) seenRecently(e clients.LogEntry, now time.Time) bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.recent == nil {
		w.recent = make(map[string]time.Time)
	}
	for k, exp := range w.recent {
		if now.After(exp) {
			delete(w.recent, k)
		}
	}
	key := e.Stream["device"] + "\x00" + e.Stream["service"] + "\x00" + strings.TrimSpace(e.Line)
	if exp, ok := w.recent[key]; ok && now.Before(exp) {
		return true
	}
	w.recent[key] = now.Add(dedupeTTL)
	return false
}

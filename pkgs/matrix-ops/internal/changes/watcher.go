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

	"faragao.net/matrix-ops/internal/cards"
	"faragao.net/matrix-ops/internal/clients"
	"faragao.net/matrix-ops/internal/matrix"
	"faragao.net/matrix-ops/internal/metrics"
	"faragao.net/matrix-ops/internal/state"
)

const (
	maxEventsPerPoll = 10
	dedupeTTL        = 10 * time.Minute
	pollOverlap      = 15 * time.Second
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
		LogQL: `{device="chief-tui-opn",service=~"audit.*|opnsense.*"} |~ "(?i)(config\\.xml|configuration changed|firmware (upgrade|update|install|reinstall)|pkg.*(upgraded|installed|removed))" !~ "(?i)(CANARY_OK|audit-export|pkg audit|check_reload_status)"`,
	},
	{
		Name:  "teka-system",
		LogQL: `{device="teka",service!="Connection"} |~ "(?i)(User .* changed|System .* updated|Package .* (installed|updated|started|stopped)|DSM .* updated|Hyper Backup|Snapshot Replication)" !~ "CANARY_OK"`,
	},
	{
		Name:  "nixos-upgrade",
		LogQL: `{device=~"maui|tala",service="nixos-upgrade.service"} |~ "(?i)(nixos-upgrade\\.service: Failed|switch-to-configuration.*failed|rollback)"`,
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

	// Small overlap covers slightly delayed syslog arrival; stale watermark Guard + recent map dedupe repeats.
	startNS := lastNS - int64(pollOverlap)
	if startNS < 0 {
		startNS = 0
	}
	endNS := now.UnixNano()
	if endNS <= startNS {
		return nil
	}

	var collected []clients.LogEntry
	maxSeenNS := lastNS
	allOK := true
	batchSeen := make(map[string]struct{})

	for _, q := range changeQueries {
		entries, err := w.Backend.QueryLokiRange(ctx, q.LogQL, startNS, endNS, maxEventsPerPoll, "forward")
		if err != nil {
			allOK = false
			log.Printf("warn loki change query (%s): %v", q.Name, err)
			continue
		}
		for _, e := range entries {
			if e.UnixNS > maxSeenNS {
				maxSeenNS = e.UnixNS
			}
			// Ignore entries older than the persisted watermark once the overlap window has aged out,
			// so a stationary Loki window can never replay after dedupeTTL expires or across restarts.
			if e.UnixNS < lastNS && now.Sub(e.Timestamp) > 2*pollOverlap {
				continue
			}
			key := dedupeKey(e)
			if _, dup := batchSeen[key]; dup {
				continue
			}
			if w.isSeenRecently(key, now) {
				continue
			}
			batchSeen[key] = struct{}{}
			collected = append(collected, e)
		}
	}

	nextCursor := lastNS
	if maxSeenNS >= lastNS {
		nextCursor = maxSeenNS + 1
	}
	if allOK {
		if safeFloor := now.Add(-pollOverlap).UnixNano(); safeFloor > nextCursor {
			nextCursor = safeFloor
		}
	}

	if len(collected) == 0 {
		if w.Store != nil && nextCursor > lastNS {
			if err := w.Store.SetLastChangeNS(nextCursor); err != nil {
				log.Printf("warn saving change cursor: %v", err)
			}
		}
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
	fmt.Fprintf(&h, "%s %d configuration/upgrade event(s)<details><summary>Event log</summary><ul>", cards.Badge(cards.Neutral, "Changes"), len(collected))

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
	h.WriteString("</ul></details>")

	if _, err := w.Sender.SendMessage(ctx, w.ChangesRoomID, "m.notice", strings.Join(plainLines, "\n"), h.String(), ""); err != nil {
		return fmt.Errorf("send changes room: %w", err)
	}
	w.markSeen(collected, now)
	if w.Store != nil && nextCursor > lastNS {
		if err := w.Store.SetLastChangeNS(nextCursor); err != nil {
			log.Printf("warn saving change cursor: %v", err)
		}
	}
	if w.Metrics != nil {
		w.Metrics.IncMessageSent("changes")
		w.Metrics.AddChangesPosted(len(collected))
	}
	return nil
}

func dedupeKey(e clients.LogEntry) string {
	return e.Stream["device"] + "\x00" + e.Stream["service"] + "\x00" + strings.TrimSpace(e.Line)
}

func (w *Watcher) isSeenRecently(key string, now time.Time) bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.recent == nil {
		return false
	}
	for k, exp := range w.recent {
		if now.After(exp) {
			delete(w.recent, k)
		}
	}
	exp, ok := w.recent[key]
	return ok && now.Before(exp)
}

func (w *Watcher) markSeen(entries []clients.LogEntry, now time.Time) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.recent == nil {
		w.recent = make(map[string]time.Time)
	}
	exp := now.Add(dedupeTTL)
	for _, e := range entries {
		w.recent[dedupeKey(e)] = exp
	}
}

// RecentSummary uses the watcher filters without exposing raw log lines.
func RecentSummary(ctx context.Context, be *clients.Backend, now time.Time) string {
	var out strings.Builder
	for _, q := range changeQueries {
		entries, err := be.QueryLokiRange(ctx, q.LogQL, now.Add(-time.Hour).UnixNano(), now.UnixNano(), 1, "backward")
		switch {
		case err != nil:
			fmt.Fprintf(&out, "%s unavailable\n", q.Name)
		case len(entries) == 0:
			fmt.Fprintf(&out, "%s no match\n", q.Name)
		default:
			fmt.Fprintf(&out, "%s latest match %s\n", q.Name, entries[0].Timestamp.UTC().Format(time.RFC3339))
		}
	}
	return out.String()
}

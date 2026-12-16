// Package changes polls authenticated Loki for high-signal configuration,
// upgrade, and backup events and posts deduplicated audit lines to #ops-changes.
package changes

import (
	"context"
	"crypto/sha256"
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
	Sender        *matrix.Client
	Store         *state.Store
	Metrics       *metrics.Registry
	ChangesRoomID string
	Interval      time.Duration
	Timezone      string

	poll sync.Mutex
}

// Run polls Loki until ctx cancels.
func (w *Watcher) Run(ctx context.Context) {
	if w.Interval <= 0 {
		w.Interval = 60 * time.Second
	}
	if w.Store != nil && w.Store.LastChangeNS() == 0 {
		if err := w.PollOnce(ctx, time.Now().UTC()); err != nil {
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
	w.poll.Lock()
	defer w.poll.Unlock()
	if w.Store == nil {
		return fmt.Errorf("Loki polling requires a state store")
	}
	last := w.Store.LastChangeNS()
	if last == 0 {
		return w.Store.CommitChanges(now.UnixNano(), nil)
	}
	if now.UnixNano() <= last {
		return nil
	}

	start := max(0, last-int64(pollOverlap))
	end := now.UnixNano()
	const page = 100
	var entries []clients.LogEntry
	for _, q := range changeQueries {
		rows, err := w.Backend.QueryLokiRange(ctx, q.LogQL, start, end, page, "forward")
		if err != nil {
			return fmt.Errorf("read %s: %w", q.Name, err)
		}
		if len(rows) >= page {
			end = min(end, rows[page-1].UnixNS)
			if end <= last {
				return fmt.Errorf("Loki page saturated at cursor for %s", q.Name)
			}
		}
		entries = append(entries, rows...)
	}

	receipts := w.Store.ChangeReceipts(now)
	next := max(last, end-int64(pollOverlap))
	sort.Slice(entries, func(i, j int) bool {
		if entries[i].UnixNS == entries[j].UnixNS {
			return dedupeKey(entries[i]) < dedupeKey(entries[j])
		}
		return entries[i].UnixNS < entries[j].UnixNS
	})
	queued := map[string]bool{}
	var batch []clients.LogEntry
	for _, e := range entries {
		if e.UnixNS >= end || e.UnixNS < start || (e.UnixNS < last && now.Sub(e.Timestamp) > 2*pollOverlap) {
			continue
		}
		next = max(next, e.UnixNS+1)
		key := dedupeKey(e)
		if _, seen := receipts[key]; seen || queued[key] {
			continue
		}
		queued[key] = true
		batch = append(batch, e)
	}
	for len(batch) > 0 {
		n := min(len(batch), maxEventsPerPoll)
		if err := w.post(ctx, batch[:n]); err != nil {
			return err
		}
		for _, e := range batch[:n] {
			receipts[dedupeKey(e)] = now.Add(dedupeTTL).UnixNano()
		}
		batch = batch[n:]
		if len(batch) > 0 {
			if err := w.Store.CommitChanges(last, receipts); err != nil {
				return err
			}
		}
	}
	return w.Store.CommitChanges(next, receipts)
}

func (w *Watcher) post(ctx context.Context, collected []clients.LogEntry) error {
	txn := sha256.New()
	fmt.Fprintln(txn, w.ChangesRoomID)
	for _, e := range collected {
		fmt.Fprintln(txn, e.UnixNS, dedupeKey(e))
	}
	loc := cards.Location(w.Timezone)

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

	if _, err := w.Sender.SendTransaction(ctx, w.ChangesRoomID, "m.notice", strings.Join(plainLines, "\n"), h.String(), "", fmt.Sprintf("changes-%x", txn.Sum(nil))); err != nil {
		return fmt.Errorf("send changes room: %w", err)
	}
	if w.Metrics != nil {
		w.Metrics.IncMessageSent("changes")
		w.Metrics.AddChangesPosted(len(collected))
	}
	return nil
}

func dedupeKey(e clients.LogEntry) string {
	key := e.Stream["device"] + "\x00" + e.Stream["service"] + "\x00" + strings.TrimSpace(e.Line)
	return fmt.Sprintf("%x", sha256.Sum256([]byte(key)))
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
			fmt.Fprintf(&out, "%s latest match %s\n", q.Name, cards.Timestamp(entries[0].Timestamp, now.Location()))
		}
	}
	return out.String()
}

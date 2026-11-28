// Package metrics tracks lock-free runtime counters/gauges exported at GET /metrics.
package metrics

import (
	"fmt"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
)

// Registry holds self-observability counters and gauges for faragao-matrix-ops.
type Registry struct {
	syncOK          atomic.Int64
	lastSyncUnix    atomic.Int64
	unauthorized    atomic.Int64
	changesPosted   atomic.Int64
	briefingsPosted atomic.Int64

	mu       sync.Mutex
	sent     map[string]int64
	webhooks map[string]int64
	commands map[string]int64
}

// New initializes an empty metrics Registry.
func New() *Registry {
	return &Registry{
		sent:     make(map[string]int64),
		webhooks: make(map[string]int64),
		commands: make(map[string]int64),
	}
}

// SetSyncStatus records Matrix /sync health and completion timestamp.
func (r *Registry) SetSyncStatus(ok bool, unixTS int64) {
	if ok {
		r.syncOK.Store(1)
	} else {
		r.syncOK.Store(0)
	}
	if unixTS > 0 {
		r.lastSyncUnix.Store(unixTS)
	}
}

// SyncHealth returns (sync_ok, last_sync_unix).
func (r *Registry) SyncHealth() (bool, int64) {
	return r.syncOK.Load() == 1, r.lastSyncUnix.Load()
}

// IncMessageSent increments per-room Matrix send totals.
func (r *Registry) IncMessageSent(room string) {
	r.mu.Lock()
	r.sent[room]++
	r.mu.Unlock()
}

// IncWebhook increments webhook counter labeled by source and outcome status.
func (r *Registry) IncWebhook(source, status string) {
	key := source + "\x00" + status
	r.mu.Lock()
	r.webhooks[key]++
	r.mu.Unlock()
}

// IncCommand increments ChatOps command executions labeled by command and result.
func (r *Registry) IncCommand(cmd, result string) {
	key := cmd + "\x00" + result
	r.mu.Lock()
	r.commands[key]++
	r.mu.Unlock()
}

// IncUnauthorized increments rejected or unallowlisted ChatOps event counts.
func (r *Registry) IncUnauthorized() {
	r.unauthorized.Add(1)
}

// AddChangesPosted adds n to posted change-watcher event count.
func (r *Registry) AddChangesPosted(n int) {
	if n > 0 {
		r.changesPosted.Add(int64(n))
	}
}

// IncBriefingPosted increments posted morning briefings.
func (r *Registry) IncBriefingPosted() {
	r.briefingsPosted.Add(1)
}

// Render formats Prometheus text exposition metrics.
func (r *Registry) Render() string {
	var b strings.Builder
	b.WriteString("# HELP matrix_ops_up Whether faragao-matrix-ops HTTP server is running.\n")
	b.WriteString("# TYPE matrix_ops_up gauge\n")
	b.WriteString("matrix_ops_up 1\n")

	b.WriteString("# HELP matrix_ops_sync_ok Whether Matrix /sync long-poll succeeded on the latest iteration (1=ok, 0=error).\n")
	b.WriteString("# TYPE matrix_ops_sync_ok gauge\n")
	fmt.Fprintf(&b, "matrix_ops_sync_ok %d\n", r.syncOK.Load())

	b.WriteString("# HELP matrix_ops_last_sync_timestamp_seconds Unix timestamp of last successful Matrix /sync.\n")
	b.WriteString("# TYPE matrix_ops_last_sync_timestamp_seconds gauge\n")
	fmt.Fprintf(&b, "matrix_ops_last_sync_timestamp_seconds %d\n", r.lastSyncUnix.Load())

	b.WriteString("# HELP matrix_ops_unauthorized_total Rejected or ignored ChatOps events from non-allowlisted senders/rooms.\n")
	b.WriteString("# TYPE matrix_ops_unauthorized_total counter\n")
	fmt.Fprintf(&b, "matrix_ops_unauthorized_total %d\n", r.unauthorized.Load())

	b.WriteString("# HELP matrix_ops_changes_posted_total High-signal config-change entries posted to #ops-changes.\n")
	b.WriteString("# TYPE matrix_ops_changes_posted_total counter\n")
	fmt.Fprintf(&b, "matrix_ops_changes_posted_total %d\n", r.changesPosted.Load())

	b.WriteString("# HELP matrix_ops_briefings_posted_total Daily morning health briefings posted to #ops-briefings.\n")
	b.WriteString("# TYPE matrix_ops_briefings_posted_total counter\n")
	fmt.Fprintf(&b, "matrix_ops_briefings_posted_total %d\n", r.briefingsPosted.Load())

	r.mu.Lock()
	sentKeys := sortedKeys(r.sent)
	sentCopy := make(map[string]int64, len(r.sent))
	for _, k := range sentKeys {
		sentCopy[k] = r.sent[k]
	}
	whKeys := sortedKeys(r.webhooks)
	whCopy := make(map[string]int64, len(r.webhooks))
	for _, k := range whKeys {
		whCopy[k] = r.webhooks[k]
	}
	cmdKeys := sortedKeys(r.commands)
	cmdCopy := make(map[string]int64, len(r.commands))
	for _, k := range cmdKeys {
		cmdCopy[k] = r.commands[k]
	}
	r.mu.Unlock()

	if len(sentKeys) > 0 {
		b.WriteString("# HELP matrix_ops_messages_sent_total Matrix messages sent by target logical room.\n")
		b.WriteString("# TYPE matrix_ops_messages_sent_total counter\n")
		for _, k := range sentKeys {
			fmt.Fprintf(&b, "matrix_ops_messages_sent_total{room=%q} %d\n", k, sentCopy[k])
		}
	}
	if len(whKeys) > 0 {
		b.WriteString("# HELP matrix_ops_webhook_requests_total Webhook requests handled by source and status.\n")
		b.WriteString("# TYPE matrix_ops_webhook_requests_total counter\n")
		for _, k := range whKeys {
			src, st, _ := strings.Cut(k, "\x00")
			fmt.Fprintf(&b, "matrix_ops_webhook_requests_total{source=%q,status=%q} %d\n", src, st, whCopy[k])
		}
	}
	if len(cmdKeys) > 0 {
		b.WriteString("# HELP matrix_ops_commands_total Mobile ChatOps commands handled by command and result.\n")
		b.WriteString("# TYPE matrix_ops_commands_total counter\n")
		for _, k := range cmdKeys {
			cmd, res, _ := strings.Cut(k, "\x00")
			fmt.Fprintf(&b, "matrix_ops_commands_total{command=%q,result=%q} %d\n", cmd, res, cmdCopy[k])
		}
	}

	return b.String()
}

func sortedKeys(m map[string]int64) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

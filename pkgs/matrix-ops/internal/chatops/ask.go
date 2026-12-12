package chatops

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"regexp"
	"strings"
	"time"

	"faragao.net/matrix-ops/internal/briefing"
	"faragao.net/matrix-ops/internal/changes"
	"faragao.net/matrix-ops/internal/matrix"
)

type Assistant struct {
	ctx               context.Context
	rooms             map[string]bool
	client            *http.Client
	alerts, briefings string
}

func NewAssistant(ctx context.Context, rooms []string) *Assistant {
	a := &Assistant{ctx: ctx, rooms: map[string]bool{}, client: &http.Client{Timeout: 2 * time.Second, Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", "/run/matrix-agent/agent.sock")
		},
	}}}
	for _, r := range rooms {
		if r != "" {
			a.rooms[r] = true
		}
	}
	if len(rooms) >= 3 {
		a.alerts = rooms[1]
		a.briefings = rooms[2]
	}
	return a
}

func (a *Assistant) submit(b *Bot, ev matrix.RoomEvent, kind, q string) {
	root := ev.ThreadRoot
	if root == "" {
		root = ev.ReplyTo
	}
	if root == "" {
		root = ev.EventID
	}
	if kind == "card" {
		q = strings.SplitN(q, "\n", 2)[0]
		if len(q) > 400 {
			q = q[:400]
		}
	}
	raw, _ := json.Marshal(map[string]any{"room": ev.RoomID, "root": root, "id": ev.EventID, "kind": kind, "question": q, "ts": ev.OriginServerTS, "console": ev.RoomID == b.ConsoleRoomID})
	req, _ := http.NewRequestWithContext(a.ctx, http.MethodPost, "http://agent/event", bytes.NewReader(raw))
	res, err := a.client.Do(req)
	if err == nil {
		res.Body.Close()
		if res.StatusCode == 202 {
			return
		}
	}
	log.Print("Matrix AI admission unavailable")
	if kind != "card" && kind != "brief" {
		go func() {
			ctx, cancel := context.WithTimeout(a.ctx, 5*time.Second)
			defer cancel()
			_, _ = b.Sender.SendMessage(ctx, ev.RoomID, "m.notice", "Assistant unavailable. Try !status or !alerts in Console.", "", root)
		}()
	}
}

func (a *Assistant) observe(b *Bot, ev matrix.RoomEvent, now time.Time) {
	if ev.EventID == "" || ev.OriginServerTS <= 0 || now.UnixMilli()-ev.OriginServerTS > maxCommandAge.Milliseconds() {
		return
	}
	if ev.RoomID == a.alerts && (strings.HasPrefix(ev.Body, "[FIRING:") || strings.HasPrefix(ev.Body, "[RESOLVED") || strings.HasPrefix(ev.Body, "[UNIT FAILED]") || strings.HasPrefix(ev.Body, "[URGENT]")) {
		a.submit(b, ev, "card", ev.Body)
	}
	if ev.RoomID == a.briefings && strings.HasPrefix(ev.Body, "[ATTENTION] faragao.net Fleet Scorecard") {
		a.submit(b, ev, "brief", "Brief me on the fleet exceptions, changes and relevant history.")
	}
}

func (a *Assistant) Serve(b *Bot, mx *matrix.Client) {
	path := "/run/matrix-ops/tools.sock"
	_ = os.Remove(path)
	ln, err := net.Listen("unix", path)
	if err != nil {
		log.Printf("AI tools socket unavailable: %v", err)
		return
	}
	defer ln.Close()
	if os.Chmod(path, 0660) != nil {
		return
	}
	mux := http.NewServeMux()
	mux.HandleFunc("POST /tool", func(w http.ResponseWriter, r *http.Request) {
		var input struct{ Name, Query string }
		if json.NewDecoder(http.MaxBytesReader(w, r.Body, 2048)).Decode(&input) != nil || len(input.Query) > 400 {
			w.WriteHeader(400)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 12*time.Second)
		defer cancel()
		now := time.Now().UTC()
		result := b.lookup(ctx, input.Name, input.Query, now)
		fmt.Fprintf(w, "maui %s\n%s", now.Format(time.RFC3339), result)
	})
	mux.HandleFunc("POST /reply", func(w http.ResponseWriter, r *http.Request) {
		var input struct{ Room, Root, ID, Answer string }
		if json.NewDecoder(http.MaxBytesReader(w, r.Body, 32768)).Decode(&input) != nil || !a.rooms[input.Room] || !strings.HasPrefix(input.Root, "$") || input.ID == "" || len(input.Answer) > 16000 {
			w.WriteHeader(400)
			return
		}
		txn := fmt.Sprintf("ai-%x", sha256.Sum256([]byte(input.ID)))
		if _, err := mx.SendTransaction(r.Context(), input.Room, "m.notice", "Local AI · "+input.Answer, "", input.Root, txn); err != nil {
			w.WriteHeader(502)
			return
		}
		w.WriteHeader(204)
	})
	srv := http.Server{Handler: mux, ReadTimeout: 5 * time.Second, WriteTimeout: 20 * time.Second}
	go func() { <-a.ctx.Done(); srv.Close() }()
	if err := srv.Serve(ln); err != http.ErrServerClosed {
		log.Print("AI tools stopped")
	}
}

func (b *Bot) lookup(ctx context.Context, name, q string, now time.Time) string {
	switch name {
	case "get_active_alerts":
		return alertsSummary(ctx, b)
	case "get_device_health":
		return healthSummary(ctx, b)
	case "get_recent_changes":
		return changes.RecentSummary(ctx, b.Backend, now)
	case "get_metric_history":
		var out strings.Builder
		for _, window := range []string{"24h", "7d"} {
			for _, fn := range []string{"avg_over_time", "changes"} {
				samples, err := b.Backend.QueryProm(ctx, fmt.Sprintf(`%s(probe_success{job="blackbox_icmp"}[%s])`, fn, window))
				fmt.Fprintf(&out, "Prometheus ICMP %s %s (average is fraction 0-1)\n", fn, window)
				if err != nil || len(samples) == 0 {
					out.WriteString("unavailable\n")
					continue
				}
				for _, s := range samples[:min(len(samples), 32)] {
					fmt.Fprintf(&out, "%.60s %.5g\n", s.Metric["device"], s.Value)
				}
			}
		}
		return out.String()
	case "search_logs":
		dev, term, _ := strings.Cut(strings.TrimSpace(q), " ")
		if !allowedLogDev[dev] || dev == "all" || strings.TrimSpace(term) == "" {
			return "Supply one known device and a literal search phrase"
		}
		expr := fmt.Sprintf(`{device=%q} |~ %q`, dev, "(?i)"+regexp.QuoteMeta(term))
		entries, err := b.Backend.QueryLokiRange(ctx, expr, now.Add(-24*time.Hour).UnixNano(), now.UnixNano(), 25, "backward")
		if err != nil {
			return "Loki unavailable"
		}
		var out strings.Builder
		fmt.Fprintf(&out, "Loki %s last 24h, %d matches (cap 25). UTC timestamps only:\n", dev, len(entries))
		for _, e := range entries {
			fmt.Fprintln(&out, e.Timestamp.UTC().Format(time.RFC3339))
		}
		return out.String()
	}
	return "Unknown tool"
}
func alertsSummary(ctx context.Context, b *Bot) string {
	var out strings.Builder
	alerts, err := b.Backend.ActiveAlerts(ctx)
	if err != nil {
		out.WriteString("Alertmanager unavailable\n")
	} else {
		fmt.Fprintf(&out, "Alertmanager %d active unsilenced uninhibited alerts (first 20)\n", len(alerts))
		for _, al := range alerts[:min(len(alerts), 20)] {
			fmt.Fprintf(&out, "%.100s %.100s %.40s %.40s since %s\n", al.Labels["alertname"], al.Labels["device"], al.Labels["severity"], al.Status.State, al.StartsAt.UTC().Format(time.RFC3339))
		}
	}
	nw, err := b.Backend.GetNetwatchStatus(ctx)
	if err != nil {
		out.WriteString("Netwatch unavailable\n")
	} else {
		fmt.Fprintf(&out, "Netwatch snapshot %s open %d (first 10)\n", nw.LastSnapshot, nw.OpenCount)
		for _, f := range nw.OpenFindings[:min(len(nw.OpenFindings), 10)] {
			fmt.Fprintf(&out, "%.60s %.40s %.120s\n", f.Device, f.Severity, f.Title)
		}
	}
	return out.String()
}
func healthSummary(ctx context.Context, b *Bot) string {
	var out strings.Builder
	probes, err := b.Backend.QueryProm(ctx, `probe_success{job="blackbox_icmp"}`)
	if err != nil || len(probes) == 0 {
		out.WriteString("Prometheus ICMP unavailable\n")
	} else {
		for _, p := range probes[:min(len(probes), 32)] {
			fmt.Fprintf(&out, "Prometheus ICMP %.80s success=%g\n", p.Metric["device"], p.Value)
		}
	}
	plain, _ := briefing.Build(ctx, b.Backend, b.GrafanaBaseURL, b.Timezone)
	fmt.Fprintf(&out, "Prometheus fleet briefing\n%.3500s", plain)
	return out.String()
}

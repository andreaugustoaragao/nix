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
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"faragao.net/matrix-ops/internal/briefing"
	"faragao.net/matrix-ops/internal/cards"
	"faragao.net/matrix-ops/internal/changes"
	"faragao.net/matrix-ops/internal/matrix"
	"faragao.net/matrix-ops/internal/upgrade"
)

type Assistant struct {
	typing            typingState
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
	a.typing.wake = make(chan struct{}, 1)
	a.typing.figures = make(map[string]int)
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

func (a *Assistant) role(b *Bot, room string) string {
	if room == b.ConsoleRoomID {
		return "Console"
	}
	switch room {
	case a.alerts:
		return "Alerts"
	case a.briefings:
		return "Briefings"
	case b.ChangesRoomID:
		return "Changes"
	default:
		return "Console"
	}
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
	if ev.RoomID == b.ChangesRoomID && ev.RoomID != b.ConsoleRoomID && kind == "ask" && q != "" {
		kind = "changes"
	}
	id := ev.EventID
	if kind == "digest" {
		id = "digest:" + ev.EventID
		root = ev.EventID
	}
	raw, _ := json.Marshal(map[string]any{"room": ev.RoomID, "root": root, "id": id, "kind": kind, "question": q, "ts": ev.OriginServerTS, "console": ev.RoomID == b.ConsoleRoomID, "role": a.role(b, ev.RoomID), "thread": ev.ThreadRoot != ""})
	req, _ := http.NewRequestWithContext(a.ctx, http.MethodPost, "http://agent/event", bytes.NewReader(raw))
	res, err := a.client.Do(req)
	if err == nil {
		res.Body.Close()
		if res.StatusCode == 202 {
			if kind == "ask" || kind == "changes" || kind == "packages" || kind == "voice" {
				a.typing.changed()
			}
			return
		}
	}
	log.Print("Matrix AI admission unavailable")
	if kind != "card" && kind != "digest" {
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
	network := len(a.rooms) == 1 && ev.RoomID == b.ConsoleRoomID && ev.RoomID == b.ChangesRoomID
	if (network || ev.RoomID == a.alerts) && (strings.HasPrefix(ev.Body, "[FIRING:") || strings.HasPrefix(ev.Body, "[RESOLVED") || strings.HasPrefix(ev.Body, "[UNIT FAILED]") || strings.HasPrefix(ev.Body, "[URGENT]")) {
		a.submit(b, ev, "card", ev.Body)
	}
	if (network || ev.RoomID != b.ConsoleRoomID) && matrix.Automated(ev.Body) {
		source := ev.Body
		if strings.HasPrefix(source, "[UNIT FAILED]") || strings.HasPrefix(source, "[Changes]") {
			source, _, _ = strings.Cut(source, "\n")
		}
		if len(source) > 4000 {
			source = source[:4000]
		}
		a.submit(b, ev, "digest", source)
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
	mux.HandleFunc("POST /voice", func(w http.ResponseWriter, r *http.Request) {
		var in struct{ Audio string }
		if json.NewDecoder(http.MaxBytesReader(w, r.Body, 1024)).Decode(&in) != nil {
			w.WriteHeader(400)
			return
		}
		data, err := mx.Voice(r.Context(), in.Audio)
		if err != nil {
			w.WriteHeader(502)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Write(data)
	})
	mux.HandleFunc("POST /tool", func(w http.ResponseWriter, r *http.Request) {
		var input toolInput
		if json.NewDecoder(http.MaxBytesReader(w, r.Body, 8192)).Decode(&input) != nil {
			w.WriteHeader(400)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 12*time.Second)
		defer cancel()
		loc := cards.Location(b.Timezone)
		now := time.Now().In(loc)
		switch input.Name {
		case "grafana", "promql", "logql":
			w.Header().Set("Content-Type", "application/json")
			w.Write(b.investigation(ctx, input, now))
			return
		}
		if len(input.Query) > 400 {
			w.WriteHeader(400)
			return
		}
		if input.Name == "cve_advisories" {
			json.NewEncoder(w).Encode(b.publicAdvisories(ctx, input.Query, nil))
			return
		}
		if input.Name == "web_search" {
			if !validSearch(input.Query) {
				fmt.Fprint(w, `{"error":"Search blocked. Use public product names and versions only, without private identifiers or URLs."}`)
				return
			}
			hits, err := searchWeb(ctx, input.Query)
			if err != nil || len(hits) == 0 {
				fmt.Fprint(w, `{"error":"No usable web results. Exa may be unavailable or rate limited."}`)
				return
			}
			json.NewEncoder(w).Encode(map[string]any{"hits": hits})
			return
		}
		if input.Name == "changes_report" {
			if len(input.Root) > 512 || len(input.Host) > 80 {
				w.WriteHeader(400)
				return
			}
			report, err := mx.UpgradeReport(ctx, b.ChangesRoomID, b.BotMXID, input.Root, input.Host)
			if err != nil {
				fmt.Fprint(w, "Matrix history unavailable.")
				return
			}
			if report == nil {
				fmt.Fprint(w, "No matching bot upgrade notice found in the selected event or recent Changes history.")
				return
			}
			when := cards.Timestamp(report.Timestamp, loc)
			if input.Query == "packages" {
				fmt.Fprintf(w, "%s · %s\n%s", report.Host, when, report.Diff)
				return
			}
			fmt.Fprintf(w, "Changes room, %s, nixos-upgrade on %s. %s\n", when, report.Host, upgrade.Summary(report.Diff))
			if report.Host == "maui" {
				if link, e := os.Readlink("/nix/var/nix/profiles/system"); e == nil {
					fmt.Fprintf(w, "Current maui profile: %s. The Matrix assistant is running now.\n", filepath.Base(link))
					if reported := upgrade.Generation(report.Diff); reported != "" && reported != filepath.Base(link) {
						fmt.Fprintf(w, "The reported generation %s is not the current profile. Do not describe its removals as current outages.\n", reported)
					}
				}
			}
			fmt.Fprint(w, report.Diff)
			return
		}
		result := b.lookup(ctx, input.Name, input.Query, now)
		fmt.Fprintf(w, "maui %s\n%s", cards.Timestamp(now, loc), result)
	})
	mux.HandleFunc("POST /progress", func(w http.ResponseWriter, r *http.Request) {
		var input matrix.Presentation
		if json.NewDecoder(http.MaxBytesReader(w, r.Body, 2048)).Decode(&input) != nil || !a.rooms[input.Room] || !strings.HasPrefix(input.Root, "$") || input.ID == "" {
			w.WriteHeader(400)
			return
		}
		id, err := mx.Progress(r.Context(), input, fmt.Sprintf("working-%x", sha256.Sum256([]byte(input.ID))))
		if err != nil {
			w.WriteHeader(502)
			return
		}
		json.NewEncoder(w).Encode(map[string]string{"event": id})
	})
	mux.HandleFunc("POST /reply", func(w http.ResponseWriter, r *http.Request) {
		var input matrix.Presentation
		if json.NewDecoder(http.MaxBytesReader(w, r.Body, 32768)).Decode(&input) != nil || !a.rooms[input.Room] || !strings.HasPrefix(input.Root, "$") || input.ID == "" || len(input.Answer) > 16000 {
			w.WriteHeader(400)
			return
		}
		txn := fmt.Sprintf("ai-%x", sha256.Sum256([]byte(input.ID)))
		input.Role = a.role(b, input.Room)
		loc := cards.Location(b.Timezone)
		input.Answer = cards.LocalTimes(input.Answer, loc)
		// Apply the same clock to text at the beginning of an HTML element.
		if input.Formatted != "" {
			input.Formatted = cards.LocalTimesHTML(input.Formatted, loc)
		}
		var sent string
		input.Receipt = &sent
		if err := mx.Present(r.Context(), input, txn, b.BotMXID); err != nil {
			w.WriteHeader(502)
			return
		}
		if sent != "" {
			json.NewEncoder(w).Encode(map[string]string{"event": sent})
			return
		}
		w.WriteHeader(204)
	})
	srv := http.Server{Handler: mux, ReadTimeout: 5 * time.Second, WriteTimeout: 65 * time.Second}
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
		return changes.RecentSummary(ctx, b.Backend, now.In(cards.Location(b.Timezone)))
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
		loc := cards.Location(b.Timezone)
		fmt.Fprintf(&out, "Loki %s last 24h, %d matches (cap 25). Local times:\n", dev, len(entries))
		for _, e := range entries {
			fmt.Fprintln(&out, cards.Timestamp(e.Timestamp, loc))
		}
		return out.String()
	}
	return "Unknown tool"
}
func alertsSummary(ctx context.Context, b *Bot) string {
	loc := cards.Location(b.Timezone)
	var out strings.Builder
	alerts, err := b.Backend.ActiveAlerts(ctx)
	if err != nil {
		out.WriteString("Alertmanager unavailable\n")
	} else {
		fmt.Fprintf(&out, "Alertmanager %d active unsilenced uninhibited alerts (first 20)\n", len(alerts))
		for _, al := range alerts[:min(len(alerts), 20)] {
			fmt.Fprintf(&out, "%.100s %.100s %.40s %.40s since %s\n", al.Labels["alertname"], al.Labels["device"], al.Labels["severity"], al.Status.State, cards.Timestamp(al.StartsAt, loc))
		}
	}
	nw, err := b.Backend.GetNetwatchStatus(ctx)
	if err != nil {
		out.WriteString("Netwatch unavailable\n")
	} else {
		fmt.Fprintf(&out, "Netwatch snapshot %s open %d (first 10)\n", cards.LocalTimes(nw.LastSnapshot, loc), nw.OpenCount)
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

// Package webhooks implements the HTTP receiver on :9099 for Alertmanager,
// tala netwatch mirroring, maui systemd unit failures, /internal/briefing, /healthz, and /metrics.
package webhooks

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"log"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync/atomic"
	"time"

	"faragao.net/matrix-ops/internal/briefing"
	"faragao.net/matrix-ops/internal/cards"
	"faragao.net/matrix-ops/internal/clients"
	"faragao.net/matrix-ops/internal/matrix"
	"faragao.net/matrix-ops/internal/metrics"
	"faragao.net/matrix-ops/internal/state"
)

const maxWebhookBytes = 1 << 20

// Server wraps handlers for webhooks, self-metrics, and briefings.
type Server struct {
	checking        atomic.Bool
	Sender          matrix.Sender
	Backend         *clients.Backend
	Store           *state.Store
	Metrics         *metrics.Registry
	BotMXID         string
	AllowedUser     string
	WebhookToken    string
	AlertsRoomID    string
	BriefingsRoomID string
	ConsoleRoomID   string
	ChangesRoomID   string
	GrafanaBaseURL  string
	Timezone        string
}

type alertmanagerWebhook struct {
	Status            string            `json:"status"`
	GroupKey          string            `json:"groupKey"`
	CommonLabels      map[string]string `json:"commonLabels"`
	CommonAnnotations map[string]string `json:"commonAnnotations"`
	Alerts            []struct {
		Status      string            `json:"status"`
		Labels      map[string]string `json:"labels"`
		Annotations map[string]string `json:"annotations"`
	} `json:"alerts"`
}

type netwatchWebhook struct {
	Kind      string `json:"kind"`
	Severity  string `json:"severity"`
	Host      string `json:"host"`
	Title     string `json:"title"`
	Summary   string `json:"summary"`
	FindingID string `json:"finding_id"`
	Device    string `json:"device"`
	Unit      string `json:"unit"`
	Synthetic bool   `json:"synthetic"`
	Timestamp string `json:"timestamp"`
}

type unitAlertWebhook struct {
	Host     string `json:"host"`
	Unit     string `json:"unit"`
	Result   string `json:"result"`
	ExitCode string `json:"exit_code"`
	Journal  string `json:"journal"`
}

// Handler builds the HTTP router for port 9099.
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/internal/verify-matrix-ui", s.verifyUI)
	expectedToken := []byte(strings.TrimSpace(s.WebhookToken))

	mux.HandleFunc("/healthz", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		syncOK, lastSync := false, int64(0)
		if s.Metrics != nil {
			syncOK, lastSync = s.Metrics.SyncHealth()
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":           true,
			"service":      "faragao-matrix-ops",
			"bot_mxid":     s.BotMXID,
			"allowed_user": s.AllowedUser,
			"sync_ok":      syncOK,
			"last_sync_ts": lastSync,
			"time":         time.Now().UTC().Format(time.RFC3339),
		})
	})

	mux.HandleFunc("/metrics", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		if s.Metrics != nil {
			_, _ = w.Write([]byte(s.Metrics.Render()))
			return
		}
		_, _ = w.Write([]byte("matrix_ops_up 1\n"))
	})

	mux.HandleFunc("/webhook/alertmanager", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		if !isLoopbackRemote(r.RemoteAddr) {
			s.incWebhook("alertmanager", "forbidden")
			http.Error(w, "forbidden: loopback only", http.StatusForbidden)
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, maxWebhookBytes)
		var payload alertmanagerWebhook
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			s.incWebhook("alertmanager", "bad_request")
			http.Error(w, fmt.Sprintf("invalid JSON: %v", err), http.StatusBadRequest)
			return
		}
		evID, err := s.handleAlertmanager(r.Context(), payload)
		if err != nil {
			s.incWebhook("alertmanager", "error")
			http.Error(w, err.Error(), http.StatusBadGateway)
			return
		}
		s.incWebhook("alertmanager", "ok")
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "event_id": evID})
	})

	mux.HandleFunc("/webhook/netwatch", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		if len(expectedToken) == 0 || !validBearer(r.Header.Get("Authorization"), expectedToken) {
			s.incWebhook("netwatch", "unauthorized")
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, maxWebhookBytes)
		var payload netwatchWebhook
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			s.incWebhook("netwatch", "bad_request")
			http.Error(w, fmt.Sprintf("invalid JSON: %v", err), http.StatusBadRequest)
			return
		}
		evID, err := s.handleNetwatch(r.Context(), payload)
		if err != nil {
			s.incWebhook("netwatch", "error")
			http.Error(w, err.Error(), http.StatusBadGateway)
			return
		}
		s.incWebhook("netwatch", "ok")
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "event_id": evID})
	})

	mux.HandleFunc("/webhook/unit-alert", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		if !isLoopbackRemote(r.RemoteAddr) {
			s.incWebhook("unit_alert", "forbidden")
			http.Error(w, "forbidden: loopback only", http.StatusForbidden)
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, maxWebhookBytes)
		var payload unitAlertWebhook
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			s.incWebhook("unit_alert", "bad_request")
			http.Error(w, fmt.Sprintf("invalid JSON: %v", err), http.StatusBadRequest)
			return
		}
		if strings.TrimSpace(payload.Unit) == "" {
			s.incWebhook("unit_alert", "bad_request")
			http.Error(w, "unit is required", http.StatusBadRequest)
			return
		}
		evID, err := s.handleUnitAlert(r.Context(), payload)
		if err != nil {
			s.incWebhook("unit_alert", "error")
			http.Error(w, err.Error(), http.StatusBadGateway)
			return
		}
		s.incWebhook("unit_alert", "ok")
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "event_id": evID})
	})

	mux.HandleFunc("/internal/briefing", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		if !isLoopbackRemote(r.RemoteAddr) {
			http.Error(w, "forbidden: loopback only", http.StatusForbidden)
			return
		}
		force := isTruthyQuery(r.URL.Query().Get("force"))
		dryRun := isTruthyQuery(r.URL.Query().Get("dry_run"))
		res := briefing.BuildDetailed(r.Context(), s.Backend, s.GrafanaBaseURL, s.Timezone)
		reason := "healthy"
		if !res.Healthy {
			reason = "unhealthy"
		}
		if dryRun {
			writeJSON(w, http.StatusOK, map[string]any{
				"ok":                true,
				"dry_run":           true,
				"healthy":           res.Healthy,
				"would_post":        !res.Healthy || force,
				"skipped":           res.Healthy && !force,
				"reason":            reason,
				"unhealthy_reasons": res.UnhealthyReasons,
			})
			return
		}
		if res.Healthy && !force {
			writeJSON(w, http.StatusOK, map[string]any{
				"ok":                true,
				"dry_run":           false,
				"healthy":           true,
				"skipped":           true,
				"reason":            "healthy",
				"unhealthy_reasons": []string{},
			})
			return
		}
		if mx, ok := s.Sender.(*matrix.Client); ok {
			var chartErr error
			res.Plain, res.HTML, chartErr = mx.AttachTraffic(r.Context(), s.Backend, res.Plain, res.HTML)
			if chartErr != nil {
				log.Print("briefing chart unavailable, sending scorecard alone")
			}
		}
		evID, err := s.Sender.SendMessage(r.Context(), s.BriefingsRoomID, "m.notice", res.Plain, res.HTML, "")
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadGateway)
			return
		}
		if s.Metrics != nil {
			s.Metrics.IncMessageSent("briefings")
			s.Metrics.IncBriefingPosted()
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":                true,
			"dry_run":           false,
			"healthy":           res.Healthy,
			"skipped":           false,
			"reason":            reason,
			"event_id":          evID,
			"unhealthy_reasons": res.UnhealthyReasons,
		})
	})

	return mux
}

func (s *Server) handleAlertmanager(ctx context.Context, p alertmanagerWebhook) (string, error) {
	status := strings.ToUpper(strings.TrimSpace(p.Status))
	if status == "" {
		status = "FIRING"
	}
	alertName := p.CommonLabels["alertname"]
	if alertName == "" && len(p.Alerts) > 0 {
		alertName = p.Alerts[0].Labels["alertname"]
	}
	if alertName == "" {
		alertName = "Alert"
	}
	device := p.CommonLabels["device"]
	if device == "" {
		device = p.CommonLabels["exported_device"]
	}
	if device == "" && len(p.Alerts) > 0 {
		device = p.Alerts[0].Labels["device"]
	}
	if device == "" {
		device = "fleet"
	}
	severity := strings.ToUpper(p.CommonLabels["severity"])
	if severity == "" {
		severity = "ALERT"
	}
	summary := p.CommonAnnotations["summary"]
	if summary == "" && len(p.Alerts) > 0 {
		summary = p.Alerts[0].Annotations["summary"]
	}
	desc := p.CommonAnnotations["description"]
	if desc == "" && len(p.Alerts) > 0 {
		desc = p.Alerts[0].Annotations["description"]
	}
	loc := cards.Location(s.Timezone)
	summary = cards.LocalTimes(summary, loc)
	desc = cards.LocalTimes(desc, loc)

	dashUID, dashTitle := DashboardForAlert(alertName)
	base := strings.TrimRight(s.GrafanaBaseURL, "/")
	dashURL := fmt.Sprintf("%s/d/%s", base, dashUID)
	lokiURL := fmt.Sprintf("%s/d/faragao-logs-explorer?var-device=%s", base, url.QueryEscape(device))

	threadKey := ""
	if strings.TrimSpace(p.GroupKey) != "" {
		threadKey = "am:" + strings.TrimSpace(p.GroupKey)
	}
	replyTo := ""
	if status == "RESOLVED" && s.Store != nil && threadKey != "" {
		replyTo = s.Store.ThreadEvent(threadKey)
	}

	n := len(p.Alerts)
	if n == 0 {
		n = 1
	}

	plainParts := []string{
		fmt.Sprintf("[%s:%d] %s (%s · %s)", status, n, alertName, severity, device),
	}
	if summary != "" {
		plainParts = append(plainParts, summary)
	}
	if desc != "" && desc != summary {
		plainParts = append(plainParts, desc)
	}
	plainParts = append(plainParts, fmt.Sprintf("Dashboard: %s (%s) · Logs: %s", dashTitle, dashURL, lokiURL))
	plain := strings.Join(plainParts, "\n")

	tone := cards.Alert(status)
	if status == "FIRING" && severity == "WARNING" {
		tone = cards.Review
	}
	var h strings.Builder
	fmt.Fprintf(&h, `%s <strong>%s</strong><br><code>%s</code> · %s · %d signal(s)<br>`, cards.Badge(tone, status), html.EscapeString(alertName), html.EscapeString(device), html.EscapeString(severity), n)
	if summary != "" {
		fmt.Fprintf(&h, "%s<br/>", html.EscapeString(summary))
	}
	if desc != "" && desc != summary {
		h.WriteString(cards.Details("Technical details", desc))
	}
	fmt.Fprintf(&h, `<a href="%s">%s</a> · <a href="%s">Logs Explorer</a>`,
		html.EscapeString(dashURL), html.EscapeString(dashTitle), html.EscapeString(lokiURL))

	msgType := "m.text"
	if status == "RESOLVED" {
		msgType = "m.notice"
	}
	evID, err := s.Sender.SendMessage(ctx, s.AlertsRoomID, msgType, plain, h.String(), replyTo)
	if err != nil {
		return "", err
	}
	if s.Metrics != nil {
		s.Metrics.IncMessageSent("alerts")
	}
	if s.Store != nil && threadKey != "" && evID != "" {
		if status == "RESOLVED" {
			_ = s.Store.SetThread(threadKey, "", time.Now().UTC())
		} else if s.Store.ThreadEvent(threadKey) == "" {
			_ = s.Store.SetThread(threadKey, evID, time.Now().UTC())
		}
	}
	return evID, nil
}

func (s *Server) handleNetwatch(ctx context.Context, p netwatchWebhook) (string, error) {
	kind := strings.ToLower(strings.TrimSpace(p.Kind))
	base := strings.TrimRight(s.GrafanaBaseURL, "/")
	dashURL := base + "/d/faragao-security"
	dashTitle := "05 · Security, Firewall & Fleet Posture"
	if kind == "unit_alert" {
		dashURL = base + "/d/faragao-servers"
		dashTitle = "03 · NixOS Servers & Services"
	}

	prefix := "NETWATCH"
	room := s.AlertsRoomID
	msgType := "m.text"
	logicalRoom := "alerts"
	replyTo := ""

	switch kind {
	case "urgent":
		prefix = "URGENT"
	case "resolution":
		prefix = "RESOLVED"
		msgType = "m.notice"
		if s.Store != nil && p.FindingID != "" {
			replyTo = s.Store.ThreadEvent("nw:" + p.FindingID)
		}
	case "unit_alert":
		prefix = "UNIT FAILED"
	case "daily":
		prefix = "DAILY SECURITY"
		room = s.BriefingsRoomID
		msgType = "m.notice"
		logicalRoom = "briefings"
	case "weekly":
		prefix = "WEEKLY DIGEST"
		room = s.BriefingsRoomID
		msgType = "m.notice"
		logicalRoom = "briefings"
	default:
		if p.Severity != "" {
			prefix = strings.ToUpper(p.Severity)
		}
	}
	if p.Synthetic {
		prefix = "SYNTHETIC " + prefix
	}

	target := p.Device
	if target == "" {
		target = p.Host
	}
	if p.Unit != "" {
		if target != "" {
			target += " / " + p.Unit
		} else {
			target = p.Unit
		}
	}

	summary := cards.LocalTimes(strings.TrimSpace(p.Summary), cards.Location(s.Timezone))
	if len(summary) > 1200 {
		summary = summary[:1197] + "..."
	}

	plain := fmt.Sprintf("[%s] %s (%s)\n%s\n%s: %s", prefix, p.Title, target, summary, dashTitle, dashURL)
	var h strings.Builder
	fmt.Fprintf(&h, `%s <strong>%s</strong>`, cards.Badge(cards.Alert(prefix), prefix), html.EscapeString(p.Title))
	if target != "" {
		fmt.Fprintf(&h, " (<code>%s</code>)", html.EscapeString(target))
	}
	h.WriteString("<br/>")
	if summary != "" {
		fmt.Fprintf(&h, "<pre><code>%s</code></pre>", html.EscapeString(summary))
	}
	fmt.Fprintf(&h, `<a href="%s">%s</a>`, html.EscapeString(dashURL), html.EscapeString(dashTitle))

	evID, err := s.Sender.SendMessage(ctx, room, msgType, plain, h.String(), replyTo)
	if err != nil {
		return "", err
	}
	if s.Metrics != nil {
		s.Metrics.IncMessageSent(logicalRoom)
	}
	if s.Store != nil && p.FindingID != "" && evID != "" {
		key := "nw:" + p.FindingID
		if kind == "resolution" {
			_ = s.Store.SetThread(key, "", time.Now().UTC())
		} else if kind == "urgent" && s.Store.ThreadEvent(key) == "" {
			_ = s.Store.SetThread(key, evID, time.Now().UTC())
		}
	}
	return evID, nil
}

func (s *Server) handleUnitAlert(ctx context.Context, p unitAlertWebhook) (string, error) {
	host := strings.TrimSpace(p.Host)
	if host == "" {
		host = "maui"
	}
	base := strings.TrimRight(s.GrafanaBaseURL, "/")
	serversURL := base + "/d/faragao-servers"
	lokiURL := fmt.Sprintf("%s/d/faragao-logs-explorer?var-device=%s", base, url.QueryEscape(host))

	journal := strings.TrimSpace(p.Journal)
	if len(journal) > 1200 {
		journal = journal[:1197] + "..."
	}

	plain := fmt.Sprintf("[UNIT FAILED] %s on %s (result=%s exit=%s)\n%s\nServers: %s · Logs: %s",
		p.Unit, host, p.Result, p.ExitCode, journal, serversURL, lokiURL)
	var h strings.Builder
	fmt.Fprintf(&h, `%s <code>%s</code> on <strong>%s</strong> (result=<code>%s</code>, exit=<code>%s</code>)<br>`, cards.Badge(cards.Critical, "Unit failed"),
		html.EscapeString(p.Unit), html.EscapeString(host), html.EscapeString(p.Result), html.EscapeString(p.ExitCode))
	if journal != "" {
		h.WriteString(cards.Details("Service log", journal))
	}
	fmt.Fprintf(&h, `<a href="%s">03 · Servers</a> · <a href="%s">07 · Logs Explorer</a>`,
		html.EscapeString(serversURL), html.EscapeString(lokiURL))

	evID, err := s.Sender.SendMessage(ctx, s.AlertsRoomID, "m.text", plain, h.String(), "")
	if err != nil {
		return "", err
	}
	if s.Metrics != nil {
		s.Metrics.IncMessageSent("alerts")
	}
	return evID, nil
}

// DashboardForAlert maps an Alertmanager alertname to the best Grafana dashboard UID and title.
func DashboardForAlert(alertname string) (uid, title string) {
	lower := strings.ToLower(strings.TrimSpace(alertname))
	switch {
	case strings.HasPrefix(lower, "teka") || strings.Contains(lower, "disk") || strings.Contains(lower, "btrfs") || strings.Contains(lower, "smart"):
		return "faragao-storage", "04 · Storage, Btrfs & Synology NAS"
	case strings.HasPrefix(lower, "tamatoa"):
		return "faragao-network-switch", "02 · Network, WAN & Switch"
	case strings.Contains(lower, "tls") || strings.Contains(lower, "probe") || strings.Contains(lower, "dns") || strings.Contains(lower, "cloudflare"):
		return "faragao-dns-web-tls", "06 · DNS, Web Services, Cloudflare Edge & TLS"
	case strings.Contains(lower, "loki") || strings.Contains(lower, "alloy") || strings.Contains(lower, "logcanary"):
		return "faragao-logs-explorer", "07 · Centralized Logs Explorer & Pipeline"
	case strings.Contains(lower, "netwatch") || strings.Contains(lower, "opnsense"):
		return "faragao-security", "05 · Security, Firewall & Fleet Posture"
	case strings.Contains(lower, "host") || strings.Contains(lower, "cpu") || strings.Contains(lower, "memory") || strings.Contains(lower, "systemd") || strings.Contains(lower, "matrixops") || strings.Contains(lower, "targetdown"):
		return "faragao-servers", "03 · NixOS Servers & Services"
	default:
		return "faragao-fleet", "01 · Home & Fleet Overview"
	}
}

func (s *Server) incWebhook(source, status string) {
	if s.Metrics != nil {
		s.Metrics.IncWebhook(source, status)
	}
}

func isLoopbackRemote(remoteAddr string) bool {
	host := strings.TrimSpace(remoteAddr)
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	}
	host = strings.Trim(host, "[]")
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func validBearer(header string, expected []byte) bool {
	const prefix = "Bearer "
	if !strings.HasPrefix(header, prefix) {
		return false
	}
	got := []byte(strings.TrimSpace(header[len(prefix):]))
	if len(got) != len(expected) {
		return false
	}
	return subtle.ConstantTimeCompare(got, expected) == 1
}

func isTruthyQuery(raw string) bool {
	v := strings.TrimSpace(raw)
	return v == "1" || strings.EqualFold(v, "true")
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

var _ = errors.New

// Package chatops implements strictly-authenticated read-first monitoring queries (Phase B)
// and bounded, audited operational commands (Phase C) for #ops-console.
package chatops

import (
	"context"
	"fmt"
	"html"
	"math"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"faragao.net/matrix-ops/internal/briefing"
	"faragao.net/matrix-ops/internal/cards"
	"faragao.net/matrix-ops/internal/clients"
	"faragao.net/matrix-ops/internal/config"
	"faragao.net/matrix-ops/internal/matrix"
	"faragao.net/matrix-ops/internal/metrics"
)

const (
	maxCommandAge      = 5 * time.Minute
	maxLogWindow       = 24 * time.Hour
	maxLogLines        = 25
	maxSilenceDuration = 24 * time.Hour
	maxMaintDuration   = 8 * time.Hour
	rateWindow         = 60 * time.Second
	rateLimitMax       = 10
)

var (
	silenceIDRe   = regexp.MustCompile(`^[A-Za-z0-9-]{8,64}$`)
	allowedLogDev = map[string]bool{
		"all":                true,
		"chief-tui-opn":      true,
		"chief-tui":          true,
		"tamatoa":            true,
		"teka":               true,
		"ruckus-basement":    true,
		"ruckus-secondfloor": true,
		"maui":               true,
		"tala":               true,
	}
)

// Bot processes Matrix /sync room events for AllowedUser only. Administrative commands stay in Console.
type Bot struct {
	Ask            *Assistant
	Sender         matrix.Sender
	Backend        *clients.Backend
	Metrics        *metrics.Registry
	BotMXID        string
	AllowedUser    string
	ConsoleRoomID  string
	ChangesRoomID  string
	GrafanaBaseURL string
	Timezone       string
	WoLTargets     map[string]config.WoLTarget

	mu         sync.Mutex
	cmdHistory []time.Time
}

// HandleEvent validates sender, room, freshness, and rate limit before dispatching commands.
func (b *Bot) HandleEvent(ctx context.Context, ev matrix.RoomEvent, now time.Time) {
	askRoom := b.Ask != nil && b.Ask.rooms[ev.RoomID]
	if ev.RoomID != b.ConsoleRoomID && !askRoom {
		return
	}
	if ev.Sender == b.BotMXID {
		if askRoom {
			b.Ask.observe(b, ev, now)
		}
		return
	}
	if ev.Sender != b.AllowedUser {
		if b.Metrics != nil {
			b.Metrics.IncUnauthorized()
		}
		return
	}
	if ev.OriginServerTS > 0 && now.UnixMilli()-ev.OriginServerTS > maxCommandAge.Milliseconds() {
		return
	}

	if ev.MsgType != "" && ev.MsgType != "m.text" {
		if !askRoom || ev.EventID == "" || ev.OriginServerTS <= 0 || ev.OriginServerTS > now.Add(time.Minute).UnixMilli() {
			return
		}
		if ev.MsgType == "m.audio" && len(ev.AudioURL) <= 512 && strings.HasPrefix(ev.AudioURL, "mxc://faragao.net/") && b.allowRate(now) {
			b.Ask.submit(b, ev, "voice", ev.AudioURL)
		} else if ev.MsgType == "m.reaction" && strings.HasPrefix(ev.ReplyTo, "$") {
			switch ev.Reaction {
			case "👍", "👎", "🛑", "❌":
				b.Ask.submit(b, ev, "feedback", ev.Reaction)
			}
		}
		return
	}
	line := strings.TrimSpace(ev.Body)
	if askRoom {
		question := line
		if b.BotMXID != "" && strings.HasPrefix(question, b.BotMXID) {
			question = strings.TrimLeft(strings.TrimPrefix(question, b.BotMXID), ":,- ")
		}
		if strings.HasPrefix(question, "> <") {
			_, question, _ = strings.Cut(question, "\n\n")
			question = strings.TrimSpace(question)
		}
		if f := strings.Fields(question); len(f) > 0 {
			cmd := strings.ToLower(f[0])
			kind := ""
			switch cmd {
			case "!packages":
				if ev.RoomID == b.ChangesRoomID {
					kind = "packages"
				}
			case "!ask":
				kind = "ask"
			case "!new":
				kind = "reset"
			case "!remind", "!report", "!cancel", "!remember", "!memory", "!forget":
				kind = cmd[1:]
			case "!watch":
				kind = "watch"
			case "!stop":
				kind = "stop"
			default:
				if !strings.HasPrefix(question, "!") {
					kind = "ask"
				}
			}
			if kind != "" {
				if strings.HasPrefix(cmd, "!") {
					question = strings.TrimSpace(question[len(f[0]):])
				}
				if ev.MsgType == "m.text" && ev.EventID != "" && ev.OriginServerTS > 0 && ev.OriginServerTS <= now.Add(time.Minute).UnixMilli() && len(question) <= 1500 && b.allowRate(now) {
					if kind == "ask" && b.dispatchFigure(ev, question) {
						return
					}
					b.Ask.submit(b, ev, kind, question)
				}
				return
			}
		}
	}
	if ev.RoomID != b.ConsoleRoomID {
		return
	}
	// Support optional client auto-complete mention prefix before command.
	if b.BotMXID != "" {
		if strings.HasPrefix(line, b.BotMXID) {
			line = strings.TrimSpace(strings.TrimPrefix(line, b.BotMXID))
			line = strings.TrimLeft(line, ":,- ")
		}
	}
	if !strings.HasPrefix(line, "!") {
		return
	}

	fields := strings.Fields(line)
	if len(fields) == 0 {
		return
	}
	cmd := strings.ToLower(fields[0])
	args := fields[1:]

	if !b.allowRate(now) {
		b.reply(ctx, "Rate limit exceeded (max 10 commands/min). Try again shortly.", "<i>Rate limit exceeded (max 10 commands/min). Try again shortly.</i>")
		b.incCmd(cmd, "rate_limited")
		return
	}

	var plain, htmlBody, auditMsg string
	var err error

	switch cmd {
	case "!help":
		plain, htmlBody = b.cmdHelp()
	case "!status":
		plain, htmlBody = briefing.Build(ctx, b.Backend, b.GrafanaBaseURL, b.Timezone)
	case "!alerts":
		plain, htmlBody, err = b.cmdAlerts(ctx)
	case "!check":
		plain, htmlBody, err = b.cmdCheck(ctx, args)
	case "!logs":
		plain, htmlBody, err = b.cmdLogs(ctx, args, now)
	case "!switch":
		plain, htmlBody, err = b.cmdSwitch(ctx)
	case "!storage":
		plain, htmlBody, err = b.cmdStorage(ctx)
	case "!certs":
		plain, htmlBody, err = b.cmdCerts(ctx)
	case "!versions":
		plain, htmlBody, err = b.cmdVersions(ctx)
	case "!silence":
		plain, htmlBody, auditMsg, err = b.cmdSilence(ctx, args)
	case "!unsilence":
		plain, htmlBody, auditMsg, err = b.cmdUnsilence(ctx, args)
	case "!maint":
		plain, htmlBody, auditMsg, err = b.cmdMaint(ctx, args)
	case "!wol":
		plain, htmlBody, auditMsg, err = b.cmdWoL(ctx, args)
	default:
		plain = fmt.Sprintf("Unknown command %q. Run !help for supported commands.", cmd)
		htmlBody = fmt.Sprintf("Unknown command <code>%s</code>. Run <code>!help</code> for supported commands.", html.EscapeString(cmd))
		b.incCmd(cmd, "unknown")
		b.reply(ctx, plain, htmlBody)
		return
	}

	if err != nil {
		b.incCmd(cmd, "error")
		b.reply(ctx, "Error: "+err.Error(), fmt.Sprintf(`<b><font color="#d9534f">Error:</font></b> <code>%s</code>`, html.EscapeString(err.Error())))
		return
	}
	b.incCmd(cmd, "ok")
	b.reply(ctx, plain, htmlBody)
	if auditMsg != "" {
		b.auditChange(ctx, auditMsg)
	}
}

func (b *Bot) allowRate(now time.Time) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	cutoff := now.Add(-rateWindow)
	kept := b.cmdHistory[:0]
	for _, t := range b.cmdHistory {
		if t.After(cutoff) {
			kept = append(kept, t)
		}
	}
	b.cmdHistory = kept
	if len(b.cmdHistory) >= rateLimitMax {
		return false
	}
	b.cmdHistory = append(b.cmdHistory, now)
	return true
}

func (b *Bot) reply(ctx context.Context, plain, htmlBody string) {
	if _, err := b.Sender.SendMessage(ctx, b.ConsoleRoomID, "m.notice", plain, htmlBody, ""); err == nil {
		if b.Metrics != nil {
			b.Metrics.IncMessageSent("console")
		}
	}
}

func (b *Bot) auditChange(ctx context.Context, msg string) {
	if b.ChangesRoomID == "" {
		return
	}
	h := fmt.Sprintf("<strong>[ChatOps Audit]</strong> %s (by <code>%s</code>)",
		html.EscapeString(msg), html.EscapeString(b.AllowedUser))
	p := fmt.Sprintf("[ChatOps Audit] %s (by %s)", msg, b.AllowedUser)
	if _, err := b.Sender.SendMessage(ctx, b.ChangesRoomID, "m.notice", p, h, ""); err == nil {
		if b.Metrics != nil {
			b.Metrics.IncMessageSent("changes")
		}
	}
}

func (b *Bot) incCmd(cmd, res string) {
	if b.Metrics != nil {
		b.Metrics.IncCommand(cmd, res)
	}
}

func (b *Bot) cmdHelp() (string, string) {
	plain := strings.TrimSpace(`Network commands

Read-only (Phase B):
  !help
  !status
  !alerts
  !check [all|tls|dns|obs|loki|fleet|cloudflare|immich]
  !logs <device|all> [filter] [window<=24h]
  !switch
  !storage
  !certs
  !versions

Bounded audited writes (Phase C):
  !silence <alertname|regex> <duration<=24h> [reason]
  !unsilence <silence-id>
  !maint <duration<=8h|off> [reason]
  !wol workstation

Out of scope (SSH + ./bin/netctl only): OPNsense, tamatoa switch, NixOS switches, SOPS secrets.`)

	if b.Ask != nil {
		plain += "\n\nAsk naturally in any Ops room. Say “Search the web for …” for public sources. Use !new for a fresh conversation, !watch 1h <question> to monitor, !remind 10m <message> or !report 1h <question> to schedule, !stop to end a schedule, !cancel to stop research, or !packages for a change report."
	}
	h := `<strong>Network commands</strong><br/>` +
		`<pre><code>` + html.EscapeString(plain) + `</code></pre>`
	return plain, h
}

func (b *Bot) cmdAlerts(ctx context.Context) (string, string, error) {
	alerts, aErr := b.Backend.ActiveAlerts(ctx)
	silences, sErr := b.Backend.ActiveSilences(ctx)
	nw, nwErr := b.Backend.GetNetwatchStatus(ctx)

	var p []string
	var h strings.Builder
	h.WriteString("<strong>Active Alerts &amp; Findings</strong><br/>")

	if aErr != nil {
		p = append(p, "Alertmanager: ERROR "+aErr.Error())
		fmt.Fprintf(&h, "<p><b>Alertmanager:</b> error: <code>%s</code></p>", html.EscapeString(aErr.Error()))
	} else {
		p = append(p, fmt.Sprintf("Alertmanager firing (%d):", len(alerts)))
		fmt.Fprintf(&h, "<b>Alertmanager firing (%d):</b>", len(alerts))
		if len(alerts) == 0 {
			p = append(p, "  (none)")
			h.WriteString(" none<br/>")
		} else {
			h.WriteString("<ul>")
			for _, a := range alerts {
				dev := a.Labels["device"]
				if dev == "" {
					dev = a.Labels["exported_device"]
				}
				if dev == "" {
					dev = "fleet"
				}
				line := fmt.Sprintf("[%s] %s (%s) — %s",
					strings.ToUpper(a.Labels["severity"]), a.Labels["alertname"], dev, a.Annotations["summary"])
				p = append(p, "  • "+line)
				fmt.Fprintf(&h, "<li>%s</li>", html.EscapeString(line))
			}
			h.WriteString("</ul>")
		}
	}

	if sErr == nil {
		p = append(p, fmt.Sprintf("Active silences (%d):", len(silences)))
		fmt.Fprintf(&h, "<b>Active silences (%d):</b>", len(silences))
		if len(silences) == 0 {
			p = append(p, "  (none)")
			h.WriteString(" none<br/>")
		} else {
			h.WriteString("<ul>")
			for _, s := range silences {
				var ms []string
				for _, m := range s.Matchers {
					op := "="
					if m.IsRegex {
						op = "=~"
					}
					ms = append(ms, m.Name+op+m.Value)
				}
				until := cards.Timestamp(s.EndsAt, cards.Location(b.Timezone))
				line := fmt.Sprintf("id=%s (%s) until %s — %s",
					s.ID, strings.Join(ms, ","), until, s.Comment)
				p = append(p, "  • "+line)
				fmt.Fprintf(&h, "<li><code>%s</code> %s until %s (%s)</li>",
					html.EscapeString(s.ID), html.EscapeString(strings.Join(ms, ",")),
					html.EscapeString(until), html.EscapeString(s.Comment))
			}
			h.WriteString("</ul>")
		}
	}

	if nwErr != nil {
		p = append(p, "netwatch (tala): ERROR "+nwErr.Error())
		fmt.Fprintf(&h, "<p><b>netwatch (tala):</b> error: <code>%s</code></p>", html.EscapeString(nwErr.Error()))
	} else {
		maint := "off"
		if nw.MaintenanceActive {
			maint = "ACTIVE until " + cards.LocalTimes(nw.MaintenanceUntil, cards.Location(b.Timezone))
		}
		p = append(p, fmt.Sprintf("netwatch (tala): %d open finding(s) · maintenance=%s", nw.OpenCount, maint))
		fmt.Fprintf(&h, "<b>netwatch (tala):</b> %d open finding(s) · maint=<code>%s</code>", nw.OpenCount, html.EscapeString(maint))
		if len(nw.OpenFindings) > 0 {
			h.WriteString("<ul>")
			for _, f := range nw.OpenFindings {
				line := fmt.Sprintf("[%s] %s (%s) — %s", strings.ToUpper(f.Severity), f.Title, f.Device, f.ID)
				p = append(p, "  • "+line)
				fmt.Fprintf(&h, "<li>%s</li>", html.EscapeString(line))
			}
			h.WriteString("</ul>")
		}
	}
	return strings.Join(p, "\n"), h.String(), nil
}

func (b *Bot) cmdCheck(ctx context.Context, args []string) (string, string, error) {
	subset := "all"
	if len(args) > 0 {
		subset = args[0]
	}
	results, err := RunChecks(ctx, subset, b.Backend)
	if err != nil {
		return "", "", err
	}
	pass, fail := 0, 0
	var lines []string
	for _, r := range results {
		tag := "PASS"
		if !r.OK {
			tag = "FAIL"
			fail++
		} else {
			pass++
		}
		lines = append(lines, fmt.Sprintf("[%s] %-10s %-26s %s", tag, r.Category, r.Name, r.Detail))
	}
	header := fmt.Sprintf("!check %s: %d passed, %d failed", subset, pass, fail)
	plain := header + "\n" + strings.Join(lines, "\n")
	color := "#198754"
	if fail > 0 {
		color = "#d9534f"
	}
	h := fmt.Sprintf(`<strong><font color="%s">%s</font></strong><pre><code>%s</code></pre>`,
		color, html.EscapeString(header), html.EscapeString(strings.Join(lines, "\n")))
	return plain, h, nil
}

func (b *Bot) cmdLogs(ctx context.Context, args []string, now time.Time) (string, string, error) {
	if len(args) < 1 {
		return "", "", fmt.Errorf("usage: !logs <device|all> [filter] [window<=24h]")
	}
	dev := strings.ToLower(strings.TrimSpace(args[0]))
	if !allowedLogDev[dev] {
		return "", "", fmt.Errorf("unknown device %q (want chief-tui-opn|chief-tui|tamatoa|teka|ruckus-basement|ruckus-secondfloor|maui|tala|all)", dev)
	}

	window := 15 * time.Minute
	rem := args[1:]
	if len(rem) > 0 {
		if d, err := time.ParseDuration(rem[len(rem)-1]); err == nil {
			if d <= 0 || d > maxLogWindow {
				return "", "", fmt.Errorf("log window must be >0 and <=24h (got %s)", rem[len(rem)-1])
			}
			window = d
			rem = rem[:len(rem)-1]
		}
	}
	filter := strings.TrimSpace(strings.Join(rem, " "))

	sel := fmt.Sprintf(`{device=%q}`, dev)
	if dev == "all" {
		sel = `{device=~".+"}`
	}
	logql := sel
	if filter != "" {
		safePat := "(?i)" + regexp.QuoteMeta(filter)
		safePat = strings.ReplaceAll(safePat, `\`, `\\`)
		safePat = strings.ReplaceAll(safePat, `"`, `\"`)
		logql = fmt.Sprintf(`%s |~ "%s"`, sel, safePat)
	}

	endNS := now.UTC().UnixNano()
	startNS := now.UTC().Add(-window).UnixNano()
	entries, err := b.Backend.QueryLokiRange(ctx, logql, startNS, endNS, maxLogLines, "backward")
	if err != nil {
		return "", "", err
	}

	loc := cards.Location(b.Timezone)

	var lines []string
	// Display chronological order (oldest -> newest among matched top 25).
	for i := len(entries) - 1; i >= 0; i-- {
		e := entries[i]
		d := e.Stream["device"]
		svc := e.Stream["service"]
		if svc == "" {
			svc = "-"
		}
		txt := strings.TrimSpace(e.Line)
		if len(txt) > 180 {
			txt = txt[:177] + "..."
		}
		lines = append(lines, fmt.Sprintf("%s [%s/%s] %s", e.Timestamp.In(loc).Format("15:04:05 MST"), d, svc, txt))
	}

	header := fmt.Sprintf("Loki logs device=%s window=%s (%d line(s))", dev, window, len(lines))
	if filter != "" {
		header += fmt.Sprintf(" filter=%q", filter)
	}
	dashURL := fmt.Sprintf("%s/d/faragao-logs-explorer?var-device=%s", strings.TrimRight(b.GrafanaBaseURL, "/"), dev)
	if len(lines) == 0 {
		plain := header + "\n(no matching lines)\nExplorer: " + dashURL
		h := fmt.Sprintf(`<b>%s</b><br/><i>(no matching lines)</i><br/><a href="%s">07 · Logs Explorer</a>`,
			html.EscapeString(header), html.EscapeString(dashURL))
		return plain, h, nil
	}
	body := strings.Join(lines, "\n")
	plain := header + "\n" + body + "\nExplorer: " + dashURL
	h := fmt.Sprintf(`<b>%s</b><pre><code>%s</code></pre><a href="%s">07 · Logs Explorer</a>`,
		html.EscapeString(header), html.EscapeString(body), html.EscapeString(dashURL))
	return plain, h, nil
}

func (b *Bot) cmdSwitch(ctx context.Context) (string, string, error) {
	opSamples, err := b.Backend.QueryProm(ctx, `ifOperStatus{device="tamatoa",ifAlias!=""}`)
	if err != nil {
		return "", "", err
	}
	spdSamples, _ := b.Backend.QueryProm(ctx, `ifHighSpeed{device="tamatoa",ifAlias!=""}`)
	rxSamples, _ := b.Backend.QueryProm(ctx, `rate(ifHCInOctets{device="tamatoa",ifAlias!=""}[5m]) * 8 / 1e6`)
	txSamples, _ := b.Backend.QueryProm(ctx, `rate(ifHCOutOctets{device="tamatoa",ifAlias!=""}[5m]) * 8 / 1e6`)
	errSamples, _ := b.Backend.QueryProm(ctx, `rate(ifInErrors{device="tamatoa",ifAlias!=""}[5m]) + rate(ifOutErrors{device="tamatoa",ifAlias!=""}[5m])`)

	type portRow struct {
		descr string
		alias string
		up    bool
		speed float64
		rx    float64
		tx    float64
		errs  float64
	}
	byPort := make(map[string]*portRow)
	ensure := func(m map[string]string) *portRow {
		d := m["ifDescr"]
		if d == "" {
			d = m["ifIndex"]
		}
		r, ok := byPort[d]
		if !ok {
			r = &portRow{descr: d, alias: m["ifAlias"]}
			byPort[d] = r
		}
		return r
	}
	for _, s := range opSamples {
		r := ensure(s.Metric)
		r.up = s.Value == 1
	}
	for _, s := range spdSamples {
		ensure(s.Metric).speed = s.Value
	}
	for _, s := range rxSamples {
		ensure(s.Metric).rx = s.Value
	}
	for _, s := range txSamples {
		ensure(s.Metric).tx = s.Value
	}
	for _, s := range errSamples {
		ensure(s.Metric).errs = s.Value
	}

	keys := make([]string, 0, len(byPort))
	for k := range byPort {
		keys = append(keys, k)
	}
	sort.Strings(keys)

	var lines []string
	for _, k := range keys {
		r := byPort[k]
		st := "DOWN"
		if r.up {
			st = "UP  "
		}
		lines = append(lines, fmt.Sprintf("%-22s %-24s %s %5.0fM  RX:%6.2fM TX:%6.2fM err:%.2f/s",
			r.descr, r.alias, st, r.speed, r.rx, r.tx, r.errs))
	}
	dashURL := strings.TrimRight(b.GrafanaBaseURL, "/") + "/d/faragao-network-switch"
	header := fmt.Sprintf("tamatoa Labeled Ports (%d)", len(lines))
	body := strings.Join(lines, "\n")
	plain := header + "\n" + body + "\nDashboard: " + dashURL
	h := fmt.Sprintf(`<b>%s</b><pre><code>%s</code></pre><a href="%s">02 · Network, WAN &amp; Switch</a>`,
		html.EscapeString(header), html.EscapeString(body), html.EscapeString(dashURL))
	return plain, h, nil
}

func (b *Bot) cmdStorage(ctx context.Context) (string, string, error) {
	var lines []string

	if avail, ok1, err := b.Backend.ScalarValue(ctx, `node_filesystem_avail_bytes{device="maui",mountpoint="/data"}`); err == nil && ok1 {
		size, ok2, _ := b.Backend.ScalarValue(ctx, `node_filesystem_size_bytes{device="maui",mountpoint="/data"}`)
		bErr, _, _ := b.Backend.ScalarValue(ctx, `(sum(btrfs_device_errors_total{mount="/data"}) or vector(0)) + (sum(btrfs_device_missing{mount="/data"}) or vector(0))`)
		if ok2 && size > 0 {
			lines = append(lines, fmt.Sprintf("maui  /data (btrfs):  %6.1f%% free (%s avail / %s) · dev/missing err=%.0f",
				100*(avail/size), formatBytes(avail), formatBytes(size), bErr))
		}
	}
	if avail, ok1, err := b.Backend.ScalarValue(ctx, `node_filesystem_avail_bytes{device="tala",mountpoint="/"}`); err == nil && ok1 {
		size, ok2, _ := b.Backend.ScalarValue(ctx, `node_filesystem_size_bytes{device="tala",mountpoint="/"}`)
		if ok2 && size > 0 {
			lines = append(lines, fmt.Sprintf("tala  /     (ext4):   %6.1f%% free (%s avail / %s)",
				100*(avail/size), formatBytes(avail), formatBytes(size)))
		}
	}
	if freeS, err := b.Backend.QueryProm(ctx, `synoRaidFreeSizeBytes{device="teka"}`); err == nil && len(freeS) > 0 {
		totS, _ := b.Backend.QueryProm(ctx, `synoRaidTotalSizeBytes{device="teka"}`)
		statS, _ := b.Backend.QueryProm(ctx, `synoRaidStatus{device="teka"}`)
		for i, s := range freeS {
			tot := 0.0
			if i < len(totS) {
				tot = totS[i].Value
			}
			st := 0.0
			if i < len(statS) {
				st = statS[i].Value
			}
			pct := 0.0
			if tot > 0 {
				pct = 100 * (s.Value / tot)
			}
			lines = append(lines, fmt.Sprintf("teka  %-14s: %6.1f%% free (%s avail / %s) · raidStatus=%.0f (1=Normal)",
				s.Metric["raidName"], pct, formatBytes(s.Value), formatBytes(tot), st))
		}
	}

	// SMART sensors across maui + tala
	smartOK, _ := b.Backend.QueryProm(ctx, `smart_device_healthy`)
	smartTemp, _ := b.Backend.QueryProm(ctx, `smart_device_temperature_celsius`)
	smartWear, _ := b.Backend.QueryProm(ctx, `smart_device_percentage_used`)
	tempMap := make(map[string]float64)
	for _, s := range smartTemp {
		tempMap[s.Metric["device"]+":"+s.Metric["exported_device"]] = s.Value
	}
	wearMap := make(map[string]float64)
	for _, s := range smartWear {
		wearMap[s.Metric["device"]+":"+s.Metric["exported_device"]] = s.Value
	}
	sort.Slice(smartOK, func(i, j int) bool {
		return smartOK[i].Metric["device"]+smartOK[i].Metric["exported_device"] < smartOK[j].Metric["device"]+smartOK[j].Metric["exported_device"]
	})
	for _, s := range smartOK {
		k := s.Metric["device"] + ":" + s.Metric["exported_device"]
		pass := "PASS"
		if s.Value != 1 {
			pass = "FAIL"
		}
		extra := fmt.Sprintf("%s · SMART=%s", s.Metric["model"], pass)
		if t, ok := tempMap[k]; ok {
			extra += fmt.Sprintf(" · %.0f°C", t)
		}
		if w, ok := wearMap[k]; ok {
			extra += fmt.Sprintf(" · wear=%.0f%%", w)
		}
		lines = append(lines, fmt.Sprintf("disk  %-14s: %s", k, extra))
	}

	// teka Synology drive temperatures
	if tekaDisks, err := b.Backend.QueryProm(ctx, `synoDiskTemperature{device="teka"}`); err == nil {
		sort.Slice(tekaDisks, func(i, j int) bool { return tekaDisks[i].Metric["diskID"] < tekaDisks[j].Metric["diskID"] })
		for _, d := range tekaDisks {
			lines = append(lines, fmt.Sprintf("nas   teka:%-9s: %.0f°C (%s)",
				d.Metric["diskID"], d.Value, d.Metric["diskModel"]))
		}
	}

	dashURL := strings.TrimRight(b.GrafanaBaseURL, "/") + "/d/faragao-storage"
	header := "Storage, Btrfs, SMART & Synology NAS"
	body := strings.Join(lines, "\n")
	if body == "" {
		body = "(no storage telemetry available)"
	}
	plain := header + "\n" + body + "\nDashboard: " + dashURL
	h := fmt.Sprintf(`<b>%s</b><pre><code>%s</code></pre><a href="%s">04 · Storage, Btrfs &amp; Synology NAS</a>`,
		html.EscapeString(header), html.EscapeString(body), html.EscapeString(dashURL))
	return plain, h, nil
}

func (b *Bot) cmdCerts(ctx context.Context) (string, string, error) {
	type certRow struct {
		name string
		days float64
	}
	var rows []certRow
	if s1, err := b.Backend.QueryProm(ctx, `(probe_ssl_earliest_cert_expiry - time()) / 86400`); err == nil {
		for _, s := range s1 {
			name := s.Metric["instance"]
			if name == "" {
				name = s.Metric["virtual_host"]
			}
			rows = append(rows, certRow{name: name, days: s.Value})
		}
	}
	if s2, err := b.Backend.QueryProm(ctx, `(acme_cert_not_after_seconds - time()) / 86400`); err == nil {
		for _, s := range s2 {
			name := s.Metric["domain"]
			if name == "" {
				name = s.Metric["cert"]
			}
			rows = append(rows, certRow{name: "acme:" + name, days: s.Value})
		}
	}
	if s3, err := b.Backend.QueryProm(ctx, `((external_probe_cert_expiry_seconds > 0) - time()) / 86400`); err == nil {
		for _, s := range s3 {
			rows = append(rows, certRow{name: "edge:" + s.Metric["host"], days: s.Value})
		}
	}
	if v, ok, err := b.Backend.ScalarValue(ctx, `(netwatch_opnsense_webgui_cert_expiry_seconds - time()) / 86400`); err == nil && ok {
		rows = append(rows, certRow{name: "chief-tui-opn WebGUI", days: v})
	}
	sort.Slice(rows, func(i, j int) bool { return rows[i].days < rows[j].days })

	var lines []string
	for _, r := range rows {
		tag := "OK  "
		if r.days < 14 {
			tag = "CRIT"
		} else if r.days < 30 {
			tag = "WARN"
		}
		lines = append(lines, fmt.Sprintf("[%s] %-28s %6.1f days", tag, r.name, r.days))
	}
	dashURL := strings.TrimRight(b.GrafanaBaseURL, "/") + "/d/faragao-dns-web-tls"
	header := fmt.Sprintf("TLS Certificates (%d)", len(lines))
	body := strings.Join(lines, "\n")
	plain := header + "\n" + body + "\nDashboard: " + dashURL
	h := fmt.Sprintf(`<b>%s</b><pre><code>%s</code></pre><a href="%s">06 · DNS, Web Services &amp; TLS</a>`,
		html.EscapeString(header), html.EscapeString(body), html.EscapeString(dashURL))
	return plain, h, nil
}

func (b *Bot) cmdVersions(ctx context.Context) (string, string, error) {
	samples, err := b.Backend.QueryProm(ctx, `netwatch_fleet_device_info`)
	if err != nil {
		return "", "", err
	}
	sort.Slice(samples, func(i, j int) bool {
		di := samples[i].Metric["exported_device"]
		if di == "" {
			di = samples[i].Metric["device"]
		}
		dj := samples[j].Metric["exported_device"]
		if dj == "" {
			dj = samples[j].Metric["device"]
		}
		return di < dj
	})

	var lines []string
	for _, s := range samples {
		dev := s.Metric["exported_device"]
		if dev == "" {
			dev = s.Metric["device"]
		}
		lines = append(lines, fmt.Sprintf("%-18s | %-15s | %-28s | %s",
			dev, s.Metric["update_status"], s.Metric["running_version"], s.Metric["update_channel"]))
	}
	dashURL := strings.TrimRight(b.GrafanaBaseURL, "/") + "/d/faragao-security"
	header := fmt.Sprintf("Fleet Firmware & Patch Posture (%d devices)", len(lines))
	body := strings.Join(lines, "\n")
	plain := header + "\n" + body + "\nDashboard: " + dashURL
	h := fmt.Sprintf(`<b>%s</b><pre><code>%s</code></pre><a href="%s">05 · Security, Firewall &amp; Fleet Posture</a>`,
		html.EscapeString(header), html.EscapeString(body), html.EscapeString(dashURL))
	return plain, h, nil
}

func (b *Bot) cmdSilence(ctx context.Context, args []string) (string, string, string, error) {
	if len(args) < 2 {
		return "", "", "", fmt.Errorf("usage: !silence <alertname|regex> <duration<=24h> [reason]")
	}
	pattern := strings.TrimSpace(args[0])
	if pattern == "" || len(pattern) > 128 {
		return "", "", "", fmt.Errorf("invalid alertname pattern length")
	}
	if _, err := regexp.Compile(pattern); err != nil {
		return "", "", "", fmt.Errorf("invalid alertname regex: %w", err)
	}
	dur, err := time.ParseDuration(args[1])
	if err != nil || dur <= 0 || dur > maxSilenceDuration {
		return "", "", "", fmt.Errorf("silence duration must be >0 and <=24h (got %q)", args[1])
	}
	reason := strings.TrimSpace(strings.Join(args[2:], " "))
	if reason == "" {
		reason = "Silenced via Matrix ChatOps"
	}

	isRegex := strings.ContainsAny(pattern, `.*+?[](){}|^$\`)
	id, endsAt, err := b.Backend.CreateSilence(ctx, []clients.SilenceMatcher{{
		Name:    "alertname",
		Value:   pattern,
		IsRegex: isRegex,
		IsEqual: true,
	}}, dur, b.AllowedUser, reason)
	if err != nil {
		return "", "", "", err
	}

	untilStr := cards.Timestamp(endsAt, cards.Location(b.Timezone))
	plain := fmt.Sprintf("Created Alertmanager silence id=%s for alertname=%q (%s, until %s)\nReason: %s\nLift early: !unsilence %s",
		id, pattern, dur, untilStr, reason, id)
	h := fmt.Sprintf(`<b>Silence created</b>: <code>id=%s</code> for <code>alertname=%s</code> (%s, until <code>%s</code>)<br/>Reason: %s<br/>Lift early: <code>!unsilence %s</code>`,
		html.EscapeString(id), html.EscapeString(pattern), html.EscapeString(dur.String()),
		html.EscapeString(untilStr), html.EscapeString(reason), html.EscapeString(id))
	audit := fmt.Sprintf("!silence %s (%s, id=%s): %s", pattern, dur, id, reason)
	return plain, h, audit, nil
}

func (b *Bot) cmdUnsilence(ctx context.Context, args []string) (string, string, string, error) {
	if len(args) != 1 {
		return "", "", "", fmt.Errorf("usage: !unsilence <silence-id>")
	}
	id := strings.TrimSpace(args[0])
	if !silenceIDRe.MatchString(id) {
		return "", "", "", fmt.Errorf("invalid silence id %q", id)
	}
	if err := b.Backend.DeleteSilence(ctx, id); err != nil {
		return "", "", "", err
	}
	plain := fmt.Sprintf("Expired Alertmanager silence id=%s", id)
	h := fmt.Sprintf(`<b>Silence expired</b>: <code>id=%s</code>`, html.EscapeString(id))
	audit := fmt.Sprintf("!unsilence id=%s", id)
	return plain, h, audit, nil
}

func (b *Bot) cmdMaint(ctx context.Context, args []string) (string, string, string, error) {
	if len(args) < 1 {
		return "", "", "", fmt.Errorf("usage: !maint <duration<=8h|off> [reason]")
	}
	durArg := strings.ToLower(strings.TrimSpace(args[0]))
	reason := strings.TrimSpace(strings.Join(args[1:], " "))

	minutes := 0
	if durArg != "off" && durArg != "clear" && durArg != "0" {
		d, err := time.ParseDuration(durArg)
		if err != nil {
			if n, nErr := strconv.Atoi(durArg); nErr == nil && n > 0 {
				d = time.Duration(n) * time.Minute
			} else {
				return "", "", "", fmt.Errorf("invalid duration %q (use e.g. 1h, 30m, or off)", args[0])
			}
		}
		if d <= 0 || d > maxMaintDuration {
			return "", "", "", fmt.Errorf("maintenance duration must be >0 and <=8h (got %s)", args[0])
		}
		minutes = int(math.Ceil(d.Minutes()))
		if minutes > 480 {
			minutes = 480
		}
		if reason == "" {
			reason = "Matrix ChatOps planned maintenance"
		}
	}

	resp, err := b.Backend.SetNetwatchMaintenance(ctx, minutes, reason)
	if err != nil {
		return "", "", "", err
	}

	if !resp.MaintenanceActive {
		plain := "Cleared netwatch maintenance suppression window on tala."
		h := "<b>Cleared</b> <code>tala</code> netwatch maintenance suppression window."
		return plain, h, "!maint off", nil
	}
	resp.MaintenanceUntil = cards.LocalTimes(resp.MaintenanceUntil, cards.Location(b.Timezone))
	plain := fmt.Sprintf("Enabled netwatch maintenance window on tala for %d minutes (until %s)\nNote: %s",
		minutes, resp.MaintenanceUntil, resp.Note)
	h := fmt.Sprintf(`<b>Maintenance ACTIVE</b> on <code>tala</code> netwatch for %dm (until <code>%s</code>)<br/>Note: %s`,
		minutes, html.EscapeString(resp.MaintenanceUntil), html.EscapeString(resp.Note))
	audit := fmt.Sprintf("!maint %dm until %s (%s)", minutes, resp.MaintenanceUntil, resp.Note)
	return plain, h, audit, nil
}

func (b *Bot) cmdWoL(ctx context.Context, args []string) (string, string, string, error) {
	if len(args) != 1 {
		return "", "", "", fmt.Errorf("usage: !wol workstation")
	}
	name := strings.ToLower(strings.TrimSpace(args[0]))
	target, ok := b.WoLTargets[name]
	if !ok {
		return "", "", "", fmt.Errorf("target %q is not allowlisted for Wake-on-LAN (allowed: workstation)", name)
	}
	dests, err := SendWoL(target)
	if err != nil {
		return "", "", "", fmt.Errorf("send WoL %s: %w", name, err)
	}
	plain := fmt.Sprintf("Sent Wake-on-LAN magic packet for %s (MAC %s -> %s).\nNote: %s",
		target.Name, target.MAC, strings.Join(dests, ", "), target.Note)
	h := fmt.Sprintf(`<b>WoL sent</b> for <code>%s</code> (MAC <code>%s</code> &rarr; <code>%s</code>)<br/><i>Note: %s</i>`,
		html.EscapeString(target.Name), html.EscapeString(target.MAC),
		html.EscapeString(strings.Join(dests, ", ")), html.EscapeString(target.Note))
	audit := fmt.Sprintf("!wol %s (%s -> %s)", target.Name, target.MAC, strings.Join(dests, ","))
	return plain, h, audit, nil
}

func formatBytes(b float64) string {
	const (
		kib = 1024.0
		mib = kib * 1024.0
		gib = mib * 1024.0
		tib = gib * 1024.0
	)
	switch {
	case b >= tib:
		return fmt.Sprintf("%.2f TiB", b/tib)
	case b >= gib:
		return fmt.Sprintf("%.1f GiB", b/gib)
	case b >= mib:
		return fmt.Sprintf("%.1f MiB", b/mib)
	default:
		return fmt.Sprintf("%.0f B", b)
	}
}

package main

import (
	"context"
	"fmt"
	"net"
	"time"

	"faragao.net/matrix-ops/internal/briefing"
	"faragao.net/matrix-ops/internal/cards"
	"faragao.net/matrix-ops/internal/clients"
	"faragao.net/matrix-ops/internal/config"
	"faragao.net/matrix-ops/internal/matrix"
	"faragao.net/matrix-ops/internal/upgrade"
	"faragao.net/matrix-ops/internal/visual"
)

// Each preview uses live data, a fixed room and a stable transaction ID.
// The prefix prevents previews from triggering automated notice enrichment.
func preview(args []string) (string, error) {
	if len(args) != 2 || args[1] != "--send" {
		return "", fmt.Errorf("usage: matrix-ops preview {alerts|briefings|changes|console} --send")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 40*time.Second)
	defer cancel()
	cfg, err := config.Load()
	if err != nil {
		return "", err
	}
	mx := matrix.NewClient(cfg.HomeserverURL, cfg.BotToken)
	be := clients.NewBackend(cfg.PrometheusURL, cfg.AlertmanagerURL, cfg.LokiURL, cfg.LokiQueryToken, cfg.NetwatchURL, cfg.NetwatchFleetToken)
	txn := "presentation-preview-v1-" + args[0]
	var room, plain, rich string
	const label = "[PREVIEW] "
	switch args[0] {
	case "console":
		f := visual.Topology(visual.ReadProbes(ctx, be), time.Now())
		m, err := mx.UploadFigure(ctx, f)
		if err != nil {
			return "", err
		}
		return mx.SendFigure(ctx, cfg.ConsoleRoomID, "", "", txn, label, f, m)
	case "briefings":
		room = cfg.BriefingsRoomID
		res := briefing.BuildDetailed(ctx, be, cfg.GrafanaBaseURL, cfg.Timezone)
		plain, rich, err = mx.AttachTraffic(ctx, be, res.Plain, res.HTML)
		if err != nil {
			return "", err
		}
	case "changes":
		room = cfg.ChangesRoomID
		bot, err := mx.WhoAmI(ctx)
		if err != nil {
			return "", err
		}
		report, err := mx.UpgradeReport(ctx, room, bot, "", "maui")
		if err != nil {
			return "", err
		}
		if report == nil {
			return "", fmt.Errorf("no maui upgrade report found")
		}
		title := "maui · Historical report from " + report.Timestamp.Local().Format("Jan 2 15:04 MST")
		summary := upgrade.Summary(report.Diff)
		if conn, err := net.DialTimeout("unix", "/run/matrix-agent/agent.sock", time.Second); err == nil {
			conn.Close()
			summary += "\nCurrent status · The Matrix assistant is accepting connections on maui."
		}
		plain = title + "\n" + summary
		rich = cards.Upgrade(title, summary, report.Diff)
	case "alerts":
		room = cfg.AlertsRoomID
		alerts, err := be.ActiveAlerts(ctx)
		if err != nil {
			return "", err
		}
		nw, err := be.GetNetwatchStatus(ctx)
		if err != nil {
			return "", err
		}
		title := "🔔 Alert snapshot · " + time.Now().Format("Jan 2 15:04 MST")
		plain = fmt.Sprintf("%s\n%d firing alerts · %d open Netwatch findings", title, len(alerts), nw.OpenCount)
		rich = "<strong>" + title + "</strong>" + cards.Table(
			cards.Row{Name: "Alertmanager", Value: fmt.Sprintf("%d firing", len(alerts)), State: cards.Check(len(alerts) == 0)},
			cards.Row{Name: "Netwatch", Value: fmt.Sprintf("%d open findings", nw.OpenCount), State: cards.Check(nw.OpenCount == 0)})
	default:
		return "", fmt.Errorf("invalid preview room")
	}
	return mx.SendTransaction(ctx, room, "m.notice", label+plain, "<strong>"+label+"</strong>"+rich, "", txn)
}

// Package briefing queries Prometheus, Alertmanager, and netwatch to build
// a scannable morning fleet health scorecard for #ops-briefings and !status.
package briefing

import (
	"context"
	"fmt"
	"html"
	"math"
	"strings"
	"time"

	"faragao.net/matrix-ops/internal/clients"
)

// Build queries live monitoring backends and returns both plain-text and HTML Matrix bodies.
func Build(ctx context.Context, be *clients.Backend, grafanaBaseURL, tzName string) (plain string, htmlBody string) {
	loc := time.UTC
	if l, err := time.LoadLocation(tzName); err == nil {
		loc = l
	}
	now := time.Now().In(loc)

	// 1. Infrastructure reachability (maui + 7 blackbox_icmp hosts = 8 total)
	infraStr := "n/a"
	infraOK := true
	icmpSamples, icmpErr := be.QueryProm(ctx, `probe_success{job="blackbox_icmp"}`)
	mauiVal, mauiFound, mauiErr := be.ScalarValue(ctx, `up{job="node",device="maui"}`)
	if icmpErr == nil && mauiErr == nil {
		total := len(icmpSamples)
		up := 0
		var down []string
		for _, s := range icmpSamples {
			if s.Value == 1 {
				up++
			} else if d := s.Metric["device"]; d != "" {
				down = append(down, d)
			}
		}
		if mauiFound {
			total++
			if mauiVal == 1 {
				up++
			} else {
				down = append(down, "maui")
			}
		}
		if len(down) == 0 {
			infraStr = fmt.Sprintf("%d/%d UP", up, total)
		} else {
			infraOK = false
			infraStr = fmt.Sprintf("%d/%d UP (DOWN: %s)", up, total, strings.Join(down, ", "))
		}
	}

	// 2. Prometheus targets
	targetsStr := "n/a"
	tUp, okUp, e1 := be.ScalarValue(ctx, `sum(up == 1)`)
	tAll, okAll, e2 := be.ScalarValue(ctx, `count(up)`)
	if e1 == nil && e2 == nil && okUp && okAll {
		targetsStr = fmt.Sprintf("%.0f/%.0f UP", tUp, tAll)
		if tUp < tAll {
			infraOK = false
		}
	}

	// 3. Alerts & silences
	alertsStr := "n/a"
	amAlerts, alertsErr := be.ActiveAlerts(ctx)
	amSilences, silErr := be.ActiveSilences(ctx)
	if alertsErr == nil {
		silCount := 0
		if silErr == nil {
			silCount = len(amSilences)
		}
		alertsStr = fmt.Sprintf("%d firing · %d silenced", len(amAlerts), silCount)
		if len(amAlerts) > 0 {
			infraOK = false
		}
	}

	// 4. Failed systemd units (maui + tala)
	unitsStr := "n/a"
	failedSamples, failErr := be.QueryProm(ctx, `node_systemd_unit_state{state="failed",name!~"fwupd.*|man-db.*"} == 1`)
	if failErr == nil {
		if len(failedSamples) == 0 {
			unitsStr = "0 failed (maui + tala)"
		} else {
			infraOK = false
			names := make([]string, 0, len(failedSamples))
			for _, s := range failedSamples {
				names = append(names, s.Metric["device"]+":"+s.Metric["name"])
			}
			unitsStr = fmt.Sprintf("%d failed (%s)", len(failedSamples), strings.Join(names, ", "))
		}
	}

	// 5. WAN throughput & errors
	wanStr := "n/a"
	wanRX, rxFound, rxErr := be.ScalarValue(ctx, `sum(rate(ifHCInOctets{device="tamatoa",ifAlias="wan-quantum-nid"}[5m]) * 8) / 1e6`)
	wanTX, txFound, txErr := be.ScalarValue(ctx, `sum(rate(ifHCOutOctets{device="tamatoa",ifAlias="wan-quantum-nid"}[5m]) * 8) / 1e6`)
	wanErrRate, _, _ := be.ScalarValue(ctx, `sum(rate(ifInErrors{device="tamatoa",ifAlias="wan-quantum-nid"}[5m]) + rate(ifOutErrors{device="tamatoa",ifAlias="wan-quantum-nid"}[5m]))`)
	if rxErr == nil && txErr == nil && rxFound && txFound {
		wanStr = fmt.Sprintf("RX %.1f Mbps · TX %.1f Mbps · %.2f err/s", wanRX, wanTX, wanErrRate)
	}

	// 6. Storage & Drive Thermals
	mauiFree, mauiFreeOK, _ := be.ScalarValue(ctx, `100 * (node_filesystem_avail_bytes{device="maui",mountpoint="/data"} / node_filesystem_size_bytes{device="maui",mountpoint="/data"})`)
	btrfsErrs, _, _ := be.ScalarValue(ctx, `(sum(btrfs_device_errors_total{mount="/data"}) or vector(0)) + (sum(btrfs_device_missing{mount="/data"}) or vector(0))`)
	talaFree, talaFreeOK, _ := be.ScalarValue(ctx, `100 * (node_filesystem_avail_bytes{device="tala",mountpoint="/"} / node_filesystem_size_bytes{device="tala",mountpoint="/"})`)
	tekaFree, tekaFreeOK, _ := be.ScalarValue(ctx, `min(100 * (synoRaidFreeSizeBytes{device="teka"} / synoRaidTotalSizeBytes{device="teka"}))`)
	maxTemp, tempOK, _ := be.ScalarValue(ctx, `max(smart_device_temperature_celsius)`)
	tekaTemp, tekaTempOK, _ := be.ScalarValue(ctx, `max(synoDiskTemperature{device="teka"})`)

	var storageParts []string
	if mauiFreeOK {
		storageParts = append(storageParts, fmt.Sprintf("maui /data %.1f%% free (btrfs err=%.0f)", mauiFree, btrfsErrs))
		if btrfsErrs > 0 || mauiFree < 15 {
			infraOK = false
		}
	}
	if talaFreeOK {
		storageParts = append(storageParts, fmt.Sprintf("tala / %.1f%% free", talaFree))
		if talaFree < 15 {
			infraOK = false
		}
	}
	if tekaFreeOK {
		storageParts = append(storageParts, fmt.Sprintf("teka pool %.1f%% free", tekaFree))
		if tekaFree < 15 {
			infraOK = false
		}
	}
	if tempOK {
		tMax := maxTemp
		if tekaTempOK && tekaTemp > tMax {
			tMax = tekaTemp
		}
		storageParts = append(storageParts, fmt.Sprintf("max disk %.0f°C", tMax))
	} else if tekaTempOK {
		storageParts = append(storageParts, fmt.Sprintf("teka max disk %.0f°C", tekaTemp))
	}
	storageStr := "n/a"
	if len(storageParts) > 0 {
		storageStr = strings.Join(storageParts, " · ")
	}

	// 7. Minimum TLS Cert Expiry
	tlsStr := "n/a"
	minDays := math.Inf(1)
	for _, q := range []string{
		`min((probe_ssl_earliest_cert_expiry - time()) / 86400)`,
		`min((acme_cert_not_after_seconds - time()) / 86400)`,
		`min(((external_probe_cert_expiry_seconds > 0) - time()) / 86400)`,
		`min(((netwatch_opnsense_webgui_cert_expiry_seconds > 0) - time()) / 86400)`,
	} {
		if v, ok, err := be.ScalarValue(ctx, q); err == nil && ok && v < minDays {
			minDays = v
		}
	}
	if !math.IsInf(minDays, 1) {
		tlsStr = fmt.Sprintf("%.1f days minimum remaining", minDays)
		if minDays < 14 {
			infraOK = false
		}
	}

	// 8. Loki pipeline health
	lokiStr := "n/a"
	lokiDevs, ldOK, _ := be.ScalarValue(ctx, `count(loki_device_logs_24h > 0)`)
	lokiTotal, ltOK, _ := be.ScalarValue(ctx, `count(loki_device_logs_24h)`)
	canaryAge, caOK, _ := be.ScalarValue(ctx, `max(loki_canary_age_seconds)`)
	lokiBytes, lbOK, _ := be.ScalarValue(ctx, `loki_storage_bytes{device="tala"}`)
	drops15m, _, _ := be.ScalarValue(ctx, `sum(increase(loki_write_dropped_entries_total[15m])) or vector(0)`)
	if ldOK && ltOK {
		parts := []string{fmt.Sprintf("%.0f/%.0f devices active 24h", lokiDevs, lokiTotal)}
		if caOK {
			parts = append(parts, fmt.Sprintf("canary %.0fs", canaryAge))
		}
		if lbOK {
			parts = append(parts, fmt.Sprintf("disk %s", humanBytes(lokiBytes)))
		}
		parts = append(parts, fmt.Sprintf("%.0f drops/15m", drops15m))
		lokiStr = strings.Join(parts, " · ")
		if lokiDevs < lokiTotal || (caOK && canaryAge > 900) || drops15m > 0 {
			infraOK = false
		}
	}

	// 9. tala netwatch status
	nwStr := "n/a"
	if nw, err := be.GetNetwatchStatus(ctx); err == nil {
		hb := "ok"
		if nw.LastHeartbeatErr != "" {
			hb = "ERR: " + nw.LastHeartbeatErr
			infraOK = false
		}
		maint := "off"
		if nw.MaintenanceActive {
			maint = "ACTIVE"
			if nw.MaintenanceUntil != "" {
				maint += " until " + nw.MaintenanceUntil
			}
		}
		nwStr = fmt.Sprintf("%d open finding(s) · %d fleet devices · maint=%s · hb=%s",
			nw.OpenCount, nw.FleetDevices, maint, hb)
		if nw.OPNsenseVersion != "" {
			nwStr += " · OPNsense " + nw.OPNsenseVersion
		}
		if nw.OpenCount > 0 {
			for _, f := range nw.OpenFindings {
				if f.Severity == "urgent" {
					infraOK = false
					break
				}
			}
		}
	}

	badge := "HEALTHY"
	if !infraOK {
		badge = "ATTENTION"
	}

	fleetDash := strings.TrimRight(grafanaBaseURL, "/") + "/d/faragao-fleet"
	tsLabel := now.Format("2006-01-02 15:04 MST")

	plainLines := []string{
		fmt.Sprintf("[%s] faragao.net Fleet Scorecard — %s", badge, tsLabel),
		"• Infra:      " + infraStr + " (Prom targets: " + targetsStr + ")",
		"• Alerts:     " + alertsStr + " · Units: " + unitsStr,
		"• WAN Link:   " + wanStr,
		"• Storage:    " + storageStr,
		"• TLS Certs:  " + tlsStr,
		"• Loki Logs:  " + lokiStr,
		"• netwatch:   " + nwStr,
		"• Dashboard:  " + fleetDash,
	}
	plain = strings.Join(plainLines, "\n")

	color := "#198754"
	if !infraOK {
		color = "#d9534f"
	}
	var h strings.Builder
	fmt.Fprintf(&h, `<strong><font color="%s">[%s]</font> faragao.net Fleet Scorecard</strong> — <code>%s</code><br/>`,
		color, html.EscapeString(badge), html.EscapeString(tsLabel))
	h.WriteString("<ul>")
	fmt.Fprintf(&h, "<li><b>Infra:</b> %s (Prom: %s)</li>", html.EscapeString(infraStr), html.EscapeString(targetsStr))
	fmt.Fprintf(&h, "<li><b>Alerts:</b> %s · <b>Units:</b> %s</li>", html.EscapeString(alertsStr), html.EscapeString(unitsStr))
	fmt.Fprintf(&h, "<li><b>WAN Link:</b> %s</li>", html.EscapeString(wanStr))
	fmt.Fprintf(&h, "<li><b>Storage:</b> %s</li>", html.EscapeString(storageStr))
	fmt.Fprintf(&h, "<li><b>TLS Certs:</b> %s</li>", html.EscapeString(tlsStr))
	fmt.Fprintf(&h, "<li><b>Loki Logs:</b> %s</li>", html.EscapeString(lokiStr))
	fmt.Fprintf(&h, "<li><b>netwatch:</b> %s</li>", html.EscapeString(nwStr))
	fmt.Fprintf(&h, `<li><b>Grafana:</b> <a href="%s">01 · Home &amp; Fleet Overview</a></li>`, html.EscapeString(fleetDash))
	h.WriteString("</ul>")
	return plain, h.String()
}

func humanBytes(b float64) string {
	const (
		kib = 1024.0
		mib = kib * 1024.0
		gib = mib * 1024.0
	)
	switch {
	case b >= gib:
		return fmt.Sprintf("%.2f GiB", b/gib)
	case b >= mib:
		return fmt.Sprintf("%.1f MiB", b/mib)
	case b >= kib:
		return fmt.Sprintf("%.1f KiB", b/kib)
	default:
		return fmt.Sprintf("%.0f B", b)
	}
}

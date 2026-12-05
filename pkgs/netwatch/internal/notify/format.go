package notify

import (
	"fmt"
	"sort"
	"strings"
	"time"

	"faragao.net/netwatch/internal/model"
)

// FormatUrgent formats an immediate actionable email for a single urgent finding.
func FormatUrgent(f model.TrackedFinding, now time.Time) (string, string) {
	prefix := "[faragao-netwatch] URGENT"
	if f.Synthetic {
		prefix = "[SYNTHETIC TEST] [faragao-netwatch] URGENT"
	}
	if f.KEV {
		prefix += " [CISA KEV]"
	}
	subject := fmt.Sprintf("%s: %s (%s)", prefix, f.Title, f.Device)

	var b strings.Builder
	if f.Synthetic {
		b.WriteString("*** SYNTHETIC TEST MESSAGE — SAFE TO IGNORE AS PRODUCTION INCIDENT ***\n\n")
	}
	writeFindingDetails(&b, f)
	b.WriteString(fmt.Sprintf("\nAlert generated: %s\n", now.UTC().Format(time.RFC3339)))
	b.WriteString(fmt.Sprintf("Acknowledge reminder without closing:\n  sudo netwatch-ctl ack --id %q --note \"scheduled maintenance\"\n", f.ID))
	b.WriteString("\nClosure happens automatically only after a clean audit recheck confirms the issue is absent.\n")
	return subject, b.String()
}

// FormatDailyAction formats a grouped daily notice for non-urgent applicable security fixes.
func FormatDailyAction(findings []model.TrackedFinding, st model.State, now time.Time) (string, string) {
	subject := fmt.Sprintf("[faragao-netwatch] Daily Security Action (%d actionable)", len(findings))

	var b strings.Builder
	b.WriteString(fmt.Sprintf("Daily Security Action Summary (%s)\n", now.UTC().Format("2006-01-02")))
	b.WriteString(strings.Repeat("=", 44) + "\n\n")
	writeFreshnessHeader(&b, st)
	b.WriteString("\n")
	for i, f := range findings {
		b.WriteString(fmt.Sprintf("--- Item %d of %d ---\n", i+1, len(findings)))
		writeFindingDetails(&b, f)
		b.WriteString("\n")
	}
	hasOPNsense := false
	for _, f := range findings {
		dev := strings.ToLower(f.Device)
		if strings.Contains(dev, "chief-tui-opn") || strings.HasPrefix(f.ID, "firmware:") || strings.HasPrefix(f.ID, "pkgaudit:") {
			hasOPNsense = true
			break
		}
	}
	b.WriteString("Pre-patch procedure:\n")
	b.WriteString("  1. Review release notes & reboot expectation above.\n")
	if hasOPNsense {
		b.WriteString("  2. Export backup: ./bin/netctl backup capture opnsense --pane t2r --label pre-patch\n")
		b.WriteString("  3. Apply update manually in maintenance window; run /usr/local/sbin/opn-audit-export.sh to auto-close.\n")
	} else {
		b.WriteString("  2. Capture/verify a host backup before upgrading.\n")
		b.WriteString("  3. Update the pinned version or package in a maintenance window; netwatch auto-closes on clean recheck.\n")
	}
	return subject, b.String()
}

// FormatWeeklyDigest formats a concise weekly operational digest across the full fleet with freshness,
// version/update posture, open findings, and routine updates.
func FormatWeeklyDigest(st model.State, fleet []model.FleetDevicePosture, digestItems []model.TrackedFinding, synthetic bool, now time.Time) (string, string) {
	subject := fmt.Sprintf("[faragao-netwatch] Weekly Fleet Security, Firmware & Update Digest (%s)", now.UTC().Format("2006-01-02"))
	if synthetic {
		subject = "[SYNTHETIC TEST] " + subject
	}

	var b strings.Builder
	if synthetic {
		b.WriteString("*** SYNTHETIC TEST DIGEST — VERIFYING DELIVERY PIPELINE ***\n\n")
	}
	b.WriteString("faragao.net Weekly Fleet Security, Firmware & Update Digest\n")
	b.WriteString(strings.Repeat("=", 59) + "\n\n")

	if st.LatestSnapshot != nil {
		s := st.LatestSnapshot
		b.WriteString(fmt.Sprintf("OPNsense Detail: %s | %s (%s, series %s)\n", s.Host, s.ProductVersion, s.Edition, s.ProductSeries))
		b.WriteString(fmt.Sprintf("FreeBSD:         kernel %s / userland %s\n", s.FreeBSDKernel, s.FreeBSDUserland))
		b.WriteString(fmt.Sprintf("Packages:        %d installed (%d plugins)\n", s.PackageCount, len(s.Plugins)))
		b.WriteString(fmt.Sprintf("WAN Exposure:    %s (%d pass rules, %d NAT rdr)\n",
			s.Exposure.WANInterface, len(s.Exposure.WANPassRules), len(s.Exposure.WANRDRRules)))
		b.WriteString("\n")
	} else {
		b.WriteString("OPNsense Detail: chief-tui-opn (NO SNAPSHOT RECEIVED YET)\n\n")
	}

	writeFleetDigestSection(&b, fleet)
	writeBackupDigestSection(&b, st, now)
	writeFreshnessHeader(&b, st)

	var openUrgent, openDaily, acked []model.TrackedFinding
	for _, tf := range st.Findings {
		if tf.Synthetic && !synthetic {
			continue
		}
		if tf.Status == model.StatusResolved {
			continue
		}
		if tf.Status == model.StatusAcked {
			acked = append(acked, *tf)
			continue
		}
		switch tf.Severity {
		case model.SeverityUrgent:
			openUrgent = append(openUrgent, *tf)
		case model.SeverityDaily:
			openDaily = append(openDaily, *tf)
		}
	}
	sort.Slice(openUrgent, func(i, j int) bool { return openUrgent[i].ID < openUrgent[j].ID })
	sort.Slice(openDaily, func(i, j int) bool { return openDaily[i].ID < openDaily[j].ID })
	sort.Slice(acked, func(i, j int) bool { return acked[i].ID < acked[j].ID })

	b.WriteString(fmt.Sprintf("\nOutstanding Findings: urgent=%d, daily=%d, acknowledged=%d\n",
		len(openUrgent), len(openDaily), len(acked)))
	for _, tf := range append(openUrgent, append(openDaily, acked...)...) {
		ackTag := ""
		if tf.Status == model.StatusAcked {
			ackTag = fmt.Sprintf(" [ACKED: %s]", tf.AckNote)
		}
		b.WriteString(fmt.Sprintf("  - [%s] %s (%s)%s | running=%s -> fixed=%s\n",
			tf.Severity, tf.Title, tf.ID, ackTag, tf.RunningVersion, tf.FixedVersion))
	}

	b.WriteString(fmt.Sprintf("\nRoutine Releases / Updates (%d):\n", len(digestItems)))
	if len(digestItems) == 0 {
		b.WriteString("  - None pending.\n")
	} else {
		for _, tf := range digestItems {
			b.WriteString(fmt.Sprintf("  - %s | %s -> %s (reboot: %s)\n", tf.Title, tf.RunningVersion, tf.FixedVersion, tf.RebootExpected))
		}
	}

	b.WriteString("\nKnown Monitoring Scope & Visibility Limits (TRK-30 + TRK-31):\n")
	b.WriteString("  - Audit/advisories: OPNsense edition/build/plugins, pkg audit VuXML, CISA KEV, Core/Plugins GHSA, Forum RSS, Healthchecks.io heartbeat.\n")
	b.WriteString("  - Live North-South telemetry (chief-tui-opn): WAN igc1 (post-NAT) & LAN ix0 (pre-NAT) filterlog/admin/config/Suricata IDS leads via private TCP :5514.\n")
	b.WriteString("  - Visibility gap (East-West): inter-VLAN traffic routed/switched locally on Brocade tamatoa (192.168.0.0/16 -> 192.168.100.1) bypasses chief-tui-opn unless it hits WAN/OPNsense or Wave 10 host logging.\n")
	writeSyslogDigestSection(&b, st)
	return subject, b.String()
}

// FormatResolution formats an email confirming one or more previously reported findings resolved on a clean recheck.
func FormatResolution(resolved []model.TrackedFinding, now time.Time) (string, string) {
	synthetic := len(resolved) > 0 && resolved[0].Synthetic
	subject := fmt.Sprintf("[faragao-netwatch] RESOLVED (%d finding(s))", len(resolved))
	if synthetic {
		subject = "[SYNTHETIC TEST] " + subject
	}
	var b strings.Builder
	if synthetic {
		b.WriteString("*** SYNTHETIC TEST RESOLUTION ***\n\n")
	}
	b.WriteString(fmt.Sprintf("Verified resolved after clean recheck at %s:\n\n", now.UTC().Format(time.RFC3339)))
	for _, f := range resolved {
		b.WriteString(fmt.Sprintf("- %s (%s)\n", f.Title, f.ID))
		b.WriteString(fmt.Sprintf("  Device:   %s\n", f.Device))
		b.WriteString(fmt.Sprintf("  Previous: %s\n", f.RunningVersion))
		b.WriteString(fmt.Sprintf("  Expected: %s\n", f.FixedVersion))
		if f.AckNote != "" {
			b.WriteString(fmt.Sprintf("  Ack Note: %s\n", f.AckNote))
		}
		b.WriteString("\n")
	}
	return subject, b.String()
}

func writeFindingDetails(b *strings.Builder, f model.TrackedFinding) {
	b.WriteString(fmt.Sprintf("ID:                 %s\n", f.ID))
	b.WriteString(fmt.Sprintf("Device:             %s\n", f.Device))
	b.WriteString(fmt.Sprintf("Severity:           %s (KEV=%v)\n", strings.ToUpper(f.Severity), f.KEV))
	b.WriteString(fmt.Sprintf("Status:             %s\n", f.Status))
	b.WriteString(fmt.Sprintf("Title:              %s\n", f.Title))
	b.WriteString(fmt.Sprintf("Running Version:    %s\n", f.RunningVersion))
	b.WriteString(fmt.Sprintf("Fixed / Action:     %s\n", f.FixedVersion))
	if f.Mitigation != "" {
		b.WriteString(fmt.Sprintf("Mitigation / KEV:   %s\n", f.Mitigation))
	}
	b.WriteString(fmt.Sprintf("Exposure:           %s\n", f.Exposure))
	b.WriteString(fmt.Sprintf("Reboot Expected:    %s\n", f.RebootExpected))
	b.WriteString(fmt.Sprintf("Recommended Timing: %s\n", f.RecommendedTiming))
	if len(f.CVEs) > 0 {
		b.WriteString(fmt.Sprintf("CVEs:               %s\n", strings.Join(f.CVEs, ", ")))
	}
	if len(f.Sources) > 0 {
		b.WriteString(fmt.Sprintf("Sources:            %s\n", strings.Join(f.Sources, ", ")))
	}
	b.WriteString(fmt.Sprintf("Summary:            %s\n", f.Summary))
}

func writeFreshnessHeader(b *strings.Builder, st model.State) {
	b.WriteString("Freshness:\n")
	if st.LatestSnapshot != nil {
		b.WriteString(fmt.Sprintf("  - OPNsense audit snapshot: %s (audit_ok=%v)\n",
			st.LatestSnapshot.CollectedAt.UTC().Format(time.RFC3339), st.LatestSnapshot.AuditOK))
	} else {
		b.WriteString("  - OPNsense audit snapshot: NEVER\n")
	}
	if !st.LastHeartbeatOK.IsZero() {
		b.WriteString(fmt.Sprintf("  - Last good Healthchecks ping: %s\n", st.LastHeartbeatOK.UTC().Format(time.RFC3339)))
	} else {
		b.WriteString("  - Last good Healthchecks ping: NEVER\n")
	}
	if !st.Syslog.LastReceived.IsZero() {
		b.WriteString(fmt.Sprintf("  - Last firewall syslog event:   %s (total=%d)\n",
			st.Syslog.LastReceived.UTC().Format(time.RFC3339), st.Syslog.TotalReceived))
	} else {
		b.WriteString("  - Last firewall syslog event:   NEVER\n")
	}
	keys := make([]string, 0, len(st.FeedStatus))
	for k := range st.FeedStatus {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		fs := st.FeedStatus[k]
		lastOK := "never"
		if !fs.LastSuccess.IsZero() {
			lastOK = fs.LastSuccess.UTC().Format(time.RFC3339)
		}
		errNote := ""
		if fs.LastError != "" {
			errNote = fmt.Sprintf(" [ERR: %s]", fs.LastError)
		}
		b.WriteString(fmt.Sprintf("  - Feed %-24s last_ok=%s (%d items)%s\n", fs.Name+":", lastOK, fs.ItemCount, errNote))
	}
}

func writeSyslogDigestSection(b *strings.Builder, st model.State) {
	b.WriteString("\nFirewall Telemetry & Aggregated Routine Scans (TRK-31):\n")
	b.WriteString(fmt.Sprintf("  - Total syslog events:       %d\n", st.Syslog.TotalReceived))
	b.WriteString(fmt.Sprintf("  - Routine WAN blocks (in):   %d (aggregated)\n", st.Syslog.WANBlockedIn))
	b.WriteString(fmt.Sprintf("  - Internal outbound blocks:  %d\n", st.Syslog.InternalOutboundBlocked))
	b.WriteString(fmt.Sprintf("  - Expected admin logins:     %d\n", st.Syslog.ExpectedAdminLogins))
	b.WriteString(fmt.Sprintf("  - IDS alerts (urgent/digest): %d / %d\n", st.Syslog.IDSAlertsUrgent, st.Syslog.IDSAlertsDigest))
	if len(st.Syslog.TopBlockedPorts) > 0 {
		type portCnt struct {
			port string
			cnt  int64
		}
		top := make([]portCnt, 0, len(st.Syslog.TopBlockedPorts))
		for p, c := range st.Syslog.TopBlockedPorts {
			top = append(top, portCnt{port: p, cnt: c})
		}
		sort.Slice(top, func(i, j int) bool {
			if top[i].cnt != top[j].cnt {
				return top[i].cnt > top[j].cnt
			}
			return top[i].port < top[j].port
		})
		limit := len(top)
		if limit > 5 {
			limit = 5
		}
		parts := make([]string, 0, limit)
		for i := 0; i < limit; i++ {
			parts = append(parts, fmt.Sprintf("%s=%d", top[i].port, top[i].cnt))
		}
		b.WriteString(fmt.Sprintf("  - Top blocked WAN ports:     %s\n", strings.Join(parts, ", ")))
	}
}

func writeFleetDigestSection(b *strings.Builder, fleet []model.FleetDevicePosture) {
	b.WriteString(fmt.Sprintf("Fleet Software & Firmware Update Posture (%d devices):\n", len(fleet)))
	if len(fleet) == 0 {
		b.WriteString("  - No fleet inventory or telemetry recorded yet.\n\n")
		return
	}
	for _, d := range fleet {
		ver := d.RunningVersion
		if ver == "" {
			ver = "unknown"
		}
		if d.KernelVersion != "" {
			ver = fmt.Sprintf("%s (kernel %s)", ver, d.KernelVersion)
		}
		checked := "never"
		if !d.LastCheckedAt.IsZero() {
			checked = d.LastCheckedAt.UTC().Format(time.RFC3339)
		} else if !d.LastVerifiedAt.IsZero() {
			checked = "verified:" + d.LastVerifiedAt.Format("2006-01-02")
		}
		channel := d.UpdateChannel
		if channel == "" {
			channel = "manual"
		}
		status := d.UpdateStatus
		if status == "" {
			status = "unknown"
		}
		extra := ""
		if d.AvailableVersion != "" {
			extra += " | avail=" + d.AvailableVersion
		}
		if d.UpgradeLastResult != "" {
			extra += fmt.Sprintf(" | last_upgrade=%s (%s)", d.UpgradeLastResult, d.UpgradeLastRun)
		}
		if d.ReviewIntervalDays > 0 && !d.LastVerifiedAt.IsZero() {
			nextRev := d.LastVerifiedAt.Add(time.Duration(d.ReviewIntervalDays) * 24 * time.Hour).Format("2006-01-02")
			extra += " | next_review=" + nextRev
		}
		if d.EOLStatus != "" {
			extra += " | eol=" + d.EOLStatus
		}
		if d.Notes != "" {
			extra += " | note=" + d.Notes
		}
		b.WriteString(fmt.Sprintf("  - %-18s [%-14s] status=%-16s | ver=%s | src=%s | checked=%s | chan=%s (auto=%v, cadence=%s)%s\n",
			d.Device, d.Role, status, ver, d.VersionSource, checked, channel, d.AutoUpdate, d.Cadence, extra))
	}
	b.WriteString("\n")
}

func writeBackupDigestSection(b *strings.Builder, st model.State, now time.Time) {
	b.WriteString(fmt.Sprintf("3-2-1 Service Backups & Appliance Config Freshness (%d job targets, %d appliances):\n",
		len(st.BackupJobs), len(st.ApplianceBackups)))
	if len(st.BackupJobs) == 0 && len(st.ApplianceBackups) == 0 {
		b.WriteString("  - No backup status ingested yet.\n\n")
		return
	}

	if len(st.BackupJobs) > 0 {
		keys := make([]string, 0, len(st.BackupJobs))
		for k := range st.BackupJobs {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			j := st.BackupJobs[k]
			lastOK := "never"
			if !j.LastSuccessAt.IsZero() {
				age := now.Sub(j.LastSuccessAt).Round(time.Minute)
				lastOK = fmt.Sprintf("%s (%s ago)", j.LastSuccessAt.UTC().Format(time.RFC3339), age)
			}
			verifyStr := "unverified"
			if !j.LastVerifyAt.IsZero() {
				verifyStr = fmt.Sprintf("ok=%v@%s", j.LastVerifyOK, j.LastVerifyAt.UTC().Format("2006-01-02"))
			}
			snap := j.SnapshotID
			if len(snap) > 8 {
				snap = snap[:8]
			}
			if snap == "" {
				snap = "-"
			}
			b.WriteString(fmt.Sprintf("  - %-22s ok=%-5v | last_ok=%s | repo=%.2f MiB | snap=%s | verify=%s\n",
				k, j.LastOK, lastOK, float64(j.RepoBytes)/(1024*1024), snap, verifyStr))
		}
	}

	if len(st.ApplianceBackups) > 0 {
		devs := make([]string, 0, len(st.ApplianceBackups))
		for k := range st.ApplianceBackups {
			devs = append(devs, k)
		}
		sort.Strings(devs)
		for _, dev := range devs {
			a := st.ApplianceBackups[dev]
			ageStr := "never"
			if !a.CapturedAt.IsZero() {
				ageStr = fmt.Sprintf("%dd ago (%s)", int(now.Sub(a.CapturedAt).Hours()/24), a.CapturedAt.UTC().Format("2006-01-02"))
			}
			driftStr := ""
			if dev == "chief-tui-opn" && st.LatestSnapshot != nil && strings.TrimSpace(st.LatestSnapshot.ConfigSHA256) != "" {
				if strings.EqualFold(strings.TrimSpace(a.SHA256), strings.TrimSpace(st.LatestSnapshot.ConfigSHA256)) {
					driftStr = " | config_drift=no"
				} else {
					driftStr = " | config_drift=YES"
				}
			}
			b.WriteString(fmt.Sprintf("  - appliance %-14s verified=%-5v | captured=%s | file=%s (%d B)%s\n",
				a.Device, a.VerifiedOK, ageStr, a.LatestFile, a.SizeBytes, driftStr))
		}
	}
	b.WriteString("\n")
}

// FormatUnitAlert formats an urgent systemd unit failure notice sent directly via SMTP (independent of Matrix/maui).
func FormatUnitAlert(host, unit, result, exitCode, journalTail string, synthetic bool, now time.Time) (string, string) {
	subject := fmt.Sprintf("[faragao-netwatch] URGENT: Systemd unit failed: %s (%s)", unit, host)
	if synthetic {
		subject = "[SYNTHETIC TEST] " + subject
	}
	var b strings.Builder
	if synthetic {
		b.WriteString("*** SYNTHETIC TEST MESSAGE — SAFE TO IGNORE AS PRODUCTION INCIDENT ***\n\n")
	}
	b.WriteString(fmt.Sprintf("Host:        %s\n", host))
	b.WriteString(fmt.Sprintf("Unit:        %s\n", unit))
	b.WriteString(fmt.Sprintf("Result:      %s\n", result))
	b.WriteString(fmt.Sprintf("Exit Code:   %s\n", exitCode))
	b.WriteString(fmt.Sprintf("Generated:   %s\n\n", now.UTC().Format(time.RFC3339)))
	if strings.TrimSpace(journalTail) != "" {
		b.WriteString("Recent redacted journal lines:\n")
		b.WriteString(strings.TrimRight(journalTail, "\n") + "\n\n")
	}
	b.WriteString(fmt.Sprintf("Inspect logs directly on %s:\n  journalctl -u %s -n 50 --no-pager\n", host, unit))
	return subject, b.String()
}

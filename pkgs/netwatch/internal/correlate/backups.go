package correlate

import (
	"fmt"
	"sort"
	"strings"
	"time"

	"faragao.net/netwatch/internal/model"
)

const (
	DefaultBackupMaxAgeHours          = 36
	DefaultOPNsenseApplianceMaxAgeDay = 30
	DefaultOtherApplianceMaxAgeDay    = 60
)

// EvaluateBackups evaluates scheduled service backup jobs and offline appliance snapshots
// for failures, staleness, verification errors, and OPNsense unbacked-up config drift.
func EvaluateBackups(st model.State, now time.Time) []model.Finding {
	var out []model.Finding

	if len(st.BackupJobs) > 0 {
		keys := make([]string, 0, len(st.BackupJobs))
		for k := range st.BackupJobs {
			keys = append(keys, k)
		}
		sort.Strings(keys)

		for _, key := range keys {
			job := st.BackupJobs[key]
			host := strings.TrimSpace(job.Host)
			if host == "" {
				host = job.Job
			}
			maxHours := job.MaxAgeHours
			if maxHours <= 0 {
				maxHours = DefaultBackupMaxAgeHours
			}
			maxAge := time.Duration(maxHours) * time.Hour

			if !job.LastOK {
				errDetail := strings.TrimSpace(job.LastError)
				if errDetail == "" {
					errDetail = "backup command exited non-zero"
				}
				out = append(out, model.Finding{
					ID:                fmt.Sprintf("backup:job:%s:%s:failed", job.Job, job.Target),
					Category:          model.CategoryBackup,
					Severity:          model.SeverityUrgent,
					Device:            host,
					Title:             fmt.Sprintf("Backup job %s (%s) failed", job.Job, job.Target),
					Summary:           fmt.Sprintf("Last run at %s failed: %s", formatTimeOrNever(job.LastRunAt), errDetail),
					RunningVersion:    "last_ok=" + formatTimeOrNever(job.LastSuccessAt),
					FixedVersion:      fmt.Sprintf("Inspect journalctl -u %s-backup.service on %s", host, host),
					Exposure:          "Backup destination " + job.Target,
					RebootExpected:    "no",
					RecommendedTiming: "Investigate within 24h",
					Sources:           []string{"netwatch-backup"},
					FirstSeen:         now,
					LastSeen:          now,
				})
			}

			if job.LastSuccessAt.IsZero() {
				out = append(out, model.Finding{
					ID:                fmt.Sprintf("backup:job:%s:%s:stale", job.Job, job.Target),
					Category:          model.CategoryBackup,
					Severity:          model.SeverityUrgent,
					Device:            host,
					Title:             fmt.Sprintf("Backup job %s (%s) has no recorded success", job.Job, job.Target),
					Summary:           fmt.Sprintf("Backup job %s to %s has never recorded a clean recovery point.", job.Job, job.Target),
					RunningVersion:    "last_ok=never",
					FixedVersion:      fmt.Sprintf("Run %s backup to %s and verify snapshot", job.Job, job.Target),
					Exposure:          "Recovery gap on " + job.Target,
					RebootExpected:    "no",
					RecommendedTiming: "Investigate today",
					Sources:           []string{"netwatch-backup"},
					FirstSeen:         now,
					LastSeen:          now,
				})
			} else if age := now.Sub(job.LastSuccessAt); age > maxAge {
				title := fmt.Sprintf("Backup job %s (%s) stale (>%dh)", job.Job, job.Target, maxHours)
				if age >= 72*time.Hour {
					title = fmt.Sprintf("Backup job %s (%s) overdue (>=72h stale)", job.Job, job.Target)
				}
				out = append(out, model.Finding{
					ID:                fmt.Sprintf("backup:job:%s:%s:stale", job.Job, job.Target),
					Category:          model.CategoryBackup,
					Severity:          model.SeverityUrgent,
					Device:            host,
					Title:             title,
					Summary:           fmt.Sprintf("Last successful %s backup to %s was %s ago (%s; threshold %dh).", job.Job, job.Target, age.Round(time.Minute), job.LastSuccessAt.UTC().Format(time.RFC3339), maxHours),
					RunningVersion:    "last_ok=" + job.LastSuccessAt.UTC().Format(time.RFC3339),
					FixedVersion:      fmt.Sprintf("Verify timer and rerun %s backup to %s", job.Job, job.Target),
					Exposure:          "Stale recovery point on " + job.Target,
					RebootExpected:    "no",
					RecommendedTiming: "Investigate promptly (RPO exceeded)",
					Sources:           []string{"netwatch-backup"},
					FirstSeen:         now,
					LastSeen:          now,
				})
			}

			if !job.LastVerifyAt.IsZero() && !job.LastVerifyOK {
				vErr := strings.TrimSpace(job.LastVerifyErr)
				if vErr == "" {
					vErr = "restic repository integrity check failed"
				}
				out = append(out, model.Finding{
					ID:                fmt.Sprintf("backup:job:%s:%s:verify-failed", job.Job, job.Target),
					Category:          model.CategoryBackup,
					Severity:          model.SeverityUrgent,
					Device:            host,
					Title:             fmt.Sprintf("Backup repository verification failed: %s (%s)", job.Job, job.Target),
					Summary:           fmt.Sprintf("Verification at %s failed (prune aborted safely): %s", job.LastVerifyAt.UTC().Format(time.RFC3339), vErr),
					RunningVersion:    "snapshot=" + job.SnapshotID,
					FixedVersion:      fmt.Sprintf("Run restic check on %s (%s) before resuming prune", job.Job, job.Target),
					Exposure:          "Backup integrity risk on " + job.Target,
					RebootExpected:    "no",
					RecommendedTiming: "Investigate today (do not delete prior snapshots)",
					Sources:           []string{"netwatch-backup-verify"},
					FirstSeen:         now,
					LastSeen:          now,
				})
			}
		}
	}

	if len(st.ApplianceBackups) > 0 {
		devs := make([]string, 0, len(st.ApplianceBackups))
		for k := range st.ApplianceBackups {
			devs = append(devs, k)
		}
		sort.Strings(devs)

		for _, dev := range devs {
			app := st.ApplianceBackups[dev]
			if !app.VerifiedOK {
				detail := strings.TrimSpace(app.Detail)
				if detail == "" {
					detail = "integrity or permission validation failed"
				}
				out = append(out, model.Finding{
					ID:                fmt.Sprintf("backup:appliance:%s:invalid", app.Device),
					Category:          model.CategoryBackup,
					Severity:          model.SeverityDaily,
					Device:            app.Device,
					Title:             fmt.Sprintf("Offline backup verification failed for %s", app.Device),
					Summary:           fmt.Sprintf("Artifact %s failed validation: %s", app.LatestFile, detail),
					RunningVersion:    app.LatestFile,
					FixedVersion:      "Run ./bin/netctl backup verify and recapture clean snapshot",
					Exposure:          "Appliance config backup",
					RebootExpected:    "no",
					RecommendedTiming: "Fix before next change window",
					Sources:           []string{"netctl-backup"},
					FirstSeen:         now,
					LastSeen:          now,
				})
			}

			maxDays := app.MaxAgeDays
			if maxDays <= 0 {
				if app.Device == "chief-tui-opn" {
					maxDays = DefaultOPNsenseApplianceMaxAgeDay
				} else {
					maxDays = DefaultOtherApplianceMaxAgeDay
				}
			}
			maxAge := time.Duration(maxDays) * 24 * time.Hour
			if app.CapturedAt.IsZero() || now.Sub(app.CapturedAt) > maxAge {
				ageDesc := "never"
				if !app.CapturedAt.IsZero() {
					ageDesc = fmt.Sprintf("%dd old", int(now.Sub(app.CapturedAt).Hours()/24))
				}
				out = append(out, model.Finding{
					ID:                fmt.Sprintf("backup:appliance:%s:stale", app.Device),
					Category:          model.CategoryBackup,
					Severity:          model.SeverityDaily,
					Device:            app.Device,
					Title:             fmt.Sprintf("Appliance backup snapshot stale on %s (%s > %dd)", app.Device, ageDesc, maxDays),
					Summary:           fmt.Sprintf("Latest offline snapshot %s is %s (threshold %d days).", app.LatestFile, ageDesc, maxDays),
					RunningVersion:    app.LatestFile,
					FixedVersion:      fmt.Sprintf("Capture fresh snapshot for %s and run netctl backup sync", app.Device),
					Exposure:          "Offline config recovery",
					RebootExpected:    "no",
					RecommendedTiming: "Recapture at next convenience",
					Sources:           []string{"netctl-backup"},
					FirstSeen:         now,
					LastSeen:          now,
				})
			}
		}

		if HasOPNsenseConfigDrift(st, now) {
			app := st.ApplianceBackups["chief-tui-opn"]
			cfgTime := time.Unix(st.LatestSnapshot.ConfigMTimeUnix, 0).UTC()
			out = append(out, model.Finding{
				ID:                "backup:appliance:chief-tui-opn:config-drift",
				Category:          model.CategoryBackup,
				Severity:          model.SeverityDaily,
				Device:            "chief-tui-opn",
				Title:             "OPNsense config.xml changed since last offline backup",
				Summary:           fmt.Sprintf("Live /conf/config.xml (%s, modified %s) differs from latest captured XML %s (%s).", shortSHA(st.LatestSnapshot.ConfigSHA256), cfgTime.Format(time.RFC3339), app.LatestFile, shortSHA(app.SHA256)),
				RunningVersion:    "live sha256:" + shortSHA(st.LatestSnapshot.ConfigSHA256),
				FixedVersion:      "Run ./bin/netctl backup capture opnsense --pane t2r && ./bin/netctl backup sync",
				Exposure:          "Unbacked-up firewall configuration change",
				RebootExpected:    "no",
				RecommendedTiming: "Capture fresh OPNsense XML backup today",
				Sources:           []string{"opn-audit-export", "netctl-backup"},
				FirstSeen:         now,
				LastSeen:          now,
			})
		}
	}

	sort.Slice(out, func(i, j int) bool {
		if severityRank(out[i].Severity) != severityRank(out[j].Severity) {
			return severityRank(out[i].Severity) < severityRank(out[j].Severity)
		}
		return out[i].ID < out[j].ID
	})
	return out
}

// HasOPNsenseConfigDrift reports whether OPNsense's live /conf/config.xml SHA-256 differs from
// the latest recorded offline backup after its modification timestamp (>24h old or newer than backup).
func HasOPNsenseConfigDrift(st model.State, now time.Time) bool {
	if st.LatestSnapshot == nil {
		return false
	}
	liveHash := strings.TrimSpace(st.LatestSnapshot.ConfigSHA256)
	if liveHash == "" || st.LatestSnapshot.ConfigMTimeUnix <= 0 {
		return false
	}
	app, ok := st.ApplianceBackups["chief-tui-opn"]
	if !ok {
		return false
	}
	bakHash := strings.TrimSpace(app.SHA256)
	if bakHash == "" || strings.EqualFold(liveHash, bakHash) {
		return false
	}
	cfgMod := time.Unix(st.LatestSnapshot.ConfigMTimeUnix, 0).UTC()
	return now.Sub(cfgMod) > 24*time.Hour || (!app.CapturedAt.IsZero() && app.CapturedAt.Before(cfgMod))
}

func formatTimeOrNever(t time.Time) string {
	if t.IsZero() {
		return "never"
	}
	return t.UTC().Format(time.RFC3339)
}

func shortSHA(s string) string {
	s = strings.TrimSpace(s)
	if len(s) > 12 {
		return s[:12]
	}
	return s
}

package correlate

import (
	"testing"
	"time"

	"faragao.net/netwatch/internal/model"
)

func TestEvaluateBackupsHealthyAndFailureTransitions(t *testing.T) {
	now := time.Date(2026, 11, 28, 12, 0, 0, 0, time.UTC)

	healthy := model.State{
		LatestSnapshot: &model.OPNsenseSnapshot{
			Host:            "chief-tui-opn",
			ConfigSHA256:    "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
			ConfigMTimeUnix: now.Add(-48 * time.Hour).Unix(),
		},
		BackupJobs: map[string]model.BackupJobStatus{
			"maui-services:teka": {
				Job:           "maui-services",
				Target:        "teka",
				Host:          "maui",
				LastRunAt:     now.Add(-9 * time.Hour),
				LastSuccessAt: now.Add(-9 * time.Hour),
				LastOK:        true,
				SnapshotID:    "abcdef1234",
				LastVerifyAt:  now.Add(-24 * time.Hour),
				LastVerifyOK:  true,
			},
			"maui-services:r2": {
				Job:           "maui-services",
				Target:        "r2",
				Host:          "maui",
				LastRunAt:     now.Add(-9 * time.Hour),
				LastSuccessAt: now.Add(-9 * time.Hour),
				LastOK:        true,
				SnapshotID:    "1234abcdef",
				LastVerifyAt:  now.Add(-24 * time.Hour),
				LastVerifyOK:  true,
			},
		},
		ApplianceBackups: map[string]model.ApplianceBackupStatus{
			"chief-tui-opn": {
				Device:     "chief-tui-opn",
				LatestFile: "2026-11-28/opnsense.xml",
				CapturedAt: now.Add(-12 * time.Hour),
				SHA256:     "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
				VerifiedOK: true,
			},
			"tamatoa": {
				Device:     "tamatoa",
				LatestFile: "2026-11-27/tamatoa-running-config.txt",
				CapturedAt: now.Add(-24 * time.Hour),
				SHA256:     "bbbb",
				VerifiedOK: true,
			},
		},
	}

	if got := EvaluateBackups(healthy, now); len(got) != 0 {
		t.Fatalf("expected 0 backup findings when healthy, got %+v", got)
	}
	if HasOPNsenseConfigDrift(healthy, now) {
		t.Fatalf("expected HasOPNsenseConfigDrift=false when hashes match")
	}

	// Simulate R2 failure, teka >72h stale + failed verify, stale tamatoa, and OPNsense config drift.
	broken := healthy
	broken.LatestSnapshot.ConfigSHA256 = "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
	broken.LatestSnapshot.ConfigMTimeUnix = now.Add(-1 * time.Hour).Unix()
	broken.BackupJobs = map[string]model.BackupJobStatus{
		"maui-services:r2": {
			Job:           "maui-services",
			Target:        "r2",
			Host:          "maui",
			LastRunAt:     now.Add(-1 * time.Hour),
			LastSuccessAt: now.Add(-40 * time.Hour), // > 36h stale + LastOK=false
			LastOK:        false,
			LastError:     "r2 circuit breaker exceeded",
		},
		"tala-services:teka": {
			Job:           "tala-services",
			Target:        "teka",
			Host:          "tala",
			LastRunAt:     now.Add(-80 * time.Hour),
			LastSuccessAt: now.Add(-80 * time.Hour), // >= 72h overdue
			LastOK:        true,
			LastVerifyAt:  now.Add(-2 * time.Hour),
			LastVerifyOK:  false,
			LastVerifyErr: "pack checksum mismatch",
		},
	}
	broken.ApplianceBackups = map[string]model.ApplianceBackupStatus{
		"chief-tui-opn": healthy.ApplianceBackups["chief-tui-opn"],
		"tamatoa": {
			Device:     "tamatoa",
			LatestFile: "2026-09-01/tamatoa.txt",
			CapturedAt: now.Add(-65 * 24 * time.Hour),
			VerifiedOK: false,
			Detail:     "mode 0644 insecure",
		},
	}

	findings := EvaluateBackups(broken, now)
	byID := make(map[string]model.Finding, len(findings))
	for _, f := range findings {
		byID[f.ID] = f
	}

	wantUrgent := []string{
		"backup:job:maui-services:r2:failed",
		"backup:job:maui-services:r2:stale",
		"backup:job:tala-services:teka:stale",
		"backup:job:tala-services:teka:verify-failed",
	}
	for _, id := range wantUrgent {
		f, ok := byID[id]
		if !ok || f.Severity != model.SeverityUrgent || f.Category != model.CategoryBackup {
			t.Fatalf("missing or wrong severity/category for %s: %+v", id, f)
		}
	}

	wantDaily := []string{
		"backup:appliance:chief-tui-opn:config-drift",
		"backup:appliance:tamatoa:invalid",
		"backup:appliance:tamatoa:stale",
	}
	for _, id := range wantDaily {
		f, ok := byID[id]
		if !ok || f.Severity != model.SeverityDaily || f.Category != model.CategoryBackup {
			t.Fatalf("missing or wrong severity/category for %s: %+v", id, f)
		}
	}
	if !HasOPNsenseConfigDrift(broken, now) {
		t.Fatalf("expected HasOPNsenseConfigDrift=true after config_sha256 change")
	}
}

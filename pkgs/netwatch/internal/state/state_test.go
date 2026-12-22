package state

import (
	"path/filepath"
	"testing"
	"time"

	"faragao.net/netwatch/internal/model"
)

func TestReconcileDeduplicationReminderAckAndCleanResolution(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.json")
	st, err := Load(path)
	if err != nil {
		t.Fatalf("Load() err: %v", err)
	}

	t0 := time.Date(2026, 11, 27, 8, 0, 0, 0, time.UTC)
	urgentFinding := model.Finding{
		ID:       "ghsa:core:GHSA-test-1",
		Category: "advisory",
		Severity: model.SeverityUrgent,
		Device:   "chief-tui-opn",
		Title:    "Test Urgent Advisory",
	}

	// First appearance queues urgent notification.
	res, err := st.Reconcile([]model.Finding{urgentFinding}, true, t0, DefaultUrgentReminder)
	if err != nil || len(res.UrgentToSend) != 1 {
		t.Fatalf("expected 1 UrgentToSend, got %d (err=%v)", len(res.UrgentToSend), err)
	}
	if err := st.MarkSent([]string{urgentFinding.ID}, t0); err != nil {
		t.Fatalf("MarkSent() err: %v", err)
	}

	// Duplicate 1 hour later must be suppressed.
	res, err = st.Reconcile([]model.Finding{urgentFinding}, true, t0.Add(1*time.Hour), DefaultUrgentReminder)
	if err != nil || len(res.UrgentToSend) != 0 {
		t.Fatalf("expected duplicate urgent suppressed, got %d (err=%v)", len(res.UrgentToSend), err)
	}

	// 25 hours later without ack must emit reminder.
	res, err = st.Reconcile([]model.Finding{urgentFinding}, true, t0.Add(25*time.Hour), DefaultUrgentReminder)
	if err != nil || len(res.UrgentToSend) != 1 {
		t.Fatalf("expected 24h reminder urgent, got %d (err=%v)", len(res.UrgentToSend), err)
	}
	if err := st.MarkSent([]string{urgentFinding.ID}, t0.Add(25*time.Hour)); err != nil {
		t.Fatalf("MarkSent() err: %v", err)
	}

	// Acknowledge must suppress future reminders WITHOUT resolving the finding.
	if err := st.Ack(urgentFinding.ID, "scheduled Sunday maintenance", t0.Add(26*time.Hour)); err != nil {
		t.Fatalf("Ack() err: %v", err)
	}
	snap := st.SnapshotCopy()
	if snap.Findings[urgentFinding.ID].Status != model.StatusAcked {
		t.Fatalf("expected status acked, got %s", snap.Findings[urgentFinding.ID].Status)
	}

	res, err = st.Reconcile([]model.Finding{urgentFinding}, true, t0.Add(60*time.Hour), DefaultUrgentReminder)
	if err != nil || len(res.UrgentToSend) != 0 {
		t.Fatalf("expected acked urgent reminder suppressed, got %d (err=%v)", len(res.UrgentToSend), err)
	}

	// Dirty/incomplete recheck (CleanRecheck=false) when finding disappears must NOT close it!
	res, err = st.Reconcile(nil, false, t0.Add(61*time.Hour), DefaultUrgentReminder)
	if err != nil || len(res.ResolvedToSend) != 0 {
		t.Fatalf("expected dirty recheck NOT to resolve acked finding, got %d resolved", len(res.ResolvedToSend))
	}
	if st.SnapshotCopy().Findings[urgentFinding.ID].Status != model.StatusAcked {
		t.Fatalf("expected finding to remain acked after dirty recheck")
	}

	// Clean recheck (CleanRecheck=true) closes acked finding and emits resolution notice.
	res, err = st.Reconcile(nil, true, t0.Add(62*time.Hour), DefaultUrgentReminder)
	if err != nil || len(res.ResolvedToSend) != 1 {
		t.Fatalf("expected 1 ResolvedToSend on clean recheck, got %d (err=%v)", len(res.ResolvedToSend), err)
	}
	if st.SnapshotCopy().Findings[urgentFinding.ID].Status != model.StatusResolved {
		t.Fatalf("expected status resolved after clean recheck")
	}

	// Reload persisted file from disk to verify persistence & 0600 file creation.
	reloaded, err := Load(path)
	if err != nil {
		t.Fatalf("reload failed: %v", err)
	}
	if reloaded.SnapshotCopy().Findings[urgentFinding.ID].Status != model.StatusResolved {
		t.Fatalf("reloaded status mismatch")
	}
}

func TestSyntheticLifecycleAndCleanup(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.json")
	st, _ := Load(path)
	now := time.Now().UTC()

	tf, err := st.UpsertSynthetic(model.Finding{
		ID:       "test-1",
		Severity: model.SeverityUrgent,
		Title:    "Synthetic Advisory",
	}, now)
	if err != nil || !tf.Synthetic {
		t.Fatalf("UpsertSynthetic() err=%v tf=%+v", err, tf)
	}
	// Normal Reconcile must never auto-resolve synthetic findings.
	res, err := st.Reconcile(nil, true, now.Add(time.Minute), DefaultUrgentReminder)
	if err != nil || len(res.ResolvedToSend) != 0 {
		t.Fatalf("Reconcile touched synthetic finding unexpectedly")
	}
	removed, err := st.CleanupSynthetic(now.Add(2 * time.Minute))
	if err != nil || removed != 1 {
		t.Fatalf("CleanupSynthetic() removed=%d err=%v", removed, err)
	}
}

func TestEventFindingsBaselineAndManualResolve(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.json")
	st, err := Load(path)
	if err != nil {
		t.Fatalf("Load() err: %v", err)
	}
	t0 := time.Date(2026, 11, 27, 12, 0, 0, 0, time.UTC)

	// First AuditOK snapshot initializes BaselineExposure automatically.
	snap1 := &model.OPNsenseSnapshot{
		Host:           "chief-tui-opn",
		ProductVersion: "26.7.10",
		AuditOK:        true,
		Exposure: model.ExposureSummary{
			WANInterface: "igc1",
			WANPassRules: []string{"pass-b", "pass-a"},
			WANRDRRules:  []string{"rdr-1"},
		},
	}
	if err := st.RecordSnapshot(snap1, nil, t0); err != nil {
		t.Fatal(err)
	}
	// Second snapshot changes exposure; BaselineExposure must stay pinned until AcceptBaseline.
	snap2 := *snap1
	snap2.Exposure = model.ExposureSummary{
		WANInterface: "igc1",
		WANPassRules: []string{"pass-a", "pass-b", "pass-new"},
		WANRDRRules:  []string{"rdr-1"},
	}
	if err := st.RecordSnapshot(&snap2, nil, t0.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	if got := len(st.SnapshotCopy().BaselineExposure.WANPassRules); got != 2 {
		t.Fatalf("expected baseline pinned at 2 pass rules, got %d", got)
	}

	// Event finding stays open across CleanRecheck Reconcile calls and deduplicates repeats.
	ev := model.Finding{
		ID:       "sec:opnsense:admin-ssh:root:192.168.30.5",
		Category: model.CategorySecurityEvent,
		Severity: model.SeverityUrgent,
		Device:   "chief-tui-opn",
		Title:    "Unexpected SSH login",
	}
	tf, sendUrgent, err := st.RecordEventFinding(ev, t0, DefaultUrgentReminder)
	if err != nil || !sendUrgent || tf.Status != model.StatusOpen {
		t.Fatalf("expected first event finding to send urgent, got send=%v err=%v", sendUrgent, err)
	}
	_ = st.MarkSent([]string{ev.ID}, t0)

	_, sendDup, err := st.RecordEventFinding(ev, t0.Add(5*time.Minute), DefaultUrgentReminder)
	if err != nil || sendDup {
		t.Fatalf("expected duplicate event suppressed, got sendDup=%v err=%v", sendDup, err)
	}

	res, err := st.Reconcile(nil, true, t0.Add(10*time.Minute), DefaultUrgentReminder)
	if err != nil || len(res.ResolvedToSend) != 0 {
		t.Fatalf("Reconcile must NOT auto-resolve CategorySecurityEvent findings, got %d resolved", len(res.ResolvedToSend))
	}
	if st.SnapshotCopy().Findings[ev.ID].Status != model.StatusOpen {
		t.Fatalf("expected event finding to stay open")
	}

	if err := st.Ack(ev.ID, "investigated", t0.Add(11*time.Minute)); err != nil {
		t.Fatal(err)
	}
	_, sendAfterAck, err := st.RecordEventFinding(ev, t0.Add(30*time.Hour), DefaultUrgentReminder)
	if err != nil || sendAfterAck {
		t.Fatalf("acked event finding must suppress reminder")
	}

	resolved, err := st.ResolveFinding(ev.ID, t0.Add(12*time.Minute))
	if err != nil || resolved.Status != model.StatusResolved {
		t.Fatalf("ResolveFinding failed: %+v err=%v", resolved, err)
	}

	if err := st.AcceptBaseline(t0.Add(15 * time.Minute)); err != nil {
		t.Fatal(err)
	}
	if got := len(st.SnapshotCopy().BaselineExposure.WANPassRules); got != 3 {
		t.Fatalf("expected AcceptBaseline to promote 3 rules, got %d", got)
	}

	// AcceptBaseline auto-resolves an open sec:opnsense:exposure-drift finding.
	drift := model.Finding{
		ID:       "sec:opnsense:exposure-drift",
		Category: model.CategoryExposureDrift,
		Severity: model.SeverityUrgent,
		Device:   "chief-tui-opn",
		Title:    "Drift",
	}
	if _, _, err := st.RecordEventFinding(drift, t0.Add(16*time.Minute), DefaultUrgentReminder); err != nil {
		t.Fatal(err)
	}
	if err := st.AcceptBaseline(t0.Add(17 * time.Minute)); err != nil {
		t.Fatal(err)
	}
	if tf := st.SnapshotCopy().Findings["sec:opnsense:exposure-drift"]; tf == nil || tf.Status != model.StatusResolved || tf.ResolvedAt == nil {
		t.Fatalf("expected AcceptBaseline to auto-resolve exposure-drift, got %+v", tf)
	}
}

func TestRecordBackupsPreservesLastSuccessAndAutoResolvesWithoutOPNsenseCleanRecheck(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.json")
	st, err := Load(path)
	if err != nil {
		t.Fatal(err)
	}
	t0 := time.Date(2026, 11, 28, 2, 30, 0, 0, time.UTC)

	if err := st.RecordBackups([]model.BackupJobStatus{{
		Job:        "maui-services",
		Target:     "r2",
		Host:       "maui",
		LastRunAt:  t0,
		LastOK:     true,
		SnapshotID: "snap1234",
		RepoBytes:  1024,
	}}, []model.ApplianceBackupStatus{{
		Device:     "chief-tui-opn",
		LatestFile: "2026-11-28/opnsense.xml",
		CapturedAt: t0,
		SizeBytes:  158966,
		SHA256:     "abc",
		VerifiedOK: true,
	}}, t0); err != nil {
		t.Fatal(err)
	}

	// Subsequent failed run omitting LastSuccessAt must preserve t0.
	t1 := t0.Add(24 * time.Hour)
	if err := st.RecordBackups([]model.BackupJobStatus{{
		Job:       "maui-services",
		Target:    "r2",
		Host:      "maui",
		LastRunAt: t1,
		LastOK:    false,
		LastError: "network timeout",
	}}, nil, t1); err != nil {
		t.Fatal(err)
	}
	got := st.SnapshotCopy().BackupJobs["maui-services:r2"]
	if got.LastOK || !got.LastSuccessAt.Equal(t0) || got.SnapshotID != "snap1234" {
		t.Fatalf("expected preserved LastSuccessAt & SnapshotID across failure, got %+v", got)
	}

	// Verify-only update preserves failed LastOK/LastRunAt while updating LastVerifyAt.
	t2 := t1.Add(time.Hour)
	if err := st.RecordBackups([]model.BackupJobStatus{{
		Job:          "maui-services",
		Target:       "r2",
		LastVerifyAt: t2,
		LastVerifyOK: true,
	}}, nil, t2); err != nil {
		t.Fatal(err)
	}
	got = st.SnapshotCopy().BackupJobs["maui-services:r2"]
	if got.LastOK || !got.LastRunAt.Equal(t1) || !got.LastVerifyOK || !got.LastVerifyAt.Equal(t2) {
		t.Fatalf("expected verify-only update to preserve backup run state, got %+v", got)
	}

	// CategoryBackup finding must auto-resolve when cleared even if OPNsense cleanRecheck=false.
	backupFail := model.Finding{
		ID:       "backup:job:maui-services:r2:failed",
		Category: model.CategoryBackup,
		Severity: model.SeverityUrgent,
		Device:   "maui",
		Title:    "Backup failed",
	}
	res, err := st.Reconcile([]model.Finding{backupFail}, false, t1, DefaultUrgentReminder)
	if err != nil || len(res.UrgentToSend) != 1 {
		t.Fatalf("expected 1 urgent backup finding, got %+v err=%v", res, err)
	}
	_ = st.MarkSent([]string{backupFail.ID}, t1)

	res, err = st.Reconcile(nil, false, t1.Add(30*time.Minute), DefaultUrgentReminder)
	if err != nil || len(res.ResolvedToSend) != 1 {
		t.Fatalf("expected immediate CategoryBackup auto-resolution even when cleanRecheck=false, got %+v err=%v", res, err)
	}
}

func TestDailyDeltaDeduplicationWeeklyReminderAndLegacyBurstExpiry(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.json")
	st, err := Load(path)
	if err != nil {
		t.Fatalf("Load() err: %v", err)
	}

	t0 := time.Date(2026, 12, 1, 8, 0, 0, 0, time.UTC)
	dailyFinding := model.Finding{
		ID:       "firmware:pending:26.7.10->26.7.11",
		Category: "firmware",
		Severity: model.SeverityDaily,
		Device:   "chief-tui-opn",
		Title:    "OPNsense 26.7.11 available",
	}

	// Day 1: new finding enters both DailyOpen and DailyCandidates.
	res, err := st.Reconcile([]model.Finding{dailyFinding}, true, t0, DefaultUrgentReminder)
	if err != nil || len(res.DailyOpen) != 1 || len(res.DailyCandidates) != 1 {
		t.Fatalf("day 1 expected DailyOpen=1 DailyCandidates=1, got %+v err=%v", res, err)
	}
	if err := st.MarkSent([]string{dailyFinding.ID}, t0); err != nil {
		t.Fatal(err)
	}

	// Day 2: still open, but suppressed in DailyCandidates until weekly reminder.
	res, err = st.Reconcile([]model.Finding{dailyFinding}, true, t0.Add(24*time.Hour), DefaultUrgentReminder)
	if err != nil || len(res.DailyOpen) != 1 || len(res.DailyCandidates) != 0 {
		t.Fatalf("day 2 expected DailyOpen=1 DailyCandidates=0, got %+v err=%v", res, err)
	}

	// Day 8: reminder interval (168h) elapsed -> re-queued in DailyCandidates.
	res, err = st.Reconcile([]model.Finding{dailyFinding}, true, t0.Add(7*24*time.Hour), DefaultUrgentReminder)
	if err != nil || len(res.DailyOpen) != 1 || len(res.DailyCandidates) != 1 {
		t.Fatalf("day 8 expected DailyOpen=1 DailyCandidates=1, got %+v err=%v", res, err)
	}

	// Ack suppresses both DailyOpen and DailyCandidates.
	if err := st.Ack(dailyFinding.ID, "deferred", t0.Add(7*24*time.Hour+time.Minute)); err != nil {
		t.Fatal(err)
	}
	res, err = st.Reconcile([]model.Finding{dailyFinding}, true, t0.Add(15*24*time.Hour), DefaultUrgentReminder)
	if err != nil || len(res.DailyOpen) != 0 || len(res.DailyCandidates) != 0 {
		t.Fatalf("acked finding expected excluded from DailyOpen and DailyCandidates, got %+v err=%v", res, err)
	}

	// Legacy sec:opnsense:outbound-blocked-burst:* auto-resolves silently without ResolvedToSend.
	burst := model.Finding{
		ID:       "sec:opnsense:outbound-blocked-burst:192.168.30.184",
		Category: model.CategorySecurityEvent,
		Severity: model.SeverityDaily,
		Device:   "chief-tui-opn",
		Title:    "Repeated blocked DNS egress",
	}
	if _, _, err := st.RecordEventFinding(burst, t0, DefaultUrgentReminder); err != nil {
		t.Fatal(err)
	}
	_ = st.MarkSent([]string{burst.ID}, t0)

	// Other non-urgent security_event expires after 24h silently without ResolvedToSend.
	otherDailySec := model.Finding{
		ID:       "sec:opnsense:other-daily:1",
		Category: model.CategorySecurityEvent,
		Severity: model.SeverityDaily,
		Device:   "chief-tui-opn",
		Title:    "Transient daily security event",
	}
	if _, _, err := st.RecordEventFinding(otherDailySec, t0, DefaultUrgentReminder); err != nil {
		t.Fatal(err)
	}
	_ = st.MarkSent([]string{otherDailySec.ID}, t0)

	res, err = st.Reconcile([]model.Finding{dailyFinding}, true, t0.Add(25*time.Hour), DefaultUrgentReminder)
	if err != nil {
		t.Fatal(err)
	}
	if len(res.ResolvedToSend) != 0 {
		t.Fatalf("expected silent resolution without ResolvedToSend, got %+v", res.ResolvedToSend)
	}
	snap := st.SnapshotCopy()
	if snap.Findings[burst.ID].Status != model.StatusResolved || snap.Findings[otherDailySec.ID].Status != model.StatusResolved {
		t.Fatalf("expected daily security events resolved, got burst=%s other=%s",
			snap.Findings[burst.ID].Status, snap.Findings[otherDailySec.ID].Status)
	}
}

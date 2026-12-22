package state

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"faragao.net/netwatch/internal/model"
)

const (
	DefaultUrgentReminder   = 24 * time.Hour
	DefaultDailyReminder    = 7 * 24 * time.Hour
	DefaultDailyEventExpire = 24 * time.Hour
)

// Store provides atomic JSON persistence and concurrency-safe finding lifecycle operations.
type Store struct {
	mu              sync.Mutex
	path            string
	data            model.State
	lastSyslogFlush time.Time
}

// ReconcileResult partitions evaluated findings into email delivery buckets without prematurely
// advancing notification timestamps before SMTP delivery succeeds.
type ReconcileResult struct {
	UrgentToSend     []model.TrackedFinding
	DailyCandidates  []model.TrackedFinding
	DailyOpen        []model.TrackedFinding
	DigestCandidates []model.TrackedFinding
	ResolvedToSend   []model.TrackedFinding
}

// Load reads state from path, or initializes an empty store if the file does not yet exist.
func Load(path string) (*Store, error) {
	s := &Store{
		path: path,
		data: emptyState(),
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return s, nil
		}
		return nil, fmt.Errorf("read state %s: %w", path, err)
	}
	if len(strings.TrimSpace(string(raw))) == 0 {
		return s, nil
	}
	var st model.State
	if err := json.Unmarshal(raw, &st); err != nil {
		return nil, fmt.Errorf("decode state %s: %w", path, err)
	}
	if st.FeedStatus == nil {
		st.FeedStatus = make(map[string]model.FeedStatus)
	}
	if st.FleetDevices == nil {
		st.FleetDevices = make(map[string]model.FleetDevicePosture)
	}
	if st.BackupJobs == nil {
		st.BackupJobs = make(map[string]model.BackupJobStatus)
	}
	if st.ApplianceBackups == nil {
		st.ApplianceBackups = make(map[string]model.ApplianceBackupStatus)
	}
	if st.Findings == nil {
		st.Findings = make(map[string]*model.TrackedFinding)
	}
	if st.Syslog.TopBlockedPorts == nil {
		st.Syslog.TopBlockedPorts = make(map[string]int64)
	}
	s.data = st
	return s, nil
}

func emptyState() model.State {
	return model.State{
		FleetDevices:     make(map[string]model.FleetDevicePosture),
		BackupJobs:       make(map[string]model.BackupJobStatus),
		ApplianceBackups: make(map[string]model.ApplianceBackupStatus),
		Syslog: model.SyslogStats{
			TopBlockedPorts: make(map[string]int64),
		},
		FeedStatus: make(map[string]model.FeedStatus),
		Findings:   make(map[string]*model.TrackedFinding),
	}
}

// Save atomically persists state to disk with mode 0600.
func (s *Store) Save() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.saveLocked()
}

func (s *Store) saveLocked() error {
	if s.path == "" {
		return nil
	}
	dir := filepath.Dir(s.path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("mkdir %s: %w", dir, err)
	}
	raw, err := json.MarshalIndent(s.data, "", "  ")
	if err != nil {
		return fmt.Errorf("encode state: %w", err)
	}
	raw = append(raw, '\n')
	tmp, err := os.CreateTemp(dir, ".netwatch-state-*.tmp")
	if err != nil {
		return fmt.Errorf("create temp state: %w", err)
	}
	tmpName := tmp.Name()
	cleanup := func() {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
	}
	if err := tmp.Chmod(0o600); err != nil {
		cleanup()
		return err
	}
	if _, err := tmp.Write(raw); err != nil {
		cleanup()
		return err
	}
	if err := tmp.Sync(); err != nil {
		cleanup()
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	return os.Rename(tmpName, s.path)
}

// SnapshotCopy returns a safe value copy of persisted state for read-only reporting.
func (s *Store) SnapshotCopy() model.State {
	s.mu.Lock()
	defer s.mu.Unlock()
	raw, err := json.Marshal(s.data)
	if err != nil {
		return s.data
	}
	var cp model.State
	_ = json.Unmarshal(raw, &cp)
	if cp.FeedStatus == nil {
		cp.FeedStatus = make(map[string]model.FeedStatus)
	}
	if cp.FleetDevices == nil {
		cp.FleetDevices = make(map[string]model.FleetDevicePosture)
	}
	if cp.BackupJobs == nil {
		cp.BackupJobs = make(map[string]model.BackupJobStatus)
	}
	if cp.ApplianceBackups == nil {
		cp.ApplianceBackups = make(map[string]model.ApplianceBackupStatus)
	}
	if cp.Findings == nil {
		cp.Findings = make(map[string]*model.TrackedFinding)
	}
	if cp.Syslog.TopBlockedPorts == nil {
		cp.Syslog.TopBlockedPorts = make(map[string]int64)
	}
	return cp
}

// RecordFleetDevices merges live fleet version reports pushed by maui without overwriting empty static fields.
func (s *Store) RecordFleetDevices(devices []model.FleetDevicePosture, now time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.data.FleetDevices == nil {
		s.data.FleetDevices = make(map[string]model.FleetDevicePosture)
	}
	for _, incoming := range devices {
		id := strings.TrimSpace(incoming.Device)
		if id == "" {
			continue
		}
		cur := s.data.FleetDevices[id]
		cur.Device = id
		if incoming.Role != "" {
			cur.Role = incoming.Role
		}
		if incoming.Vendor != "" {
			cur.Vendor = incoming.Vendor
		}
		if incoming.Product != "" {
			cur.Product = incoming.Product
		}
		if incoming.RunningVersion != "" {
			cur.RunningVersion = incoming.RunningVersion
		}
		if incoming.KernelVersion != "" {
			cur.KernelVersion = incoming.KernelVersion
		}
		if incoming.VersionSource != "" {
			cur.VersionSource = incoming.VersionSource
		}
		if incoming.UpdateChannel != "" {
			cur.UpdateChannel = incoming.UpdateChannel
		}
		if incoming.Cadence != "" {
			cur.Cadence = incoming.Cadence
		}
		if incoming.AvailableVersion != "" {
			cur.AvailableVersion = incoming.AvailableVersion
		}
		if incoming.SNMPUpgradeAvailable != 0 {
			cur.SNMPUpgradeAvailable = incoming.SNMPUpgradeAvailable
		}
		if incoming.UpgradeLastResult != "" {
			cur.UpgradeLastResult = incoming.UpgradeLastResult
		}
		if incoming.UpgradeLastRun != "" {
			cur.UpgradeLastRun = incoming.UpgradeLastRun
		}
		if !incoming.LastCheckedAt.IsZero() {
			cur.LastCheckedAt = incoming.LastCheckedAt
		} else {
			cur.LastCheckedAt = now
		}
		s.data.FleetDevices[id] = cur
	}
	s.data.LastUpdated = now
	return s.saveLocked()
}

// RecordBackups merges backup job execution/verify statuses and offline appliance backup manifests,
// preserving prior LastSuccessAt and LastVerifyAt timestamps across failed runs.
func (s *Store) RecordBackups(jobs []model.BackupJobStatus, appliances []model.ApplianceBackupStatus, now time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.data.BackupJobs == nil {
		s.data.BackupJobs = make(map[string]model.BackupJobStatus)
	}
	if s.data.ApplianceBackups == nil {
		s.data.ApplianceBackups = make(map[string]model.ApplianceBackupStatus)
	}

	for _, incoming := range jobs {
		job := strings.TrimSpace(incoming.Job)
		target := strings.TrimSpace(incoming.Target)
		if job == "" || target == "" {
			continue
		}
		key := job + ":" + target
		cur := s.data.BackupJobs[key]
		cur.Job = job
		cur.Target = target
		if h := strings.TrimSpace(incoming.Host); h != "" {
			cur.Host = h
		}
		if incoming.MaxAgeHours > 0 {
			cur.MaxAgeHours = incoming.MaxAgeHours
		}
		if incoming.RepoBytes > 0 {
			cur.RepoBytes = incoming.RepoBytes
		}
		if incoming.StagedBytes > 0 {
			cur.StagedBytes = incoming.StagedBytes
		}

		// Verify-only updates omit LastRunAt so prior LastRunAt/LastOK/LastSuccessAt stay intact.
		if !incoming.LastRunAt.IsZero() || incoming.LastVerifyAt.IsZero() {
			runAt := incoming.LastRunAt
			if runAt.IsZero() {
				runAt = now
			}
			cur.LastRunAt = runAt
			cur.LastOK = incoming.LastOK
			cur.LastError = strings.TrimSpace(incoming.LastError)
			if incoming.DurationSec > 0 {
				cur.DurationSec = incoming.DurationSec
			}
			if !incoming.LastSuccessAt.IsZero() {
				cur.LastSuccessAt = incoming.LastSuccessAt
			} else if incoming.LastOK {
				cur.LastSuccessAt = runAt
			}
			if sid := strings.TrimSpace(incoming.SnapshotID); sid != "" {
				cur.SnapshotID = sid
			}
		}

		if !incoming.LastVerifyAt.IsZero() {
			cur.LastVerifyAt = incoming.LastVerifyAt
			cur.LastVerifyOK = incoming.LastVerifyOK
			cur.LastVerifyErr = strings.TrimSpace(incoming.LastVerifyErr)
		}

		s.data.BackupJobs[key] = cur
	}

	for _, app := range appliances {
		dev := strings.TrimSpace(app.Device)
		if dev == "" {
			continue
		}
		app.Device = dev
		if prev, ok := s.data.ApplianceBackups[dev]; ok && app.MaxAgeDays <= 0 && prev.MaxAgeDays > 0 {
			app.MaxAgeDays = prev.MaxAgeDays
		}
		s.data.ApplianceBackups[dev] = app
	}

	s.data.LastUpdated = now
	return s.saveLocked()
}

// RecordSnapshot persists the latest firewall snapshot and optional updated feed statuses.
func (s *Store) RecordSnapshot(snap *model.OPNsenseSnapshot, feeds map[string]model.FeedStatus, now time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if snap != nil {
		cp := *snap
		s.data.LatestSnapshot = &cp
		if s.data.BaselineExposure == nil && snap.AuditOK {
			s.data.BaselineExposure = cloneSortedExposure(snap.Exposure)
		}
	}
	if feeds != nil {
		s.data.FeedStatus = feeds
	}
	s.data.LastUpdated = now
	return s.saveLocked()
}

// AcceptBaseline promotes the latest snapshot's WAN pass/NAT exposure to the approved baseline
// and immediately resolves any open sec:opnsense:exposure-drift finding.
func (s *Store) AcceptBaseline(now time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.data.LatestSnapshot == nil {
		return errors.New("cannot accept baseline before an OPNsense snapshot is stored")
	}
	t := now.UTC()
	s.data.BaselineExposure = cloneSortedExposure(s.data.LatestSnapshot.Exposure)
	if tf, ok := s.data.Findings["sec:opnsense:exposure-drift"]; ok && tf != nil && tf.Status != model.StatusResolved {
		tf.Status = model.StatusResolved
		tf.ResolvedAt = &t
		tf.LastSeen = t
	}
	s.data.LastUpdated = t
	return s.saveLocked()
}

// SetMaintenance enables or clears a declared maintenance window suppressing unplanned change alerts.
func (s *Store) SetMaintenance(until *time.Time, note string, now time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if until == nil {
		s.data.MaintenanceUntil = nil
		s.data.MaintenanceNote = ""
	} else {
		u := until.UTC()
		s.data.MaintenanceUntil = &u
		s.data.MaintenanceNote = strings.TrimSpace(note)
	}
	s.data.LastUpdated = now
	return s.saveLocked()
}

// IsMaintenanceActive reports whether a declared maintenance window covers now.
func (s *Store) IsMaintenanceActive(now time.Time) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.data.MaintenanceUntil != nil && now.Before(*s.data.MaintenanceUntil)
}

// RecordSyslogStats updates syslog freshness and digest counters, throttling disk writes to flushInterval.
func (s *Store) RecordSyslogStats(now time.Time, wanBlockedIn, internalOutBlocked, expectedAdmin, idsUrgent, idsDigest int64, blockedPort string, flushInterval time.Duration) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.data.Syslog.TopBlockedPorts == nil {
		s.data.Syslog.TopBlockedPorts = make(map[string]int64)
	}
	if s.data.Syslog.LastReset.IsZero() {
		s.data.Syslog.LastReset = now
	}
	s.data.Syslog.LastReceived = now
	s.data.Syslog.TotalReceived++
	s.data.Syslog.WANBlockedIn += wanBlockedIn
	s.data.Syslog.InternalOutboundBlocked += internalOutBlocked
	s.data.Syslog.ExpectedAdminLogins += expectedAdmin
	s.data.Syslog.IDSAlertsUrgent += idsUrgent
	s.data.Syslog.IDSAlertsDigest += idsDigest
	if bp := strings.TrimSpace(blockedPort); bp != "" {
		s.data.Syslog.TopBlockedPorts[bp]++
		pruneTopPorts(s.data.Syslog.TopBlockedPorts, 64)
	}
	if flushInterval <= 0 || s.lastSyslogFlush.IsZero() || now.Sub(s.lastSyslogFlush) >= flushInterval {
		s.lastSyslogFlush = now
		s.data.LastUpdated = now
		return s.saveLocked()
	}
	return nil
}

// RecordEventFinding persists an event-driven finding (real or synthetic), applies deduplication/reminder
// rules, and returns whether an immediate urgent email should be sent.
func (s *Store) RecordEventFinding(f model.Finding, now time.Time, urgentReminder time.Duration) (model.TrackedFinding, bool, error) {
	if urgentReminder <= 0 {
		urgentReminder = DefaultUrgentReminder
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	if f.FirstSeen.IsZero() {
		f.FirstSeen = now
	}
	f.LastSeen = now

	tf, exists := s.data.Findings[f.ID]
	if !exists || tf.Status == model.StatusResolved {
		tf = &model.TrackedFinding{
			Finding:      f,
			Status:       model.StatusOpen,
			LastSeverity: f.Severity,
		}
		tf.FirstSeen = now
		tf.LastSeen = now
		s.data.Findings[f.ID] = tf
	} else {
		prevFirst := tf.FirstSeen
		prevNotifiedCount := tf.NotifiedCount
		prevLastNotified := tf.LastNotified
		prevAckAt := tf.AcknowledgedAt
		prevAckNote := tf.AckNote
		prevStatus := tf.Status
		prevLastSev := tf.LastSeverity

		tf.Finding = f
		tf.FirstSeen = prevFirst
		tf.LastSeen = now
		tf.NotifiedCount = prevNotifiedCount
		tf.LastNotified = prevLastNotified
		tf.AcknowledgedAt = prevAckAt
		tf.AckNote = prevAckNote
		tf.Status = prevStatus
		tf.LastSeverity = prevLastSev
	}

	shouldSend := false
	if f.Severity == model.SeverityUrgent && tf.Status != model.StatusAcked {
		escalated := tf.LastSeverity != model.SeverityUrgent && tf.NotifiedCount > 0
		neverSent := tf.NotifiedCount == 0
		reminderDue := tf.Status == model.StatusOpen && !tf.LastNotified.IsZero() && now.Sub(tf.LastNotified) >= urgentReminder
		shouldSend = neverSent || escalated || reminderDue
	}

	s.data.LastUpdated = now
	if err := s.saveLocked(); err != nil {
		return model.TrackedFinding{}, false, err
	}
	return *tf, shouldSend, nil
}

// ResolveFinding marks any active tracked finding resolved (used for manual/event closures).
func (s *Store) ResolveFinding(id string, now time.Time) (*model.TrackedFinding, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	tf, ok := s.data.Findings[id]
	if !ok {
		return nil, fmt.Errorf("finding %q not found", id)
	}
	if tf.Status == model.StatusResolved {
		cp := *tf
		return &cp, nil
	}
	t := now
	tf.Status = model.StatusResolved
	tf.ResolvedAt = &t
	tf.LastSeen = now
	s.data.LastUpdated = now
	if err := s.saveLocked(); err != nil {
		return nil, err
	}
	cp := *tf
	return &cp, nil
}

// RecordFeedStatuses persists refreshed external feed statuses.
func (s *Store) RecordFeedStatuses(feeds map[string]model.FeedStatus, now time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.data.FeedStatus = feeds
	s.data.LastUpdated = now
	return s.saveLocked()
}

// RecordHeartbeat saves the outcome of a Healthchecks.io ping attempt.
func (s *Store) RecordHeartbeat(ok bool, errMsg string, now time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if ok {
		s.data.LastHeartbeatOK = now
		s.data.LastHeartbeatErr = ""
	} else {
		s.data.LastHeartbeatErr = errMsg
	}
	s.data.LastUpdated = now
	return s.saveLocked()
}

// MarkDailySent records when the daily grouped security notice was emailed.
func (s *Store) MarkDailySent(now time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.data.LastDailySent = now
	s.data.LastUpdated = now
	return s.saveLocked()
}

// MarkDigestSent records when the weekly digest was emailed.
func (s *Store) MarkDigestSent(now time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.data.LastDigestSent = now
	s.data.LastUpdated = now
	return s.saveLocked()
}

// Reconcile merges active evaluated findings against tracked state, deduplicates notifications,
// enforces reminder intervals, and resolves absent findings ONLY on a clean recheck.
func (s *Store) Reconcile(findings []model.Finding, cleanRecheck bool, now time.Time, urgentReminder time.Duration) (ReconcileResult, error) {
	return s.ReconcileWithReminders(findings, cleanRecheck, now, urgentReminder, DefaultDailyReminder)
}

// ReconcileWithReminders merges active evaluated findings against tracked state with configurable
// urgent and daily reminder intervals.
func (s *Store) ReconcileWithReminders(findings []model.Finding, cleanRecheck bool, now time.Time, urgentReminder, dailyReminder time.Duration) (ReconcileResult, error) {
	if urgentReminder <= 0 {
		urgentReminder = DefaultUrgentReminder
	}
	if dailyReminder <= 0 {
		dailyReminder = DefaultDailyReminder
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	var res ReconcileResult
	active := make(map[string]struct{}, len(findings))

	for _, f := range findings {
		if f.Synthetic {
			continue // synthetic tests stay isolated unless explicitly stored via TrackSynthetic
		}
		active[f.ID] = struct{}{}
		tf, exists := s.data.Findings[f.ID]
		if !exists || tf.Status == model.StatusResolved {
			tf = &model.TrackedFinding{
				Finding:      f,
				Status:       model.StatusOpen,
				LastSeverity: f.Severity,
			}
			tf.FirstSeen = now
			tf.LastSeen = now
			s.data.Findings[f.ID] = tf
		} else {
			prevFirst := tf.FirstSeen
			prevNotifiedCount := tf.NotifiedCount
			prevLastNotified := tf.LastNotified
			prevAckAt := tf.AcknowledgedAt
			prevAckNote := tf.AckNote
			prevStatus := tf.Status
			prevLastSev := tf.LastSeverity

			tf.Finding = f
			tf.FirstSeen = prevFirst
			tf.LastSeen = now
			tf.NotifiedCount = prevNotifiedCount
			tf.LastNotified = prevLastNotified
			tf.AcknowledgedAt = prevAckAt
			tf.AckNote = prevAckNote
			tf.Status = prevStatus
			tf.LastSeverity = prevLastSev
		}

		switch f.Severity {
		case model.SeverityUrgent:
			escalated := tf.LastSeverity != model.SeverityUrgent && tf.NotifiedCount > 0
			neverSent := tf.NotifiedCount == 0
			reminderDue := tf.Status == model.StatusOpen && !tf.LastNotified.IsZero() && now.Sub(tf.LastNotified) >= urgentReminder
			if neverSent || escalated || reminderDue {
				res.UrgentToSend = append(res.UrgentToSend, *tf)
			}
		case model.SeverityDaily:
			if tf.Status != model.StatusAcked {
				res.DailyOpen = append(res.DailyOpen, *tf)
				if isDailyDue(tf, now, dailyReminder) {
					res.DailyCandidates = append(res.DailyCandidates, *tf)
				}
			}
		case model.SeverityDigest:
			res.DigestCandidates = append(res.DigestCandidates, *tf)
		}
	}

	var ids []string
	for id := range s.data.Findings {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, id := range ids {
		tf := s.data.Findings[id]
		if tf.Synthetic {
			continue
		}
		if tf.Category == model.CategorySecurityEvent {
			if tf.Status == model.StatusOpen && tf.Severity == model.SeverityDaily {
				if strings.HasPrefix(tf.ID, "sec:opnsense:outbound-blocked-burst:") || now.Sub(tf.LastSeen) >= DefaultDailyEventExpire {
					t := now
					tf.Status = model.StatusResolved
					tf.ResolvedAt = &t
				} else if _, inActive := active[id]; !inActive {
					res.DailyOpen = append(res.DailyOpen, *tf)
					if isDailyDue(tf, now, dailyReminder) {
						res.DailyCandidates = append(res.DailyCandidates, *tf)
					}
				}
			}
			continue
		}
		if tf.Category != model.CategoryBackup && !cleanRecheck {
			continue
		}
		if tf.Status != model.StatusOpen && tf.Status != model.StatusAcked {
			continue
		}
		if _, stillActive := active[id]; stillActive {
			continue
		}
		t := now
		tf.Status = model.StatusResolved
		tf.ResolvedAt = &t
		tf.LastSeen = now
		if tf.NotifiedCount > 0 {
			res.ResolvedToSend = append(res.ResolvedToSend, *tf)
		}
	}

	s.data.LastUpdated = now
	return res, s.saveLocked()
}

// MarkSent records confirmed email delivery for the provided finding IDs.
func (s *Store) MarkSent(ids []string, sentAt time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, id := range ids {
		if tf, ok := s.data.Findings[id]; ok {
			tf.NotifiedCount++
			tf.LastNotified = sentAt
			tf.LastSeverity = tf.Severity
		}
	}
	s.data.LastUpdated = sentAt
	return s.saveLocked()
}

func isDailyDue(tf *model.TrackedFinding, now time.Time, dailyReminder time.Duration) bool {
	neverSent := tf.NotifiedCount == 0
	escalated := tf.LastSeverity != model.SeverityDaily && tf.NotifiedCount > 0
	reminderDue := !tf.LastNotified.IsZero() && now.Sub(tf.LastNotified) >= dailyReminder
	return neverSent || escalated || reminderDue
}

// Ack marks an active finding acknowledged (suppressing urgent reminders without closing it).
func (s *Store) Ack(id, note string, now time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	tf, ok := s.data.Findings[id]
	if !ok {
		return fmt.Errorf("finding %q not found", id)
	}
	if tf.Status == model.StatusResolved {
		return fmt.Errorf("finding %q is already resolved", id)
	}
	tf.Status = model.StatusAcked
	t := now
	tf.AcknowledgedAt = &t
	tf.AckNote = strings.TrimSpace(note)
	s.data.LastUpdated = now
	return s.saveLocked()
}

// UpsertSynthetic stores or updates a synthetic test finding separately from real OPNsense IDs.
func (s *Store) UpsertSynthetic(f model.Finding, now time.Time) (*model.TrackedFinding, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	f.Synthetic = true
	if !strings.HasPrefix(f.ID, "synthetic:") {
		f.ID = "synthetic:" + f.ID
	}
	tf, exists := s.data.Findings[f.ID]
	if !exists || tf.Status == model.StatusResolved {
		tf = &model.TrackedFinding{
			Finding:      f,
			Status:       model.StatusOpen,
			LastSeverity: f.Severity,
		}
		tf.FirstSeen = now
		tf.LastSeen = now
		s.data.Findings[f.ID] = tf
	} else {
		tf.LastSeen = now
	}
	s.data.LastUpdated = now
	if err := s.saveLocked(); err != nil {
		return nil, err
	}
	cp := *tf
	return &cp, nil
}

// ResolveSynthetic closes a synthetic test finding when simulating clean recheck closure.
func (s *Store) ResolveSynthetic(id string, now time.Time) (*model.TrackedFinding, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !strings.HasPrefix(id, "synthetic:") {
		id = "synthetic:" + id
	}
	tf, ok := s.data.Findings[id]
	if !ok {
		return nil, fmt.Errorf("synthetic finding %q not found", id)
	}
	t := now
	tf.Status = model.StatusResolved
	tf.ResolvedAt = &t
	tf.LastSeen = now
	s.data.LastUpdated = now
	if err := s.saveLocked(); err != nil {
		return nil, err
	}
	cp := *tf
	return &cp, nil
}

// CleanupSynthetic removes all synthetic test entries from state.
func (s *Store) CleanupSynthetic(now time.Time) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	removed := 0
	for id, tf := range s.data.Findings {
		if tf.Synthetic || strings.HasPrefix(id, "synthetic:") {
			delete(s.data.Findings, id)
			removed++
		}
	}
	s.data.LastUpdated = now
	return removed, s.saveLocked()
}

// DeleteSynthetic removes one synthetic entry by ID without disturbing other drills.
func (s *Store) DeleteSynthetic(id string, now time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !strings.HasPrefix(id, "synthetic:") {
		id = "synthetic:" + id
	}
	if tf, ok := s.data.Findings[id]; ok && (tf.Synthetic || strings.HasPrefix(id, "synthetic:")) {
		delete(s.data.Findings, id)
		s.data.LastUpdated = now
		return s.saveLocked()
	}
	return nil
}

func cloneSortedExposure(ex model.ExposureSummary) *model.ExposureSummary {
	pass := append([]string(nil), ex.WANPassRules...)
	rdr := append([]string(nil), ex.WANRDRRules...)
	sort.Strings(pass)
	sort.Strings(rdr)
	return &model.ExposureSummary{
		WANInterface: ex.WANInterface,
		WANPassRules: pass,
		WANRDRRules:  rdr,
	}
}

func pruneTopPorts(ports map[string]int64, maxKeys int) {
	if len(ports) <= maxKeys {
		return
	}
	type kv struct {
		k string
		v int64
	}
	items := make([]kv, 0, len(ports))
	for k, v := range ports {
		items = append(items, kv{k: k, v: v})
	}
	sort.Slice(items, func(i, j int) bool {
		if items[i].v != items[j].v {
			return items[i].v > items[j].v
		}
		return items[i].k < items[j].k
	})
	for i := maxKeys; i < len(items); i++ {
		delete(ports, items[i].k)
	}
}

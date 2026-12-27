package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestRollingWindowsPoolSamplesAndCosts(t *testing.T) {
	h := newHistory(time.Date(2026, 1, 3, 0, 0, 0, 0, time.UTC))
	for _, i := range []int{0, 6, 7, 13} {
		h[i].Orchestrator.Sessions = 1
		h[i].Orchestrator.PlannerTurns = 1
		h[i].Orchestrator.RecordedCostUSD = float64(i + 1)
	}
	h[0].Orchestrator.FinalEvidence.Checks = map[string]int{"passed": 1}
	h[6].Orchestrator.FinalEvidence.Checks = map[string]int{"failed": 9}
	h[0].Orchestrator.PlanToExec = TransitionSummary{Count: 1, CacheRead: 10}
	h[6].Orchestrator.PlanToExec = TransitionSummary{Count: 1, Input: 70, CacheWrite: 20}
	h[0].model = economics{Blocks: 1, Observed: 1, Direct90: 1.2, Direct95: 1.1, Direct98: 0.9}
	h[6].model = economics{Blocks: 1, Excluded: 1, Observed: 2, Direct90: 2.2, Direct95: 2, Direct98: 1.9}
	got := h.trends()
	for _, part := range []string{"2025-12-28 – 2026-01-03 | 2025-12-21 – 2025-12-27", "2/7 | 2/7", "Passing / executed final checks | 1/10 (10.0%) | —", "Planner → Executor cache | 10.0% | —", "Recorded total (USD) | 8.00 | 22.00", "Latest 7 days | 2 / 1 | 3.000 | 3.100 | +0.400 / +0.100 / -0.200", "Prior 7 days | 0 / 0 | —"} {
		if !strings.Contains(got, part) {
			t.Errorf("missing %q in %s", part, got)
		}
	}
}

func TestHistoryMatchesSeparateAuditsAcrossDSTAndSwitches(t *testing.T) {
	loc, err := time.LoadLocation("America/Denver")
	if err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 11, 3, 0, 0, 0, 0, loc)
	h := newHistory(now)
	dir := t.TempDir()
	var log strings.Builder
	log.WriteString(`{"type":"model_change","timestamp":"2026-10-01T00:00:00Z","modelId":"orchestrator","provider":"pi"}` + "\n")
	for i := 14; i >= 0; i-- {
		at := now.AddDate(0, 0, -i)
		fmt.Fprintf(&log, `{"type":"message","timestamp":"%s","message":{"role":"user","content":"hello"}}`+"\n", at.Add(-time.Minute).Format(time.RFC3339))
		fmt.Fprintf(&log, `{"type":"message","timestamp":"%s","message":{"role":"assistant","model":"gemini-4-neon","usage":{"cost":{"total":%d}}}}`+"\n", at.Format(time.RFC3339), i+1)
		fmt.Fprintf(&log, `{"type":"usage","timestamp":"%s","kind":"next-step","usage":{"cost":{"total":0.1}}}`+"\n", at.Add(time.Minute).Format(time.RFC3339))
	}
	log.WriteString(`{"type":"model_change","timestamp":"2026-11-03T08:00:00Z","modelId":"other"}` + "\n")
	fmt.Fprintf(&log, `{"type":"message","timestamp":"2026-11-03T09:00:00Z","message":{"role":"assistant","timestamp":%d,"model":"gemini-4-neon","usage":{"cost":{"total":900}}}}`+"\n", now.Add(90*time.Minute).UnixMilli())
	if err := os.WriteFile(filepath.Join(dir, "test.jsonl"), []byte(log.String()), 0600); err != nil {
		t.Fatal(err)
	}
	opts := auditOptions{Scorecard: true, Now: now, Date: h[0].Date, SessionsDir: dir, history: h}
	if _, err := runAudit(opts); err != nil {
		t.Fatal(err)
	}
	opts.history = nil
	for i, d := range h {
		opts.Date = d.Date
		r, err := runAudit(opts)
		if err != nil {
			t.Fatal(err)
		}
		got, want := d.Orchestrator, r.Orchestrator
		if got.MainCostUSD != float64(i+1) || got.MainCostUSD != want.MainCostUSD || got.RecordedCostUSD != want.RecordedCostUSD || got.BackgroundCostUSD != 0.1 || got.UserMessages != want.UserMessages || got.SwitchesAway != want.SwitchesAway {
			t.Fatalf("day %s: recorded %v vs %v, users %d vs %d, switches %d vs %d", d.Date, got.RecordedCostUSD, want.RecordedCostUSD, got.UserMessages, want.UserMessages, got.SwitchesAway, want.SwitchesAway)
		}
	}
}

func TestRegressionThresholdAndCoverage(t *testing.T) {
	h := newHistory(time.Date(2026, 12, 21, 0, 0, 0, 0, time.UTC))
	h[0].Orchestrator.FinalEvidence.Checks = map[string]int{"passed": 4, "failed": 1}
	h[1].Orchestrator.FinalEvidence.Checks = map[string]int{"passed": 18, "failed": 2}
	h[0].Orchestrator.PlanToExec = TransitionSummary{Count: 5, Input: 20, CacheRead: 80}
	h[7].Orchestrator.PlanToExec = TransitionSummary{Count: 15, Input: 10, CacheRead: 90}
	h[0].Orchestrator.ExecToPlan = TransitionSummary{Count: 5, Input: 100}
	h[1].Orchestrator.ExecToPlan = TransitionSummary{Count: 14, CacheRead: 100}
	h[8].Orchestrator.ExecToPlan = TransitionSummary{Count: 50, CacheRead: 100}
	body, alerts := h.regressions()
	if len(alerts) != 2 || !strings.Contains(body, "80.0% vs 90.0% (-10.0 pp") || !strings.Contains(body, "insufficient samples (5 vs 14)") {
		t.Fatal(body, alerts)
	}
	h[0].Orchestrator.FinalEvidence.Checks = map[string]int{"missing": 4}
	h[0].Orchestrator.PlanToExec.CacheRead = 81
	h[0].Orchestrator.PlanToExec.Input = 19
	if body, alerts := h.regressions(); len(alerts) != 0 {
		t.Fatal(body)
	}
}

func TestAlertsArePrivateDeduplicatedAndRetryable(t *testing.T) {
	dir := t.TempDir()
	const day = "2026-12-20"
	alerts := []string{"Verification pass rate fell", "Executor entry cache fell"}
	failed := errors.New("unavailable")
	if err := notifyOnce(dir, day, alerts, func(string, string) error { return failed }); !errors.Is(err, failed) {
		t.Fatal(err)
	}
	var sends atomic.Int32
	var wg sync.WaitGroup
	for range 5 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if err := notifyOnce(dir, day, alerts, func(title, body string) error {
				sends.Add(1)
				if !strings.Contains(title, day) || body != strings.Join(alerts, "\n") {
					t.Errorf("unexpected notification: %q %q", title, body)
				}
				return nil
			}); err != nil {
				t.Error(err)
			}
		}()
	}
	wg.Wait()
	if sends.Load() != 1 {
		t.Fatalf("sent %d times", sends.Load())
	}
	if fi, err := os.Stat(filepath.Join(dir, ".notified-"+day)); err != nil || fi.Mode().Perm() != 0600 {
		t.Fatal(fi, err)
	}
	if err := notifyOnce(dir, "2026-12-21", nil, nil); err != nil {
		t.Fatal(err)
	}
}

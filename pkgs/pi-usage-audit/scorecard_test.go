package main

import (
	"bytes"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestScorecardLocalDayPrivacyAndReruns(t *testing.T) {
	dir := t.TempDir()
	// Just after the spring transition: subtracting 24 hours would give March 7.
	zone, err := time.LoadLocation("America/Denver")
	if err != nil {
		t.Fatal(err)
	}
	opts := auditOptions{SessionsDir: dir, Now: time.Date(2026, 3, 9, 0, 15, 0, 0, zone)}
	log := `{"type":"session","timestamp":"2026-03-08T06:30:00Z","id":"0123abcd-private"}
{"type":"model_change","provider":"pi","modelId":"orchestrator","timestamp":"2026-03-08T06:30:01Z"}
{"type":"message","timestamp":"2026-03-08T06:59:59Z","message":{"role":"assistant","model":"gemini-4-neon","usage":{"cost":{"total":2}}}}
{"type":"message","timestamp":"2026-03-08T07:00:00Z","message":{"role":"user","content":"private prompt"}}
{"type":"message","timestamp":"2026-03-08T07:01:00Z","message":{"role":"assistant","model":"gemini-4-neon","usage":{"cost":{"total":0.2}},"content":[{"type":"toolCall","name":"bash","id":"a","arguments":{"command":"private command"}}]}}
{"type":"message","timestamp":"2026-03-08T07:02:00Z","message":{"role":"toolResult","toolCallId":"a","toolName":"bash","isError":true,"content":"private output"}}
{"type":"message","timestamp":"2026-03-08T07:02:30Z","message":{"role":"toolResult","toolCallId":"h1","toolName":"orchestrator_handoff","isError":true,"details":{"action":"execute","accepted":false,"error":"Invalid verification check(s): private path"}}}
{"type":"custom","timestamp":"2026-03-08T07:03:00Z","customType":"orchestrator.audit.v1","data":{"kind":"routing","recommendation":"isolated","actual":"planner"}}
{"type":"custom","timestamp":"2026-03-08T07:03:01Z","customType":"orchestrator.audit.v1","data":{"kind":"review","status":"insufficient"}}
{"type":"custom","timestamp":"2026-03-08T07:03:02Z","customType":"orchestrator.audit.v1","data":{"kind":"verification","status":"blocked","final":true}}
{"type":"usage","timestamp":"2026-03-08T07:04:00Z","kind":"next-step","usage":{"input":80,"cost":{"total":0.1}}}
{"type":"custom","timestamp":"2026-03-08T07:05:00Z","customType":"usage-footer:cost:v1","data":{"subagent":"private reviewer","cost":0.4}}
{"type":"message","timestamp":"2026-03-09T06:00:00Z","message":{"role":"assistant","model":"gemini-4-neon","usage":{"cost":{"total":999}}}}`
	if err := os.WriteFile(filepath.Join(dir, "private-file.jsonl"), []byte(log), 0600); err != nil {
		t.Fatal(err)
	}
	var preview bytes.Buffer
	if err := scorecard(&preview, opts, ""); err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"2026-03-08 | 2026-03-07", "Recorded total (USD) | 0.70 | 2.00", "0123abcd", "Raw tool errors | 1/1", "Final verdicts: blocked:1", "Rejected handoffs: 1/1 (100.0%) (invalid_verification:1).", "insufficient:1", "Shadow disagreements | 1/1", "Next-step: $0.10", "Inspect evidence"} {
		if !strings.Contains(preview.String(), want) {
			t.Fatalf("missing %q in %s", want, preview.String())
		}
	}
	for _, bad := range []string{"private", "999", "NaN", "Inf"} {
		if strings.Contains(preview.String(), bad) {
			t.Fatalf("unexpected %q in %s", bad, preview.String())
		}
	}
	cards := filepath.Join(t.TempDir(), "cards")
	for range 2 {
		if err := scorecard(io.Discard, opts, cards); err != nil {
			t.Fatal(err)
		}
	}
	entries, err := os.ReadDir(cards)
	if err != nil || len(entries) != 2 {
		t.Fatalf("expected exactly two files, got %v, %v", entries, err)
	}
	for _, name := range []string{"2026-03-08.md", "latest.md"} {
		path := filepath.Join(cards, name)
		got, err := os.ReadFile(path)
		if err != nil || !bytes.Equal(got, preview.Bytes()) {
			t.Fatalf("%s differs from preview: %v", name, err)
		}
		if fi, err := os.Stat(path); err != nil || fi.Mode().Perm() != 0600 {
			t.Fatalf("not private: %v %v", fi, err)
		}
	}
	opts.Date = "2026-03-07"
	if err := scorecard(io.Discard, opts, cards); err != nil {
		t.Fatal(err)
	}
	opts.SessionsDir = filepath.Join(dir, "unavailable")
	opts.Date = ""
	if err := scorecard(io.Discard, opts, cards); err == nil {
		t.Fatal("expected missing source error")
	}
	if data, err := os.ReadFile(filepath.Join(cards, "latest.md")); err != nil || !bytes.Equal(data, preview.Bytes()) {
		t.Fatal("backfill or failed scan overwrote latest")
	}
}

func TestScorecardPreviewAndArchiveBoundaries(t *testing.T) {
	now := time.Date(2026, 12, 21, 20, 0, 0, 0, time.UTC)
	opts := auditOptions{SessionsDir: t.TempDir(), Now: now, Date: "2026-12-21"}
	var out bytes.Buffer
	if err := scorecard(&out, opts, ""); err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"in progress", "No Orchestrator model calls", "Passing / executed final checks | — | —", "not logged"} {
		if !strings.Contains(out.String(), want) {
			t.Fatalf("missing %q in %s", want, out.String())
		}
	}
	for _, date := range []string{"2026-12-21", "2026-12-22", "not-a-date"} {
		opts.Date = date
		if err := scorecard(io.Discard, opts, t.TempDir()); err == nil {
			t.Errorf("accepted %q for archive", date)
		}
	}
	opts.Date, opts.Session = "2026-12-20", "partial"
	if err := scorecard(io.Discard, opts, t.TempDir()); err == nil {
		t.Error("accepted filtered archive")
	}
}

func TestGuardBlocksGapBucketsAndScorecardSignals(t *testing.T) {
	if got := gapBucket(1); got != "1-2" {
		t.Fatalf("gapBucket(1) = %q, want 1-2", got)
	}
	if got := gapBucket(2); got != "1-2" {
		t.Fatalf("gapBucket(2) = %q, want 1-2", got)
	}
	if got := gapBucket(4); got != "3-5" {
		t.Fatalf("gapBucket(4) = %q, want 3-5", got)
	}
	if got := gapBucket(6); got != "6+" {
		t.Fatalf("gapBucket(6) = %q, want 6+", got)
	}

	cases := []struct {
		tool, content, want string
	}{
		{"elevate", "Orchestrator blocked deployment: #1 missing", "deploy_blocked"},
		{"bash", "Planner review is read-only (do not retry mutating tools).", "review_readonly"},
		{"bash", "Blocked raw `sudo` in bash; use the `elevate` tool.", "raw_sudo"},
		{"bash", "Blocked raw `node --test` without PI_EXTENSION_NODE_MODULES", "raw_node_test"},
		{"bash", "waiting for another Nix process to finish fetching input", ""},
		{"edit", "Could not find edits[0] in foo.ts", "edit_mismatch"},
		{"bash", "Could not find edits[0] in foo.ts", ""},
		{"bash", "ordinary test failure", ""},
	}
	for _, tc := range cases {
		if got := classifyGuardBlock(tc.tool, tc.content); got != tc.want {
			t.Errorf("classifyGuardBlock(%q, %q) = %q, want %q", tc.tool, tc.content, got, tc.want)
		}
	}

	h := newHistory(time.Date(2026, 12, 24, 0, 0, 0, 0, time.UTC))
	o := &h[0].Report.Orchestrator
	o.Sessions = 1
	o.PlannerTurns, o.ExecutorTurns = 6, 18
	o.PlannerRuns, o.ExecutorRuns = 3, 2
	o.RecordedCostUSD = 10.0
	o.Background = SpendByName{"next-step": {Calls: 5, CostUSD: 2.0, ZeroCacheCalls: 1, ZeroCacheCostUSD: 0.5}}
	o.RepeatPlanToExecByGap = map[string]*TransitionSummary{
		"1-2": {Count: 2, Input: 20, CacheRead: 980, CacheHitPct: 98.0},
		"6+":  {Count: 3, Input: 900, CacheRead: 100, CacheHitPct: 10.0},
	}
	o.GuardBlocks = map[string]int{"deploy_blocked": 2, "raw_sudo": 1}

	rendered := string(renderScorecard(h, false, ""))
	for _, want := range []string{
		"| Executor share of calls | 18/24 (75.0%) |",
		"| Avg consecutive calls (Plan / Exec) | 2.0 / 9.0 |",
		"Next-step: $2.00 (20.0% of recorded spend) for 5 predictions",
		"Repeat Executor entry cache by Planner gap: 1-2 calls: 98.0% (n=2), 6+ calls: 10.0% (n=3).",
		"Preventable/guard blocks: deploy_blocked:2, raw_sudo:1.",
	} {
		if !strings.Contains(rendered, want) {
			t.Fatalf("missing %q in scorecard:\n%s", want, rendered)
		}
	}
}

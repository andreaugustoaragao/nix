package main

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestRunAuditAggregatesSessionsAndMetrics(t *testing.T) {
	dir := t.TempDir()
	sub := filepath.Join(dir, "--repo--")
	if err := os.MkdirAll(sub, 0o755); err != nil {
		t.Fatal(err)
	}

	recent := filepath.Join(sub, "2026-12-18T10-00-00-000Z_abc.jsonl")
	lines := strings.Join([]string{
		`{"type":"session","version":3,"id":"abc","cwd":"/repo"}`,
		`{"type":"message","message":{"role":"system","sections":{"project_context":"hello world","skills":"<skills/>"}}}`,
		`{"type":"custom","customType":"usage-footer:cost:v1","data":{"cost":0.25}}`,
		`{"type":"message","message":{"role":"assistant","stopReason":"toolUse","usage":{"input":1000,"output":200,"cacheRead":9000,"cacheWrite":0,"cost":{"total":0.10}},"content":[{"type":"toolCall","id":"c1","name":"bash","arguments":{"command":"git status && git diff"}},{"type":"toolCall","id":"c2","name":"edit","arguments":{"path":"a.ts"}},{"type":"toolCall","id":"c3","name":"codemode","arguments":{"code":"return 1"}}]}}`,
		`{"type":"custom","customType":"usage-footer:cost:v1","data":{"cost":0.05,"replacedCost":0.10}}`,
		`{"type":"message","message":{"role":"toolResult","toolCallId":"c1","toolName":"bash","isError":false,"content":[{"type":"text","text":"M a.ts\n[... 500 chars omitted (lines 2-10 of 20). Full output: /home/u/.local/share/pi-rs/tee/abc.log.gz ...]\n[full output: /home/u/.local/share/pi-rs/tee/abc.log.gz]"}]}}`,
		`{"type":"message","message":{"role":"toolResult","toolCallId":"c2","toolName":"edit","isError":false,"content":[{"type":"text","text":"Successfully replaced 1 block.\nChanged lines (- old, + new):\n-a\n+b"}]}}`,
		`{"type":"message","message":{"role":"toolResult","toolCallId":"c3","toolName":"codemode","isError":true,"content":[{"type":"text","text":"Script failed\nFull output: /tmp/pi-codemode-1.txt"}]}}`,
		`{"type":"compaction"}`,
	}, "\n") + "\n"
	if err := os.WriteFile(recent, []byte(lines), 0o600); err != nil {
		t.Fatal(err)
	}

	// Stale session outside 30-day window must be ignored.
	oldFile := filepath.Join(sub, "2026-01-01T00-00-00-000Z_old.jsonl")
	if err := os.WriteFile(oldFile, []byte(lines), 0o600); err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 12, 18, 12, 0, 0, 0, time.UTC)
	if err := os.Chtimes(recent, now, now); err != nil {
		t.Fatal(err)
	}
	oldTime := now.Add(-60 * 24 * time.Hour)
	if err := os.Chtimes(oldFile, oldTime, oldTime); err != nil {
		t.Fatal(err)
	}

	rep, err := runAudit(auditOptions{
		SessionsDir: dir,
		Days:        30,
		Top:         5,
		PiRsBin:     "", // deterministic unit test without PATH dependency
		Now:         now,
	})
	if err != nil {
		t.Fatalf("runAudit failed: %v", err)
	}
	if rep.Sessions != 1 {
		t.Fatalf("expected 1 recent session, got %d", rep.Sessions)
	}
	if rep.Turns != 1 || rep.Compactions != 1 {
		t.Fatalf("unexpected turns=%d compactions=%d", rep.Turns, rep.Compactions)
	}
	if rep.TotalCostUSD < 0.299 || rep.TotalCostUSD > 0.301 {
		t.Fatalf("expected cost 0.30, got %v", rep.TotalCostUSD)
	}
	if rep.Tokens.CacheHitPct < 89.9 || rep.Tokens.CacheHitPct > 90.1 {
		t.Fatalf("expected 90%% cache hit, got %v", rep.Tokens.CacheHitPct)
	}
	if rep.Bash.Calls != 1 || rep.Bash.ErgoTruncations != 1 || rep.Bash.PiRsRecoveryEmitted != 1 {
		t.Fatalf("unexpected bash summary: %+v", rep.Bash)
	}
	if rep.Codemode.Calls != 1 || rep.Codemode.Truncations != 1 {
		t.Fatalf("unexpected codemode summary: %+v", rep.Codemode)
	}
	if rep.EditDiffsInjected != 1 || rep.EditDiffChars == 0 {
		t.Fatalf("unexpected edit diff stats: count=%d chars=%d", rep.EditDiffsInjected, rep.EditDiffChars)
	}
	if rep.LatestSystemPrompt["project_context"] != len("hello world") {
		t.Fatalf("unexpected system prompt sections: %+v", rep.LatestSystemPrompt)
	}

	var buf bytes.Buffer
	renderText(&buf, rep)
	out := buf.String()
	if !strings.Contains(out, "Pi usage audit (last 30 days): 1 sessions") {
		t.Fatalf("unexpected text output:\n%s", out)
	}
	if !strings.Contains(out, "codemode") || !strings.Contains(out, "Latest system prompt:") {
		t.Fatalf("missing sections in text output:\n%s", out)
	}
}

func TestRunAuditTracksOrchestratorMetrics(t *testing.T) {
	dir := t.TempDir()
	sub := filepath.Join(dir, "--orch--")
	if err := os.MkdirAll(sub, 0o755); err != nil {
		t.Fatal(err)
	}
	sess := filepath.Join(sub, "2026-12-20T10-00-00-000Z_orch.jsonl")
	lines := strings.Join([]string{
		`{"type":"message","message":{"role":"assistant","model":"gemini-4-neon","usage":{"input":1000,"output":100,"cacheRead":9000,"cacheWrite":0,"cost":{"total":0.50}},"content":[{"type":"toolCall","id":"h1","name":"orchestrator_handoff","arguments":{"action":"execute","skipReview":false}}]}}`,
		`{"type":"message","message":{"role":"assistant","model":"gemini-4-hydrogen","usage":{"input":100000,"output":100,"cacheRead":0,"cacheWrite":0,"cost":{"total":0.20}},"content":[{"type":"toolCall","id":"h2","name":"orchestrator_handoff","arguments":{"action":"review"}}]}}`,
		`{"type":"message","message":{"role":"assistant","model":"gemini-4-neon","usage":{"input":5000,"output":100,"cacheRead":95000,"cacheWrite":0,"cost":{"total":0.30}},"content":[{"type":"toolCall","id":"h3","name":"orchestrator_handoff","arguments":{"action":"execute","skipReview":true}}]}}`,
		`{"type":"message","message":{"role":"assistant","model":"gemini-4-hydrogen","usage":{"input":100000,"output":100,"cacheRead":10000,"cacheWrite":0,"cost":{"total":0.40}},"content":[]}}`,
		`{"type":"custom_message","customType":"orchestrator.receipt.v1","details":{"kind":"auto-replan"}}`,
		`{"type":"message","message":{"role":"toolResult","toolCallId":"x1","toolName":"bash","isError":true,"content":[{"type":"text","text":"Planner phase is read-only"}]}}`,
	}, "\n") + "\n"
	if err := os.WriteFile(sess, []byte(lines), 0o600); err != nil {
		t.Fatal(err)
	}
	pureNeon := filepath.Join(sub, "2026-12-20T11-00-00-000Z_neon.jsonl")
	pureLines := `{"type":"message","message":{"role":"assistant","model":"gemini-4-neon","usage":{"input":1000,"output":100,"cacheRead":9000,"cacheWrite":0,"cost":{"total":9.99}},"content":[]}}` + "\n"
	if err := os.WriteFile(pureNeon, []byte(pureLines), 0o600); err != nil {
		t.Fatal(err)
	}

	rep, err := runAudit(auditOptions{
		SessionsDir: dir,
		Days:        30,
		Top:         5,
		Now:         time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC),
	})
	if err != nil {
		t.Fatalf("runAudit failed: %v", err)
	}
	o := rep.Orchestrator
	if o.Sessions != 1 || o.PlannerTurns != 2 || o.ExecutorTurns != 2 {
		t.Fatalf("unexpected orchestrator turns: %+v", o)
	}
	if o.PlanToExec.Count != 2 || o.ExecToPlan.Count != 1 {
		t.Fatalf("unexpected transition counts: plan->exec=%d exec->plan=%d", o.PlanToExec.Count, o.ExecToPlan.Count)
	}
	if o.PlanToExec.WastedUSD <= 0.10 {
		t.Fatalf("expected non-trivial wasted USD on 2nd plan->exec cold miss, got %v", o.PlanToExec.WastedUSD)
	}
	if o.ExecuteHandoffs != 2 || o.SkipReviewHandoffs != 1 || o.ReviewHandoffs != 1 || o.ReviewRepairs != 1 || o.AutoReplans != 1 || o.ReadOnlyBlocks != 1 {
		t.Fatalf("unexpected handoff/receipt stats: %+v", o)
	}
	var buf bytes.Buffer
	renderText(&buf, rep)
	if !strings.Contains(buf.String(), "Orchestrator (1 sessions):") {
		t.Fatalf("expected Orchestrator section in text output:\n%s", buf.String())
	}
	if len(o.Warnings) != 0 {
		t.Fatalf("expected no warnings with <5 transitions, got %+v", o.Warnings)
	}
}

func TestRunAuditWarnsOnLowPlanToExecCacheHit(t *testing.T) {
	now := time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC)

	makeSession := func(dir string, hit bool) {
		var b strings.Builder
		for i := 0; i < 5; i++ {
			b.WriteString(`{"type":"message","message":{"role":"assistant","model":"gemini-4-neon","usage":{"input":1000,"output":50,"cacheRead":9000,"cacheWrite":0,"cost":{"total":0.05}},"content":[]}}` + "\n")
			if hit {
				b.WriteString(`{"type":"message","message":{"role":"assistant","model":"gemini-4-hydrogen","usage":{"input":1000,"output":50,"cacheRead":99000,"cacheWrite":0,"cost":{"total":0.05}},"content":[]}}` + "\n")
			} else {
				b.WriteString(`{"type":"message","message":{"role":"assistant","model":"gemini-4-hydrogen","usage":{"input":90000,"output":50,"cacheRead":10000,"cacheWrite":0,"cost":{"total":0.20}},"content":[]}}` + "\n")
			}
		}
		if err := os.WriteFile(filepath.Join(dir, "2026-12-20T10-00-00-000Z_s.jsonl"), []byte(b.String()), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	lowDir := t.TempDir()
	makeSession(lowDir, false)
	lowRep, err := runAudit(auditOptions{SessionsDir: lowDir, Days: 30, Top: 5, Now: now})
	if err != nil {
		t.Fatal(err)
	}
	if len(lowRep.Orchestrator.Warnings) != 1 || !strings.Contains(lowRep.Orchestrator.Warnings[0], "plan->exec cacheHit 10.0% < 50.0% across 5 transitions") {
		t.Fatalf("expected low cacheHit warning, got %+v", lowRep.Orchestrator.Warnings)
	}
	var buf bytes.Buffer
	renderText(&buf, lowRep)
	if !strings.Contains(buf.String(), "  WARNING: plan->exec cacheHit 10.0% < 50.0% across 5 transitions") {
		t.Fatalf("expected WARNING line in rendered text:\n%s", buf.String())
	}

	warmDir := t.TempDir()
	makeSession(warmDir, true)
	warmRep, err := runAudit(auditOptions{SessionsDir: warmDir, Days: 30, Top: 5, Now: now})
	if err != nil {
		t.Fatal(err)
	}
	if len(warmRep.Orchestrator.Warnings) != 0 {
		t.Fatalf("expected no warnings for 99%% hit, got %+v", warmRep.Orchestrator.Warnings)
	}
}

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
		`{"type":"message","message":{"role":"toolResult","toolCallId":"h1","details":{"accepted":true,"action":"execute"}}}`,
		`{"type":"message","message":{"role":"assistant","model":"gemini-helium","usage":{"input":100000,"output":100,"cacheRead":0,"cacheWrite":0,"cost":{"total":0.20}},"content":[{"type":"toolCall","id":"h2","name":"orchestrator_handoff","arguments":{"action":"review"}}]}}`,
		`{"type":"message","message":{"role":"toolResult","toolCallId":"h2","details":{"accepted":true,"action":"review"}}}`,
		`{"type":"message","message":{"role":"assistant","model":"gemini-4-neon","usage":{"input":5000,"output":100,"cacheRead":95000,"cacheWrite":0,"cost":{"total":0.30}},"content":[{"type":"toolCall","id":"h3","name":"orchestrator_handoff","arguments":{"action":"execute","skipReview":true}}]}}`,
		`{"type":"message","message":{"role":"toolResult","toolCallId":"h3","details":{"accepted":true}}}`,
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
	if o.ExecuteHandoffs != 2 || o.SkipReviewHandoffs != 1 || o.ReviewHandoffs != 1 || o.ReviewReexecutes != 1 || o.ReviewRepairs != 0 || o.AutoReplans != 1 || o.ReadOnlyBlocks != 1 {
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

func fixture(t *testing.T, dir, name, data string) string {
	t.Helper()
	path := filepath.Join(dir, name+".jsonl")
	if err := os.WriteFile(path, []byte(strings.TrimSpace(data)+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func audit(t *testing.T, opts auditOptions) *Report {
	t.Helper()
	r, err := runAudit(opts)
	if err != nil {
		t.Fatal(err)
	}
	return r
}

func TestLocalDateSessionAndToolErrors(t *testing.T) {
	dir := t.TempDir()
	now := time.Date(2026, 12, 25, 12, 0, 0, 0, time.FixedZone("MST", -7*3600))
	const data = `
{"type":"session","id":"spanning","timestamp":"2026-12-21T06:55:00Z"}
{"type":"model_change","provider":"pi","modelId":"orchestrator","timestamp":"2026-12-21T06:55:01Z"}
{"type":"message","timestamp":"2026-12-21T06:59:55Z","message":{"role":"toolResult","isError":true,"toolName":"read"}}
{"type":"message","timestamp":"2026-12-21T06:59:59Z","message":{"role":"assistant","model":"gemini-4-neon","usage":{"cost":{"total":20}},"content":[{"type":"toolCall","id":"x","name":"bash","arguments":{"command":"echo test"}},{"type":"toolCall","id":"h","name":"orchestrator_handoff","arguments":{"action":"execute","skipReview":true}}]}}
{"type":"message","timestamp":"2026-12-21T07:00:00Z","message":{"role":"toolResult","toolCallId":"x","isError": true,"content":[{"type":"text","text":"failed\n  command"}]}}
{"type":"message","timestamp":"2026-12-21T07:00:01Z","message":{"role":"toolResult","toolCallId":"h","details":{"accepted":true}}}
{"type":"message","timestamp":"2026-12-21T07:00:02Z","message":{"role":"assistant","model":"gemini-helium","usage":{"input":60,"cacheRead":30,"cacheWrite":10,"cost":{"total":1,"input":0.5}},"stopReason":"stop"}}
{"type":"custom","customType":"usage-footer:cost:v1","timestamp":"2026-12-21T07:00:03Z","data":{"cost":1,"replacedCost":1}}
{"type":"compaction","timestamp":"2026-12-22T06:59:59.999Z"}
{"type":"message","timestamp":"2026-12-22T07:00:00Z","message":{"role":"assistant","model":"gemini-4-neon","usage":{"cost":{"total":10}}}}
{"type":"message","timestamp":"2026-12-22T07:00:01Z","message":{"role":"toolResult","toolName":"read","isError":true}}
{"type":"compaction"}`
	p := fixture(t, dir, "2026-12-20_selected", data)
	fixture(t, dir, "other", data)
	fixture(t, dir, "selected-too-early", `{"type":"compaction","timestamp":"2026-12-21T06:59:59Z"}`)
	stale := now.AddDate(-1, 0, 0)
	if err := os.Chtimes(p, stale, stale); err != nil {
		t.Fatal(err)
	}
	opts := auditOptions{SessionsDir: dir, Now: now, Date: "2026-12-21", Days: 1, Session: "selected"}
	r := audit(t, opts)
	if r.Date != opts.Date || r.Days != 0 || r.Sessions != 1 || r.Compactions != 1 || r.Turns != 1 || r.TotalCostUSD != 1 || r.Bash.Calls != 1 {
		t.Fatalf("wrong window: %+v", r)
	}
	o := r.Orchestrator
	if o.Sessions != 1 || o.SelectedSessions != 1 || o.ExecuteHandoffs != 1 || o.SkipReviewHandoffs != 1 || o.PlannerTools.Errors != 1 || o.PlannerTurns != 0 || o.DirectStops != 1 || o.ExecToPlan.Count != 0 {
		t.Fatalf("lost pre-window state: %+v", o)
	}
	if o.ExecuteBriefCostUSD != 0 || o.PerSession[0].ExecuteBriefCostUSD != 0 || o.DelegatedUserMessages != 0 {
		t.Fatalf("receipt day inherited the brief or invented a user: %+v", o)
	}
	prior := opts
	prior.Date = "2026-12-20"
	pday := audit(t, prior)
	po := pday.Orchestrator
	if pday.Turns != 1 || pday.TotalCostUSD != 20 || po.ExecuteHandoffs != 0 || po.ExecuteBriefCostUSD != 20 || len(po.PerSession) != 1 || po.PerSession[0].ExecuteBriefCostUSD != 20 {
		t.Fatalf("source day lost the brief or counted future usage: %+v", pday)
	}
	tr := o.PerSession[0].Transitions
	if len(tr) != 1 || tr[0].Line != 7 || tr[0].CostUSD != 1 || tr[0].InputCostUSD != 0.5 || tr[0].CacheHitPct != 30 || tr[0].Cause != "execute" || !tr[0].FirstEntry {
		t.Fatalf("transition: %+v", tr)
	}
	if r.Tools[0].Name != "bash" || r.Tools[0].Calls != 0 || r.Tools[0].Results != 1 || r.Tools[0].ErrorPct != 100 {
		t.Fatalf("cross-day results: %+v", r.Tools)
	}
	if r.LargestOutputs[0].Summary != "echo test" {
		t.Fatalf("missing prior call metadata: %+v", r.LargestOutputs)
	}
	opts.ToolErrors = true
	errs := audit(t, opts).ToolErrors
	if len(errs.Errors) != 1 || errs.Counts["bash"] != 1 || errs.Errors[0] != (toolError{"spanning", 5, "bash", "failed command"}) {
		t.Fatalf("errors: %+v", errs)
	}
	opts.Date = ""
	if len(audit(t, opts).ToolErrors.Errors) != 0 {
		t.Error("--tool-errors ignored --days")
	}
	opts.Date = "2026-02-29"
	if _, err := runAudit(opts); err == nil {
		t.Fatal("expected invalid date rejection")
	}
}

func TestSelectedPlannerOnlyAndSwitchBoundaries(t *testing.T) {
	dir := t.TempDir()
	fixture(t, dir, "planner", `
{"type":"model_change","provider":"pi","modelId":"orchestrator"}
{"type":"message","message":{"role":"user"}}
{"type":"message","message":{"role":"assistant","model":"gemini-4-neon","provider":"litellm","usage":{"cost":{"total":1}}}}
{"type":"model_change","timestamp":"2026-12-21T19:25:00Z","provider":"litellm","modelId":"gpt-6.3-astra"}
{"type":"message","timestamp":"2026-12-21T19:25:02Z","message":{"role":"assistant","timestamp":1797881099000,"model":"gemini-4-neon","provider":"litellm","usage":{"cost":{"total":2}}}}
{"type":"message","message":{"role":"assistant","model":"gpt-6.3-astra","usage":{"cost":{"total":10}},"content":[{"type":"toolCall","name":"orchestrator_handoff","id":"stale","arguments":{"action":"execute"}}]}}
{"type":"message","message":{"role":"toolResult","toolCallId":"stale","isError":true,"details":{"accepted":false,"action":"execute"}}}
{"type":"usage","kind":"next-step","usage":{"cost":{"total":2}}}
{"type":"message","message":{"role":"assistant","model":"gemini-helium"}}`)
	fixture(t, dir, "no-work", `
{"type":"model_change","provider":"pi","modelId":"orchestrator"}
{"type":"model_change","provider":"litellm","modelId":"gemini-4-neon"}
{"type":"message","message":{"role":"assistant","model":"gemini-4-neon"}}`)
	fixture(t, dir, "direct", `
{"type":"model_change","provider":"litellm","modelId":"gemini-4-neon"}
{"type":"message","message":{"role":"assistant","model":"gemini-4-neon"}}
{"type":"model_change","provider":"litellm","modelId":"gemini-helium"}
{"type":"message","message":{"role":"assistant","model":"gemini-helium"}}`)
	r := audit(t, auditOptions{SessionsDir: dir})
	o := r.Orchestrator
	if r.TotalCostUSD != 15 || o.Sessions != 1 || o.SelectedSessions != 2 || o.PlannerOnlySessions != 1 || o.PlannerTurns != 2 || o.PlannerCostUSD != 3 || o.ExecutorTurns != 0 || o.InFlightTurns != 1 || o.SwitchesAway != 1 || o.BackgroundCostUSD != 0 {
		t.Fatalf("attribution: %+v", o)
	}
	if o.VirtualModels["pi/orchestrator"].Calls != 2 || o.VirtualModels["pi/orchestrator"].CostUSD != 3 {
		t.Fatalf("virtual selection: %+v", o.VirtualModels)
	}
	if len(o.PerSession) != 1 || o.PerSession[0].ID != "planner" || o.PhysicalModels["litellm/gemini-4-neon"].Calls != 2 || o.RejectedHandoffs != 1 || o.RejectedOutsideSelection != 1 || o.ExecuteHandoffs != 0 {
		t.Fatalf("stale handoff: %+v", o)
	}
}

func TestOutcomesAndInterruptionDeduplication(t *testing.T) {
	dir := t.TempDir()
	fixture(t, dir, "audit", `
{"type":"model_change","provider":"pi","modelId":"orchestrator"}
{"type":"message","message":{"role":"user"}}
{"type":"message","message":{"role":"assistant","model":"gemini-4-neon","content":[{"type":"toolCall","name":"orchestrator_handoff","id":"unanswered","arguments":{"action":"execute","skipReview":true}}]}}
{"type":"message","message":{"role":"toolResult","toolName":"orchestrator_handoff","details":{"action":"execute","accepted":false}}}
{"type":"message","message":{"role":"toolResult","toolName":"orchestrator_handoff","isError":true,"details":{"action":"execute","accepted":true}}}
{"type":"message","message":{"role":"toolResult","toolName":"orchestrator_handoff","details":{"action":"execute","accepted":true}}}
{"type":"message","message":{"role":"assistant","model":"gemini-helium","stopReason":"toolUse"}}
{"type":"message","message":{"role":"user"}}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"kind":"interrupted"}}
{"type":"message","message":{"role":"assistant","model":"gemini-4-neon","stopReason":"stop"}}
{"type":"custom_message","customType":"orchestrator.receipt.v1","details":{"kind":"fallback-review"}}
{"type":"message","message":{"role":"toolResult","toolName":"orchestrator_handoff","details":{"action":"execute","accepted":true}}}
{"type":"message","message":{"role":"assistant","model":"gemini-helium","stopReason":"aborted"}}
{"type":"message","message":{"role":"user"}}
{"type":"message","message":{"role":"assistant","model":"gemini-4-neon"}}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"kind":"verification","status":"failed","final":false}}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"kind":"verification","status":"blocked","final":true}}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"kind":"verification","status":"missing","final":true}}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"kind":"verification","status":"passed","final":true}}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"kind":"review","status":"substantive","repair":true}}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"kind":"review","status":"insufficient","repair":false}}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"kind":"routing","recommendation":"isolated","actual":"executor","contextTokens":250000,"cacheHitPct":null,"plannedEdits":3,"plannedChecks":4}}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"kind":"routing","recommendation":"planner","actual":"planner","contextTokens":1000,"cacheHitPct":0,"plannedEdits":1,"plannedChecks":2}}`)
	o := audit(t, auditOptions{SessionsDir: dir}).Orchestrator
	if o.Interruptions != 2 || o.InferredInterruptions != 1 || o.ExecToPlan.Count != 2 || o.FallbackReviews != 1 || o.ReviewHandoffs != 0 || o.ReviewTurns != 0 || o.ReviewReexecutes != 0 || o.ExecuteHandoffs != 2 || o.SkipReviewHandoffs != 0 || o.RejectedHandoffs != 2 {
		t.Fatalf("handoffs: %+v", o)
	}
	if o.ReviewRepairs != 1 || o.Reviews["substantive"] != 1 || o.Reviews["insufficient"] != 1 || len(o.Verification) != 4 || o.Verification["failed"] != 1 || len(o.FinalVerification) != 3 || o.FinalVerification["failed"] != 0 || o.FinalVerification["passed"] != 1 || o.Routing["isolated->executor"] != 1 {
		t.Fatalf("outcomes: %+v", o)
	}
	s := o.PerSession[0]
	if s.ReviewRepairs != 1 || s.Transitions[1].Cause != "interrupted" || len(s.Routes) != 2 || s.Routes[0].CacheHitPct != nil || s.Routes[0].ContextTokens != 250000 || s.Routes[0].PlannedEdits != 3 || s.Routes[0].PlannedChecks != 4 || s.Routes[1].CacheHitPct == nil || *s.Routes[1].CacheHitPct != 0 {
		t.Fatalf("session: %+v", s)
	}
}

func TestRejectedHandoffReasons(t *testing.T) {
	dir := t.TempDir()
	fixture(t, dir, "reasons", `
{"type":"model_change","provider":"pi","modelId":"orchestrator"}
{"type":"message","message":{"role":"assistant","model":"gemini-4-neon","content":[{"type":"toolCall","name":"orchestrator_handoff","id":"r1","arguments":{"action":"execute"}}]}}
{"type":"message","message":{"role":"toolResult","toolCallId":"r1","toolName":"orchestrator_handoff","isError":true,"details":{"action":"execute","accepted":false,"error":"Invalid verification check(s): verification[0] (no-op): bash: echo /secret/path"}}}
{"type":"message","message":{"role":"assistant","model":"gemini-4-neon","content":[{"type":"toolCall","name":"orchestrator_handoff","id":"r2","arguments":{"action":"review"}}]}}
{"type":"message","message":{"role":"toolResult","toolCallId":"r2","toolName":"orchestrator_handoff","isError":true,"content":[{"type":"text","text":"Validation failed for tool \"orchestrator_handoff\":\n  - summary: expected at most 240 characters /secret/path"}]}}
{"type":"message","message":{"role":"assistant","model":"gemini-4-neon","content":[{"type":"toolCall","name":"orchestrator_handoff","id":"r3","arguments":{"action":"execute"}}]}}
{"type":"message","message":{"role":"toolResult","toolCallId":"r3","toolName":"orchestrator_handoff","isError":true,"details":{"action":"execute","accepted":false,"error":"orchestrator_handoff is only available when pi/orchestrator is selected."}}}`)
	rep := audit(t, auditOptions{SessionsDir: dir})
	o := rep.Orchestrator
	if o.RejectedHandoffs != 3 {
		t.Fatalf("expected 3 rejected handoffs, got %d", o.RejectedHandoffs)
	}
	if o.RejectedReasons["invalid_verification"] != 1 || o.RejectedReasons["schema_validation"] != 1 || o.RejectedReasons["not_selected"] != 1 {
		t.Fatalf("unexpected rejected reasons: %+v", o.RejectedReasons)
	}
	var buf bytes.Buffer
	renderText(&buf, rep)
	out := buf.String()
	for _, want := range []string{"Rejected handoff reasons:", "invalid_verification:1", "not_selected:1", "schema_validation:1"} {
		if !strings.Contains(out, want) {
			t.Fatalf("missing %q in renderText:\n%s", want, out)
		}
	}
	if strings.Contains(out, "/secret/path") {
		t.Fatalf("private path leaked into renderText:\n%s", out)
	}
}

func TestCustomPairAndSeparateSpend(t *testing.T) {
	dir := t.TempDir()
	fixture(t, dir, "pair", `
{"type":"model_change","provider":"litellm","modelId":"orchestrator"}
{"type":"custom","customType":"orchestrator.pair.v1","data":{"planner":"other/p:medium","executor":"other/e"}}
{"type":"custom","customType":"usage-footer:cost:v1","data":{"cost":2,"replacedCost":2}}
{"type":"message","message":{"role":"assistant","provider":"other","model":"p","usage":{"cost":{"total":2}}}}
{"type":"message","message":{"role":"assistant","provider":"other","model":"e","usage":{"cost":{"total":3}}}}
{"type":"usage","kind":"next-step","usage":{"input":10,"cacheRead":0,"cost":{"total":4}}}
{"type":"usage","kind":"outline","usage":{"cost":{"total":5}}}
{"type":"custom","customType":"usage-footer:cost:v1","data":{"subagentId":1,"subagent":"scout","cost":6}}
{"type":"custom","customType":"usage-footer:cost:v1","data":{"subagentId":1,"subagent":"scout","cost":6}}
{"type":"custom","customType":"usage-footer:cost:v1","data":{"subagentId":2,"subagent":"reviewer","cost":7}}`)
	r := audit(t, auditOptions{SessionsDir: dir})
	o := r.Orchestrator
	if r.TotalCostUSD != 27 || r.MainCostUSD != 5 || r.BackgroundCostUSD != 9 || r.SubagentCostUSD != 13 || r.FooterAdjustmentUSD != 0 || r.Turns != 2 || o.PlannerCostUSD != 2 || o.ExecutorCostUSD != 3 || o.PlanToExec.CostUSD != 3 || o.PlanToExec.WastedUSD != 0 {
		t.Fatalf("costs: %+v", r)
	}
	if o.MainCostUSD != 5 || o.RecordedCostUSD != 27 || o.PerSession[0].RecordedCostUSD != 27 {
		t.Fatalf("double counted: %+v", o)
	}
	if o.Background["next-step"].ZeroCacheCostUSD != 4 || o.Subagents["scout"].Calls != 1 || o.SubagentCostUSD != 13 || o.PerSession[0].BackgroundCostUSD != 9 || o.PerSession[0].SubagentCostUSD != 13 {
		t.Fatalf("side spend: %+v", o)
	}
}

func TestLocalDateHonorsDST(t *testing.T) {
	loc, err := time.LoadLocation("America/Denver")
	if err != nil {
		t.Skip("timezone database unavailable")
	}
	dir := t.TempDir()
	fixture(t, dir, "spring", `
{"type":"compaction","timestamp":"2026-03-08T06:59:59Z"}
{"type":"compaction","timestamp":"2026-03-08T07:00:00Z"}
{"type":"compaction","timestamp":"2026-03-09T05:59:59Z"}
{"type":"compaction","timestamp":"2026-03-09T06:00:00Z"}`)
	r := audit(t, auditOptions{SessionsDir: dir, Date: "2026-03-08", Now: time.Now().In(loc)})
	if r.Compactions != 2 {
		t.Fatalf("expected 23-hour local day, counted %d events", r.Compactions)
	}
}

func TestRequestSelectionSurvivesSwitchAwayAndBack(t *testing.T) {
	dir := t.TempDir()
	fixture(t, dir, "in-flight", `
{"type":"model_change","timestamp":"2026-12-21T19:24:55Z","provider":"pi","modelId":"orchestrator"}
{"type":"message","message":{"role":"user"}}
{"type":"message","message":{"role":"assistant","model":"gemini-4-neon"}}
{"type":"message","message":{"role":"toolResult","toolName":"orchestrator_handoff","details":{"accepted":true,"action":"execute"}}}
{"type":"model_change","timestamp":"2026-12-21T19:25:00Z","provider":"litellm","modelId":"gpt-6.3-astra"}
{"type":"model_change","timestamp":"2026-12-21T19:25:02Z","provider":"litellm","modelId":"orchestrator"}
{"type":"message","timestamp":"2026-12-21T19:25:03Z","message":{"role":"assistant","timestamp":1797881099000,"model":"gemini-helium","usage":{"cost":{"total":2}},"content":[{"type":"toolCall","id":"r","name":"orchestrator_handoff","arguments":{"action":"review"}}]}}
{"type":"message","timestamp":"2026-12-21T19:25:03Z","message":{"role":"toolResult","toolCallId":"r","details":{"accepted":true}}}
{"type":"message","timestamp":"2026-12-21T19:25:04Z","message":{"role":"assistant","timestamp":1797881101000,"model":"gemini-4-neon","usage":{"cost":{"total":9}}}}
{"type":"message","timestamp":"2026-12-21T19:25:05Z","message":{"role":"assistant","timestamp":1797881104000,"model":"gemini-4-neon","usage":{"cost":{"total":3}}}}`)
	o := audit(t, auditOptions{SessionsDir: dir}).Orchestrator
	if o.InFlightTurns != 1 || o.ExecutorTurns != 1 || o.PlannerTurns != 2 || o.MainCostUSD != 5 || o.SwitchesAway != 1 {
		t.Fatalf("request selection: %+v", o)
	}
	if o.ReviewHandoffs != 1 || o.ReviewTurns != 0 || o.VirtualModels["pi/orchestrator"] == nil || o.VirtualModels["litellm/orchestrator"] == nil || o.VirtualModels["pi/orchestrator"].CostUSD != 2 || o.VirtualModels["litellm/orchestrator"].CostUSD != 3 {
		t.Fatalf("virtual selection or late receipt: %+v", o)
	}
	if o.PlanToExec.Count != 1 || o.ExecToPlan.Count != 0 || len(o.PerSession) != 1 || len(o.PerSession[0].Transitions) != 1 || o.PerSession[0].Transitions[0].Cause != "execute" {
		t.Fatalf("mixed virtual selections or transition state: %+v", o)
	}
}

func TestUserAttributionAcrossMidnight(t *testing.T) {
	dir := t.TempDir()
	fixture(t, dir, "delegated", `
{"type":"model_change","timestamp":"2026-12-20T23:59:55Z","provider":"pi","modelId":"orchestrator"}
{"type":"message","timestamp":"2026-12-20T23:59:59Z","message":{"role":"user"}}
{"type":"message","timestamp":"2026-12-21T00:00:01Z","message":{"role":"assistant","model":"gemini-4-neon","usage":{"cost":{"total":3}},"content":[{"type":"toolCall","id":"h","name":"orchestrator_handoff","arguments":{"action":"execute"}}]}}
{"type":"message","timestamp":"2026-12-21T00:00:02Z","message":{"role":"toolResult","toolCallId":"h","details":{"accepted":true}}}
{"type":"message","timestamp":"2026-12-21T00:00:03Z","message":{"role":"assistant","model":"gemini-helium"}}
{"type":"message","timestamp":"2026-12-21T00:00:04Z","message":{"role":"toolResult","toolName":"orchestrator_handoff","details":{"accepted":true,"action":"execute"}}}`)
	fixture(t, dir, "astra-only", `
{"type":"model_change","timestamp":"2026-12-20T23:59:55Z","provider":"pi","modelId":"orchestrator"}
{"type":"message","timestamp":"2026-12-20T23:59:59Z","message":{"role":"user"}}
{"type":"model_change","timestamp":"2026-12-21T00:00:00Z","provider":"litellm","modelId":"gpt-6.3-astra"}
{"type":"message","timestamp":"2026-12-21T00:00:01Z","message":{"role":"assistant","model":"gpt-6.3-astra"}}`)
	opts := auditOptions{SessionsDir: dir, Date: "2026-12-20", Now: time.Now().UTC()}
	r := audit(t, opts)
	o := r.Orchestrator
	if r.Turns != 0 || r.TotalCostUSD != 0 || len(r.Tools) != 0 || o.Sessions != 0 || o.UserMessages != 1 || o.DelegatedUserMessages != 1 || o.ExecuteHandoffs != 0 || o.ExecuteBriefCostUSD != 0 {
		t.Fatalf("user day: %+v", r)
	}
	if len(o.PerSession) != 1 || o.PerSession[0].ID != "delegated" || o.PerSession[0].UserMessages != 1 || o.PerSession[0].DelegatedUserMessages != 1 {
		t.Fatalf("user attribution: %+v", o.PerSession)
	}
	opts.Date = "2026-12-21"
	o = audit(t, opts).Orchestrator
	if o.UserMessages != 0 || o.DelegatedUserMessages != 0 || o.ExecuteHandoffs != 2 || o.ExecuteBriefCostUSD != 3 || o.MainCostUSD != 3 || o.SwitchesAway != 0 {
		t.Fatalf("response day: %+v", o)
	}
	opts.Date = ""
	o = audit(t, opts).Orchestrator
	if o.UserMessages != 1 || o.DelegatedUserMessages != 1 {
		t.Fatalf("all-time user attribution: %+v", o)
	}
}

func TestSwitchOnlyDayAfterOrchestratorUse(t *testing.T) {
	dir := t.TempDir()
	fixture(t, dir, "prior-use", `
{"type":"model_change","timestamp":"2026-12-20T23:59:55Z","provider":"pi","modelId":"orchestrator"}
{"type":"message","timestamp":"2026-12-20T23:59:59Z","message":{"role":"assistant","model":"gemini-4-neon"}}
{"type":"model_change","timestamp":"2026-12-21T00:00:00Z","provider":"litellm","modelId":"gpt-6.3-astra"}`)
	o := audit(t, auditOptions{SessionsDir: dir, Date: "2026-12-21", Now: time.Now().UTC()}).Orchestrator
	if o.Sessions != 0 || o.SelectedSessions != 1 || o.PlannerOnlySessions != 0 || o.SwitchesAway != 1 || o.SwitchDestinations["litellm/gpt-6.3-astra"] != 1 || len(o.PerSession) != 1 {
		t.Fatalf("switch day: %+v", o)
	}
	s := o.PerSession[0]
	if s.ID != "prior-use" || s.PlannerTurns != 0 || s.SwitchesAway != 1 || s.SwitchDestinations["litellm/gpt-6.3-astra"] != 1 {
		t.Fatalf("switch session: %+v", s)
	}
}

func TestSwitchBackDoesNotResumePreviousReviewOrTransition(t *testing.T) {
	dir := t.TempDir()
	fixture(t, dir, "switch", `
{"type":"model_change","provider":"pi","modelId":"orchestrator"}
{"type":"message","message":{"role":"assistant","model":"gemini-helium","stopReason":"toolUse"}}
{"type":"message","message":{"role":"toolResult","toolName":"orchestrator_handoff","details":{"accepted":true,"action":"review"}}}
{"type":"model_change","provider":"litellm","modelId":"gemini-4-neon"}
{"type":"message","message":{"role":"assistant","model":"gemini-4-neon","usage":{"cost":{"total":9}}}}
{"type":"model_change","provider":"pi","modelId":"orchestrator"}
{"type":"message","message":{"role":"assistant","model":"gemini-4-neon","usage":{"cost":{"total":1}}}}
{"type":"message","message":{"role":"user"}}
{"type":"message","message":{"role":"assistant","provider":"pi","model":"orchestrator","stopReason":"error"}}`)
	o := audit(t, auditOptions{SessionsDir: dir}).Orchestrator
	if o.Sessions != 1 || o.SwitchesAway != 1 || o.SwitchDestinations["litellm/gemini-4-neon"] != 1 || o.InFlightTurns != 0 || o.PlannerTurns != 1 || o.PlannerCostUSD != 1 || o.ReviewHandoffs != 1 || o.ReviewTurns != 0 || o.ExecToPlan.Count != 0 || o.UserMessages != 1 || o.AssistantErrors != 1 {
		t.Fatalf("switch: %+v", o)
	}
}

func TestEditMatchTiersAndPerModelStats(t *testing.T) {
	dir := t.TempDir()
	fixture(t, dir, "smart-edit", `
{"type":"message","message":{"role":"assistant","provider":"litellm","model":"gemini-4-hydrogen","stopReason":"toolUse","content":[{"type":"toolCall","id":"e1","name":"edit","arguments":{"path":"a.ts"}},{"type":"toolCall","id":"e2","name":"edit","arguments":{"path":"b.ts"}}]}}
{"type":"message","message":{"role":"toolResult","toolCallId":"e1","toolName":"edit","isError":false,"details":{"matchTiers":["exact","line-trimmed-indent"],"replacedCount":3},"content":[{"type":"text","text":"Successfully replaced 2 edit(s) (3 occurrences) in a.ts."}]}}
{"type":"message","message":{"role":"toolResult","toolCallId":"e2","toolName":"edit","isError":true,"content":[{"type":"text","text":"Could not find edits[0] in b.ts."}]}}
{"type":"message","message":{"role":"assistant","provider":"litellm","model":"gemini-4-neon","stopReason":"toolUse","content":[{"type":"toolCall","id":"e3","name":"edit","arguments":{"path":"c.ts"}}]}}
{"type":"message","message":{"role":"toolResult","toolCallId":"e3","toolName":"edit","isError":false,"details":{"matchTiers":["hashline"],"replacedCount":1},"content":[{"type":"text","text":"Successfully replaced 1 block(s) in c.ts."}]}}`)

	r := audit(t, auditOptions{SessionsDir: dir})
	if r.Edit.Results != 3 || r.Edit.Errors != 1 || r.Edit.ReplacedCount != 4 {
		t.Fatalf("unexpected edit summary: %+v", r.Edit)
	}
	if r.Edit.MatchTiers["exact"] != 1 || r.Edit.MatchTiers["line-trimmed-indent"] != 1 || r.Edit.MatchTiers["hashline"] != 1 {
		t.Fatalf("unexpected matchTiers: %+v", r.Edit.MatchTiers)
	}
	h := r.Edit.ByModel["litellm/gemini-4-hydrogen"]
	if h == nil || h.Results != 2 || h.Errors != 1 || h.ErrorPct != 50.0 || h.MatchTiers["line-trimmed-indent"] != 1 {
		t.Fatalf("unexpected hydrogen edit stat: %+v", h)
	}
	n := r.Edit.ByModel["litellm/gemini-4-neon"]
	if n == nil || n.Results != 1 || n.Errors != 0 || n.MatchTiers["hashline"] != 1 {
		t.Fatalf("unexpected neon edit stat: %+v", n)
	}

	var buf bytes.Buffer
	renderText(&buf, r)
	out := buf.String()
	for _, want := range []string{
		"Edit: results=3 errors=1 (33.3%) replaced=4",
		"hashline:1",
		"line-trimmed-indent:1",
		"litellm/gemini-4-hydrogen",
	} {
		if !strings.Contains(out, want) {
			t.Fatalf("expected %q in rendered report:\n%s", want, out)
		}
	}
}

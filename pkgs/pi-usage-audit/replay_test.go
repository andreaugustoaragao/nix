package main

import (
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestOrdinaryFlagsAndAttemptTelemetryStaySeparate(t *testing.T) {
	r, md := replay(t, `
{"type":"model_change","modelId":"orchestrator"}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"kind":"task","taskId":"a","status":"started"}}
{"type":"message","message":{"role":"assistant","model":"gemini-neon","content":[{"type":"toolCall","name":"bash","id":"a","arguments":{"command":"grep private-needle"}},{"type":"toolCall","name":"bash","id":"b","arguments":{"command":"go test ./..."}}]}}
{"type":"message","message":{"role":"toolResult","toolCallId":"a","isError":false,"structuredContent":{"exit_code":1}}}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"kind":"tool","taskId":"a","attempt":1,"category":"benign","nested":false}}
{"type":"message","message":{"role":"toolResult","toolCallId":"b","isError":true,"structuredContent":{"exit_code":1},"content":"private-output"}}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"kind":"tool","taskId":"a","attempt":2,"category":"failed","nested":true}}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"kind":"tool","taskId":"a","attempt":2,"category":"failed","nested":true}}
{"type":"message","message":{"role":"assistant","model":"gemini-helium","content":[{"type":"toolCall","name":"bash","id":"c","arguments":{"command":"go test ./..."}}]}}
{"type":"message","message":{"role":"toolResult","toolCallId":"c","isError":false,"structuredContent":{"exit_code":0}}}
{"type":"message","message":{"role":"toolResult","toolName":"bash","details":{"exitCode":3},"content":"waiting for another Nix process to finish fetching input\nFAIL: unrelated assertion"}}
{"type":"message","message":{"role":"toolResult","toolName":"bash","isError":true,"content":[{"type":"text","text":"Planner review is read-only"}]}}
{"type":"message","message":{"role":"toolResult","toolName":"elevate","isError":true,"details":{"status":"denied"}}}
{"type":"message","message":{"role":"toolResult","toolName":"elevate","isError":true,"details":{"status":"cancelled"}}}
{"type":"message","message":{"role":"toolResult","toolName":"edit","isError":true,"content":"Could not find edits[0] in private-path"}}
{"type":"message","message":{"role":"toolResult","toolName":"read","structuredContent":{"exit_code":42}}}
{"type":"message","message":{"role":"toolResult","toolName":"orchestrator_handoff","isError":true}}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"kind":"task","taskId":"a","status":"settled","outcome":"passed"}}`)
	o := r.Orchestrator
	if p := o.PlannerTools; p.Results != 2 || p.Errors != 1 || p.Flagged != 2 || p.NonzeroExit != 2 || p.Benign != 1 || p.Recovered != 1 || p.Unresolved != 0 {
		t.Fatal(p)
	}
	if e := o.ExecutorTools; e.Results != 7 || e.Errors != 4 || e.Flagged != 5 || e.NonzeroExit != 1 || e.Benign != 1 || e.Guard != 1 || e.Blocked != 1 || e.Cancelled != 1 || e.Unresolved != 1 || e.WaitContext != 1 {
		t.Fatal(e)
	}
	if o.GuardBlocks["lock_contention"] != 0 || o.GuardBlocks["review_readonly"] != 1 || o.ReadOnlyBlocks != 1 || o.ToolAttempts.TopLevel["benign"] != 1 || o.ToolAttempts.Nested["failed"] != 1 || o.RejectedHandoffs != 1 {
		t.Fatal(o)
	}
	if row := o.Tasks.Rows[0]; row.Tools.Results != 9 || row.Tools.Unresolved != 1 || !reflect.DeepEqual(row.Attempts, o.ToolAttempts) {
		t.Fatal(row)
	}
	if !strings.Contains(md, "1/7 (14.3%)") || !strings.Contains(md, "Wait context: 1") || strings.Contains(md, "lock_contention") {
		t.Fatal(md)
	}
	if o.Nested.Total != 0 {
		t.Fatal("existing test should have zero nested codemode counts")
	}
	if b := r.Tools[0]; b.Name != "bash" || b.NonzeroExit != 3 || b.Flagged != 4 || b.Errors != 2 {
		t.Fatal(b)
	}
}

func TestRecoveryRequiresAnIdenticalRetryInSameTask(t *testing.T) {
	r, _ := replay(t, `
{"type":"model_change","modelId":"orchestrator"}
{"type":"message","message":{"role":"assistant","model":"gemini-neon","content":[{"type":"toolCall","name":"bash","id":"a","arguments":{"command":"test-a"}},{"type":"toolCall","name":"bash","id":"b","arguments":{"command":"test-b"}}]}}
{"type":"message","message":{"role":"toolResult","toolCallId":"a","isError":true}}
{"type":"message","message":{"role":"toolResult","toolCallId":"b","isError":false}}
{"type":"message","message":{"role":"user"}}
{"type":"message","message":{"role":"assistant","model":"gemini-neon","content":[{"type":"toolCall","name":"bash","id":"c","arguments":{"command":"test-a"}}]}}
{"type":"message","message":{"role":"toolResult","toolCallId":"c","isError":false}}`)
	if p := r.Orchestrator.PlannerTools; p.Recovered != 0 || p.Unresolved != 1 {
		t.Fatal(p)
	}
}

func TestCostCorrectionsAndDisclosureReplay(t *testing.T) {
	r, md := replay(t, `
{"type":"model_change","modelId":"orchestrator"}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"kind":"task","taskId":"a","status":"started"}}
{"type":"custom","customType":"usage-footer:cost:v1","data":{"model":"gemini-neon","provider":"litellm","cost":3,"replacedCost":5}}
{"type":"message","message":{"role":"assistant","provider":"litellm","model":"gemini-neon","usage":{"cost":{"total":5}},"content":[{"type":"toolCall","name":"orchestrator_handoff","id":"a","arguments":{"action":"execute"}}]}}
{"type":"custom","customType":"usage-footer:cost:v1","data":{"model":"gemini-neon","provider":"litellm","cost":3,"replacedCost":5}}
{"type":"message","message":{"role":"toolResult","toolCallId":"a","details":{"accepted":true}}}
{"type":"message","message":{"role":"assistant","provider":"litellm","model":"gemini-helium","usage":{"cost":{"total":0}}}}
{"type":"custom","customType":"usage-footer:cost:v1","data":{"model":"gemini-helium","cost":4}}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"kind":"task","taskId":"a","status":"settled","outcome":"passed"}}
{"type":"message","message":{"role":"user"}}
{"type":"message","message":{"role":"assistant","model":"gemini-neon","usage":{"cost":{"total":1}}}}
{"type":"custom","customType":"usage-footer:cost:v1","data":{"cost":2,"replacedCost":1}}
{"type":"message","message":{"role":"assistant","model":"gemini-neon","usage":{"cost":{"total":1}}}}
{"type":"custom","customType":"usage-footer:cost:v1","data":{"subagent":"private-child","subagentId":1,"cost":7}}`)
	o := r.Orchestrator
	if r.TotalCostUSD != 17 || r.MainCostUSD != 9 || r.FooterAdjustmentUSD != 1 || o.MainCostUSD != 9 || o.RecordedCostUSD != 16 || o.PlannerCostUSD != 5 || o.ExecutorCostUSD != 4 || o.ExecuteBriefCostUSD != 3 || o.PlanToExec.CostUSD != 4 || o.PhysicalModels["litellm/gemini-neon"].CostUSD != 3 || o.Tasks.CostUSD != 7 || o.Tasks.Complete != 1 {
		t.Fatal(r)
	}
	if c := o.Corrections; c.Applied != 2 || c.AppliedUSD != 2 || c.Unattributed != 1 || c.UnattributedUSD != 1 || c.Duplicates != 1 || c != r.Corrections || !strings.Contains(md, "1 unattributed") {
		t.Fatal(c, md)
	}
}

func TestSuggestionsLifecycleAndModelAttribution(t *testing.T) {
	r, _ := replay(t, `
{"type":"usage","kind":"next-step","model":"small","provider":"p","usage":{"cost":{"total":2}}}
{"type":"custom","customType":"next-step:v1","data":{"choices":["private-choice"]}}
{"type":"custom","customType":"next-step.audit.v1","data":{"predictionId":"private-prediction","status":"shown"}}
{"type":"custom","customType":"next-step.audit.v1","data":{"predictionId":"private-prediction","status":"shown"}}
{"type":"custom","customType":"next-step.audit.v1","data":{"predictionId":"private-prediction","status":"accepted"}}
{"type":"message","message":{"role":"user"}}
{"type":"custom","customType":"next-step.audit.v1","data":{"predictionId":"private-prediction","status":"retained"}}
{"type":"usage","kind":"next-step","model":"large","provider":"p","usage":{"cost":{"total":3}}}
{"type":"custom","customType":"next-step.audit.v1","data":{"predictionId":"two","status":"shown"}}
{"type":"custom","customType":"next-step.audit.v1","data":{"predictionId":"two","status":"discarded"}}
{"type":"usage","kind":"next-step","model":"large","provider":"p","usage":{"cost":{"total":4}}}
{"type":"usage","kind":"next-step","model":"small","provider":"p","usage":{"cost":{"total":5}}}
{"type":"custom","customType":"next-step.audit.v1","data":{"predictionId":"three","status":"shown"}}
{"type":"custom","customType":"next-step.audit.v1","data":{"predictionId":"three","status":"discarded"}}`)
	s := r.Orchestrator.Tasks.Suggestions
	if s.Calls != 4 || s.CostUSD != 14 || s.Shown != 3 || s.Accepted != 1 || s.Retained != 1 || s.Discarded != 2 || s.InferredShows != 2 || s.ByModel["p/small"].Retained != 1 || s.ByModel["p/large"].Discarded != 1 || s.ByModel["unknown"].Shown != 1 || r.Orchestrator.Tasks.Accepted != 0 || r.Orchestrator.Sessions != 0 {
		t.Fatal(s)
	}
}

func TestUnclassifiedPhysicalSpendAndIsolatedAgreement(t *testing.T) {
	r, _ := replay(t, `
{"type":"model_change","modelId":"orchestrator"}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"kind":"task","status":"started","taskId":"a"}}
{"type":"message","message":{"role":"assistant","provider":"chosen","model":"alternative","usage":{"cost":{"total":3}}}}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"kind":"routing","taskId":"a","route":"isolated","actual":"executor","recommendation":"isolated"}}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"kind":"task","status":"settled","taskId":"a","route":"isolated"}}
{"type":"message","message":{"role":"assistant","provider":"chosen","model":"alternative","usage":{"cost":{"total":4}}}}`)
	o := r.Orchestrator
	c := o.Tasks.Coverage
	if o.MainCostUSD != 7 || o.Tasks.CostUSD != 3 || c.PhysicalCalls != 2 || c.LinkedCalls != 1 || c.UnlinkedUSD != 4 || c.UnclassifiedCalls != 2 || c.UnclassifiedUSD != 7 {
		t.Fatal(o)
	}
	if o.Routing["isolated->isolated"] != 1 || differentRoutes(o.Routing) != 0 {
		t.Fatal(o.Routing)
	}
}

func TestTerminalDayIncludesPreviousCallsButNotFutureOnes(t *testing.T) {
	dir := t.TempDir()
	fixture(t, dir, "spanning", `
{"type":"model_change","timestamp":"2026-12-01T00:00:00Z","modelId":"orchestrator"}
{"type":"custom","timestamp":"2026-12-01T23:50:00Z","customType":"orchestrator.audit.v1","data":{"kind":"task","taskId":"a","status":"started"}}
{"type":"message","timestamp":"2026-12-01T23:59:58Z","message":{"role":"toolResult","toolName":"bash","isError":true}}
{"type":"message","timestamp":"2026-12-01T23:59:59Z","message":{"role":"assistant","model":"gemini-neon","usage":{"cost":{"total":5}}}}
{"type":"custom","timestamp":"2026-12-02T00:00:00Z","customType":"usage-footer:cost:v1","data":{"cost":3,"replacedCost":5}}
{"type":"message","timestamp":"2026-12-02T00:00:01Z","message":{"role":"assistant","model":"gemini-helium","usage":{"cost":{"total":2}}}}
{"type":"custom","timestamp":"2026-12-02T00:00:02Z","customType":"orchestrator.audit.v1","data":{"kind":"task","taskId":"a","status":"settled","outcome":"passed","route":"delegated"}}
{"type":"custom","timestamp":"2026-12-03T00:00:00Z","customType":"orchestrator.acceptance.v1","data":{"taskId":"a","status":"accepted"}}
{"type":"message","timestamp":"2026-12-03T00:00:01Z","message":{"role":"assistant","model":"gemini-neon","usage":{"cost":{"total":100}}}}`)
	now := time.Date(2026, 12, 2, 0, 0, 0, 0, time.UTC)
	opts := auditOptions{SessionsDir: dir, Date: "2026-12-02", Now: now}
	r := audit(t, opts)
	x := r.Orchestrator.Tasks
	if r.TotalCostUSD != 2 || r.Orchestrator.MainCostUSD != 2 || x.CostUSD != 5 || x.Coverage.LinkedCalls != 1 || x.AcceptedComplete != 1 || x.Rows[0].Calls != 2 || x.Rows[0].Tools.Unresolved != 1 || r.Orchestrator.PlannerTools.Results != 0 {
		t.Fatal(r)
	}
	opts.Date = "2026-12-01"
	prev := audit(t, opts)
	if prev.TotalCostUSD != 3 || prev.Orchestrator.MainCostUSD != 3 || prev.Orchestrator.Tasks.Complete != 0 || prev.Orchestrator.Tasks.Accepted != 0 {
		t.Fatal(prev)
	}
	opts.Date = "2026-12-02"
	opts.history = newHistory(now)
	opts.Scorecard = true
	_ = audit(t, opts)
	if !reflect.DeepEqual(opts.history[0].Orchestrator.Tasks, x) || !reflect.DeepEqual(opts.history[1].Orchestrator.Tasks, prev.Orchestrator.Tasks) {
		t.Fatal("history attribution differs from separate day scans")
	}
}

func TestCodemodeNestedOutcomesReplayAndPrivacy(t *testing.T) {
	r, md := replay(t, `
{"type":"model_change","modelId":"orchestrator"}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"kind":"task","taskId":"a","status":"started"}}
{"type":"message","message":{"role":"assistant","model":"gemini-helium","content":[{"type":"toolCall","name":"codemode","id":"cm1","arguments":{"code":"private-code-1"}},{"type":"toolCall","name":"codemode","id":"cm2","arguments":{"code":"private-code-2"}},{"type":"toolCall","name":"codemode","id":"cm3","arguments":{"code":"private-code-3"}},{"type":"toolCall","name":"codemode","id":"cm4","arguments":{"code":"private-code-4"}},{"type":"toolCall","name":"codemode","id":"cm5","arguments":{"code":"private-code-5"}},{"type":"toolCall","name":"read","id":"r1","arguments":{"path":"private-file"}}]}}
{"type":"message","message":{"role":"toolResult","toolCallId":"cm1","toolName":"codemode","isError":false,"details":{"calls":[{"id":"c1","name":"mcp__tyler__tyler_call","args":"{\"action\":\"wait\",\"url\":\"https://private.example/?tok=1…","status":"error","error":"invalid argument: bad wait private-raw-wait"},{"id":"c2","name":"mcp__tyler__tyler_call","args":"{\"action\":\"observe\",\"sel\":\"#private-el…","status":"ok"},{"id":"c3","name":"mcp__tyler__tyler_help","args":"{\"topic\":\"private-topic…","status":"error","error":"policy denied: approval required private-ssh-path"}]}}}
{"type":"message","message":{"role":"toolResult","toolCallId":"cm2","toolName":"codemode","isError":false,"details":{"calls":[{"id":"c4","name":"read","args":"{\"path\":\"/private/missing…","status":"error","recovered":true,"error":"ENOENT: no such file private-missing"},{"id":"c5","name":"read","status":"ok"},{"id":"c6","name":"bash","status":"success"}]}}}
{"type":"message","message":{"role":"toolResult","toolCallId":"cm3","toolName":"codemode","isError":false,"details":{"calls":[{"id":"c7","name":"tool/with/private?secret=1","status":"private-weird-status"},{"id":"c8","name":"private-custom-tool-a","status":"error","errorKind":"timeout"},{"id":"c9","name":"private-custom-tool-b","status":"ok"}]}}}
{"type":"message","message":{"role":"toolResult","toolCallId":"cm4","toolName":"codemode","isError":true,"details":{"calls":[{"id":"c10","name":"bash","args":"{\"command\":\"private-cmd…","status":"failed","error":"action_failed: command exited with code 2 private-err-body"}]}}}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"kind":"nested","taskId":"a","toolCallId":"cm4","total":1,"succeeded":0,"failed":1,"unresolved":1,"outerIsError":true,"byStatus":{"failed":1},"byTool":{"bash":1},"byErrorKind":{"action_failed":1}}}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"kind":"nested","taskId":"a","toolCallId":"cm4","total":1,"succeeded":0,"failed":1,"unresolved":1,"outerIsError":true,"byStatus":{"failed":1},"byTool":{"bash":1},"byErrorKind":{"action_failed":1}}}
{"type":"message","message":{"role":"toolResult","toolCallId":"cm5","toolName":"codemode","isError":false,"details":{"calls":[{"id":"c11","name":"read","status":"error","error":"EIO: private-io-err"}]}}}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"kind":"nested","taskId":"a","toolCallId":"cm5","total":0,"succeeded":0,"failed":0}}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"kind":"nested","taskId":"a","toolCallId":"cm5","total":2,"succeeded":99,"failed":-1}}
{"type":"message","message":{"role":"toolResult","toolCallId":"r1","toolName":"read","isError":false,"details":{"calls":"malformed"}}}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"kind":"task","taskId":"a","status":"settled","outcome":"passed"}}
{"type":"model_change","modelId":"gemini-4-neon"}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"kind":"nested","taskId":"a","toolCallId":"cm5","total":1,"succeeded":1,"failed":0}}`)

	o := r.Orchestrator
	n := o.Nested
	// cm1: 3 calls (1 ok, 1 unresolved invalid_argument on tyler_call NOT recovered by c2, 1 unresolved policy_denied on tyler_help) -> partial wrapper
	// cm2: 3 calls (2 ok, 1 explicitly recovered io_error) -> recovered wrapper
	// cm3: 3 calls (1 unknown status NOT counted as ok, 1 unresolved timeout on private-custom-tool-a, 1 ok on private-custom-tool-b) -> partial wrapper
	// cm4: 1 call (1 unresolved action_failed, outerIsError=true) -> failed wrapper (counted once despite duplicate valid audit!)
	// cm5: 1 call (1 unresolved io_error) -> partial wrapper (NOT suppressed by invalid or post-settlement late audits!)
	// r1: non-codemode with malformed details.calls -> ignored
	if n.Total != 11 || n.Succeeded != 4 || n.Failed != 6 || n.Unresolved != 5 || n.Recovered != 1 || n.Unknown != 1 {
		t.Fatalf("unexpected nested totals: %+v", n)
	}
	if n.PartialWrappers != 3 || n.RecoveredWrappers != 1 || n.FailedWrappers != 1 || n.WrappersWithIssues != 5 {
		t.Fatalf("unexpected wrapper counts: %+v", n)
	}
	if n.ByErrorKind["invalid_argument"] != 1 || n.ByErrorKind["policy_denied"] != 1 || n.ByErrorKind["io_error"] != 2 || n.ByErrorKind["timeout"] != 1 || n.ByErrorKind["action_failed"] != 1 {
		t.Fatalf("unexpected bounded error kinds: %+v", n.ByErrorKind)
	}
	if n.ByTool["tyler_call"] != 2 || n.ByTool["tyler_help"] != 1 || n.ByTool["other"] != 3 || n.ByStatus["unknown"] != 1 {
		t.Fatalf("unexpected sanitized tool/status buckets: tools=%+v status=%+v", n.ByTool, n.ByStatus)
	}
	// Outer ordinary tool results remain completely separate (only cm4 has isError=true).
	if e := o.ExecutorTools; e.Results != 6 || e.Errors != 1 || e.Flagged != 1 {
		t.Fatalf("nested failures must not pollute ordinary ExecutorTools: %+v", e)
	}
	// Task row carries nested summary independently of ordinaryTools and toolAttempts;
	// invalid/late audits for cm5 did NOT drop cm5 from the task row either.
	if row := o.Tasks.Rows[0]; !reflect.DeepEqual(row.Nested, n) || row.Attempts.TopLevel != nil || row.Attempts.Nested != nil {
		t.Fatalf("unexpected task row nested separation:\nrow=%+v\nn=%+v", row.Nested, n)
	}
	// Codemode summary reuses NestedSummary directly.
	if cm := r.Codemode; cm.Calls != 5 || cm.Nested == nil || cm.Nested.Total != 11 || cm.Nested.PartialWrappers != 3 || cm.Nested.RecoveredWrappers != 1 || cm.Nested.FailedWrappers != 1 {
		t.Fatalf("unexpected Codemode summary: %+v", cm)
	}
	if !strings.Contains(md, "Nested codemode outcomes (separate): wrappers(partial=3 recovered=1 failed=1)") {
		t.Fatalf("missing nested codemode signal in scorecard:\n%s", md)
	}
	// replay() already checks scorecard/tasks JSON for "private"; also check text report.
	var text strings.Builder
	renderText(&text, r)
	for _, leak := range []string{"private-raw", "private-ssh", "private-missing", "private-weird", "private-custom-tool", "private-err", "private-io", "mcp__tyler__"} {
		if strings.Contains(text.String(), leak) {
			t.Fatalf("private nested data %q leaked into text report:\n%s", leak, text.String())
		}
	}
}

func TestCodemodeOuterErrorNeverReportsRecovered(t *testing.T) {
	r, _ := replay(t, `
{"type":"model_change","modelId":"orchestrator"}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"kind":"task","taskId":"c","status":"started"}}
{"type":"message","message":{"role":"assistant","model":"gemini-helium","content":[{"type":"toolCall","name":"codemode","id":"oe1","arguments":{"code":"return 1"}}]}}
{"type":"message","message":{"role":"toolResult","toolCallId":"oe1","toolName":"codemode","isError":true,"details":{"calls":[{"id":"x1","name":"read","status":"recovered","errorKind":"io_error"}]}}}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"kind":"task","taskId":"c","status":"settled","outcome":"failed"}}`)
	n := r.Orchestrator.Nested
	if n.Recovered != 0 || n.Unresolved != 1 || n.RecoveredWrappers != 0 || n.FailedWrappers != 1 {
		t.Fatalf("outer isError=true must never report recovered: %+v", n)
	}
}

func TestCodemodeNestedNoFalsePositivesAndSeparateFromAttempts(t *testing.T) {
	r, md := replay(t, `
{"type":"model_change","modelId":"orchestrator"}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"kind":"task","taskId":"b","status":"started"}}
{"type":"message","message":{"role":"assistant","model":"gemini-helium","content":[{"type":"toolCall","name":"codemode","id":"ok1","arguments":{"code":"return 1"}},{"type":"toolCall","name":"codemode","id":"empty1","arguments":{"code":"return 2"}}]}}
{"type":"message","message":{"role":"toolResult","toolCallId":"ok1","toolName":"codemode","isError":false,"details":{"calls":[{"id":"ok1a","name":"read","status":"ok"},{"id":"ok1b","name":"bash","status":"passed"}]}}}
{"type":"message","message":{"role":"toolResult","toolCallId":"empty1","toolName":"codemode","isError":false,"details":{"calls":[]}}}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"kind":"tool","taskId":"b","attempt":1,"category":"passed","nested":true}}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"kind":"task","taskId":"b","status":"settled","outcome":"passed"}}`)
	n := r.Orchestrator.Nested
	if n.Total != 2 || n.Succeeded != 2 || n.Failed != 0 || n.Unknown != 0 || n.WrappersWithIssues != 0 || n.PartialWrappers != 0 || n.RecoveredWrappers != 0 || n.FailedWrappers != 0 {
		t.Fatalf("all-success and empty wrappers must not flag issues: %+v", n)
	}
	if r.Orchestrator.ToolAttempts.Nested["passed"] != 1 {
		t.Fatalf("task attempts must remain independent: %+v", r.Orchestrator.ToolAttempts)
	}
	if !strings.Contains(md, "wrappers(partial=0 recovered=0 failed=0)") {
		t.Fatalf("expected clean nested summary line in scorecard:\n%s", md)
	}
}

func TestCodemodeInvalidAndInactiveAuditsDoNotPoisonOrSuppress(t *testing.T) {
	r, _ := replay(t, `
{"type":"model_change","modelId":"orchestrator"}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"kind":"task","taskId":"d","status":"started"}}
{"type":"message","message":{"role":"assistant","model":"gemini-helium","content":[{"type":"toolCall","name":"codemode","id":"p1","arguments":{"code":"return 1"}},{"type":"toolCall","name":"codemode","id":"p2","arguments":{"code":"return 2"}}]}}
{"type":"message","message":{"role":"toolResult","toolCallId":"p1","toolName":"codemode","isError":false,"details":{"calls":[{"id":"x1","name":"read","status":"failed","error":"ENOENT: missing"}]}}}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"kind":"nested","taskId":"d","toolCallId":"p1","total":0,"succeeded":0,"failed":0}}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"kind":"nested","taskId":"d","toolCallId":"p1","total":1,"succeeded":0,"failed":1,"unresolved":1,"outerIsError":false,"byStatus":{"failed":1},"byTool":{"read":1},"byErrorKind":{"io_error":1}}}
{"type":"message","message":{"role":"toolResult","toolCallId":"p2","toolName":"codemode","isError":false,"details":{"calls":[{"id":"x2","name":"bash","status":"failed","error":"ENOENT: missing"}]}}}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"kind":"task","taskId":"d","status":"settled","outcome":"passed"}}
{"type":"model_change","modelId":"gemini-4-neon"}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"kind":"nested","taskId":"d","toolCallId":"p2","total":1,"succeeded":1,"failed":0}}`)
	n := r.Orchestrator.Nested
	// p1: invalid audit MUST NOT poison deduplication for the subsequent valid audit (counted once as io_error).
	// p2: inactive post-switch-away audit MUST NOT suppress legacy details.calls[] (status:"failed" + ENOENT -> io_error).
	if n.Total != 2 || n.Failed != 2 || n.Unresolved != 2 || n.ByErrorKind["io_error"] != 2 {
		t.Fatalf("unexpected nested counts after invalid/inactive audits: %+v", n)
	}
	if row := r.Orchestrator.Tasks.Rows[0]; !reflect.DeepEqual(row.Nested, n) {
		t.Fatalf("task row mismatch:\nrow=%+v\nn=%+v", row.Nested, n)
	}
}

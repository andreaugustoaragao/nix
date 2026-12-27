package main

import (
	"encoding/json"
	"fmt"
	"reflect"
	"strings"
	"testing"
	"time"
)

// Portable replay: no home session directory, external tools, local model
// prices, wall clock, or real command paths are required.
func replay(t *testing.T, data string) (*Report, string) {
	t.Helper()
	dir := t.TempDir()
	day := time.Date(2026, 12, 15, 0, 0, 0, 0, time.UTC)
	data = strings.ReplaceAll(data, `{"type":`, `{"timestamp":"2026-12-15T12:00:00Z","type":`)
	fixture(t, dir, "private-session-file", data)
	opts := auditOptions{SessionsDir: dir, Date: day.Format(time.DateOnly), Now: day}
	r := audit(t, opts)
	opts.Scorecard = true
	opts.history = newHistory(day)
	card := audit(t, opts)
	if !reflect.DeepEqual(r.Orchestrator, card.Orchestrator) {
		t.Fatalf("scorecard replay differs from JSON:\n%+v\n%+v", r.Orchestrator, card.Orchestrator)
	}
	md := string(renderScorecard(opts.history, false, ""))
	b, err := json.Marshal(r.Orchestrator.Tasks)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(b), "private") || strings.Contains(md, "private") {
		t.Fatalf("private data escaped: %s\n%s", b, md)
	}
	return r, md
}

func TestDeclaredAndImplicitEvidenceReplay(t *testing.T) {
	r, md := replay(t, `
{"type":"model_change","modelId":"orchestrator"}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"kind":"verification","status":"missing","checks":["missing"],"staleCount":1,"final":false}}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"kind":"verification","status":"missing","checks":["passed","missing","blocked"],"attempts":[{"status":"passed"},{"status":"passed","stale":true},{"status":"blocked"}],"staleCount":1,"invalidator":"edit","final":true}}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"kind":"verification","status":"failed","checks":["failed","passed"],"staleCount":0,"final":true}}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"kind":"verification","status":"blocked","checks":[],"extensionBuild":"passed","extensionAttempt":{"status":"passed"},"deployment":"blocked","final":true}}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"kind":"verification","status":"passed","final":true}}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"kind":"verification","status":"private-status","checks":null,"final":true}}`)
	o := r.Orchestrator
	v := o.FinalEvidence
	if v.Declared["missing"] != 1 || v.Declared["failed"] != 1 || v.ImplicitOnly["blocked"] != 1 || v.Unknown["passed"] != 1 || v.Unknown["unknown"] != 1 || v.StaleCount != 1 || v.StaleUnknown != 3 || v.Invalidators["edit"] != 1 || v.Extension["passed"] != 1 || v.Deployment["blocked"] != 1 || o.Evidence.StaleCount != 2 || totalCounts(v.Checks) != 5 || v.Checks["passed"] != 2 {
		t.Fatal(o)
	}
	if v.LastAttempts["passed"] != 2 || v.ExtensionAttempts["passed"] != 1 || v.LastAttempts["blocked"] != 1 {
		t.Fatal(v)
	}
	if o.Tasks.Count != 0 || o.Tasks.Coverage.UnlinkedFinalVerdicts != 5 || o.Tasks.USDPerAccepted != nil {
		t.Fatal(o.Tasks)
	}
	for _, want := range []string{"Final check evidence coverage | 3/5", "Passing / executed final checks | 2/3", "**Failed declared checks:** 1", "execution-only model"} {
		if !strings.Contains(md, want) {
			t.Fatalf("missing %q in %s", want, md)
		}
	}
}

func TestCoverageAlertsDoNotClaimMissingTestsFailed(t *testing.T) {
	h := newHistory(time.Date(2026, 12, 15, 0, 0, 0, 0, time.UTC))
	h[1].Orchestrator.FinalEvidence.Checks = map[string]int{"passed": 20}
	h[0].Orchestrator.FinalEvidence.Checks = map[string]int{"passed": 5, "missing": 5, "blocked": 1}
	_, alerts := h.regressions()
	if len(alerts) != 1 || !strings.Contains(alerts[0], "evidence coverage") {
		t.Fatal(alerts)
	}
	h[0].Orchestrator.FinalEvidence.Checks = map[string]int{"passed": 5, "failed": 5}
	_, alerts = h.regressions()
	if len(alerts) != 1 || !strings.Contains(alerts[0], "pass rate") {
		t.Fatal(alerts)
	}
	h[0].Orchestrator.FinalEvidence.Checks = nil
	h[0].Orchestrator.FinalVerification = map[string]int{"failed": 20}
	if _, alerts = h.regressions(); len(alerts) != 0 {
		t.Fatal(alerts)
	}
}

func TestTaskOutcomesReviewRepairAndGradesReplay(t *testing.T) {
	r, md := replay(t, `
{"type":"session","id":"private-session"}
{"type":"model_change","modelId":"orchestrator"}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"taskId":"private-task","kind":"task","status":"started"}}
{"type":"message","message":{"role":"user","content":"private-prompt"}}
{"type":"message","message":{"role":"assistant","model":"gemini-neon","usage":{"cost":{"total":1}}}}
{"type":"message","message":{"role":"toolResult","toolName":"orchestrator_handoff","details":{"action":"execute","accepted":true}}}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"taskId":"private-task","kind":"routing","recommendation":"planner","actual":"executor","route":"warm"}}
{"type":"message","message":{"role":"assistant","model":"gemini-helium","usage":{"cost":{"total":2}},"stopReason":"error"}}
{"type":"message","message":{"role":"assistant","model":"gemini-helium","usage":{"cost":{"total":3}}}}
{"type":"message","message":{"role":"toolResult","toolName":"orchestrator_handoff","details":{"action":"review","accepted":true}}}
{"type":"message","message":{"role":"assistant","model":"gemini-neon","usage":{"cost":{"total":4}},"stopReason":"stop"}}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"taskId":"private-task","kind":"recovery","status":"review"}}
{"type":"custom_message","customType":"orchestrator.receipt.v1","details":{"kind":"fallback-review"}}
{"type":"message","message":{"role":"assistant","model":"gemini-neon","usage":{"cost":{"total":5}}}}
{"type":"message","message":{"role":"toolResult","toolName":"orchestrator_handoff","details":{"action":"execute","accepted":true}}}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"taskId":"private-task","kind":"repair","status":"started","cycle":1,"edited":false}}
{"type":"message","message":{"role":"assistant","model":"gemini-helium","usage":{"cost":{"total":6}}}}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"taskId":"private-task","kind":"repair","status":"passed","cycle":1,"edited":true}}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"taskId":"private-task","kind":"review","status":"substantive","repair":true}}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"taskId":"private-task","kind":"verification","status":"passed","checks":["passed"],"invalidator":"private-command","staleCount":0,"final":true}}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"taskId":"private-task","kind":"task","status":"settled","outcome":"passed","route":"warm"}}
{"type":"custom","customType":"orchestrator.acceptance.v1","data":{"taskId":"private-task","status":"accepted"}}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"taskId":"other","kind":"task","status":"started"}}
{"type":"message","message":{"role":"assistant","model":"gemini-neon","usage":{"cost":{"total":7}}}}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"taskId":"other","kind":"repair","status":"started","cycle":1,"edited":false}}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"taskId":"other","kind":"repair","status":"failed","cycle":1,"edited":false}}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"taskId":"other","kind":"repair","status":"failed","cycle":1,"edited":false}}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"taskId":"other","kind":"task","status":"blocked","outcome":"failed","route":"direct"}}
{"type":"custom","customType":"orchestrator.acceptance.v1","data":{"taskId":"other","status":"accepted"}}
{"type":"custom","customType":"orchestrator.acceptance.v1","data":{"taskId":"other","status":"reopened"}}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"taskId":"third","kind":"task","status":"started"}}
{"type":"message","message":{"role":"assistant","model":"gemini-neon","usage":{"cost":{"total":8}},"stopReason":"aborted"}}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"taskId":"third","kind":"task","status":"aborted","route":"isolated"}}
{"type":"custom","customType":"orchestrator.acceptance.v1","data":{"taskId":"third","status":"accepted"}}
{"type":"message","message":{"role":"assistant","model":"gemini-neon","usage":{"cost":{"total":9}},"stopReason":"stop"}}
{"type":"usage","kind":"outline","usage":{"cost":{"total":10}}}`)
	o := r.Orchestrator
	if o.ReviewTurns != 1 || o.ReviewCostUSD != 4 || o.FallbackReviews != 1 || o.FallbackReviewTurns != 1 || o.FallbackReviewCostUSD != 5 || o.ReviewReexecutes != 0 || o.FallbackReviewReexecutes != 1 || o.Repairs.Started != 2 || o.Repairs.Edited != 1 || o.Repairs.Outcomes["failed"] != 1 || o.ReviewRepairs != 1 {
		t.Fatal(o)
	}
	x := o.Tasks
	if x.Count != 3 || x.Complete != 3 || x.Accepted != 1 || x.Grades["reopened"] != 1 || x.Coverage.OrphanGrades != 1 || x.Coverage.Ungraded != 1 || x.Coverage.UnknownOutcome != 1 || x.Coverage.LinkedCalls != 8 || x.Coverage.UnlinkedUSD != 9 || x.Coverage.UnlinkedSideUSD != 10 || x.USDPerAccepted == nil || *x.USDPerAccepted != 36 || x.Retries != 1 || x.RetryUSD != 3 {
		t.Fatal(x)
	}
	if x.ByOutcome["failed"].CostUSD != 7 || x.ByOutcome["unknown"].CostUSD != 8 || x.ByRoute["direct"].USDPerAccepted != nil || x.ByRecommendationRoute["planner->warm"].CostUSD != 21 || x.ByRepair["repair"].CostUSD != 28 {
		t.Fatal(x)
	}
	row := x.Rows[0]
	if row.Evidence.Declared["passed"] != 1 || row.CostUSD != 21 || row.Repairs.Outcomes["passed"] != 1 || row.Recovery["review"] != 1 || row.FallbackReviewUSD != 5 || row.ExplicitReviewUSD != 4 || row.Grade != "accepted" {
		t.Fatal(row)
	}
	if !strings.Contains(md, "| All | 3 | 3 | 36.000 | 36.000 | 1 | 36.000 |") {
		t.Fatal(md)
	}
}

func TestLegacyAndIncompleteTasksHaveNoAcceptanceDenominator(t *testing.T) {
	r, _ := replay(t, `
{"type":"message","message":{"role":"assistant","model":"gemini-neon","usage":{"cost":{"total":4}}}}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"kind":"verification","final":true,"status":"passed"}}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"taskId":"x","kind":"task","status":"settled","outcome":"passed","route":"private-route"}}
{"type":"custom","customType":"orchestrator.acceptance.v1","data":{"taskId":"x","status":"accepted"}}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"taskId":"y","kind":"task","status":"started"}}
{"type":"message","message":{"role":"assistant","model":"gemini-neon","stopReason":"stop","usage":{"cost":{"total":5}}}}`)
	x := r.Orchestrator.Tasks
	if x.Count != 2 || x.Accepted != 1 || x.Complete != 0 || x.USDPerAccepted != nil || x.Status["open"] != 1 || x.Coverage.UnlinkedUSD != 4 || x.ByRoute["unknown"].Count != 2 || x.Coverage.UnlinkedFinalVerdicts != 1 {
		t.Fatal(x)
	}
}

func TestExplicitReplayPairsOnly(t *testing.T) {
	dir := t.TempDir()
	for i, trial := range []struct {
		pair, route, grade string
		usd                int
	}{
		{"private-pair", "direct", "accepted", 2}, {"private-pair", "warm", "rejected", 3},
		{"ambiguous", "direct", "accepted", 4}, {"ambiguous", "direct", "accepted", 5}, {"ambiguous", "warm", "accepted", 6},
		{"", "direct", "accepted", 7}, {"", "warm", "accepted", 8},
	} {
		fixture(t, dir, fmt.Sprintf("trial-%d", i), fmt.Sprintf(`
{"type":"custom","customType":"orchestrator.audit.v1","data":{"taskId":"trial","kind":"task","status":"started","pairId":%q}}
{"type":"message","message":{"role":"assistant","model":"gemini-neon","usage":{"cost":{"total":%d}}}}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"taskId":"trial","kind":"task","status":"settled","route":%q}}
{"type":"custom","customType":"orchestrator.acceptance.v1","data":{"taskId":"trial","status":%q}}`, trial.pair, trial.usd, trial.route, trial.grade))
	}
	x := audit(t, auditOptions{SessionsDir: dir}).Orchestrator.Tasks
	p := x.PairedRoutes["direct->warm"]
	if x.Count != 7 || p == nil || p.Matched != 1 || p.CompleteCostPairs != 1 || p.LeftUSD != 2 || p.RightUSD != 3 || p.BothGraded != 1 || p.LeftAccepted != 1 || p.RightAccepted != 0 || p.Ambiguous != 1 {
		t.Fatal(x, p)
	}
	b, err := json.Marshal(x)
	if err != nil || strings.Contains(string(b), "private-pair") {
		t.Fatal(string(b), err)
	}
}

func TestTaskRouteReplayVariants(t *testing.T) {
	for _, route := range []string{"direct", "warm", "delegated", "isolated"} {
		t.Run(route, func(t *testing.T) {
			r, _ := replay(t, fmt.Sprintf(`
{"type":"custom","customType":"orchestrator.audit.v1","data":{"taskId":"trial","kind":"task","status":"started"}}
{"type":"message","message":{"role":"assistant","model":"gemini-neon","usage":{"cost":{"total":2}}}}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"taskId":"trial","kind":"routing","recommendation":"isolated","actual":"executor"}}
{"type":"custom","customType":"orchestrator.audit.v1","data":{"taskId":"trial","kind":"task","status":"settled","outcome":"passed","route":%q}}
{"type":"custom","customType":"orchestrator.acceptance.v1","data":{"taskId":"trial","status":"rejected"}}`, route))
			x := r.Orchestrator.Tasks
			if x.ByRoute[route].Outcomes["passed"] != 1 || x.ByRecommendationRoute["isolated->"+route].Grades["rejected"] != 1 || x.Accepted != 0 || x.USDPerAccepted != nil {
				t.Fatal(x)
			}
		})
	}
}

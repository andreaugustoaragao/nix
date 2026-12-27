package main

import (
	"bytes"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"
)

// Only render numeric metrics and short Pi session IDs. The general audit
// contains command summaries and tool snippets and must never be published here.
var sessionPrefix = regexp.MustCompile(`^[[:xdigit:]]{8}`)
var longSessionPrefix = regexp.MustCompile(`^[[:xdigit:]]{8}-[[:xdigit:]]{4}`)

func fraction(n, d int) string {
	if d == 0 {
		return "—"
	}
	return fmt.Sprintf("%d/%d (%.1f%%)", n, d, 100*float64(n)/float64(d))
}

func cacheRate(t TransitionSummary) string {
	if t.Input+t.CacheRead+t.CacheWrite == 0 {
		return "—"
	}
	return fmt.Sprintf("%.1f%%", t.CacheHitPct)
}

func totalCounts(m map[string]int) int {
	var n int
	for _, v := range m {
		n += v
	}
	return n
}

func differentRoutes(routes map[string]int) int {
	return totalCounts(routes) - routes["planner->planner"] - routes["executor->executor"] - routes["isolated->isolated"]
}

func renderScorecard(h *scoreHistory, partial bool, alertText string) []byte {
	day, previous := &h[0].Report, &h[1].Report
	var b bytes.Buffer
	p := func(format string, args ...any) { fmt.Fprintf(&b, format, args...) }
	o, prev := day.Orchestrator, previous.Orchestrator
	p("# Orchestrator · %s (local", day.Date)
	if partial {
		p(", in progress")
	}
	p(")\n\n")
	if o.Sessions == 0 {
		p("No Orchestrator model calls recorded.\n\n")
	}
	p("| Metric | %s | %s |\n|---|---:|---:|\n", day.Date, previous.Date)
	row := func(label string, value func(OrchestratorSummary) string) {
		p("| %s | %s | %s |\n", label, value(o), value(prev))
	}
	row("Active / Planner-only sessions", func(x OrchestratorSummary) string { return fmt.Sprintf("%d / %d", x.Sessions, x.PlannerOnlySessions) })
	row("Delegated user messages", func(x OrchestratorSummary) string { return fraction(x.DelegatedUserMessages, x.UserMessages) })
	row("Executions / rejected handoffs", func(x OrchestratorSummary) string {
		return fmt.Sprintf("%d / %d", x.ExecuteHandoffs, x.RejectedHandoffs)
	})
	row("Executions with skip-review enabled", func(x OrchestratorSummary) string { return fraction(x.SkipReviewHandoffs, x.ExecuteHandoffs) })
	row("Auto-replans / interruptions", func(x OrchestratorSummary) string { return fmt.Sprintf("%d / %d", x.AutoReplans, x.Interruptions) })
	row("Direct stops / model switches away", func(x OrchestratorSummary) string { return fmt.Sprintf("%d / %d", x.DirectStops, x.SwitchesAway) })
	row("Explicit / fallback reviews", func(x OrchestratorSummary) string { return fmt.Sprintf("%d / %d", x.ReviewHandoffs, x.FallbackReviews) })
	row("Explicit / fallback review calls (USD)", func(x OrchestratorSummary) string {
		return fmt.Sprintf("%d ($%.3f) / %d ($%.3f)", x.ReviewTurns, x.ReviewCostUSD, x.FallbackReviewTurns, x.FallbackReviewCostUSD)
	})
	row("Final verdicts: declared / implicit-only / unknown", func(x OrchestratorSummary) string {
		v := x.FinalEvidence
		return fmt.Sprintf("%d / %d / %d", totalCounts(v.Declared), totalCounts(v.ImplicitOnly), totalCounts(v.Unknown))
	})
	row("Final check evidence coverage", func(x OrchestratorSummary) string {
		c := x.FinalEvidence.Checks
		return fraction(c["passed"]+c["failed"], totalCounts(c))
	})
	row("Passing / executed final checks", func(x OrchestratorSummary) string {
		c := x.FinalEvidence.Checks
		return fraction(c["passed"], c["passed"]+c["failed"])
	})
	row("Substantive reviews", func(x OrchestratorSummary) string { return fraction(x.Reviews["substantive"], totalCounts(x.Reviews)) })
	row("Repair cycles started / ended / edited", func(x OrchestratorSummary) string {
		return fmt.Sprintf("%d / %d / %d", x.Repairs.Started, totalCounts(x.Repairs.Outcomes), x.Repairs.Edited)
	})
	row("Raw tool errors", func(x OrchestratorSummary) string {
		return fraction(x.PlannerTools.Errors+x.ExecutorTools.Errors, x.PlannerTools.Results+x.ExecutorTools.Results)
	})
	row("Unresolved / flagged tools (incl. nonzero exits)", func(x OrchestratorSummary) string {
		return fraction(x.PlannerTools.Unresolved+x.ExecutorTools.Unresolved, x.PlannerTools.Flagged+x.ExecutorTools.Flagged)
	})
	row("Planner → Executor cache", func(x OrchestratorSummary) string { return cacheRate(x.PlanToExec) })
	row("Executor → Planner cache", func(x OrchestratorSummary) string { return cacheRate(x.ExecToPlan) })
	row("Executor share of calls", func(x OrchestratorSummary) string {
		return fraction(x.ExecutorTurns, x.PlannerTurns+x.ExecutorTurns+x.UnclassifiedTurns)
	})
	row("Avg consecutive calls (Plan / Exec)", func(x OrchestratorSummary) string {
		if x.PlannerRuns == 0 && x.ExecutorRuns == 0 {
			return "—"
		}
		pAvg, eAvg := "—", "—"
		if x.PlannerRuns > 0 {
			pAvg = fmt.Sprintf("%.1f", float64(x.PlannerTurns)/float64(x.PlannerRuns))
		}
		if x.ExecutorRuns > 0 {
			eAvg = fmt.Sprintf("%.1f", float64(x.ExecutorTurns)/float64(x.ExecutorRuns))
		}
		return fmt.Sprintf("%s / %s", pAvg, eAvg)
	})
	row("Zero-cache Executor entries", func(x OrchestratorSummary) string { return fraction(x.PlanToExec.ZeroCacheCalls, x.PlanToExec.Count) })
	row("Shadow disagreements", func(x OrchestratorSummary) string {
		return fraction(differentRoutes(x.Routing), totalCounts(x.Routing))
	})
	row("Main / background / subagents (USD)", func(x OrchestratorSummary) string {
		return fmt.Sprintf("%.2f / %.2f / %.2f", x.MainCostUSD, x.BackgroundCostUSD, x.SubagentCostUSD)
	})
	row("Recorded total (USD)", func(x OrchestratorSummary) string { return fmt.Sprintf("%.2f", x.RecordedCostUSD) })
	row("Main USD per user message", func(x OrchestratorSummary) string {
		if x.UserMessages == 0 {
			return "—"
		}
		return fmt.Sprintf("%.3f", x.MainCostUSD/float64(x.UserMessages))
	})
	b.WriteString(alertText)
	b.WriteString(h.trends())
	p("\n## Signals\n\n")
	v := o.FinalEvidence
	p("- Final verdicts: %s. Declared: %s; implicit-only: %s; unknown scope: %s.\n", countsText(o.FinalVerification), countsText(v.Declared), countsText(v.ImplicitOnly), countsText(v.Unknown))
	p("- Declared final checks: %s. Stale: %d (%d verdicts without stale counts). Extension build: %s. Deployment: %s.\n", countsText(v.Checks), v.StaleCount, v.StaleUnknown, countsText(v.Extension), countsText(v.Deployment))
	if v.LastAttempts != nil || v.ExtensionAttempts != nil {
		p("- Last attempts (may be stale): declared %s; extension build %s. Invalidation: %s.\n", countsText(v.LastAttempts), countsText(v.ExtensionAttempts), countsText(v.Invalidators))
	}
	p("- Reviews: %s. Repair outcomes: %s. Recovery decisions: %s.\n", countsText(o.Reviews), countsText(o.Repairs.Outcomes), countsText(o.Recovery))
	x, y := o.PlannerTools, o.ExecutorTools
	p("- Ordinary tools: %d raw error flags, %d nonzero exits (overlap); %d benign, %d guard, %d blocked, %d cancelled, %d recovered by identical retry, %d unresolved. Wait context: %d (not a failure cause).\n", x.Errors+y.Errors, x.NonzeroExit+y.NonzeroExit, x.Benign+y.Benign, x.Guard+y.Guard, x.Blocked+y.Blocked, x.Cancelled+y.Cancelled, x.Recovered+y.Recovered, x.Unresolved+y.Unresolved, x.WaitContext+y.WaitContext)
	p("- Extension tool attempts (separate): top-level %s; nested %s.\n", countsText(o.ToolAttempts.TopLevel), countsText(o.ToolAttempts.Nested))
	if o.Nested.Total > 0 {
		p("- Nested codemode outcomes (separate): wrappers(partial=%d recovered=%d failed=%d), calls=%d (ok=%d unresolved=%d recovered=%d blocked=%d cancelled=%d benign=%d unknown=%d), error kinds: %s.\n",
			o.Nested.PartialWrappers, o.Nested.RecoveredWrappers, o.Nested.FailedWrappers,
			o.Nested.Total, o.Nested.Succeeded, o.Nested.Unresolved, o.Nested.Recovered,
			o.Nested.Blocked, o.Nested.Cancelled, o.Nested.Benign, o.Nested.Unknown, countsText(o.Nested.ByErrorKind))
	}
	if c := o.Corrections; c.Applied+c.Unattributed+c.Duplicates > 0 {
		p("- Provider corrections: %d applied (%+.4f USD, included), %d duplicates, %d unattributed (%+.4f USD, excluded from Orchestrator spend).\n", c.Applied, c.AppliedUSD, c.Duplicates, c.Unattributed, c.UnattributedUSD)
	}
	if o.RejectedHandoffs > 0 {
		totalHandoffs := o.ExecuteHandoffs + o.ReviewHandoffs + o.ReplanHandoffs + o.RejectedHandoffs
		p("- Rejected handoffs: %s (%s).\n", fraction(o.RejectedHandoffs, totalHandoffs), countsText(o.RejectedReasons))
	}
	p("- Shadow recommendation → actual: %s. Recommendations do not change routing.\n", countsText(o.Routing))
	p("- Main spend: Planner $%.2f, Executor $%.2f. Briefs $%.2f, Executor entry calls $%.2f and explicit review calls $%.2f are overlapping subsets, not extras.\n", o.PlannerCostUSD, o.ExecutorCostUSD, o.ExecuteBriefCostUSD, o.PlanToExec.CostUSD, o.ReviewCostUSD)
	if o.UnclassifiedTurns > 0 {
		p("- Included in main spend but not assigned to a role: %d calls ($%.3f).\n", o.UnclassifiedTurns, o.UnclassifiedCostUSD)
	}
	if n := o.Background["next-step"]; n != nil {
		share := ""
		if o.RecordedCostUSD > 0 {
			share = fmt.Sprintf(" (%.1f%% of recorded spend)", 100*n.CostUSD/o.RecordedCostUSD)
		}
		p("- Next-step: $%.2f%s for %d predictions, including $%.2f for %d zero-cache calls.\n", n.CostUSD, share, n.Calls, n.ZeroCacheCostUSD, n.ZeroCacheCalls)
	}
	if len(o.RepeatPlanToExecByGap) > 0 {
		var parts []string
		for _, k := range []string{"1-2", "3-5", "6+"} {
			if ts := o.RepeatPlanToExecByGap[k]; ts != nil && ts.Count > 0 {
				parts = append(parts, fmt.Sprintf("%s calls: %s (n=%d)", k, cacheRate(*ts), ts.Count))
			}
		}
		if len(parts) > 0 {
			p("- Repeat Executor entry cache by Planner gap: %s.\n", strings.Join(parts, ", "))
		}
	}
	if len(o.GuardBlocks) > 0 {
		p("- Preventable/guard blocks: %s.\n", countsText(o.GuardBlocks))
	}
	if v.Checks["failed"] > 0 {
		p("- **Failed declared checks:** %d.\n", v.Checks["failed"])
	}
	if o.FinalVerification["missing"]+o.FinalVerification["blocked"]+o.Reviews["insufficient"]+v.StaleCount > 0 {
		p("- **Inspect evidence:** %d missing verdicts, %d blocked verdicts; %d insufficient reviews. Not failed tests.\n", o.FinalVerification["missing"], o.FinalVerification["blocked"], o.Reviews["insufficient"])
	}
	if n := differentRoutes(o.Routing); n > 0 {
		p("- **Inspect routing:** %d shadow disagreement(s). Compare outcomes before changing defaults.\n", n)
	}
	for _, warning := range o.Warnings {
		p("- **Cache:** %s\n", warning)
	}
	t := &o.Tasks
	p("\n## Whole tasks (attributable main calls through outcome)\n\n")
	p("Linked calls: %s; unlinked main $%.3f. Task outcomes: %s; operator grades: %s. %d tasks without a final verdict.\n\n", fraction(t.Coverage.LinkedCalls, t.Coverage.PhysicalCalls), t.Coverage.UnlinkedUSD, countsText(t.Outcomes), countsText(t.Grades), t.Coverage.WithoutFinalVerdict)
	if t.Count > 0 {
		p("| Cohort | Tasks | Complete cost | Observed USD | Complete USD | Accepted (complete) | USD / accepted |\n|---|---:|---:|---:|---:|---:|---:|\n")
		group := func(label string, g *TaskGroup) {
			if g == nil {
				return
			}
			per := "—"
			if g.USDPerAccepted != nil {
				per = fmt.Sprintf("%.3f", *g.USDPerAccepted)
			}
			p("| %s | %d | %d | %.3f | %.3f | %d | %s |\n", label, g.Count, g.Complete, g.CostUSD, g.CompleteUSD, g.AcceptedComplete, per)
		}
		group("All", &t.TaskGroup)
		for _, k := range []string{"passed", "failed", "missing", "blocked", "unknown"} {
			group(k, t.ByOutcome[k])
		}
		group("With repair", t.ByRepair["repair"])
		for _, k := range []string{"direct", "delegated", "warm", "isolated", "mixed", "unknown"} {
			group("Route: "+k, t.ByRoute[k])
		}
		p("\nTask totals follow the terminal day, including earlier calls, retries and reviews. Open tasks are partial; side spend is unlinked. Cohorts overlap. USD / accepted includes all complete-cost tasks, including failed and ungraded work, divided only by explicit operator acceptances in that cohort.\n")
	}
	if n := t.Suggestions; n.Shown+n.Accepted+n.Retained+n.Discarded > 0 {
		p("\nNext-step events (all selected logs): %d shown, %d accepted, %d retained, %d discarded.\n", n.Shown, n.Accepted, n.Retained, n.Discarded)
	}
	if len(o.PerSession) > 0 {
		p("\n## Sessions by recorded spend\n\n| ID | Planner / Executor calls | Executes | Entry cache | Unresolved / flagged | Final verdicts | Reviews | Shadow differences | USD |\n|---|---:|---:|---:|---:|---|---|---:|---:|\n")
		sessions := append([]OrchestratorSession(nil), o.PerSession...)
		sort.Slice(sessions, func(i, j int) bool {
			if sessions[i].RecordedCostUSD != sessions[j].RecordedCostUSD {
				return sessions[i].RecordedCostUSD > sessions[j].RecordedCostUSD
			}
			return sessions[i].ID < sessions[j].ID
		})
		seen := make(map[string]int)
		for _, s := range sessions {
			seen[sessionPrefix.FindString(s.ID)]++
		}
		for _, s := range sessions {
			id := sessionPrefix.FindString(s.ID)
			if id == "" {
				id = "unknown"
			} else if seen[id] > 1 && longSessionPrefix.MatchString(s.ID) {
				id = s.ID[:13]
			}
			p("| `%s` | %d / %d | %d | %s | %s | %s | %s | %s | %.2f |\n", id, s.PlannerTurns, s.ExecutorTurns, s.ExecuteHandoffs, cacheRate(s.PlanToExec), fraction(s.PlannerTools.Unresolved+s.ExecutorTools.Unresolved, s.PlannerTools.Flagged+s.ExecutorTools.Flagged), countsText(s.FinalVerification), countsText(s.Reviews), fraction(differentRoutes(s.Routing), totalCounts(s.Routing)), s.RecordedCostUSD)
		}
	}
	p("\n— = no denominator. Only logged outcomes count; a stop is not proof of success. Cost and cache comparisons are descriptive, not measured savings.\n")
	return b.Bytes()
}

// Stage each private report beside its destination. A failed scan or write
// leaves the previous report intact; rerunning the job replaces, never appends.
func writeCard(dir, name string, data []byte) error {
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	f, err := os.CreateTemp(dir, ".scorecard-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	_, err = f.Write(data)
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	return os.Rename(f.Name(), filepath.Join(dir, name))
}

func scorecard(out io.Writer, opts auditOptions, dir string) error {
	if opts.Now.IsZero() {
		opts.Now = time.Now()
	}
	yesterday := opts.Now.AddDate(0, 0, -1).Format(time.DateOnly)
	if opts.Date == "" {
		opts.Date = yesterday
	}
	date, err := time.ParseInLocation(time.DateOnly, opts.Date, opts.Now.Location())
	if err != nil || opts.Date > opts.Now.Format(time.DateOnly) {
		return fmt.Errorf("invalid or future scorecard date %q", opts.Date)
	}
	if dir != "" && (opts.Session != "" || opts.Date > yesterday) {
		return fmt.Errorf("only complete, unfiltered local days can be saved; omit --scorecard-dir to preview")
	}
	if info, err := os.Stat(opts.SessionsDir); err != nil || !info.IsDir() {
		return fmt.Errorf("session directory unavailable: %s", opts.SessionsDir)
	}
	opts.PiRsBin = ""
	opts.Scorecard = true
	opts.history = newHistory(date)
	day, err := runAudit(opts)
	if err != nil {
		return err
	}
	alertText, alerts := opts.history.regressions()
	data := renderScorecard(opts.history, day.Date > yesterday, alertText)
	if dir == "" {
		_, err = out.Write(data)
		return err
	}
	if err := writeCard(dir, day.Date+".md", data); err != nil {
		return err
	}
	if day.Date == yesterday {
		if err := writeCard(dir, "latest.md", data); err != nil {
			return err
		}
		if opts.notify {
			return notifyOnce(dir, day.Date, alerts, desktopAlert)
		}
	}
	return nil
}

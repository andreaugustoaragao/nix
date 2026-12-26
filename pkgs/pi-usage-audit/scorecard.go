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
	return totalCounts(routes) - routes["planner->planner"] - routes["executor->executor"]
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
	row("Passing final checks", func(x OrchestratorSummary) string {
		return fraction(x.FinalVerification["passed"], totalCounts(x.FinalVerification))
	})
	row("Substantive reviews", func(x OrchestratorSummary) string { return fraction(x.Reviews["substantive"], totalCounts(x.Reviews)) })
	row("Observed repairs / logged reviews", func(x OrchestratorSummary) string { return fraction(x.ReviewRepairs, totalCounts(x.Reviews)) })
	row("Tool errors", func(x OrchestratorSummary) string {
		return fraction(x.PlannerTools.Errors+x.ExecutorTools.Errors, x.PlannerTools.Results+x.ExecutorTools.Results)
	})
	row("Planner → Executor cache", func(x OrchestratorSummary) string { return cacheRate(x.PlanToExec) })
	row("Executor → Planner cache", func(x OrchestratorSummary) string { return cacheRate(x.ExecToPlan) })
	row("Executor share of calls", func(x OrchestratorSummary) string {
		return fraction(x.ExecutorTurns, x.PlannerTurns+x.ExecutorTurns)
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
	p("- Final checks: %s. Reviews: %s.\n", countsText(o.FinalVerification), countsText(o.Reviews))
	if o.RejectedHandoffs > 0 {
		totalHandoffs := o.ExecuteHandoffs + o.ReviewHandoffs + o.ReplanHandoffs + o.RejectedHandoffs
		p("- Rejected handoffs: %s (%s).\n", fraction(o.RejectedHandoffs, totalHandoffs), countsText(o.RejectedReasons))
	}
	p("- Shadow recommendation → actual: %s. Recommendations do not change routing.\n", countsText(o.Routing))
	p("- Main spend: Planner $%.2f, Executor $%.2f. Briefs $%.2f, Executor entry calls $%.2f and explicit review calls $%.2f are overlapping subsets, not extras.\n", o.PlannerCostUSD, o.ExecutorCostUSD, o.ExecuteBriefCostUSD, o.PlanToExec.CostUSD, o.ReviewCostUSD)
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
	if bad := totalCounts(o.FinalVerification) - o.FinalVerification["passed"]; bad > 0 || o.Reviews["insufficient"] > 0 {
		p("- **Inspect evidence:** %d non-passing final results; %d insufficient reviews.\n", bad, o.Reviews["insufficient"])
	}
	if n := differentRoutes(o.Routing); n > 0 {
		p("- **Inspect routing:** %d shadow disagreement(s). Compare outcomes before changing defaults.\n", n)
	}
	for _, warning := range o.Warnings {
		p("- **Cache:** %s\n", warning)
	}
	if len(o.PerSession) > 0 {
		p("\n## Sessions by recorded spend\n\n| ID | Planner / Executor calls | Executes | Entry cache | Tool errors | Final checks | Reviews | Shadow differences | USD |\n|---|---:|---:|---:|---:|---|---|---:|---:|\n")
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
			p("| `%s` | %d / %d | %d | %s | %d | %s | %s | %s | %.2f |\n", id, s.PlannerTurns, s.ExecutorTurns, s.ExecuteHandoffs, cacheRate(s.PlanToExec), s.PlannerTools.Errors+s.ExecutorTools.Errors, countsText(s.FinalVerification), countsText(s.Reviews), fraction(differentRoutes(s.Routing), totalCounts(s.Routing)), s.RecordedCostUSD)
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

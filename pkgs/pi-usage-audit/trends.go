package main

import (
	"fmt"
	"strings"
	"time"
)

// Newest day first. Parse the JSONL once, then replay only the compact events
// for days present in each session. Replay pre-window model and handoff state
// and let later receipts confirm attribution across midnight as in --date.
type scoreDay struct {
	Report
	start, end time.Time
	model      economics
}

type scoreHistory [14]scoreDay

func newHistory(date time.Time) *scoreHistory {
	var h scoreHistory
	for i := range h {
		start := date.AddDate(0, 0, -i)
		h[i] = scoreDay{Report: Report{Date: start.Format(time.DateOnly)}, start: start, end: start.AddDate(0, 0, 1)}
	}
	return &h
}

func (h *scoreHistory) addSession(id string, events []*event) {
	for i := range h {
		d := &h[i]
		present := false
		for _, e := range events {
			e.after = !e.at.Before(d.end)
			e.count = !e.after && !e.at.Before(d.start)
			present = present || e.count
			// Sources reference the original event objects. Reset attribution,
			// including stale selection pointers, before replaying another day.
			e.role, e.selection, e.run, e.users = "", "", nil, nil
			e.inFlight, e.review, e.tool.recovered = false, "", false
		}
		if present {
			d.Orchestrator.session(id, events)
			d.model.addSession(events)
		}
	}
}

type window struct {
	activeDays, users, delegated, calls, toolErrors, tools, interrupted, executions                int
	passed, checks, evidenced, declared, verdicts, reviewed, reviews, repairs, differences, routes int
	unresolved, flagged                                                                            int
	main, spend                                                                                    float64
	entry, back                                                                                    TransitionSummary
	model                                                                                          economics
}

func combineCache(dst *TransitionSummary, src TransitionSummary) {
	dst.Count += src.Count
	dst.CacheRead += src.CacheRead
	dst.CacheWrite += src.CacheWrite
	dst.Input += src.Input
	dst.ZeroCacheCalls += src.ZeroCacheCalls
	if n := dst.Input + dst.CacheRead + dst.CacheWrite; n > 0 {
		dst.CacheHitPct = 100 * float64(dst.CacheRead) / float64(n)
	}
}

func summarize(days []scoreDay) (w window) {
	for i := range days {
		d := &days[i]
		x := &d.Orchestrator
		if x.Sessions > 0 {
			w.activeDays++
		}
		w.users += x.UserMessages
		w.delegated += x.DelegatedUserMessages
		w.calls += x.PlannerTurns + x.ExecutorTurns + x.UnclassifiedTurns
		w.executions += x.ExecuteHandoffs
		w.interrupted += x.Interruptions
		w.toolErrors += x.PlannerTools.Errors + x.ExecutorTools.Errors
		w.tools += x.PlannerTools.Results + x.ExecutorTools.Results
		w.flagged += x.PlannerTools.Flagged + x.ExecutorTools.Flagged
		w.unresolved += x.PlannerTools.Unresolved + x.ExecutorTools.Unresolved
		v := x.FinalEvidence
		w.passed += v.Checks["passed"]
		w.evidenced += v.Checks["passed"] + v.Checks["failed"]
		w.checks += totalCounts(v.Checks)
		w.declared += totalCounts(v.Declared)
		w.verdicts += totalCounts(x.FinalVerification)
		w.reviewed += x.Reviews["substantive"]
		w.reviews += totalCounts(x.Reviews)
		w.repairs += x.Repairs.Started
		w.differences += differentRoutes(x.Routing)
		w.routes += totalCounts(x.Routing)
		w.main += x.MainCostUSD
		w.spend += x.RecordedCostUSD
		combineCache(&w.entry, x.PlanToExec)
		combineCache(&w.back, x.ExecToPlan)
		w.model.Blocks += d.model.Blocks
		w.model.Excluded += d.model.Excluded
		w.model.Observed += d.model.Observed
		w.model.Direct90 += d.model.Direct90
		w.model.Direct95 += d.model.Direct95
		w.model.Direct98 += d.model.Direct98
	}
	return w
}

func (w window) perUser() string {
	if w.users == 0 {
		return "—"
	}
	return fmt.Sprintf("%.3f", w.main/float64(w.users))
}

func (h *scoreHistory) trends() string {
	var b strings.Builder
	p := func(format string, args ...any) { fmt.Fprintf(&b, format, args...) }
	a, z := summarize(h[:7]), summarize(h[7:])
	p("\n## Rolling seven-day comparison\n\n")
	p("| Metric | %s – %s | %s – %s |\n|---|---:|---:|\n", h[6].Date, h[0].Date, h[13].Date, h[7].Date)
	p("| Active days | %d/7 | %d/7 |\n", a.activeDays, z.activeDays)
	p("| Model calls | %d | %d |\n", a.calls, z.calls)
	p("| Delegated messages | %s | %s |\n", fraction(a.delegated, a.users), fraction(z.delegated, z.users))
	p("| Executions / interruptions | %d / %d | %d / %d |\n", a.executions, a.interrupted, z.executions, z.interrupted)
	p("| Declared / all final verdicts | %s | %s |\n", fraction(a.declared, a.verdicts), fraction(z.declared, z.verdicts))
	p("| Final check evidence coverage | %s | %s |\n", fraction(a.evidenced, a.checks), fraction(z.evidenced, z.checks))
	p("| Passing / executed final checks | %s | %s |\n", fraction(a.passed, a.evidenced), fraction(z.passed, z.evidenced))
	p("| Substantive reviews | %s | %s |\n", fraction(a.reviewed, a.reviews), fraction(z.reviewed, z.reviews))
	p("| Repair cycles started | %d | %d |\n", a.repairs, z.repairs)
	p("| Raw tool errors | %s | %s |\n", fraction(a.toolErrors, a.tools), fraction(z.toolErrors, z.tools))
	p("| Unresolved / flagged tools | %s | %s |\n", fraction(a.unresolved, a.flagged), fraction(z.unresolved, z.flagged))
	p("| Planner → Executor cache | %s | %s |\n", cacheRate(a.entry), cacheRate(z.entry))
	p("| Executor → Planner cache | %s | %s |\n", cacheRate(a.back), cacheRate(z.back))
	p("| Shadow disagreements | %s | %s |\n", fraction(a.differences, a.routes), fraction(z.differences, z.routes))
	p("| Main USD per user message | %s | %s |\n", a.perUser(), z.perUser())
	p("| Recorded total (USD) | %.2f | %.2f |\n", a.spend, z.spend)
	p("\nRates pool observations; cache hits are token-weighted. Active days have model calls. Missing telemetry is not a failure.\n")
	p("\n## Delegation economics (execution-only model, USD)\n\n")
	p("| Window | Comparable / excluded | Recorded split | Modeled direct (95%%) | Modeled savings at 90%% / 95%% / 98%% |\n|---|---:|---:|---:|---:|\n")
	row := func(label string, m economics) {
		p("| %s | %d / %d | ", label, m.Blocks, m.Excluded)
		if m.Blocks == 0 {
			p("— | — | — |\n")
			return
		}
		p("%.3f | %.3f | %+.3f / %+.3f / %+.3f |\n", m.Observed, m.Direct95, m.Direct90-m.Observed, m.Direct95-m.Observed, m.Direct98-m.Observed)
	}
	row("Report day", h[0].model)
	row("Latest 7 days", a.model)
	row("Prior 7 days", z.model)
	p("\nExecution-only, excluding Planner review and subsequent repair cycles from each block. Positive favors delegation; negative favors direct Neon. Recorded split = brief + Executor calls, already in main spend. Direct assumes the same work at Neon rates, changing only the first prompt’s cache share and removing routing-only calls. Incomplete, interrupted, cross-day or unpriced blocks are excluded. This is not measured savings or proof of quality.\n")
	return b.String()
}

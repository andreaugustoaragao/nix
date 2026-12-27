package main

import (
	"math"
	"testing"
)

func economicsCall(name, reason string, input, read int64, usd float64) *event {
	e := &event{kind: "assistant", count: true, name: name, reason: reason}
	e.setUsage(&rawUsage{Input: input, CacheRead: read, Output: 2000, Cost: &rawCost{Total: usd}})
	return e
}

func economicsBlock() []*event {
	brief := economicsCall("litellm/gemini-4-neon", "toolUse", 10000, 10000, .0615)
	return []*event{
		{kind: "model_change", count: true, name: "pi/orchestrator"},
		brief,
		{kind: "accepted", count: true, name: "execute", source: brief},
		economicsCall("gemini-helium", "stop", 80000, 20000, .1365),
	}
}

func checkEconomics(t *testing.T, got, want economics) {
	t.Helper()
	close := func(a, b float64) bool { return math.Abs(a-b) < 1e-12 }
	if got.Blocks != want.Blocks || got.Excluded != want.Excluded || !close(got.Observed, want.Observed) ||
		!close(got.Direct90, want.Direct90) || !close(got.Direct95, want.Direct95) || !close(got.Direct98, want.Direct98) {
		t.Fatalf("got %+v, want %+v", got, want)
	}
}

func TestEconomicsReviewAndDirectStop(t *testing.T) {
	events := economicsBlock()
	events[3].reason = "toolUse"
	review := economicsCall("gemini-helium", "toolUse", 100000, 0, .165)
	events = append(events,
		&event{kind: "tool", count: true, source: events[3], failed: true},
		&event{kind: "background", count: true, cost: 50},
		economicsCall("gemini-helium", "toolUse", 100000, 0, .165),
		review, &event{kind: "accepted", count: true, name: "review", source: review},
		economicsCall("gemini-neon", "toolUse", 1, 0, 10)) // Later Planner work is outside the comparison.
	var summary OrchestratorSummary
	summary.session("review", events)
	before := make([]event, len(events))
	for i, e := range events {
		before[i] = *e
	}
	var m economics
	m.addSession(events)
	for i, e := range events {
		if before[i] != *e {
			t.Fatalf("mutated event %d", i)
		}
	}
	// 95%: $0.02925 prompt + $0.03 output on entry, then $0.33 for
	// the second call unchanged at Neon rates. No review request or brief.
	checkEconomics(t, m, economics{Blocks: 1, Observed: .528, Direct90: .4035, Direct95: .38925, Direct98: .3807})

	// An already warmer entry costs MORE under each modeled scenario.
	stop := economicsBlock()[1:] // Legacy inference, no model_change.
	stop[2] = economicsCall("litellm/gemini-4-hydrogen", "stop", 0, 100000, .0225)
	summary.session("stop", stop)
	m.addSession(stop)
	checkEconomics(t, m, economics{Blocks: 2, Observed: .612, Direct90: .477, Direct95: .4485, Direct98: .4314})
}

func TestEconomicsReviewOnlyAndSiblingWork(t *testing.T) {
	for _, order := range []string{"alone", "before", "after"} {
		t.Run(order, func(t *testing.T) {
			events := economicsBlock()
			entry := events[3]
			entry.reason = "toolUse"
			review := &event{kind: "accepted", count: true, name: "review", source: entry}
			tool := &event{kind: "tool", count: true, source: entry}
			want := economics{Blocks: 1, Observed: .198, Direct90: .0735, Direct95: .05925, Direct98: .0507}
			switch order {
			case "alone":
				events = append(events, review)
				want = economics{Excluded: 1} // No work to replay.
			case "before":
				events = append(events, tool, review)
			case "after":
				events = append(events, review, tool)
			}
			var m economics
			new(OrchestratorSummary).session("review", events)
			m.addSession(events)
			checkEconomics(t, m, want)
		})
	}
}

func TestEconomicsExclusionsAndScope(t *testing.T) {
	for _, tc := range []struct {
		name     string
		excluded int
		change   func([]*event)
	}{
		{"outside selection", 0, func(e []*event) { e[0].name = "litellm/gemini-4-neon" }},
		{"rejected", 0, func(e []*event) { e[2].kind = "rejected" }},
		{"previous day's execution", 0, func(e []*event) { e[1].count, e[2].count = false, false }},
		{"next day's execution", 0, func(e []*event) { e[2].count, e[3].count = false, false }},
		{"prior brief", 1, func(e []*event) { e[1].count = false }},
		{"unknown planner under selection", 1, func(e []*event) { e[1].name = "unknown" }},
		{"later stop", 1, func(e []*event) { e[3].count = false }},
		{"missing source", 1, func(e []*event) { e[2].source = nil }},
		{"missing brief cost", 1, func(e []*event) { e[1].cost = 0 }},
		{"missing prompt", 1, func(e []*event) { e[3].usage = rawUsage{} }},
		{"invalid cache", 1, func(e []*event) { e[3].usage.CacheRead = -1 }},
		{"cache write", 1, func(e []*event) { e[3].usage.CacheWrite = 100 }},
		{"nonfinite", 1, func(e []*event) { e[3].cost = math.NaN() }},
		{"inconsistent cost", 1, func(e []*event) { e[3].cost = .001 }},
		{"other provider", 1, func(e []*event) { e[3].name = "other/gemini-helium" }},
		{"failed", 1, func(e []*event) { e[3].failed = true }},
		{"aborted", 1, func(e []*event) { e[3].reason = "aborted" }},
		{"truncated", 1, func(e []*event) { e[3].reason = "length" }},
		{"unfinished", 1, func(e []*event) { e[3].reason = "toolUse" }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			events := economicsBlock()
			tc.change(events)
			var m economics
			new(OrchestratorSummary).session("scope", events)
			m.addSession(events)
			checkEconomics(t, m, economics{Excluded: tc.excluded})
		})
	}
}

func TestEconomicsBlockBoundaries(t *testing.T) {
	for _, boundary := range []*event{
		{kind: "user"},
		{kind: "audit", audit: &auditEvent{Kind: "interrupted"}},
		{kind: "audit", audit: &auditEvent{Kind: "task", Status: "blocked"}},
		{kind: "audit", audit: &auditEvent{Kind: "repair", Status: "started"}},
		{kind: "model_change", name: "other"},
		{kind: "receipt", name: "auto-replan"},
		{kind: "accepted", name: "replan"},
		{kind: "accepted", name: "review"}, // Missing source.
		economicsCall("gemini-neon", "toolUse", 1, 0, 1),
	} {
		t.Run(boundary.kind+boundary.name, func(t *testing.T) {
			events := economicsBlock()
			boundary.count = true
			events[3].reason = "toolUse"
			events = append(events, &event{kind: "tool", count: true, source: events[3]}, boundary,
				economicsCall("gemini-helium", "stop", 100000, 0, .165))
			events = append(events, &event{kind: "user", count: true}) // Independent task, not a review re-execution.
			events = append(events, economicsBlock()...)
			new(OrchestratorSummary).session("boundaries", events)
			var m economics
			m.addSession(events)
			checkEconomics(t, m, economics{Blocks: 1, Excluded: 1, Observed: .198, Direct90: .0735, Direct95: .05925, Direct98: .0507})
		})
	}
}

func TestEconomicsReviewAcrossMidnight(t *testing.T) {
	events := economicsBlock()
	events[3].reason = "toolUse"
	request := economicsCall("gemini-helium", "toolUse", 100000, 0, .165)
	events = append(events, request, &event{kind: "accepted", name: "review", source: request})
	new(OrchestratorSummary).session("split", events)
	var m economics
	m.addSession(events)
	checkEconomics(t, m, economics{Excluded: 1})
	for _, e := range events {
		e.count = !e.count
	}
	m.addSession(events)
	checkEconomics(t, m, economics{Excluded: 1}) // No second exclusion on the return day.
}

func TestEconomicsExcludesReviewReexecution(t *testing.T) {
	events := economicsBlock()
	events = append(events[:1], append([]*event{{kind: "receipt", name: "fallback-review", count: true}}, events[1:]...)...)
	var o OrchestratorSummary
	o.session("repair", events)
	var m economics
	m.addSession(events)
	checkEconomics(t, m, economics{Excluded: 1})
}

func TestEconomicsCustomPair(t *testing.T) {
	events := economicsBlock()
	events[1].name, events[3].name = "provider/p", "provider/e"
	events = append([]*event{{kind: "pair", pair: &modelPair{Planner: "provider/p", Executor: "provider/e"}}}, events...)
	new(OrchestratorSummary).session("custom", events)
	var m economics
	m.addSession(events)
	checkEconomics(t, m, economics{Excluded: 1})
}

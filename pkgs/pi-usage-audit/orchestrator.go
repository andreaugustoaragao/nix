package main

import (
	"encoding/json"
	"strings"
	"time"
)

// Background usage and child runs are separate spend, not model handoffs.
type Spend struct {
	Calls            int     `json:"calls"`
	CostUSD          float64 `json:"costUsd"`
	ZeroCacheCalls   int     `json:"zeroCacheCalls,omitempty"`
	ZeroCacheCostUSD float64 `json:"zeroCacheCostUsd,omitempty"`
}

type SpendByName map[string]*Spend

func (m *SpendByName) add(name string, cost float64, cold bool) {
	if name == "" {
		name = "unknown"
	}
	if *m == nil {
		*m = make(SpendByName)
	}
	s := (*m)[name]
	if s == nil {
		s = &Spend{}
		(*m)[name] = s
	}
	s.Calls++
	s.CostUSD += cost
	if cold {
		s.ZeroCacheCalls++
		s.ZeroCacheCostUSD += cost
	}
}

type SideSpend struct {
	Background        SpendByName `json:"background,omitempty"`
	BackgroundCostUSD float64     `json:"backgroundCostUsd"`
	Subagents         SpendByName `json:"subagents,omitempty"`
	SubagentCostUSD   float64     `json:"subagentCostUsd"`
}

func (s *SideSpend) add(e *event) {
	if e.kind == "subagent" {
		s.Subagents.add(e.name, e.cost, false)
		s.SubagentCostUSD += e.cost
	} else {
		s.Background.add(e.name, e.cost, e.cold())
		s.BackgroundCostUSD += e.cost
	}
}

type TransitionSummary struct {
	Count          int     `json:"count"`
	Input          int64   `json:"input"`
	CacheRead      int64   `json:"cacheRead"`
	CacheWrite     int64   `json:"cacheWrite"`
	CacheHitPct    float64 `json:"cacheHitPct"`
	CostUSD        float64 `json:"costUsd"`
	InputCostUSD   float64 `json:"inputCostUsd"`
	ZeroCacheCalls int     `json:"zeroCacheCalls"`
	WastedUSD      float64 `json:"wastedUsd"` // Legacy 95%-warm scenario, not observed loss.
}

type Transition struct {
	Line           int     `json:"line"`
	From           string  `json:"from"`
	To             string  `json:"to"`
	Model          string  `json:"model"`
	Cause          string  `json:"cause"`
	FirstEntry     bool    `json:"firstEntry,omitempty"`
	HandoffCostUSD float64 `json:"handoffCostUsd,omitempty"`
	TransitionSummary
}

func (t *TransitionSummary) add(e *event, first bool) {
	t.Count++
	t.CostUSD += e.cost
	t.Input += e.usage.Input
	t.CacheRead += e.usage.CacheRead
	t.CacheWrite += e.usage.CacheWrite
	if e.usage.Cost != nil {
		t.InputCostUSD += e.usage.Cost.Input
	}
	if e.cold() {
		t.ZeroCacheCalls++
	}
	if n := t.Input + t.CacheRead + t.CacheWrite; n > 0 {
		t.CacheHitPct = 100 * float64(t.CacheRead) / float64(n)
	}
	// Preserve the original estimate only for the original physical models.
	if !first {
		miss := max(0, float64(e.usage.Input)-0.05*float64(e.usage.Input+e.usage.CacheRead))
		switch defaultRole(e.name) {
		case "planner":
			t.WastedUSD += miss * (3 - 0.15) / 1e6
		case "executor":
			t.WastedUSD += miss * (1.50 - 0.075) / 1e6
		}
	}
}

type Route struct {
	Line           int      `json:"line"`
	Recommendation string   `json:"recommendation"`
	Actual         string   `json:"actual"`
	ContextTokens  int64    `json:"contextTokens"`
	CacheHitPct    *float64 `json:"cacheHitPct"`
	PlannedEdits   int      `json:"plannedEdits"`
	PlannedChecks  int      `json:"plannedChecks"`
}

type auditEvent struct {
	Kind   string `json:"kind"`
	Status string `json:"status"`
	Final  bool   `json:"final"`
	Repair bool   `json:"repair"`
	Route
}

type ToolResults struct {
	Results int `json:"results"`
	Errors  int `json:"errors"`
}

// MainCostUSD uses physical assistant usage once. Transition, brief and review
// costs are overlapping views of it. Only the two side buckets are additive.
type OrchestratorMetrics struct {
	MainCostUSD              float64           `json:"mainCostUsd"`
	RecordedCostUSD          float64           `json:"recordedCostUsd"`
	UserMessages             int               `json:"userMessages"`
	DelegatedUserMessages    int               `json:"delegatedUserMessages"`
	PlannerTurns             int                           `json:"plannerTurns"`
	ExecutorTurns            int                           `json:"executorTurns"`
	PlannerRuns              int                           `json:"plannerRuns,omitempty"`
	ExecutorRuns             int                           `json:"executorRuns,omitempty"`
	PlannerCostUSD           float64                       `json:"plannerCostUsd"`
	ExecutorCostUSD          float64                       `json:"executorCostUsd"`
	VirtualModels            SpendByName                   `json:"virtualModels,omitempty"`
	PhysicalModels           SpendByName                   `json:"physicalModels,omitempty"`
	AssistantErrors          int                           `json:"assistantErrors"`
	PlannerTools             ToolResults                   `json:"plannerTools"`
	ExecutorTools            ToolResults                   `json:"executorTools"`
	SwitchesAway             int                           `json:"switchesAway"`
	SwitchDestinations       map[string]int                `json:"switchDestinations,omitempty"`
	InFlightTurns            int                           `json:"inFlightTurns"`
	PlanToExec               TransitionSummary             `json:"planToExec"`
	ExecToPlan               TransitionSummary             `json:"execToPlan"`
	RepeatPlanToExecByGap    map[string]*TransitionSummary `json:"repeatPlanToExecByGap,omitempty"`
	ExecuteHandoffs          int                           `json:"executeHandoffs"`
	ExecuteBriefCostUSD      float64                       `json:"executeBriefCostUsd"`
	SkipReviewHandoffs       int                           `json:"skipReviewHandoffs"`
	ReviewHandoffs           int                           `json:"reviewHandoffs"`
	ReplanHandoffs           int                           `json:"replanHandoffs"`
	RejectedHandoffs         int                           `json:"rejectedHandoffs"`
	RejectedOutsideSelection int                           `json:"rejectedOutsideSelection"`
	RejectedReasons          map[string]int                `json:"rejectedReasons,omitempty"`
	DirectStops              int                           `json:"directStops"`
	Interruptions            int                           `json:"interruptions"`
	InferredInterruptions    int                           `json:"inferredInterruptions"`
	ReviewTurns              int                           `json:"reviewTurns"`
	ReviewCostUSD            float64                       `json:"reviewCostUsd"`
	ReviewReexecutes         int                           `json:"reviewReexecutes"`
	ReviewRepairs            int                           `json:"reviewRepairs"`
	Reviews                  map[string]int                `json:"reviews,omitempty"`
	Verification             map[string]int                `json:"verification,omitempty"`
	FinalVerification        map[string]int                `json:"finalVerification,omitempty"`
	Routing                  map[string]int                `json:"routing,omitempty"`
	AutoReplans              int                           `json:"autoReplans"`
	FallbackReviews          int                           `json:"fallbackReviews"`
	ReadOnlyBlocks           int                           `json:"readOnlyBlocks"`
	GuardBlocks              map[string]int                `json:"guardBlocks,omitempty"`
	SideSpend
}

type OrchestratorSession struct {
	ID              string       `json:"id"`
	LegacyInference bool         `json:"legacyInference,omitempty"`
	Transitions     []Transition `json:"transitions,omitempty"`
	Routes          []Route      `json:"routes,omitempty"`
	OrchestratorMetrics
}

type OrchestratorSummary struct {
	Sessions            int                   `json:"sessions"`
	SelectedSessions    int                   `json:"selectedSessions"`
	PlannerOnlySessions int                   `json:"plannerOnlySessions"`
	PerSession          []OrchestratorSession `json:"perSession,omitempty"`
	OrchestratorMetrics
	Warnings []string `json:"warnings,omitempty"`
}

func inc(counts *map[string]int, key string) {
	if *counts == nil {
		*counts = make(map[string]int)
	}
	(*counts)[key]++
}

// Retain only attribution metadata, never tool bodies or conversation content.
// A pre-window event can establish state but cannot add to the day's totals.
type event struct {
	kind, name, role, reason     string
	selection, guardBlock        string
	line                         int
	at                           time.Time
	started                      int64
	count, failed, skip, blocked bool
	after                        bool
	run                          *runState
	users                        *userBatch
	usage                        rawUsage
	cost                         float64
	source                       *event
	audit                        *auditEvent
	pair                         *modelPair
}

func (e *event) cold() bool {
	return e.usage.CacheRead == 0 && e.usage.Input+e.usage.CacheWrite > 0
}

func (e *event) setUsage(u *rawUsage) {
	if u == nil {
		return
	}
	e.usage = *u
	if u.Cost != nil {
		e.cost = u.Cost.Total
	}
}

func modelName(provider, model string) string {
	if provider == "" {
		return model
	}
	return provider + "/" + model
}

type modelPair struct{ Planner, Executor string }

func modelID(name string) string {
	if _, id, ok := strings.Cut(name, "/"); ok {
		return id
	}
	return name
}

func defaultRole(name string) string {
	switch modelID(name) {
	case "gemini-4-neon", "gemini-neon":
		return "planner"
	case "gemini-4-hydrogen", "gemini-hydrogen", "gemini-helium", "gemini-4-helium":
		return "executor"
	}
	return ""
}

func (p modelPair) role(name string) string {
	for _, target := range []struct{ spec, role string }{{p.Planner, "planner"}, {p.Executor, "executor"}} {
		if target.spec != "" && (target.spec == name || strings.HasPrefix(target.spec, name+":")) {
			return target.role
		}
	}
	role := defaultRole(name)
	if role == "planner" && p.Planner != "" || role == "executor" && p.Executor != "" {
		return ""
	}
	return role
}

func virtual(name string) bool {
	return name == "pi/orchestrator" || name == "litellm/orchestrator" || name == "orchestrator"
}

// Only use physical alternation as evidence for old logs without model_change.
func legacyOrchestration(events []*event) bool {
	var prev string
	var evidence bool
	for _, e := range events {
		if e.after {
			continue // Later selections must not change an earlier day's legacy inference.
		}
		switch e.kind {
		case "model_change":
			return false
		case "assistant":
			role := defaultRole(e.name)
			if prev != "" && role != "" && prev != role {
				evidence = true
			}
			prev = role
		case "accepted", "receipt", "audit":
			evidence = true
		}
	}
	return evidence
}

func classifyRejectionReason(text string) string {
	lower := strings.ToLower(strings.TrimSpace(text))
	switch {
	case strings.Contains(lower, "invalid verification check") || strings.Contains(lower, "use exact checks:"):
		return "invalid_verification"
	case strings.Contains(lower, "only available when"):
		return "not_selected"
	case strings.Contains(lower, "only one") && strings.Contains(lower, "allowed per turn"),
		strings.Contains(lower, "sole tool call"):
		return "duplicate_or_sole"
	case strings.Contains(lower, "/plan mode is active"):
		return "plan_mode"
	case strings.Contains(lower, "only valid during executor phase") || strings.Contains(lower, "already in executor phase"):
		return "wrong_phase"
	case strings.Contains(lower, "cycle limit reached") || strings.Contains(lower, "budget exhausted"):
		return "cycle_limit"
	case strings.Contains(lower, "not review") || strings.Contains(lower, "inspect a changed file"):
		return "review_required"
	case strings.Contains(lower, "validation failed for tool"):
		return "schema_validation"
	default:
		return "other"
	}
}

func handoffErrorText(detailsErr string, content json.RawMessage) string {
	if strings.TrimSpace(detailsErr) != "" {
		return detailsErr
	}
	var blocks []contentBlock
	if err := json.Unmarshal(content, &blocks); err == nil {
		var parts []string
		for _, b := range blocks {
			if b.Type == "text" && strings.TrimSpace(b.Text) != "" {
				parts = append(parts, b.Text)
			}
		}
		return strings.Join(parts, "\n")
	}
	var plain string
	if err := json.Unmarshal(content, &plain); err == nil {
		return plain
	}
	return ""
}

func (e *event) handoff(msg rawMessage, cm callMeta) {
	var details struct {
		Accepted   *bool  `json:"accepted"`
		Action     string `json:"action"`
		SkipReview *bool  `json:"skipReview"`
		Error      string `json:"error"`
	}
	_ = json.Unmarshal(msg.Details, &details)
	e.name = details.Action
	if e.name == "" {
		e.name, _ = cm.Args["action"].(string)
	}
	e.skip, _ = cm.Args["skipReview"].(bool)
	if details.SkipReview != nil {
		e.skip = *details.SkipReview
	}
	if msg.IsError || details.Accepted != nil && !*details.Accepted {
		e.kind = "rejected"
		e.reason = classifyRejectionReason(handoffErrorText(details.Error, msg.Content))
	} else if details.Accepted != nil {
		e.kind = "accepted"
	} else {
		e.kind = "unconfirmed"
	}
}

func (m *OrchestratorMetrics) outcome(a *auditEvent) {
	switch a.Kind {
	case "verification":
		switch a.Status {
		case "passed", "failed", "blocked", "missing":
			inc(&m.Verification, a.Status)
			if a.Final {
				inc(&m.FinalVerification, a.Status)
			}
		}
	case "review":
		if a.Status == "substantive" || a.Status == "insufficient" {
			inc(&m.Reviews, a.Status)
			if a.Repair {
				m.ReviewRepairs++
			}
		}
	case "routing":
		inc(&m.Routing, a.Recommendation+"->"+a.Actual)
	}
}

func (m *OrchestratorMetrics) totals() {
	m.MainCostUSD = m.PlannerCostUSD + m.ExecutorCostUSD
	m.RecordedCostUSD = m.MainCostUSD + m.BackgroundCostUSD + m.SubagentCostUSD
}

func (m *OrchestratorMetrics) assistant(e *event, prev string, first, inFlight, reviewing bool) {
	// Alternative breakdowns of the same turns, never additive. Do not invent
	// a virtual provider for old logs classified by physical alternation.
	if e.selection != "" {
		m.VirtualModels.add(e.selection, e.cost, e.cold())
	}
	m.PhysicalModels.add(e.name, e.cost, e.cold())
	if inFlight {
		m.InFlightTurns++
	}
	if e.failed {
		m.AssistantErrors++
	}
	if e.role == "planner" {
		m.PlannerTurns++
		m.PlannerCostUSD += e.cost
		if prev == "executor" {
			m.ExecToPlan.add(e, false)
		}
		if reviewing {
			m.ReviewTurns++
			m.ReviewCostUSD += e.cost
		}
	} else {
		m.ExecutorTurns++
		m.ExecutorCostUSD += e.cost
		if prev == "planner" {
			m.PlanToExec.add(e, first)
		}
		if e.reason == "stop" {
			m.DirectStops++
		}
	}
}

func (m *OrchestratorMetrics) accepted(e *event, reviewing bool) {
	switch e.name {
	case "execute":
		m.ExecuteHandoffs++
		if e.skip {
			m.SkipReviewHandoffs++
		}
		if reviewing {
			m.ReviewReexecutes++
		}
	case "review":
		m.ReviewHandoffs++
	case "replan":
		m.ReplanHandoffs++
	}
}

// A response can answer several queued users. Only count users in the
// requested window, once their response (and possibly delegation) is known.
type userBatch struct {
	count               int
	answered, delegated bool
}

func classifyGuardBlock(toolName, content string) string {
	switch {
	case strings.Contains(content, "Orchestrator blocked deployment"):
		return "deploy_blocked"
	case strings.Contains(content, "Planner review is read-only") || strings.Contains(content, "Planner phase is read-only"):
		return "review_readonly"
	case strings.Contains(content, "Blocked raw `sudo`"):
		return "raw_sudo"
	case strings.Contains(content, "Blocked raw `node --test`"):
		return "raw_node_test"
	case strings.Contains(content, "waiting for another Nix process") ||
		strings.Contains(content, "index.lock") ||
		strings.Contains(content, "file lock on package cache"):
		return "lock_contention"
	case toolName == "edit" && (strings.Contains(content, "Could not find") ||
		strings.Contains(content, "No changes made") ||
		strings.Contains(content, "occurrences of the text")):
		return "edit_mismatch"
	default:
		return ""
	}
}

func gapBucket(plannerCalls int) string {
	switch {
	case plannerCalls <= 2:
		return "1-2"
	case plannerCalls <= 5:
		return "3-5"
	default:
		return "6+"
	}
}

type runState struct {
	prev, cause                                 string
	handoffCost                                 float64
	executing, reviewing, interrupted, inferred bool
	seenExecutor                                bool
	interveningPlannerCalls                     int
	users                                       *userBatch
	pair                                        modelPair
}

type selection struct {
	change *event
	run    *runState // nil outside Orchestrator
}

// Attribute the response to the selection at request start, but bill it on
// the date Pi appended it. A switch is a hard boundary for future transitions.
func (o *OrchestratorSummary) session(id string, events []*event) {
	legacy := legacyOrchestration(events)
	s := OrchestratorSession{ID: id, LegacyInference: legacy}
	metrics := []*OrchestratorMetrics{&s.OrchestratorMetrics, &o.OrchestratorMetrics}
	active, selected, seenSelection := legacy, false, false
	var pair modelPair
	var switched *event
	var history []selection
	current := &runState{}
	var entered, usedByEnd bool
	interrupt := func(r *runState, count, explicit bool) {
		if !r.interrupted && (r.executing || explicit) {
			r.interrupted, r.inferred = true, count && !explicit
			r.executing, r.reviewing, r.cause = false, false, "interrupted"
			if count {
				for _, m := range metrics {
					m.Interruptions++
					if r.inferred {
						m.InferredInterruptions++
					}
				}
			}
		} else if explicit && count && r.inferred {
			// The extension may log the same interruption after the steering message.
			for _, m := range metrics {
				m.InferredInterruptions--
			}
			r.inferred = false
		}
	}
	for _, e := range events {
		if e.count && active && !legacy {
			selected = true
		}
		r := current
		switch e.kind {
		case "model_change":
			choice := selection{change: e}
			if virtual(e.name) {
				if !active {
					current = &runState{pair: pair}
				}
				choice.run = current
				active, seenSelection, switched = true, true, nil
				if e.count {
					selected = true
				}
			} else if active {
				active, switched = false, e
				if e.count {
					inc(&s.SwitchDestinations, e.name)
				}
			}
			history = append(history, choice)
		case "pair":
			pair = *e.pair
			if active {
				r.pair = pair
			}
		case "user":
			switched = nil
			if !active {
				continue
			}
			interrupt(r, e.count, false)
			r.reviewing = false
			if r.users == nil || r.users.answered {
				r.users = &userBatch{}
			}
			if e.count {
				r.users.count++
			}
		case "assistant":
			// Walk back only changes made after this request started. A late
			// response advances its original run, never the reselected run.
			i := len(history) - 1
			for i >= 0 && e.started > 0 && !history[i].change.at.IsZero() && e.started < history[i].change.at.UnixMilli() {
				i--
			}
			// Without request timing, allow only one trailing response of an
			// existing run, never the newly selected model.
			if switched != nil && (e.started == 0 || switched.at.IsZero()) && r.prev != "" && modelID(e.name) != modelID(switched.name) {
				for i >= 0 && history[i].run == nil {
					i--
				}
			}
			switched = nil
			if i >= 0 {
				if history[i].run == nil {
					continue
				}
				r, e.selection = history[i].run, history[i].change.name
			} else if !legacy {
				continue
			}
			inFlight := !active || r != current
			e.role = r.pair.role(e.name)
			if e.role == "" && !(e.failed && virtual(e.name)) {
				r.users, r.prev = nil, ""
				continue
			}
			e.run, e.users = r, r.users
			if e.users != nil && !e.users.answered {
				e.users.answered = true
				for _, m := range metrics {
					m.UserMessages += e.users.count
				}
			}
			if e.role == "" {
				if e.count {
					for _, m := range metrics {
						m.AssistantErrors++
					}
				}
				r.prev = ""
				continue
			}
			usedByEnd = usedByEnd || !e.after
			first := e.role == "executor" && !entered
			if e.role == "executor" {
				entered = true
			}
			if e.count {
				if inFlight {
					selected = true
				}
				if r.prev != "" && r.prev != e.role {
					t := Transition{Line: e.line, From: r.prev, To: e.role, Model: e.name, Cause: r.cause, FirstEntry: first, HandoffCostUSD: r.handoffCost}
					if t.Cause == "" {
						t.Cause = "physical"
					}
					t.add(e, first)
					s.Transitions = append(s.Transitions, t)
				}
				if r.prev != e.role {
					for _, m := range metrics {
						if e.role == "planner" {
							m.PlannerRuns++
						} else {
							m.ExecutorRuns++
						}
					}
				}
				if r.prev == "planner" && e.role == "executor" && r.seenExecutor {
					bucket := gapBucket(r.interveningPlannerCalls)
					for _, m := range metrics {
						if m.RepeatPlanToExecByGap == nil {
							m.RepeatPlanToExecByGap = make(map[string]*TransitionSummary)
						}
						ts := m.RepeatPlanToExecByGap[bucket]
						if ts == nil {
							ts = &TransitionSummary{}
							m.RepeatPlanToExecByGap[bucket] = ts
						}
						ts.add(e, false)
					}
				}
				for _, m := range metrics {
					m.assistant(e, r.prev, first, inFlight, r.reviewing)
				}
			}
			if e.role == "planner" {
				if r.prev == "planner" {
					r.interveningPlannerCalls++
				} else {
					r.interveningPlannerCalls = 1
				}
			} else if e.role == "executor" {
				r.seenExecutor = true
				r.interveningPlannerCalls = 0
			}
			r.prev, r.cause, r.handoffCost = e.role, "", 0
			if e.role == "executor" {
				if e.reason == "stop" {
					r.executing, r.cause = false, "stop"
				}
				if e.reason == "aborted" {
					interrupt(r, e.count, false)
				}
			} else {
				// A physical return alone is neither a review nor a still-open delegation.
				r.executing = false
				if e.reason == "stop" {
					r.reviewing = false
				}
			}
		case "background", "subagent":
			if e.count && active {
				for _, m := range metrics {
					m.SideSpend.add(e)
				}
			}
		case "tool":
			role := r.prev
			if e.source != nil {
				role = e.source.role
			} else if !active {
				continue
			}
			if e.count && role != "" {
				for _, m := range metrics {
					tools := &m.PlannerTools
					if role == "executor" {
						tools = &m.ExecutorTools
					}
					tools.Results++
					if e.failed {
						tools.Errors++
					}
					if e.blocked {
						m.ReadOnlyBlocks++
					}
					if e.guardBlock != "" {
						inc(&m.GuardBlocks, e.guardBlock)
					}
				}
			}
		case "rejected":
			if e.count && (active || seenSelection) {
				reason := e.reason
				if reason == "" {
					reason = "other"
				}
				for _, m := range metrics {
					m.RejectedHandoffs++
					inc(&m.RejectedReasons, reason)
					if !active {
						m.RejectedOutsideSelection++
					}
				}
			}
		case "accepted":
			if e.name != "execute" && e.name != "review" && e.name != "replan" {
				continue
			}
			if !active || e.source != nil && e.source.role == "" {
				continue
			}
			users := r.users
			var cost float64
			if e.source != nil {
				// A delayed receipt must not start a review in a new run.
				r, users = e.source.run, e.source.users
				if e.source.count {
					cost = e.source.cost
				}
			}
			r.handoffCost = cost
			if e.count {
				for _, m := range metrics {
					m.accepted(e, r.reviewing)
				}
			}
			r.cause, r.executing, r.reviewing = e.name, e.name == "execute", e.name == "review"
			if r.executing {
				r.interrupted, r.inferred = false, false
				// Acceptance confirms the source brief and its users, but
				// does not move either to the receipt's billing window.
				var delegated int
				if users != nil && users.answered && !users.delegated {
					delegated, users.delegated = users.count, true
				}
				for _, m := range metrics {
					m.ExecuteBriefCostUSD += cost
					m.DelegatedUserMessages += delegated
				}
			}
		case "receipt":
			if !active {
				continue
			}
			switch e.name {
			case "auto-replan":
				r.executing, r.reviewing, r.cause = false, false, e.name
				if e.count {
					for _, m := range metrics {
						m.AutoReplans++
					}
				}
			case "fallback-review":
				r.executing, r.reviewing = false, false
				if e.count {
					for _, m := range metrics {
						m.FallbackReviews++
					}
				}
			}
		case "audit":
			if !active {
				continue
			}
			a := e.audit
			if a.Kind == "interrupted" {
				interrupt(r, e.count, true)
				continue
			}
			if !e.count {
				continue
			}
			if a.Kind == "routing" {
				if a.Actual != "planner" && a.Actual != "executor" || a.Recommendation != "planner" && a.Recommendation != "executor" && a.Recommendation != "isolated" {
					continue
				}
				a.Line = e.line
				s.Routes = append(s.Routes, a.Route)
			}
			for _, m := range metrics {
				m.outcome(a)
			}
		}
	}
	if selected {
		o.SelectedSessions++
	}
	used := s.PlannerTurns+s.ExecutorTurns > 0
	if used {
		o.Sessions++
		if s.ExecutorTurns == 0 {
			o.PlannerOnlySessions++
		}
	}
	if usedByEnd {
		for name, count := range s.SwitchDestinations {
			s.SwitchesAway += count
			o.SwitchesAway += count
			if o.SwitchDestinations == nil {
				o.SwitchDestinations = make(map[string]int)
			}
			o.SwitchDestinations[name] += count
		}
	}
	// Users, switches and receipts can fall on a day without a physical turn.
	results := s.UserMessages + s.SwitchesAway + s.ExecuteHandoffs + s.ReviewHandoffs + s.ReplanHandoffs + s.RejectedHandoffs + s.AutoReplans + s.FallbackReviews + s.Interruptions + s.AssistantErrors + s.PlannerTools.Results + s.ExecutorTools.Results
	if used || results > 0 || s.Verification != nil || s.Reviews != nil || s.Routing != nil || s.Background != nil || s.Subagents != nil {
		s.totals()
		o.PerSession = append(o.PerSession, s)
	}
}

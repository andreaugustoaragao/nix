package main

import (
	"crypto/sha256"
	"fmt"
)

// This is also the entire --tasks JSON surface. Keep it independent of the
// general report (which includes paths, tool arguments and session names).
type TaskReport struct {
	TaskGroup
	PairedRoutes          map[string]*RoutePair `json:"pairedRoutes,omitempty"`
	ByOutcome             map[string]*TaskGroup `json:"byOutcome,omitempty"`
	ByRoute               map[string]*TaskGroup `json:"byRoute,omitempty"`
	ByRecommendationRoute map[string]*TaskGroup `json:"byRecommendationAndRoute,omitempty"`
	ByRepair              map[string]*TaskGroup `json:"byRepair,omitempty"`
	Coverage              TaskCoverage          `json:"coverage"`
	Suggestions           Suggestions           `json:"suggestions"`
	Rows                  []Task                `json:"rows,omitempty"`
}

type TaskCoverage struct {
	PhysicalCalls             int     `json:"physicalCalls"`
	LinkedCalls               int     `json:"linkedCalls"`
	UnlinkedUSD               float64 `json:"unlinkedUsd"`
	UnclassifiedCalls         int     `json:"unclassifiedCalls"`
	UnclassifiedUSD           float64 `json:"unclassifiedUsd"`
	UnlinkedSideUSD           float64 `json:"unlinkedSideUsd"`
	UnattributedCorrections   int     `json:"unattributedCorrections"`
	UnattributedAdjustmentUSD float64 `json:"unattributedAdjustmentUsd"`
	UnknownOutcome            int     `json:"unknownOutcome"`
	WithoutFinalVerdict       int     `json:"withoutFinalVerdict"`
	Ungraded                  int     `json:"ungraded"`
	OrphanGrades              int     `json:"orphanGrades"`
	UnlinkedFinalVerdicts     int     `json:"unlinkedFinalVerdicts"`
}

type TaskGroup struct {
	Count            int            `json:"count"`
	Status           map[string]int `json:"status,omitempty"`
	Outcomes         map[string]int `json:"outcomes,omitempty"`
	Grades           map[string]int `json:"grades,omitempty"`
	CostUSD          float64        `json:"observedCostUsd"`
	Complete         int            `json:"completeCostTasks"`
	CompleteUSD      float64        `json:"completeCostUsd"`
	Accepted         int            `json:"independentlyAccepted"`
	AcceptedComplete int            `json:"acceptedCompleteCostTasks"`
	USDPerAccepted   *float64       `json:"usdPerIndependentlyAccepted"`
	TaskAttempts
}

type TaskAttempts struct {
	AssistantErrors   int            `json:"assistantErrors"`
	Retries           int            `json:"callsAfterAssistantError"`
	RetryUSD          float64        `json:"callsAfterAssistantErrorUsd"`
	ExplicitReviews   int            `json:"explicitReviews"`
	ExplicitReviewUSD float64        `json:"explicitReviewUsd"`
	FallbackReviews   int            `json:"fallbackReviews"`
	FallbackReviewUSD float64        `json:"fallbackReviewUsd"`
	AutoReplans       int            `json:"autoReplans"`
	RepairStarts      int            `json:"repairStarts"`
	Recovery          map[string]int `json:"recovery,omitempty"`
}

type Task struct {
	pairID         string
	Key            string        `json:"key"` // pseudonym; not the session name or raw input ID
	Status         string        `json:"status"`
	Outcome        string        `json:"outcome"`
	Grade          string        `json:"grade"`
	Route          string        `json:"route"`
	Recommendation string        `json:"recommendation"`
	Calls          int           `json:"calls"`
	CostUSD        float64       `json:"observedCostUsd"`
	Complete       bool          `json:"completeCost"`
	Evidence       *Evidence     `json:"finalEvidence,omitempty"`
	Tools          ToolResults   `json:"ordinaryTools"`
	Attempts       ToolAttempts  `json:"toolAttempts"`
	Nested         NestedSummary `json:"nestedCodemode"`
	Repairs        RepairCycles  `json:"repairs"`
	TaskAttempts
}

func (g *TaskGroup) add(t *Task) {
	g.Count++
	inc(&g.Status, t.Status)
	inc(&g.Outcomes, t.Outcome)
	inc(&g.Grades, t.Grade)
	g.CostUSD += t.CostUSD
	if t.Grade == "accepted" {
		g.Accepted++
	}
	if t.Complete {
		g.Complete++
		g.CompleteUSD += t.CostUSD
		if t.Grade == "accepted" {
			g.AcceptedComplete++
		}
	}
	// Include failures, repairs and ungraded work in the numerator. No
	// denominator without actual operator grades on fully attributed tasks.
	if g.AcceptedComplete > 0 {
		usd := g.CompleteUSD / float64(g.AcceptedComplete)
		g.USDPerAccepted = &usd
	}
	g.AssistantErrors += t.AssistantErrors
	g.Retries += t.Retries
	g.RetryUSD += t.RetryUSD
	g.ExplicitReviews += t.ExplicitReviews
	g.ExplicitReviewUSD += t.ExplicitReviewUSD
	g.FallbackReviews += t.FallbackReviews
	g.FallbackReviewUSD += t.FallbackReviewUSD
	g.AutoReplans += t.AutoReplans
	g.RepairStarts += t.RepairStarts
	for k, n := range t.Recovery {
		if g.Recovery == nil {
			g.Recovery = make(map[string]int)
		}
		g.Recovery[k] += n
	}
}

func addGroup(groups *map[string]*TaskGroup, key string, t *Task) {
	if *groups == nil {
		*groups = make(map[string]*TaskGroup)
	}
	if (*groups)[key] == nil {
		(*groups)[key] = &TaskGroup{}
	}
	(*groups)[key].add(t)
}

// Numbered attempts, cycles, and nested wrapper summaries are scoped to a
// task, not the session or the day. Legacy entries without identities cannot
// safely be deduplicated.
type attemptKey struct {
	task, kind string
	toolCallID string
	number     int
	start      bool
}

type attemptsSeen map[attemptKey]bool

func (seen attemptsSeen) duplicate(a *auditEvent) bool {
	if a.TaskID == "" {
		return false
	}
	k := attemptKey{task: a.TaskID, kind: a.Kind}
	switch a.Kind {
	case "tool":
		k.number = a.Attempt
		if k.number <= 0 {
			return false
		}
	case "repair":
		k.number, k.start = a.Cycle, a.Status == "started"
		if k.number <= 0 {
			return false
		}
	case "nested":
		if a.ToolCallID == "" || nestedFromAudit(a) == nil {
			return false
		}
		k.toolCallID = a.ToolCallID
	default:
		return false
	}
	if seen[k] {
		return true
	}
	seen[k] = true
	return false
}

type taskState struct {
	Task
	started, ended, count, incomplete, retry bool
	nested                                   nestedTracker
	startLine                                int
}

func (t *taskState) route(path string) {
	switch path {
	case "direct", "delegated", "warm", "isolated":
		if t.Route == "unknown" {
			t.Route = path
		} else if t.Route != path {
			t.Route = "mixed"
		}
	}
}

func (t *taskState) audit(a *auditEvent) {
	switch a.Kind {
	case "routing":
		t.route(a.Path)
		switch a.Recommendation {
		case "planner", "executor", "isolated":
			if t.Recommendation == "unknown" {
				t.Recommendation = a.Recommendation
			} else if t.Recommendation != a.Recommendation {
				t.Recommendation = "mixed"
			}
		}
	case "verification":
		if a.Final {
			t.Evidence = &Evidence{}
			t.Evidence.add(a)
		}
	case "repair":
		t.Repairs.add(a)
		t.RepairStarts = t.Repairs.Started
	case "recovery":
		recovery(&t.Recovery, a.Status)
	case "tool":
		t.Attempts.add(a)
	case "nested":
		if out := nestedFromAudit(a); out != nil && t.nested.observeAudit(a.ToolCallID, out) {
			t.Nested.add(out)
		}
	}
}

func (t *taskState) observe(e *event) {
	switch e.kind {
	case "assistant":
		if e.role == "" {
			t.incomplete = true
			return
		}
		t.Calls++
		t.CostUSD += e.cost
		if e.cost <= 0 {
			t.incomplete = true
		}
		if t.retry {
			t.Retries++
			t.RetryUSD += e.cost
		}
		t.retry = e.failed
		if e.failed {
			t.AssistantErrors++
		}
		if e.role == "planner" {
			switch e.review {
			case "explicit":
				t.ExplicitReviewUSD += e.cost
			case "fallback":
				t.FallbackReviewUSD += e.cost
			}
		}
	case "accepted":
		if e.name == "review" {
			t.ExplicitReviews++
		}
	case "receipt":
		switch e.name {
		case "auto-replan":
			t.AutoReplans++
		case "fallback-review":
			t.FallbackReviews++
		}
	case "tool":
		t.Tools.add(e)
		if e.tool.nested != nil {
			t.nested.observeLegacy(e.toolCallID, e.tool.nested, t.Nested.add)
		}
	case "correction":
		if e.adjustment != 0 && !e.skip {
			t.incomplete = true
		}
	}
}

// Cohort by terminal event, not by individual call date. Carry the entire
// bounded task across midnight, while coverage counts use the billing window.
// Starts without a terminal record are explicitly partial. Never synthesize
// tasks from stops, user messages or unkeyed verification snapshots.
func (r *TaskReport) session(events []*event, legacy bool, m *OrchestratorMetrics) {
	r.Suggestions.session(events)
	c := &r.Coverage
	c.PhysicalCalls += m.PlannerTurns + m.ExecutorTurns + m.UnclassifiedTurns
	c.UnclassifiedCalls += m.UnclassifiedTurns
	c.UnclassifiedUSD += m.UnclassifiedCostUSD
	c.UnlinkedSideUSD += m.BackgroundCostUSD + m.SubagentCostUSD
	c.UnattributedCorrections += m.Corrections.Unattributed
	c.UnattributedAdjustmentUSD += m.Corrections.UnattributedUSD
	states := make(map[string]*taskState)
	var ordered []*taskState
	var current *taskState
	active := legacy
	for _, e := range events {
		// Late operator feedback belongs to the settled task's cohort.
		// Never import later work, new tasks, or spend into that cohort.
		if e.after && e.kind != "grade" {
			continue
		}
		switch e.kind {
		case "model_change":
			active = virtual(e.name)
			if !active && current != nil {
				current.incomplete = true
				current = nil
			}
		case "grade":
			t := states[e.audit.TaskID]
			switch e.audit.Status {
			case "accepted", "rejected", "reopened":
				if t != nil && (t.Status == "settled" || t.Status == "blocked") {
					t.Grade = e.audit.Status
				} else if e.count {
					c.OrphanGrades++
				}
			}
		case "audit":
			a := e.audit
			t := states[a.TaskID]
			if a.Kind == "task" && a.TaskID != "" {
				switch a.Status {
				case "started", "settled", "blocked", "aborted", "interrupted":
				default:
					continue
				}
				if t == nil {
					t = &taskState{Task: Task{Key: fmt.Sprintf("%.12x", sha256.Sum256([]byte(a.TaskID))), Status: "open", Outcome: "unknown", Route: "unknown", Recommendation: "unknown", Grade: "unknown"}}
					states[a.TaskID] = t
					ordered = append(ordered, t)
				}
				if t.ended {
					continue
				}
				t.route(a.Path)
				if a.Status == "started" {
					if current != nil && current != t {
						current.incomplete = true
					}
					t.started, t.startLine, t.pairID, current = true, e.line, a.PairID, t
				} else {
					t.Status, t.Outcome, t.ended = a.Status, outcome(a.Outcome), true
					if current == t {
						current = nil
					}
				}
				t.count = e.count
			} else if t != nil && !t.ended {
				t.audit(a)
			} else if e.count && active && a.Kind == "verification" && a.Final {
				c.UnlinkedFinalVerdicts++
			}
		default:
			linked := active && current != nil && !e.inFlight && (e.source == nil || !e.source.inFlight && e.source.line >= current.startLine)
			if e.kind == "assistant" && e.count && e.role != "" {
				if linked {
					c.LinkedCalls++
				} else {
					c.UnlinkedUSD += e.cost
				}
			}
			if linked {
				current.observe(e)
			}
		}
	}
	for _, t := range ordered {
		t.nested.flushPending(t.Nested.add)
		if !t.count {
			continue
		}
		t.Complete = t.started && t.ended && !t.incomplete && t.Calls > 0
		if t.Outcome == "unknown" {
			c.UnknownOutcome++
		}
		if t.Evidence == nil {
			c.WithoutFinalVerdict++
		}
		if t.Grade == "unknown" {
			c.Ungraded++
		}
		r.Rows = append(r.Rows, t.Task)
		r.TaskGroup.add(&t.Task)
		addGroup(&r.ByOutcome, t.Outcome, &t.Task)
		addGroup(&r.ByRoute, t.Route, &t.Task)
		addGroup(&r.ByRecommendationRoute, t.Recommendation+"->"+t.Route, &t.Task)
		repair := "noObservedRepair"
		if t.RepairStarts > 0 || t.Repairs.Outcomes != nil || t.Recovery["repair"] > 0 {
			repair = "repair"
		}
		addGroup(&r.ByRepair, repair, &t.Task)
	}
}

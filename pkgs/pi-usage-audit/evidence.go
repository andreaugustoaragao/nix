package main

type checkAttempt struct {
	Status string `json:"status"`
}

// A verdict is a snapshot, not a test. Even a verdict with declared checks
// can be missing because of review, deployment, or another implicit gate.
type Evidence struct {
	Declared          map[string]int `json:"declared,omitempty"`
	ImplicitOnly      map[string]int `json:"implicitOnly,omitempty"`
	Unknown           map[string]int `json:"unknown,omitempty"`
	Checks            map[string]int `json:"checks,omitempty"`
	Extension         map[string]int `json:"extensionBuild,omitempty"`
	Deployment        map[string]int `json:"deployment,omitempty"`
	LastAttempts      map[string]int `json:"lastDeclaredAttempts,omitempty"`
	ExtensionAttempts map[string]int `json:"lastExtensionAttempts,omitempty"`
	StaleCount        int            `json:"staleCount"` // obligations, including implicit extension build
	StaleUnknown      int            `json:"staleUnknownVerdicts"`
	Invalidators      map[string]int `json:"invalidators,omitempty"`
}

func outcome(s string) string {
	switch s {
	case "passed", "failed", "blocked", "missing":
		return s
	}
	return "unknown"
}

func (v *Evidence) add(a *auditEvent) {
	switch {
	case a.Checks == nil: // Absent or null on old logs, unlike an explicit [].
		inc(&v.Unknown, outcome(a.Status))
	case len(a.Checks) == 0:
		inc(&v.ImplicitOnly, outcome(a.Status))
	default:
		inc(&v.Declared, outcome(a.Status))
	}
	for _, status := range a.Checks {
		inc(&v.Checks, outcome(status))
	}
	// Last attempts can survive invalidation. They are historical observations,
	// never fresh evidence and never additional trials in the pass rate.
	last := func(attempt checkAttempt) string {
		if attempt.Status == "" {
			return "notAttempted"
		}
		return outcome(attempt.Status)
	}
	for _, attempt := range a.Attempts {
		inc(&v.LastAttempts, last(attempt))
	}
	if a.ExtensionAttempt != nil {
		inc(&v.ExtensionAttempts, last(*a.ExtensionAttempt))
	}
	if a.ExtensionBuild != "" {
		inc(&v.Extension, outcome(a.ExtensionBuild))
	}
	if a.Deployment != "" {
		inc(&v.Deployment, outcome(a.Deployment))
	}
	if a.StaleCount != nil && *a.StaleCount >= 0 {
		v.StaleCount += *a.StaleCount
	} else {
		v.StaleUnknown++
	}
	// Never publish a free-form invalidator (it could contain a command).
	switch a.Invalidator {
	case "":
	case "edit", "unknown", "other":
		inc(&v.Invalidators, a.Invalidator)
	default:
		inc(&v.Invalidators, "other")
	}
}

// Attempts, edits and outcomes are independent of review judgments. An
// interrupted or failed cycle must not disappear because no review passed.
type RepairCycles struct {
	Started  int            `json:"started"`
	Edited   int            `json:"edited"`
	Outcomes map[string]int `json:"outcomes,omitempty"`
}

func (r *RepairCycles) add(a *auditEvent) {
	switch a.Status {
	case "started":
		r.Started++
	case "passed", "failed", "missing", "blocked", "interrupted":
		inc(&r.Outcomes, a.Status)
		if a.Edited {
			r.Edited++
		}
	}
}

func recovery(counts *map[string]int, s string) {
	switch s {
	case "recheck", "pause", "review", "repair":
		inc(counts, s)
	}
}

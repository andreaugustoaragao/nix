package main

import (
	"math"
	"strings"
)

// Execution-only USD for comparable delegations. DirectXX - Observed is modeled
// savings at XX% entry cache, not a measurement of work avoided.
type economics struct {
	Blocks, Excluded                       int
	Observed, Direct90, Direct95, Direct98 float64
}

// Anchor both comparisons and exclusions to the accepted execute receipt's
// day. A block crossing midnight must not be counted again on replay.
func (m *economics) addSession(events []*event) {
	var last *event
	active := legacyOrchestration(events)
	for i, e := range events {
		switch e.kind {
		case "model_change":
			active = virtual(e.name)
			if !active {
				last = nil
			}
		case "user":
			last = nil
		case "assistant":
			last = e
		case "accepted":
			if e.name != "execute" || !e.count || !active {
				continue
			}
			brief := e.source
			if brief != nil && brief.run == nil && brief.selection == "" {
				continue // Unattributed source, not an Orchestrator handoff.
			}
			// A review-to-execute call is itself downstream review and repair,
			// not a new independent execution-only comparison.
			if brief == nil || brief != last || brief.review != "" || !pricedCall(brief, "planner") || !m.addBlock(brief, events[i+1:]) {
				m.Excluded++
			}
			last = nil // Never charge the same brief twice.
		}
	}
}

func pricedCall(e *event, role string) bool {
	// The 2:1 prices are known only for the original LiteLLM model IDs
	// (older logs omit the provider). No write-cache price is modeled.
	provider, _, qualified := strings.Cut(e.name, "/")
	u := e.usage
	return e.count && !e.failed && e.role == role && defaultRole(e.name) == role &&
		(!qualified || provider == "litellm") && (e.reason == "" || e.reason == "toolUse" || e.reason == "stop") &&
		e.cost > 0 && !math.IsInf(e.cost, 0) && u.Input >= 0 && u.CacheRead >= 0 && u.CacheWrite == 0 && u.Output >= 0
}

// Only a stop or an accepted return for review completes the delegation.
// Replans, steering, switches, errors and EOF leave no comparable finish.
func (m *economics) addBlock(brief *event, tail []*event) bool {
	var entry, last *event
	var executor, beforeLast float64
	var results []*event
	for i, e := range tail {
		switch e.kind {
		case "assistant":
			if e.run != brief.run || !pricedCall(e, "executor") {
				return false
			}
			if entry == nil {
				entry = e
			}
			last, beforeLast, results = e, executor, tail[i+1:]
			executor += e.cost
			if e.reason == "stop" {
				return m.recordBlock(brief.cost+executor, executor, entry.usage)
			}
		case "accepted":
			if e.name != "review" || !e.count || last == nil || e.source != last {
				return false
			}
			// Sibling tools may finish on either side of the receipt. Drop
			// a pure review request from direct, not a call doing other work.
			work := beforeLast
			for _, result := range results {
				if result.kind == "assistant" || result.kind == "user" {
					break
				}
				if result.kind == "tool" && result.source == last {
					if !result.count {
						return false
					}
					work = executor
				}
			}
			return m.recordBlock(brief.cost+executor, work, entry.usage)
		case "user":
			return false
		case "receipt":
			if e.name == "auto-replan" || e.name == "fallback-review" {
				return false
			}
		case "audit":
			if e.audit.Kind == "interrupted" || e.audit.Kind == "task" || e.audit.Kind == "repair" {
				return false
			}
		case "model_change":
			if !virtual(e.name) {
				return false
			}
		}
	}
	return false
}

func (m *economics) recordBlock(observed, work float64, entry rawUsage) bool {
	prompt := float64(entry.Input) + float64(entry.CacheRead)
	if prompt == 0 || work == 0 || math.IsInf(observed, 0) {
		return false
	}
	// Neon costs twice Helium/Hydrogen. Change only the first prompt's
	// read share ($3 uncached vs $0.15 cached per million), in either direction.
	direct := func(hit float64) float64 {
		return 2*work - (3-0.15)*(hit*prompt-float64(entry.CacheRead))/1e6
	}
	if direct(.98) < 0 || math.IsInf(direct(.90), 0) {
		return false
	}
	m.Blocks++
	m.Observed += observed
	m.Direct90 += direct(.90)
	m.Direct95 += direct(.95)
	m.Direct98 += direct(.98)
	return true
}

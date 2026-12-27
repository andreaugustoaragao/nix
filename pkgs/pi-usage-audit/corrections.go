package main

import "math"

// Applied deltas are already in physical spend; unmatched deltas are only
// included in the general report's footer adjustment, never a role or task.
type Corrections struct {
	Applied         int     `json:"applied"`
	AppliedUSD      float64 `json:"appliedUsd"`
	Unattributed    int     `json:"unattributed"`
	UnattributedUSD float64 `json:"unattributedUsd"`
	Duplicates      int     `json:"duplicates"`
}

func (c *Corrections) add(e *event) {
	if e.adjustment == 0 {
		return
	}
	switch e.kind {
	case "assistant":
		c.Applied++
		c.AppliedUSD += e.adjustment
	case "correction":
		if e.skip {
			c.Duplicates++
		} else {
			c.Unattributed++
			c.UnattributedUSD += e.adjustment
		}
	}
}

// message_end extensions can append either side of the persisted assistant
// message. Only bind an adjacent, uniquely matching reported cost and model.
// Do this once before daily replay so a correction follows the call's day.
func applyCorrections(events []*event, rep *Report) {
	for i, e := range events {
		if e.kind != "correction" {
			continue
		}
		c := e.correction
		delta := c.Cost - c.ReplacedCost
		if math.Abs(delta) < 1e-12 {
			continue
		}
		var match *event
		for _, direction := range []int{-1, 1} {
			j := i + direction
			for j >= 0 && j < len(events) && (events[j].kind == "audit" && events[j].audit.Kind != "task" || events[j].kind == "correction") {
				j += direction
			}
			if j < 0 || j >= len(events) {
				continue
			}
			a := events[j]
			if a.kind != "assistant" || math.Abs(a.cost-a.adjustment-c.ReplacedCost) > 1e-12 {
				continue
			}
			if c.Model != "" && c.Model != modelID(a.name) || c.Provider != "" && modelName(c.Provider, modelID(a.name)) != a.name {
				continue
			}
			if match != nil {
				match = nil
				break
			}
			match = a
		}
		switch {
		case match == nil:
			e.adjustment = delta
		case match.adjustment != 0:
			e.adjustment, e.skip = delta, match.adjustment == delta
		default:
			match.cost, match.adjustment = c.Cost, delta
			if match.count {
				rep.MainCostUSD += delta
				rep.Corrections.add(match)
			}
		}
		if e.count {
			rep.Corrections.add(e)
		}
	}
	rep.FooterAdjustmentUSD = rep.Corrections.UnattributedUSD
}

package main

import "regexp"

type prediction struct {
	ID       string `json:"predictionId"`
	Status   string `json:"status"`
	Provider string `json:"provider"`
	Model    string `json:"model"`
}

var modelLabel = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._:/+-]{0,119}$`)

func safeModel(provider, model string) string {
	if !modelLabel.MatchString(model) || provider != "" && !modelLabel.MatchString(provider) {
		return "unknown"
	}
	return modelName(provider, model)
}

type SuggestionCounts struct {
	Calls         int     `json:"calls"`
	CostUSD       float64 `json:"costUsd"`
	Shown         int     `json:"shown"`
	Accepted      int     `json:"accepted"`
	Retained      int     `json:"retained"`
	Discarded     int     `json:"discarded"`
	InferredShows int     `json:"inferredModelShows"`
}

type Suggestions struct {
	SuggestionCounts
	ByModel map[string]*SuggestionCounts `json:"byModel,omitempty"`
}

// A prediction ID identifies a lifecycle, not a model call. Pair a show
// with a single preceding next-step usage in the same conversational gap;
// never carry a model across a prompt, ambiguous gap, or unrelated show.
func (s *Suggestions) session(events []*event) {
	type lifecycle struct {
		model string
		seen  map[string]bool
	}
	seen := make(map[string]*lifecycle)
	var pending string
	for _, e := range events {
		if e.after {
			continue
		}
		model, status := "", ""
		inferred := false
		switch e.kind {
		case "assistant", "user", "model_change":
			pending = ""
			continue
		case "background":
			if e.name != "next-step" {
				continue
			}
			model, status = e.model, "usage"
			if pending != "" {
				pending = "unknown"
			} else {
				pending = model
			}
		case "prediction":
			p := e.prediction
			if p.ID == "" {
				continue
			}
			switch p.Status {
			case "shown", "accepted", "retained", "discarded":
			default:
				continue
			}
			l := seen[p.ID]
			if l == nil {
				l = &lifecycle{model: safeModel(p.Provider, p.Model), seen: make(map[string]bool)}
				seen[p.ID] = l
			}
			if l.seen[p.Status] || l.seen["retained"] || l.seen["discarded"] {
				continue
			}
			l.seen[p.Status] = true
			if p.Status == "shown" {
				if l.model == "unknown" && pending != "" && pending != "unknown" {
					l.model, inferred = pending, true
				}
				pending = ""
			}
			model, status = l.model, p.Status
		default:
			continue
		}
		if !e.count {
			continue
		}
		if s.ByModel == nil {
			s.ByModel = make(map[string]*SuggestionCounts)
		}
		if s.ByModel[model] == nil {
			s.ByModel[model] = &SuggestionCounts{}
		}
		for _, c := range []*SuggestionCounts{&s.SuggestionCounts, s.ByModel[model]} {
			switch status {
			case "usage":
				c.Calls++
				c.CostUSD += e.cost
			case "shown":
				c.Shown++
				if inferred {
					c.InferredShows++
				}
			case "accepted":
				c.Accepted++
			case "retained":
				c.Retained++
			case "discarded":
				c.Discarded++
			}
		}
	}
}

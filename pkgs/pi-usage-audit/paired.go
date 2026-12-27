package main

// Optional replay convention: a synthetic fixture can put the same opaque
// pairId on its task starts in independent sessions. Live task IDs, prompts,
// recommendation similarity and session filenames are NOT pairing keys.
type RoutePair struct {
	Matched           int     `json:"matched"`
	CompleteCostPairs int     `json:"completeCostPairs"`
	LeftUSD           float64 `json:"leftUsd"`
	RightUSD          float64 `json:"rightUsd"`
	BothGraded        int     `json:"bothGraded"`
	LeftAccepted      int     `json:"leftAccepted"`
	RightAccepted     int     `json:"rightAccepted"`
	Ambiguous         int     `json:"ambiguous"`
}

func (r *TaskReport) compareRoutes() {
	// Include failures and ungraded attempts. Pair costs and grades only
	// when both sides have the corresponding observation. Repeated trials
	// need distinct pair IDs, not a cherry-picked result from a group.
	groups := make(map[string]map[string][]int)
	for i, t := range r.Rows {
		if t.pairID == "" || t.Route == "unknown" || t.Route == "mixed" {
			continue
		}
		if groups[t.pairID] == nil {
			groups[t.pairID] = make(map[string][]int)
		}
		g := groups[t.pairID]
		g[t.Route] = append(g[t.Route], i)
	}
	for _, g := range groups {
		for left, l := range g {
			for right, h := range g {
				if left >= right {
					continue
				}
				key := left + "->" + right
				if r.PairedRoutes == nil {
					r.PairedRoutes = make(map[string]*RoutePair)
				}
				if r.PairedRoutes[key] == nil {
					r.PairedRoutes[key] = &RoutePair{}
				}
				p := r.PairedRoutes[key]
				if len(l) != 1 || len(h) != 1 {
					p.Ambiguous++
					continue
				}
				a, b := &r.Rows[l[0]], &r.Rows[h[0]]
				p.Matched++
				if a.Complete && b.Complete {
					p.CompleteCostPairs++
					p.LeftUSD += a.CostUSD
					p.RightUSD += b.CostUSD
				}
				if a.Grade != "unknown" && b.Grade != "unknown" {
					p.BothGraded++
					if a.Grade == "accepted" {
						p.LeftAccepted++
					}
					if b.Grade == "accepted" {
						p.RightAccepted++
					}
				}
			}
		}
	}
}

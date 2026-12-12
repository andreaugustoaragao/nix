package main

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
)

type totals struct {
	Passed, Tokens int
	Seconds        float64
	Groups         map[string]int
}

func (t totals) rate() float64 { return 60 * float64(t.Passed) / t.Seconds }

func summarize(results []score) (totals, error) {
	tasks := holdout()
	t := totals{Groups: map[string]int{"code": 0, "math": 0, "pt": 0, "tool": 0}}
	if len(results) == 0 || len(results)%len(tasks) != 0 {
		return t, errors.New("incomplete results")
	}
	for i, s := range results {
		if s.ID != tasks[i%len(tasks)].name || s.Seconds <= 0 || s.Tokens <= 0 {
			return t, fmt.Errorf("invalid score at %d", i)
		}
		t.Seconds += s.Seconds
		t.Tokens += s.Tokens
		if s.Pass {
			group, _, _ := strings.Cut(s.ID, "-")
			t.Groups[group]++
			t.Passed++
		}
	}
	return t, nil
}

func gate(base, candidate []score) error {
	a, err := summarize(base)
	if err != nil {
		return err
	}
	b, err := summarize(candidate)
	if err != nil {
		return err
	}
	if len(base) != len(candidate) || a.Passed == 0 {
		return errors.New("invalid comparison")
	}
	var lost, gained []string
	for i, s := range base {
		if s.Pass && !candidate[i].Pass {
			lost = append(lost, s.ID)
		}
		if !s.Pass && candidate[i].Pass {
			gained = append(gained, s.ID)
		}
	}
	fmt.Printf("stock=%+v candidate=%+v lost=%v gained=%v\n", a, b, lost, gained)
	ratio := b.rate() / a.rate()
	fmt.Printf("correct/min %.2f -> %.2f (%+.2f%%) target50=%t\n", a.rate(), b.rate(), 100*(ratio-1), ratio >= 1.5)
	var failures []error
	for _, group := range []string{"code", "math", "pt", "tool"} {
		if b.Groups[group] < a.Groups[group] {
			failures = append(failures, fmt.Errorf("%s regression", group))
		}
	}
	if len(lost) > 0 {
		failures = append(failures, errors.New("previously correct tasks failed"))
	}
	if ratio <= 1 || b.Seconds >= a.Seconds {
		failures = append(failures, errors.New("no end-to-end improvement"))
	}
	return errors.Join(failures...)
}

func (o options) compare(ctx context.Context) error {
	if o.pairs < 1 || o.pairs > 10 || o.reason != "" || o.suite || o.all || o.extended {
		return errors.New("use -compare 1..10 with candidate settings only")
	}
	original, err := activeArgs()
	if err != nil {
		return err
	}
	var scores [2][]score
	for i := range o.pairs {
		for j := range 2 {
			k := (i + j) % 2
			config := o
			if k == 0 {
				config = options{rounds: o.rounds, experts: 8}
			}
			current, err := activeArgs()
			if err != nil {
				return err
			}
			if !slices.Equal(current, original) {
				return errors.New("installed configuration changed between trials")
			}
			fmt.Printf("pair=%d candidate=%t\n", i+1, k == 1)
			config.all = true
			config.extended = i == 0
			config.scores = &scores[k]
			if err := config.run(ctx); err != nil {
				return err
			}
		}
	}
	return gate(scores[0], scores[1])
}

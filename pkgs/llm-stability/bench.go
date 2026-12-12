package main

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
)

type completion struct {
	Content   string
	Truncated bool
	Timings   struct {
		Tokens       int     `json:"predicted_n"`
		PromptTokens int     `json:"prompt_n"`
		PromptMS     float64 `json:"prompt_ms"`
		Speed        float64 `json:"predicted_per_second"`
	}
}

func sample(ctx context.Context, c *http.Client, p string, n int) (completion, error) {
	var result completion
	prompt := "<|im_start|>user\n" + p + "<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n"
	err := request(ctx, c, "/completion", map[string]any{"prompt": prompt, "temperature": 0, "seed": 42, "n_predict": n, "ignore_eos": n == 192, "cache_prompt": false}, &result)
	if err == nil && (result.Truncated || result.Timings.Speed <= 0 || result.Timings.Tokens < 1 || strings.TrimSpace(result.Content) == "") {
		err = errors.New("invalid or truncated completion")
	}
	return result, err
}

func probe(ctx context.Context, c *http.Client) error {
	for _, q := range [][2]string{{"Compute 17*23. Return just the number.", "391"}, {"Which is larger, 9.11 or 9.9? Return just the larger number.", "9.9"}, {"Return the capital of Peru in one word.", "Lima"}} {
		r, err := sample(ctx, c, q[0], 12)
		if err != nil {
			return err
		}
		// Some templates put a short answer in bold. The scored reasoning
		// tasks separately require exact output without formatting.
		if got := strings.TrimSpace(r.Content); got != q[1] && got != "**"+q[1]+"**" {
			return fmt.Errorf("expected %q, got %q", q[1], r.Content)
		}
	}
	return nil
}

func benchmark(ctx context.Context, c *http.Client, rounds int) error {
	prompts := []string{"Write a Go implementation of binary search with tests. Return code only.", "Explain the relationship between the tides and the moon to a child.", "Write Go table-driven tests for a function IsPrime(n int) bool covering 10 cases."}
	if err := probe(ctx, c); err != nil {
		return err
	}
	rates := make([][]float64, len(prompts))
	for i := range rounds {
		for j, p := range prompts {
			r, err := sample(ctx, c, p, 192)
			if err != nil {
				return fmt.Errorf("round %d prompt %d: %w", i+1, j+1, err)
			}
			if r.Timings.Tokens != 192 {
				return fmt.Errorf("short sample: %d tokens", r.Timings.Tokens)
			}
			rates[j] = append(rates[j], r.Timings.Speed)
		}
		fmt.Printf("round %d code %.1f prose %.1f tests %.1f tokens/s\n", i+1, rates[0][i], rates[1][i], rates[2][i])
	}
	if err := probe(ctx, c); err != nil {
		return err
	}
	for i, a := range rates {
		slices.Sort(a)
		fmt.Printf("prompt %d median %.1f min %.1f tokens/s\n", i+1, (a[(rounds-1)/2]+a[rounds/2])/2, a[0])
	}
	return nil
}

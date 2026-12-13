package main

import (
	"context"
	"fmt"
	"net/http"
	"strings"
	"time"
)

// Score the final answer only. Never print or persist model reasoning.
type question struct{ name, prompt, answer string }

var questions = []question{
	{"go-slice", `Go: a:=[]int{1,2,3,4}; b:=a[:2:2]; b=append(b,9); b[0]=7; copy(a[1:],a[:3]); fmt.Print(a,b). What exactly is printed?`, "[1 1 2 3] [7 2 9]"},
	{"go-defer", `In Go, what integer does f() return? func f()(n int){ n=2; defer func(x int){n+=x}(n); defer func(){n*=3}(); return n+1 }`, "11"},
	{"go-loop", `Go 1.23: var fs []func()int; for i:=0;i<4;i++ {fs=append(fs,func()int{return i*i})}; s:=0; for _,f:=range fs{s=s*10+f()}. What is s in decimal?`, "149"},
	{"python", `Python 3: a=[[0]]*3; b=a[:]; a[0]+=[1]; b[2]=[2]; a[1].append(3). What is sum(map(sum,b))?`, "10"},
	{"count", "How many integers from 1 through 1000 inclusive are divisible by exactly one of 3, 5 and 7?", "420"},
	{"modular", "Find the last three decimal digits of 7 raised to 222, including leading zeroes.", "049"},
	{"remainders", "Find the least positive integer whose remainders modulo 7, 9 and 11 are 3, 5 and 8 respectively.", "437"},
	{"probability", "A fair coin is flipped until two heads in a row appear. What is the expected number of flips, as an integer?", "6"},
	{"paths", "How many shortest lattice paths from (0,0) to (6,5), using right and up steps, avoid both (2,2) and (4,3)?", "150"},
	{"ordering", "A,B,C,D,E are scheduled once each. C immediately follows A. E is before A. B is after C. D is after B. Give the sequence as five uppercase letters without spaces.", "EACBD"},
	{"json", "Deduplicate [7,3,7,1,2,1], sort ascending, and return compact JSON with keys even then odd. Each value must be the array of all matching numbers.", "{\"even\":[2],\"odd\":[1,3,7]}"},
	{"intervals", "For half-open intervals [2,6),[4,9),[5,7),[6,8),[8,11),[9,10), what is the total length covered by at least three intervals?", "2"},
}

func reasoningChecks(ctx context.Context, c *http.Client, effort string, problems []question) error {
	fmt.Println("reasoning effort", effort)
	correct, tokens, thinking := 0, 0, 0
	var wall time.Duration
	for _, q := range problems {
		body := map[string]any{"model": "qwen4-35b-a3b-local", "temperature": 0, "seed": 42, "max_tokens": 2048, "cache_prompt": false,
			"chat_template_kwargs": map[string]any{"enable_thinking": true, "reasoning_effort": effort},
			"messages":             []any{map[string]string{"role": "user", "content": q.prompt + " Return only the exact final answer without explanation or Markdown."}}}
		var r struct {
			Choices []struct {
				Message struct {
					Content   string
					Reasoning string `json:"reasoning_content"`
				}
				Stop string `json:"finish_reason"`
			}
			Usage struct {
				Total int `json:"completion_tokens"`
			}
		}
		start := time.Now()
		if err := request(ctx, c, "/v1/chat/completions", body, &r); err != nil {
			return fmt.Errorf("%s: %w", q.name, err)
		}
		elapsed := time.Since(start)
		if len(r.Choices) != 1 || r.Usage.Total == 0 {
			return fmt.Errorf("invalid response for %s", q.name)
		}
		ok := r.Choices[0].Stop == "stop" && strings.TrimSpace(r.Choices[0].Message.Content) == q.answer
		if ok {
			correct++
		} else if final := r.Choices[0].Message.Content; len(final) <= 64 && r.Choices[0].Stop == "stop" {
			fmt.Printf("%s final=%q expected=%q\n", q.name, final, q.answer)
		}
		wall += elapsed
		tokens += r.Usage.Total
		// b13171 omits completion_tokens_details. Count the reasoning field
		// with the same local tokenizer, outside the timed request.
		var count struct{ Tokens []int }
		if s := r.Choices[0].Message.Reasoning; s != "" {
			if err := request(ctx, c, "/tokenize", map[string]any{"content": s, "add_special": false}, &count); err != nil {
				return err
			}
		}
		thinking += len(count.Tokens)
		fmt.Printf("%s pass=%t stop=%s tokens=%d thinking=%d seconds=%.2f\n", q.name, ok, r.Choices[0].Stop, r.Usage.Total, len(count.Tokens), elapsed.Seconds())
	}
	if thinking == 0 {
		return fmt.Errorf("no reasoning tokens reported")
	}
	fmt.Printf("exact=%d/%d generated=%d thinking=%d seconds=%.2f correct_per_min=%.2f\n", correct, len(problems), tokens, thinking, wall.Seconds(), 60*float64(correct)/wall.Seconds())
	return nil
}

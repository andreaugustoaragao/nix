package main

import (
	"go/parser"
	"strings"
	"testing"
)

func TestHoldout(t *testing.T) {
	seen := map[string]bool{}
	counts := map[string]int{}
	for _, q := range holdout() {
		g, _, _ := strings.Cut(q.name, "-")
		counts[g]++
		if seen[q.prompt] || q.answer == "" || g == "code" && !codePass(q.answer, q.answer) {
			t.Error(q)
		}
		seen[q.prompt] = true
	}
	if len(counts) != 4 {
		t.Fatal(counts)
	}
	for g, n := range counts {
		if n != 50 {
			t.Fatal(g, n)
		}
	}
}

func TestCodePass(t *testing.T) {
	for _, s := range []string{"x/y", "max(x, y)", "os.Exit(1)", "func()int{return 4}()", "1/0", "x << -y", "x+y;panic(1)", "1.0", "x+y+z", "x+y+1/(x-3)"} {
		if codePass(s, "x+y") {
			t.Error(s)
		}
	}
	if !codePass("y+x", "x+y") || !codePass("x | (1<<y)", "x | (1<<y)") {
		t.Fatal("equivalent expressions rejected")
	}
}
func TestToolPass(t *testing.T) {
	var c call
	c.Function.Name = "ship"
	c.Function.Arguments = `{ "qty":2, "sku":"book" }`
	ref := "ship|book|2"
	if !toolPass([]call{c}, ref) || toolPass([]call{c, c}, ref) || toolPass([]call{c}, "reserve|book|2") {
		t.Fatal("tool matching")
	}
	for _, args := range []string{`{"sku":"book","qty":"2"}`, `{"sku":"book","qty":2,"test":1}`, `{"sku":"book","qty":1}`, `{}`, `invalid`} {
		c.Function.Arguments = args
		if toolPass([]call{c}, ref) {
			t.Error(args)
		}
	}
}
func TestRegressionGate(t *testing.T) {
	var a, b []score
	for _, q := range holdout() {
		a = append(a, score{ID: q.name, Pass: true, Tokens: 10, Seconds: 2})
		b = append(b, score{ID: q.name, Pass: true, Tokens: 10, Seconds: 1})
	}
	if gate(a, b) != nil || gate(a, a) == nil || gate(a, b[1:]) == nil {
		t.Fatal("time or completeness gate")
	}
	b[1].Pass = false
	if gate(a, b) == nil {
		t.Fatal("missed accuracy regression")
	}
	a[2].Pass = false
	if gate(a, b) == nil {
		t.Fatal("missed task swap")
	}
	b[1].Pass = true
	if gate(a, b) != nil {
		t.Fatal("genuine improvement rejected")
	}
}

// Independent check at x=123, y=5. Avoid using the reference formulas
// to generate these values.
func TestAnswerKeys(t *testing.T) {
	want := []int{
		125, 120, 25, 125, 2, 2, 25, 64, 118, 10,
		15, 118, 0, 379, 119, 7626, 625, 7503, 119, 40,
		24, 4, 118, 3, 6, 321, 2, 15, 123, 91,
		91, 1, 27, 96, 31, 1, 122, 183, 246, 6,
		31493, 132, 128, 103, 0, 61, 12, 363, 576, 10,
	}
	for i, q := range holdout()[:50] {
		e, err := parser.ParseExpr(q.answer)
		if err != nil {
			t.Fatal(err)
		}
		if n, ok := evalInt(e, 123, 5); !ok || n != want[i] {
			t.Errorf("%s got %d want %d", q.name, n, want[i])
		}
	}
}

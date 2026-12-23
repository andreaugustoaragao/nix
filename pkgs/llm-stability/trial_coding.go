package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"time"
)

const codingDeadline = 180 * time.Second

type codingTask struct {
	name   string
	prompt string
	ref    string
	tests  string
}

func extractGoCode(s string) string {
	s = strings.TrimSpace(s)
	if start := strings.Index(s, "```"); start >= 0 {
		rest := s[start+3:]
		if nl := strings.IndexByte(rest, '\n'); nl >= 0 {
			rest = rest[nl+1:]
		}
		if end := strings.Index(rest, "```"); end >= 0 {
			return strings.TrimSpace(rest[:end]) + "\n"
		}
		return strings.TrimSpace(rest) + "\n"
	}
	return s + "\n"
}

func runGoTest(code, tests string) (bool, string) {
	dir, err := os.MkdirTemp("", "llm-coding-*")
	if err != nil {
		return false, "mktemp"
	}
	defer os.RemoveAll(dir)
	if err := os.WriteFile(filepath.Join(dir, "go.mod"), []byte("module bench\n\ngo 1.22\n"), 0600); err != nil {
		return false, "write go.mod"
	}
	if err := os.WriteFile(filepath.Join(dir, "solution.go"), []byte(code), 0600); err != nil {
		return false, "write solution.go"
	}
	if err := os.WriteFile(filepath.Join(dir, "solution_test.go"), []byte(tests), 0600); err != nil {
		return false, "write solution_test.go"
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "go", "test", "-race", "-timeout", "15s", "./...")
	cmd.Dir = dir
	out, err := cmd.CombinedOutput()
	if err == nil {
		return true, "ok"
	}
	s := string(out)
	if ctx.Err() != nil {
		return false, "test_timeout"
	}
	if strings.Contains(s, "[build failed]") {
		return false, "compile_err"
	}
	if strings.Contains(s, "DATA RACE") {
		return false, "data_race"
	}
	return false, "test_fail"
}

func codingTasks() []codingTask {
	return []codingTask{
		{
			name: "lru-cache",
			prompt: `Implement a string->int LRU cache in package bench.
Export:
  type LRU struct { ... }
  func NewLRU(cap int) *LRU
  func (c *LRU) Get(key string) (int, bool)
  func (c *LRU) Put(key string, val int)
  func (c *LRU) Len() int
If cap <= 0, Put is a no-op and Get always returns 0, false.
Both Get and Put (including updates to existing keys) mark the key as most recently used.
When inserting a new key at capacity, evict the least recently used key.
Return ONLY valid Go source code for solution.go (package bench).`,
			ref: `package bench

import "container/list"

type lruEntry struct {
	key string
	val int
}

type LRU struct {
	cap int
	ll  *list.List
	m   map[string]*list.Element
}

func NewLRU(cap int) *LRU {
	return &LRU{cap: cap, ll: list.New(), m: make(map[string]*list.Element)}
}

func (c *LRU) Get(key string) (int, bool) {
	el, ok := c.m[key]
	if !ok {
		return 0, false
	}
	c.ll.MoveToFront(el)
	return el.Value.(*lruEntry).val, true
}

func (c *LRU) Put(key string, val int) {
	if c.cap <= 0 {
		return
	}
	if el, ok := c.m[key]; ok {
		el.Value.(*lruEntry).val = val
		c.ll.MoveToFront(el)
		return
	}
	if c.ll.Len() >= c.cap {
		old := c.ll.Back()
		c.ll.Remove(old)
		delete(c.m, old.Value.(*lruEntry).key)
	}
	el := c.ll.PushFront(&lruEntry{key: key, val: val})
	c.m[key] = el
}

func (c *LRU) Len() int { return c.ll.Len() }
`,
			tests: `package bench

import "testing"

func TestLRU(t *testing.T) {
	z := NewLRU(0)
	z.Put("a", 1)
	if _, ok := z.Get("a"); ok || z.Len() != 0 {
		t.Fatal("cap 0 should store nothing")
	}
	c := NewLRU(2)
	c.Put("a", 1)
	c.Put("b", 2)
	if v, ok := c.Get("a"); !ok || v != 1 {
		t.Fatalf("got %d %v", v, ok)
	}
	c.Put("c", 3) // evicts b
	if _, ok := c.Get("b"); ok {
		t.Fatal("b should be evicted")
	}
	c.Put("a", 10) // update & refresh a
	c.Put("d", 4)  // evicts c
	if _, ok := c.Get("c"); ok {
		t.Fatal("c should be evicted")
	}
	if v, ok := c.Get("a"); !ok || v != 10 || c.Len() != 2 {
		t.Fatalf("bad state: %d %v len=%d", v, ok, c.Len())
	}
}
`,
		},
		{
			name: "merge-intervals",
			prompt: `Implement interval merging in package bench.
Export:
  type Interval struct { Start, End int }
  func MergeIntervals(in []Interval) []Interval
Sort by Start (then End), and merge any overlapping or touching closed intervals (next.Start <= cur.End).
Handle empty input (return nil or empty slice), unsorted input, and negative values.
Do not mutate the caller's slice.
Return ONLY valid Go source code for solution.go (package bench).`,
			ref: `package bench

import "sort"

type Interval struct{ Start, End int }

func MergeIntervals(in []Interval) []Interval {
	if len(in) == 0 {
		return nil
	}
	cp := append([]Interval(nil), in...)
	sort.Slice(cp, func(i, j int) bool {
		if cp[i].Start != cp[j].Start {
			return cp[i].Start < cp[j].Start
		}
		return cp[i].End < cp[j].End
	})
	out := []Interval{cp[0]}
	for _, iv := range cp[1:] {
		last := &out[len(out)-1]
		if iv.Start <= last.End {
			if iv.End > last.End {
				last.End = iv.End
			}
		} else {
			out = append(out, iv)
		}
	}
	return out
}
`,
			tests: `package bench

import (
	"reflect"
	"testing"
)

func TestMergeIntervals(t *testing.T) {
	if got := MergeIntervals(nil); len(got) != 0 {
		t.Fatalf("want empty, got %v", got)
	}
	in := []Interval{{5, 7}, {-3, -1}, {1, 3}, {3, 4}, {6, 10}, {-2, 0}}
	orig := append([]Interval(nil), in...)
	want := []Interval{{-3, 0}, {1, 4}, {5, 10}}
	if got := MergeIntervals(in); !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v want %v", got, want)
	}
	if !reflect.DeepEqual(in, orig) {
		t.Fatal("input mutated")
	}
}
`,
		},
		{
			name: "topo-sort",
			prompt: `Implement lexicographically smallest topological sort in package bench.
Export:
  func TopoSort(nodes []string, edges [][2]string) ([]string, error)
Each edge [u, v] means u must appear before v.
Return the lexicographically smallest valid ordering.
If there is a cycle (or an edge references a node not in nodes), return an error.
Return ONLY valid Go source code for solution.go (package bench).`,
			ref: `package bench

import (
	"container/heap"
	"errors"
)

type strHeap []string

func (h strHeap) Len() int           { return len(h) }
func (h strHeap) Less(i, j int) bool { return h[i] < h[j] }
func (h strHeap) Swap(i, j int)      { h[i], h[j] = h[j], h[i] }
func (h *strHeap) Push(x any)        { *h = append(*h, x.(string)) }
func (h *strHeap) Pop() any {
	old := *h
	n := len(old)
	x := old[n-1]
	*h = old[:n-1]
	return x
}

func TopoSort(nodes []string, edges [][2]string) ([]string, error) {
	inDeg := make(map[string]int, len(nodes))
	adj := make(map[string][]string, len(nodes))
	for _, n := range nodes {
		inDeg[n] = 0
	}
	for _, e := range edges {
		if _, ok := inDeg[e[0]]; !ok {
			return nil, errors.New("unknown node")
		}
		if _, ok := inDeg[e[1]]; !ok {
			return nil, errors.New("unknown node")
		}
		adj[e[0]] = append(adj[e[0]], e[1])
		inDeg[e[1]]++
	}
	h := &strHeap{}
	for n, d := range inDeg {
		if d == 0 {
			heap.Push(h, n)
		}
	}
	var out []string
	for h.Len() > 0 {
		u := heap.Pop(h).(string)
		out = append(out, u)
		for _, v := range adj[u] {
			inDeg[v]--
			if inDeg[v] == 0 {
				heap.Push(h, v)
			}
		}
	}
	if len(out) != len(inDeg) {
		return nil, errors.New("cycle detected")
	}
	return out, nil
}
`,
			tests: `package bench

import (
	"reflect"
	"testing"
)

func TestTopoSort(t *testing.T) {
	got, err := TopoSort([]string{"d", "c", "b", "a"}, [][2]string{{"b", "d"}, {"a", "d"}})
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"a", "b", "c", "d"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v want %v", got, want)
	}
	if _, err := TopoSort([]string{"a", "b"}, [][2]string{{"a", "b"}, {"b", "a"}}); err == nil {
		t.Fatal("expected cycle error")
	}
	if _, err := TopoSort([]string{"a"}, [][2]string{{"a", "z"}}); err == nil {
		t.Fatal("expected unknown node error")
	}
}
`,
		},
		{
			name: "glob-match",
			prompt: `Implement wildcard glob matching in package bench.
Export:
  func GlobMatch(pattern, s string) bool
Support:
  '*' matches zero or more arbitrary runes
  '?' matches exactly one arbitrary rune
  '\' escapes the next rune so it matches literally (trailing '\' returns false)
Return ONLY valid Go source code for solution.go (package bench).`,
			ref: `package bench

func GlobMatch(pattern, s string) bool {
	type tok struct {
		r    rune
		kind byte // 0 literal, '*' any, '?' one
	}
	var toks []tok
	pr := []rune(pattern)
	for i := 0; i < len(pr); i++ {
		switch pr[i] {
		case '\\':
			if i+1 >= len(pr) {
				return false
			}
			i++
			toks = append(toks, tok{r: pr[i]})
		case '*':
			if len(toks) == 0 || toks[len(toks)-1].kind != '*' {
				toks = append(toks, tok{kind: '*'})
			}
		case '?':
			toks = append(toks, tok{kind: '?'})
		default:
			toks = append(toks, tok{r: pr[i]})
		}
	}
	sr := []rune(s)
	n, m := len(toks), len(sr)
	dp := make([][]bool, n+1)
	for i := range dp {
		dp[i] = make([]bool, m+1)
	}
	dp[0][0] = true
	for i := 1; i <= n; i++ {
		if toks[i-1].kind == '*' {
			dp[i][0] = dp[i-1][0]
		}
	}
	for i := 1; i <= n; i++ {
		for j := 1; j <= m; j++ {
			switch toks[i-1].kind {
			case '*':
				dp[i][j] = dp[i-1][j] || dp[i][j-1]
			case '?':
				dp[i][j] = dp[i-1][j-1]
			default:
				dp[i][j] = dp[i-1][j-1] && toks[i-1].r == sr[j-1]
			}
		}
	}
	return dp[n][m]
}
`,
			tests: `package bench

import "testing"

func TestGlobMatch(t *testing.T) {
	cases := []struct {
		p, s string
		want bool
	}{
		{"*", "", true},
		{"*.go", "main.go", true},
		{"*.go", "main.rs", false},
		{"a?c", "abc", true},
		{"a?c", "ac", false},
		{"a\\*b", "a*b", true},
		{"a\\*b", "axxxb", false},
		{"a\\?b", "a?b", true},
		{"a\\", "a", false},
		{"hé*o", "héllo", true},
		{"foo*bar*baz", "fooxxbaryybaz", true},
		{"foo*bar*baz", "fooxxbar", false},
	}
	for _, tc := range cases {
		if got := GlobMatch(tc.p, tc.s); got != tc.want {
			t.Errorf("GlobMatch(%q,%q)=%v want %v", tc.p, tc.s, got, tc.want)
		}
	}
}
`,
		},
		{
			name: "semver-sort",
			prompt: `Implement SemVer sorting in package bench.
Export:
  func SortSemver(versions []string) ([]string, error)
Accept versions of the form MAJOR.MINOR.PATCH with optional -prerelease and optional +build metadata (optional leading "v" allowed).
Compare numerically by major, minor, patch; a version with no prerelease sorts AFTER one with the same core and a prerelease.
Prerelease identifiers separated by '.' are compared left-to-right: numeric identifiers numerically, alphanumeric lexically, numeric < alphanumeric.
Build metadata (+...) is ignored for ordering. Return error for invalid version strings.
Do not mutate the caller's slice.
Return ONLY valid Go source code for solution.go (package bench).`,
			ref: `package bench

import (
	"errors"
	"sort"
	"strconv"
	"strings"
)

type semver struct {
	raw                 string
	major, minor, patch int
	pre                 []string
}

func parseSemver(s string) (semver, error) {
	sv := semver{raw: s}
	body := strings.TrimPrefix(s, "v")
	if i := strings.IndexByte(body, '+'); i >= 0 {
		body = body[:i]
	}
	if i := strings.IndexByte(body, '-'); i >= 0 {
		pre := body[i+1:]
		if pre == "" {
			return sv, errors.New("empty prerelease")
		}
		sv.pre = strings.Split(pre, ".")
		body = body[:i]
	}
	parts := strings.Split(body, ".")
	if len(parts) != 3 {
		return sv, errors.New("bad core")
	}
	var err error
	if sv.major, err = strconv.Atoi(parts[0]); err != nil || sv.major < 0 {
		return sv, errors.New("bad major")
	}
	if sv.minor, err = strconv.Atoi(parts[1]); err != nil || sv.minor < 0 {
		return sv, errors.New("bad minor")
	}
	if sv.patch, err = strconv.Atoi(parts[2]); err != nil || sv.patch < 0 {
		return sv, errors.New("bad patch")
	}
	return sv, nil
}

func cmpPre(a, b []string) int {
	if len(a) == 0 && len(b) == 0 {
		return 0
	}
	if len(a) == 0 {
		return 1
	}
	if len(b) == 0 {
		return -1
	}
	for i := 0; i < len(a) && i < len(b); i++ {
		if a[i] == b[i] {
			continue
		}
		na, ea := strconv.Atoi(a[i])
		nb, eb := strconv.Atoi(b[i])
		switch {
		case ea == nil && eb == nil:
			if na < nb {
				return -1
			}
			return 1
		case ea == nil:
			return -1
		case eb == nil:
			return 1
		default:
			if a[i] < b[i] {
				return -1
			}
			return 1
		}
	}
	if len(a) < len(b) {
		return -1
	}
	if len(a) > len(b) {
		return 1
	}
	return 0
}

func SortSemver(versions []string) ([]string, error) {
	parsed := make([]semver, len(versions))
	for i, v := range versions {
		sv, err := parseSemver(v)
		if err != nil {
			return nil, err
		}
		parsed[i] = sv
	}
	sort.SliceStable(parsed, func(i, j int) bool {
		a, b := parsed[i], parsed[j]
		if a.major != b.major {
			return a.major < b.major
		}
		if a.minor != b.minor {
			return a.minor < b.minor
		}
		if a.patch != b.patch {
			return a.patch < b.patch
		}
		return cmpPre(a.pre, b.pre) < 0
	})
	out := make([]string, len(parsed))
	for i, p := range parsed {
		out[i] = p.raw
	}
	return out, nil
}
`,
			tests: `package bench

import (
	"reflect"
	"testing"
)

func TestSortSemver(t *testing.T) {
	in := []string{"1.0.0", "1.0.0-alpha.10", "1.0.0-alpha.2", "1.0.0-alpha", "1.0.0-alpha.beta", "2.0.0+build.1", "0.9.10", "0.9.2", "v1.0.0-rc.1"}
	got, err := SortSemver(in)
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"0.9.2", "0.9.10", "1.0.0-alpha", "1.0.0-alpha.2", "1.0.0-alpha.10", "1.0.0-alpha.beta", "v1.0.0-rc.1", "1.0.0", "2.0.0+build.1"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v want %v", got, want)
	}
	if _, err := SortSemver([]string{"1.2"}); err == nil {
		t.Fatal("expected error for invalid semver")
	}
}
`,
		},
		{
			name: "cron-next",
			prompt: `Implement a 5-field cron next-run calculator in package bench.
Export:
  func CronNext(expr string, after time.Time) (time.Time, error)
Fields: minute(0-59) hour(0-23) dom(1-31) month(1-12) dow(0-6, 0=Sunday).
Support: '*', '*/step', 'a-b', 'a,b', and single numbers (and combinations like '1,5-7,*/15').
Return the earliest time strictly after 'after' (truncated to minute, seconds=0, nsec=0, preserving after.Location()).
Return an error for invalid expressions.
Return ONLY valid Go source code for solution.go (package bench).`,
			ref: `package bench

import (
	"errors"
	"strconv"
	"strings"
	"time"
)

func parseCronField(field string, minV, maxV int) (map[int]bool, error) {
	out := make(map[int]bool)
	for _, part := range strings.Split(field, ",") {
		if part == "" {
			return nil, errors.New("empty part")
		}
		step := 1
		if i := strings.IndexByte(part, '/'); i >= 0 {
			st, err := strconv.Atoi(part[i+1:])
			if err != nil || st <= 0 {
				return nil, errors.New("bad step")
			}
			step = st
			part = part[:i]
		}
		lo, hi := minV, maxV
		if part != "*" {
			if i := strings.IndexByte(part, '-'); i >= 0 {
				a, err1 := strconv.Atoi(part[:i])
				b, err2 := strconv.Atoi(part[i+1:])
				if err1 != nil || err2 != nil || a > b {
					return nil, errors.New("bad range")
				}
				lo, hi = a, b
			} else {
				a, err := strconv.Atoi(part)
				if err != nil {
					return nil, errors.New("bad num")
				}
				lo, hi = a, a
			}
		}
		if lo < minV || hi > maxV {
			return nil, errors.New("out of range")
		}
		for v := lo; v <= hi; v += step {
			out[v] = true
		}
	}
	return out, nil
}

func CronNext(expr string, after time.Time) (time.Time, error) {
	fields := strings.Fields(expr)
	if len(fields) != 5 {
		return time.Time{}, errors.New("expected 5 fields")
	}
	mins, err := parseCronField(fields[0], 0, 59)
	if err != nil {
		return time.Time{}, err
	}
	hours, err := parseCronField(fields[1], 0, 23)
	if err != nil {
		return time.Time{}, err
	}
	doms, err := parseCronField(fields[2], 1, 31)
	if err != nil {
		return time.Time{}, err
	}
	months, err := parseCronField(fields[3], 1, 12)
	if err != nil {
		return time.Time{}, err
	}
	dows, err := parseCronField(fields[4], 0, 6)
	if err != nil {
		return time.Time{}, err
	}
	t := after.Truncate(time.Minute).Add(time.Minute)
	limit := t.AddDate(4, 0, 0)
	for !t.After(limit) {
		if !months[int(t.Month())] {
			t = time.Date(t.Year(), t.Month()+1, 1, 0, 0, 0, 0, t.Location())
			continue
		}
		if !doms[t.Day()] || !dows[int(t.Weekday())] {
			t = time.Date(t.Year(), t.Month(), t.Day()+1, 0, 0, 0, 0, t.Location())
			continue
		}
		if !hours[t.Hour()] {
			t = time.Date(t.Year(), t.Month(), t.Day(), t.Hour()+1, 0, 0, 0, t.Location())
			continue
		}
		if !mins[t.Minute()] {
			t = t.Add(time.Minute)
			continue
		}
		return t, nil
	}
	return time.Time{}, errors.New("no match")
}
`,
			tests: `package bench

import (
	"testing"
	"time"
)

func TestCronNext(t *testing.T) {
	base := time.Date(2026, 1, 1, 10, 14, 30, 0, time.UTC)
	got, err := CronNext("*/15 * * * *", base)
	if err != nil || !got.Equal(time.Date(2026, 1, 1, 10, 15, 0, 0, time.UTC)) {
		t.Fatalf("got %v err=%v", got, err)
	}
	got, err = CronNext("30 9 1-5 * 1-5", time.Date(2026, 1, 1, 10, 0, 0, 0, time.UTC))
	if err != nil || !got.Equal(time.Date(2026, 1, 2, 9, 30, 0, 0, time.UTC)) {
		t.Fatalf("got %v err=%v", got, err)
	}
	if _, err := CronNext("60 * * * *", base); err == nil {
		t.Fatal("expected error for minute 60")
	}
	if _, err := CronNext("* * *", base); err == nil {
		t.Fatal("expected error for wrong field count")
	}
}
`,
		},
		{
			name: "expr-eval",
			prompt: `Implement an integer arithmetic expression evaluator in package bench.
Export:
  func EvalExpr(s string) (int, error)
Support: non-negative integer literals, whitespace, binary +, -, *, / (Go integer division), unary - and +, and parentheses.
Return an error on syntax errors, empty input, unmatched parentheses, trailing tokens, or division by zero.
Return ONLY valid Go source code for solution.go (package bench).`,
			ref: `package bench

import (
	"errors"
	"strconv"
	"unicode"
)

type exprParser struct {
	s string
	i int
}

func (p *exprParser) skip() {
	for p.i < len(p.s) && unicode.IsSpace(rune(p.s[p.i])) {
		p.i++
	}
}

func (p *exprParser) parseExpr() (int, error) {
	v, err := p.parseTerm()
	if err != nil {
		return 0, err
	}
	for {
		p.skip()
		if p.i >= len(p.s) || (p.s[p.i] != '+' && p.s[p.i] != '-') {
			return v, nil
		}
		op := p.s[p.i]
		p.i++
		r, err := p.parseTerm()
		if err != nil {
			return 0, err
		}
		if op == '+' {
			v += r
		} else {
			v -= r
		}
	}
}

func (p *exprParser) parseTerm() (int, error) {
	v, err := p.parseUnary()
	if err != nil {
		return 0, err
	}
	for {
		p.skip()
		if p.i >= len(p.s) || (p.s[p.i] != '*' && p.s[p.i] != '/') {
			return v, nil
		}
		op := p.s[p.i]
		p.i++
		r, err := p.parseUnary()
		if err != nil {
			return 0, err
		}
		if op == '*' {
			v *= r
		} else {
			if r == 0 {
				return 0, errors.New("div by zero")
			}
			v /= r
		}
	}
}

func (p *exprParser) parseUnary() (int, error) {
	p.skip()
	if p.i < len(p.s) && p.s[p.i] == '-' {
		p.i++
		v, err := p.parseUnary()
		return -v, err
	}
	if p.i < len(p.s) && p.s[p.i] == '+' {
		p.i++
		return p.parseUnary()
	}
	return p.parseAtom()
}

func (p *exprParser) parseAtom() (int, error) {
	p.skip()
	if p.i >= len(p.s) {
		return 0, errors.New("unexpected eof")
	}
	if p.s[p.i] == '(' {
		p.i++
		v, err := p.parseExpr()
		if err != nil {
			return 0, err
		}
		p.skip()
		if p.i >= len(p.s) || p.s[p.i] != ')' {
			return 0, errors.New("missing )")
		}
		p.i++
		return v, nil
	}
	start := p.i
	for p.i < len(p.s) && p.s[p.i] >= '0' && p.s[p.i] <= '9' {
		p.i++
	}
	if start == p.i {
		return 0, errors.New("expected number")
	}
	return strconv.Atoi(p.s[start:p.i])
}

func EvalExpr(s string) (int, error) {
	p := &exprParser{s: s}
	v, err := p.parseExpr()
	if err != nil {
		return 0, err
	}
	p.skip()
	if p.i != len(p.s) {
		return 0, errors.New("trailing input")
	}
	return v, nil
}
`,
			tests: `package bench

import "testing"

func TestEvalExpr(t *testing.T) {
	cases := map[string]int{
		"1 + 2 * 3":        7,
		"(1 + 2) * 3":      9,
		"-5 + 3":           -2,
		"--7":              7,
		"10 / 3":           3,
		"2 * -(3 + 4)":     -14,
		"100 - 20 - 5":     75,
		"  ( ( 4 ) )  ":    4,
	}
	for expr, want := range cases {
		got, err := EvalExpr(expr)
		if err != nil || got != want {
			t.Errorf("EvalExpr(%q)=%d,%v want %d", expr, got, err, want)
		}
	}
	for _, bad := range []string{"", "1/0", "(1+2", "1+2)", "1 2", "1+"} {
		if _, err := EvalExpr(bad); err == nil {
			t.Errorf("expected error for %q", bad)
		}
	}
}
`,
		},
		{
			name: "rate-limiter",
			prompt: `Implement a token bucket rate limiter in package bench.
Export:
  type Bucket struct { ... }
  func NewBucket(ratePerSec float64, burst int, now func() time.Time) *Bucket
  func (b *Bucket) Allow(n int) bool
Start full with 'burst' tokens. Refill at ratePerSec tokens/second based on now() (capped at burst; if clock moves backwards, do not subtract tokens).
Allow(n) consumes n tokens and returns true if available, otherwise consumes nothing and returns false. If n <= 0, return true.
Must be safe for concurrent use.
Return ONLY valid Go source code for solution.go (package bench).`,
			ref: `package bench

import (
	"sync"
	"time"
)

type Bucket struct {
	mu     sync.Mutex
	rate   float64
	burst  float64
	tokens float64
	last   time.Time
	now    func() time.Time
}

func NewBucket(ratePerSec float64, burst int, now func() time.Time) *Bucket {
	if now == nil {
		now = time.Now
	}
	return &Bucket{
		rate:   ratePerSec,
		burst:  float64(burst),
		tokens: float64(burst),
		last:   now(),
		now:    now,
	}
}

func (b *Bucket) Allow(n int) bool {
	if n <= 0 {
		return true
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	cur := b.now()
	if cur.After(b.last) {
		b.tokens += cur.Sub(b.last).Seconds() * b.rate
		if b.tokens > b.burst {
			b.tokens = b.burst
		}
		b.last = cur
	}
	need := float64(n)
	if b.tokens+1e-9 < need {
		return false
	}
	b.tokens -= need
	if b.tokens < 0 {
		b.tokens = 0
	}
	return true
}
`,
			tests: `package bench

import (
	"sync"
	"testing"
	"time"
)

func TestBucket(t *testing.T) {
	var mu sync.Mutex
	cur := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	now := func() time.Time {
		mu.Lock()
		defer mu.Unlock()
		return cur
	}
	b := NewBucket(2, 4, now)
	if !b.Allow(3) || b.Allow(2) || !b.Allow(1) || b.Allow(1) {
		t.Fatal("initial burst mismatch")
	}
	mu.Lock()
	cur = cur.Add(1500 * time.Millisecond) // +3 tokens
	mu.Unlock()
	if !b.Allow(3) || b.Allow(1) {
		t.Fatal("refill mismatch")
	}
	mu.Lock()
	cur = cur.Add(10 * time.Second) // capped at 4
	mu.Unlock()
	if !b.Allow(4) || b.Allow(1) {
		t.Fatal("burst cap mismatch")
	}
}
`,
		},
		{
			name: "diff-lines",
			prompt: `Implement an LCS-based line diff in package bench.
Export:
  type DiffOp struct { Op byte; Line string } // Op is '=', '+', or '-'
  func DiffLines(a, b []string) []DiffOp
Return a minimal sequence of operations that transforms a into b (every '=' and '-' line in order equals a; every '=' and '+' line in order equals b), maximizing the number of '=' lines.
Return ONLY valid Go source code for solution.go (package bench).`,
			ref: `package bench

type DiffOp struct {
	Op   byte
	Line string
}

func DiffLines(a, b []string) []DiffOp {
	n, m := len(a), len(b)
	dp := make([][]int, n+1)
	for i := range dp {
		dp[i] = make([]int, m+1)
	}
	for i := n - 1; i >= 0; i-- {
		for j := m - 1; j >= 0; j-- {
			if a[i] == b[j] {
				dp[i][j] = dp[i+1][j+1] + 1
			} else if dp[i+1][j] >= dp[i][j+1] {
				dp[i][j] = dp[i+1][j]
			} else {
				dp[i][j] = dp[i][j+1]
			}
		}
	}
	var out []DiffOp
	i, j := 0, 0
	for i < n && j < m {
		if a[i] == b[j] {
			out = append(out, DiffOp{'=', a[i]})
			i++
			j++
		} else if dp[i+1][j] >= dp[i][j+1] {
			out = append(out, DiffOp{'-', a[i]})
			i++
		} else {
			out = append(out, DiffOp{'+', b[j]})
			j++
		}
	}
	for ; i < n; i++ {
		out = append(out, DiffOp{'-', a[i]})
	}
	for ; j < m; j++ {
		out = append(out, DiffOp{'+', b[j]})
	}
	return out
}
`,
			tests: `package bench

import (
	"reflect"
	"testing"
)

func TestDiffLines(t *testing.T) {
	a := []string{"a", "b", "c", "d"}
	b := []string{"a", "x", "c", "d", "e"}
	ops := DiffLines(a, b)
	var recA, recB []string
	eq := 0
	for _, op := range ops {
		switch op.Op {
		case '=':
			recA = append(recA, op.Line)
			recB = append(recB, op.Line)
			eq++
		case '-':
			recA = append(recA, op.Line)
		case '+':
			recB = append(recB, op.Line)
		default:
			t.Fatalf("bad op %q", op.Op)
		}
	}
	if !reflect.DeepEqual(recA, a) || !reflect.DeepEqual(recB, b) {
		t.Fatalf("reconstruct failed: %v %v", recA, recB)
	}
	if eq != 3 {
		t.Fatalf("expected 3 equal lines, got %d", eq)
	}
}
`,
		},
		{
			name: "fix-concurrent-map",
			prompt: `Fix this buggy singleflight cache in package bench. It has data races and fails to deduplicate concurrent misses for the same key.
Buggy code:
  type SF struct { m map[string]string }
  func NewSF() *SF { return &SF{m: make(map[string]string)} }
  func (s *SF) Get(key string, load func() (string, error)) (string, error) {
      if v, ok := s.m[key]; ok { return v, nil }
      v, err := load()
      if err == nil { s.m[key] = v }
      return v, err
  }
Requirements:
- Safe under go test -race.
- Concurrent calls for the same uncached key must invoke load() only once and all share its (value, error).
- Errors must not be cached.
- Concurrent calls for DIFFERENT keys must NOT block each other (do not hold a global lock while calling load()).
Return ONLY valid Go source code for solution.go (package bench).`,
			ref: `package bench

import "sync"

type sfCall struct {
	wg  sync.WaitGroup
	val string
	err error
}

type SF struct {
	mu       sync.Mutex
	m        map[string]string
	inflight map[string]*sfCall
}

func NewSF() *SF {
	return &SF{
		m:        make(map[string]string),
		inflight: make(map[string]*sfCall),
	}
}

func (s *SF) Get(key string, load func() (string, error)) (string, error) {
	s.mu.Lock()
	if v, ok := s.m[key]; ok {
		s.mu.Unlock()
		return v, nil
	}
	if c, ok := s.inflight[key]; ok {
		s.mu.Unlock()
		c.wg.Wait()
		return c.val, c.err
	}
	c := &sfCall{}
	c.wg.Add(1)
	s.inflight[key] = c
	s.mu.Unlock()

	c.val, c.err = load()

	s.mu.Lock()
	delete(s.inflight, key)
	if c.err == nil {
		s.m[key] = c.val
	}
	s.mu.Unlock()
	c.wg.Done()
	return c.val, c.err
}
`,
			tests: `package bench

import (
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestSF(t *testing.T) {
	s := NewSF()
	var calls int32
	var wg sync.WaitGroup
	for range 10 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			v, err := s.Get("k", func() (string, error) {
				atomic.AddInt32(&calls, 1)
				time.Sleep(25 * time.Millisecond)
				return "ok", nil
			})
			if err != nil || v != "ok" {
				t.Errorf("got %q %v", v, err)
			}
		}()
	}
	wg.Wait()
	if calls != 1 {
		t.Fatalf("expected 1 load, got %d", calls)
	}
	// Errors must not be cached.
	_, err := s.Get("e", func() (string, error) { return "", errors.New("boom") })
	if err == nil {
		t.Fatal("expected error")
	}
	v, err := s.Get("e", func() (string, error) { return "recovered", nil })
	if err != nil || v != "recovered" {
		t.Fatalf("got %q %v", v, err)
	}
}
`,
		},
		{
			name: "fix-ring-buffer",
			prompt: `Fix this buggy fixed-capacity circular ring buffer in package bench.
When full, Push must overwrite the oldest element and advance the head so Pop returns the remaining elements in FIFO order.
If cap <= 0, Push is a no-op and Pop returns 0, false.
Export:
  type Ring struct { ... }
  func NewRing(cap int) *Ring
  func (r *Ring) Push(v int)
  func (r *Ring) Pop() (int, bool)
  func (r *Ring) Len() int
Return ONLY valid Go source code for solution.go (package bench).`,
			ref: `package bench

type Ring struct {
	buf  []int
	head int
	size int
}

func NewRing(cap int) *Ring {
	if cap < 0 {
		cap = 0
	}
	return &Ring{buf: make([]int, cap)}
}

func (r *Ring) Push(v int) {
	if len(r.buf) == 0 {
		return
	}
	if r.size < len(r.buf) {
		idx := (r.head + r.size) % len(r.buf)
		r.buf[idx] = v
		r.size++
		return
	}
	r.buf[r.head] = v
	r.head = (r.head + 1) % len(r.buf)
}

func (r *Ring) Pop() (int, bool) {
	if r.size == 0 {
		return 0, false
	}
	v := r.buf[r.head]
	r.head = (r.head + 1) % len(r.buf)
	r.size--
	return v, true
}

func (r *Ring) Len() int { return r.size }
`,
			tests: `package bench

import "testing"

func TestRing(t *testing.T) {
	z := NewRing(0)
	z.Push(1)
	if _, ok := z.Pop(); ok || z.Len() != 0 {
		t.Fatal("cap 0 failed")
	}
	r := NewRing(3)
	for i := 1; i <= 5; i++ {
		r.Push(i)
	}
	if r.Len() != 3 {
		t.Fatalf("len=%d want 3", r.Len())
	}
	for _, want := range []int{3, 4, 5} {
		got, ok := r.Pop()
		if !ok || got != want {
			t.Fatalf("pop got %d %v want %d", got, ok, want)
		}
	}
	if _, ok := r.Pop(); ok {
		t.Fatal("expected empty")
	}
}
`,
		},
		{
			name: "fix-utf8-truncate",
			prompt: `Implement a UTF-8 rune-safe string truncator in package bench.
Export:
  func TruncateUTF8(s string, maxBytes int, ellipsis string) string
Rules:
- If len(s) <= maxBytes, return s unchanged (no ellipsis).
- If maxBytes <= 0, return "".
- If len(ellipsis) >= maxBytes, return the longest prefix of ellipsis that fits in maxBytes without splitting a UTF-8 rune.
- Otherwise return the longest prefix of s such that len(prefix)+len(ellipsis) <= maxBytes without splitting a UTF-8 rune, followed by ellipsis.
Return ONLY valid Go source code for solution.go (package bench).`,
			ref: `package bench

import "unicode/utf8"

func prefixBytes(s string, max int) string {
	n := 0
	for _, r := range s {
		w := utf8.RuneLen(r)
		if w < 0 {
			w = 1
		}
		if n+w > max {
			break
		}
		n += w
	}
	return s[:n]
}

func TruncateUTF8(s string, maxBytes int, ellipsis string) string {
	if maxBytes <= 0 {
		return ""
	}
	if len(s) <= maxBytes {
		return s
	}
	if len(ellipsis) >= maxBytes {
		return prefixBytes(ellipsis, maxBytes)
	}
	return prefixBytes(s, maxBytes-len(ellipsis)) + ellipsis
}
`,
			tests: `package bench

import (
	"testing"
	"unicode/utf8"
)

func TestTruncateUTF8(t *testing.T) {
	if got := TruncateUTF8("hello", 5, "..."); got != "hello" {
		t.Fatalf("got %q", got)
	}
	if got := TruncateUTF8("hello world", 0, "..."); got != "" {
		t.Fatalf("got %q", got)
	}
	if got := TruncateUTF8("hello world", 2, "…"); got != "" {
		t.Fatalf("got %q", got)
	}
	s := "héllo 🌍!"
	got := TruncateUTF8(s, 9, "…") // "…" is 3 bytes -> 6 bytes of s ("héllo" = 6 bytes)
	if !utf8.ValidString(got) || len(got) > 9 || got != "héllo…" {
		t.Fatalf("got %q (len=%d)", got, len(got))
	}
	got2 := TruncateUTF8("abcdef", 5, "...")
	if got2 != "ab..." {
		t.Fatalf("got %q", got2)
	}
}
`,
		},
	}
}

func runCoding(argv []string) error {
	fs := flag.NewFlagSet("coding", flag.ContinueOnError)
	var compareURL, compareUnit, reasoningEffort string
	var maxTokens int
	fs.StringVar(&compareURL, "url", base, "OpenAI-compatible server base URL (without /v1)")
	fs.StringVar(&compareUnit, "unit", normal, "systemd user unit name for CPU metering")
	fs.StringVar(&reasoningEffort, "reasoning-effort", "", "optional reasoning_effort override (e.g. low, medium, high, xhigh)")
	fs.IntVar(&maxTokens, "max-tokens", 8192, "max completion tokens per coding task")
	if err := fs.Parse(argv); err != nil {
		return err
	}
	if fs.NArg() != 0 || maxTokens < 256 {
		return errors.New("usage: llm-trial coding [-url URL] [-unit UNIT] [-max-tokens N] [-reasoning-effort LEVEL]")
	}
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	s := trialServer{
		client:          &http.Client{Transport: &http.Transport{}},
		url:             strings.TrimRight(compareURL, "/"),
		reasoningEffort: reasoningEffort,
	}
	if err := s.identify(ctx); err != nil {
		return err
	}
	s.meter = meterFor(compareUnit)
	if err := s.idle(ctx); err != nil {
		return err
	}
	tasks := codingTasks()
	fmt.Printf("Coding benchmark: %s (%s) via %s max_tokens=%d effort=%s\n", s.alias, s.build, s.url, maxTokens, reasoningEffort)

	var passed, totalOut, totalIn int
	var totalSec, totalGPU, totalCPU, peakVRAM float64
	var times []float64
	gpuValid, cpuValid := true, true
	for i, tc := range tasks {
		body := obj{
			"model":        s.alias,
			"temperature":  0,
			"seed":         42,
			"stream":       false,
			"cache_prompt": false,
			"max_tokens":   maxTokens,
			"messages":     []obj{msg("user", tc.prompt)},
		}
		if reasoningEffort != "" {
			body["reasoning_effort"] = reasoningEffort
		}
		data, _ := json.Marshal(body)
		tctx, tcancel := context.WithTimeout(ctx, codingDeadline)
		req, _ := http.NewRequestWithContext(tctx, http.MethodPost, s.url+chatPath, bytes.NewReader(data))
		req.Header.Set("Content-Type", "application/json")
		var r trialResult
		var reply trialReply
		var reqErr error
		s.meter.measure(&r, func() {
			res, e := s.client.Do(req)
			if e != nil {
				reqErr = e
				return
			}
			defer res.Body.Close()
			if res.StatusCode != 200 {
				reqErr = fmt.Errorf("HTTP %d", res.StatusCode)
				return
			}
			reqErr = json.NewDecoder(io.LimitReader(res.Body, 4<<20)).Decode(&reply)
		})
		tcancel()
		status := "ok"
		ok := false
		if reqErr != nil {
			status = "http_err"
			if errors.Is(reqErr, context.DeadlineExceeded) {
				status = "timeout"
			}
		} else if len(reply.Choices) != 1 {
			status = "bad_reply"
		} else {
			r.In, r.Out = reply.Usage.In, reply.Usage.Out
			r.Stop = reply.Choices[0].Stop
			if r.Stop == "length" {
				status = "length"
			} else {
				code := extractGoCode(reply.Choices[0].Message.Content)
				ok, status = runGoTest(code, tc.tests)
			}
		}
		if ok {
			passed++
		}
		totalIn += r.In
		totalOut += r.Out
		totalSec += r.Seconds
		times = append(times, r.Seconds)
		if r.GPU < 0 {
			gpuValid = false
		} else {
			totalGPU += r.GPU
		}
		if r.CPU < 0 {
			cpuValid = false
		} else {
			totalCPU += r.CPU
		}
		peakVRAM = max(peakVRAM, r.VRAM)
		fmt.Printf("%d/%d %-18s pass=%-5t status=%-12s out=%-5d stop=%-6s sec=%.2f\n",
			i+1, len(tasks), tc.name, ok, status, r.Out, r.Stop, r.Seconds)
	}
	slices.Sort(times)
	p95 := times[(len(times)*95-1)/100]
	tokS := float64(totalOut) / max(totalSec, 0.001)
	gpuWh := -1.0
	whPass := -1.0
	if gpuValid {
		gpuWh = totalGPU / 3600
		if passed > 0 {
			whPass = gpuWh / float64(passed)
		}
	}
	cpuS := -1.0
	if cpuValid {
		cpuS = totalCPU
	}
	fmt.Printf("SUMMARY | %s | %d/%d | sec=%.2f | p95=%.2f | out=%d | tok/s=%.1f | gpu_wh=%.2f | wh/pass=%.3f | cpu_s=%.2f | vram_gib=%.2f\n",
		filepath.Base(s.weights), passed, len(tasks), totalSec, p95, totalOut, tokS, gpuWh, whPass, cpuS, peakVRAM)
	return nil
}

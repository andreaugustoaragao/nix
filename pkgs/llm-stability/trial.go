package main

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"time"
)

const candidateService = "nemochonk.service"

func trialDir() (string, error) {
	root := os.Getenv("XDG_STATE_HOME")
	if root == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return "", err
		}
		root = filepath.Join(home, ".local/state")
	}
	dir := filepath.Join(root, "llm-trial")
	return dir, os.MkdirAll(dir, 0700)
}

func trialFixtures() ([]task, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return nil, err
	}
	img, err := os.ReadFile(filepath.Join(home, ".local/share/llm/fixtures/headline.jpg"))
	if err != nil {
		return nil, err
	}
	if fmt.Sprintf("%x", sha256.Sum256(img)) != "2dff664c0c8aaea18aff8cbe7e868845b775e90cdd7a0bac98df709b131deaa3" {
		return nil, errors.New("unexpected vision fixture")
	}
	return trialCases(img), nil
}

func trialTable(w io.Writer, dir string, cases []task) error {
	files, err := filepath.Glob(filepath.Join(dir, "*.jsonl"))
	if err != nil {
		return err
	}
	fmt.Fprintln(w, "Run / weights | Correct | Agents | Reasoning | Tools | Seconds | p95 s | Correct/min | GPU Wh | CPU s | Peak GiB | Gate")
	for _, file := range files {
		rows, err := readTrial(file, cases)
		if err != nil {
			return fmt.Errorf("%s: %w", file, err)
		}
		v := trialTotals(rows)
		passed := "pass"
		if v.approve() != nil {
			passed = "fail"
		}
		number := func(x float64) string {
			if x < 0 {
				return "n/a"
			}
			return fmt.Sprintf("%.2f", x)
		}
		fmt.Fprintf(w, "%s / %s | %d/25 | %d/12 | %d/12 | %d/4 | %.2f | %.2f | %.2f | %s | %s | %s | %s\n", strings.TrimSuffix(filepath.Base(file), ".jsonl"), rows[0].Config, v.Correct, v.Agent, v.Reasoning, v.Tools, v.Seconds, v.P95, 60*float64(v.Correct)/v.Seconds, number(v.GPU/3600), number(v.CPU), number(v.VRAM), passed)
	}
	return nil
}

func readTrial(file string, cases []task) ([]trialResult, error) {
	f, err := os.Open(file)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	var rows []trialResult
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		var r trialResult
		if err := json.Unmarshal(sc.Bytes(), &r); err != nil {
			return nil, err
		}
		i := len(rows)
		if i >= len(cases) || cases[i].name != r.Task || cases[i].group != r.Group || r.Config == "" || r.Seconds <= 0 || (i > 0 && rows[0].Config != r.Config) {
			return nil, errors.New("workload or configuration mismatch")
		}
		rows = append(rows, r)
	}
	if err := sc.Err(); err != nil {
		return nil, err
	}
	if len(rows) != len(cases) {
		return nil, errors.New("incomplete run")
	}
	return rows, nil
}

func (s *trialServer) compare(ctx context.Context, dir string, cases []task) (trialSummary, error) {
	var empty trialSummary
	if err := s.idle(ctx); err != nil {
		return empty, err
	}
	warm := task{"warm", "warm", "", obj{"model": s.alias, "cache_prompt": false, "max_tokens": 8, "temperature": 0, "messages": []obj{msg("user", "Say hi.")}}, ""}
	if r := s.runCase(ctx, warm); r.Error != "" {
		return empty, fmt.Errorf("warmup failed: %s", r.Error)
	}
	f, err := os.CreateTemp(dir, time.Now().UTC().Format("20060102T150405Z")+"-*.partial")
	if err != nil {
		return empty, err
	}
	defer f.Close()
	out := json.NewEncoder(f)
	var rows []trialResult
	fmt.Printf("Testing %s (%s) via %s, %s\n", s.alias, s.build, s.url, f.Name())
	for _, t := range cases {
		if err := s.idle(ctx); err != nil {
			return empty, err
		}
		r := s.runCase(ctx, t)
		if ctx.Err() != nil {
			return empty, ctx.Err()
		}
		if err := out.Encode(r); err != nil {
			return empty, err
		}
		rows = append(rows, r)
		fmt.Printf("%d/%d %s pass=%t budget=%s seconds=%.2f %s\n", len(rows), len(cases), t.name, r.OK, r.Budget, r.Seconds, r.Error)
	}
	previous := s.weights
	if err := s.identify(ctx); err != nil {
		return empty, err
	}
	if s.weights != previous {
		return empty, errors.New("model changed during trial")
	}
	if err := f.Close(); err != nil {
		return empty, err
	}
	dest := strings.TrimSuffix(f.Name(), ".partial") + ".jsonl"
	if err := os.Rename(f.Name(), dest); err != nil {
		return empty, err
	}
	fmt.Println("Results", dest)
	if err := trialTable(os.Stdout, dir, cases); err != nil {
		fmt.Fprintln(os.Stderr, "history:", err)
	}
	return trialTotals(rows), nil
}

// A manual qualification may precede a bridge-only restart. Its receipt is
// single use, expires in ten minutes and cannot qualify another invocation.
func (s *trialServer) instance() (string, error) {
	id, err := command("systemctl", "--user", "show", candidateService, "-p", "InvocationID", "--value")
	if err != nil || len(id) != 32 {
		return "", errors.New("missing candidate invocation ID")
	}
	pid, err := mainPID(candidateService)
	if err != nil {
		return "", err
	}
	b, err := os.ReadFile("/proc/" + pid + "/cmdline")
	if err != nil {
		return "", err
	}
	args := strings.Split(string(b), "\x00")
	for k, want := range map[string]string{"--model": s.weights, "--alias": s.alias, "--host": "127.0.0.1", "--port": "8081"} {
		i := slices.Index(args, k)
		if i < 0 || i+1 >= len(args) || args[i+1] != want {
			return "", fmt.Errorf("unexpected candidate argument %s", k)
		}
	}
	exe, err := os.Executable()
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("%x", sha256.Sum256([]byte(strings.Join([]string{exe, id, pid, s.build, string(b)}, "\x00")))), nil
}

func consumeReceipt(file, instance string, now time.Time) bool {
	b, err := os.ReadFile(file)
	if err != nil {
		return false
	}
	stat, err := os.Stat(file)
	if err != nil {
		return false
	}
	if os.Remove(file) != nil {
		return false
	}
	age := now.Sub(stat.ModTime())
	return age >= 0 && age <= 10*time.Minute && string(b) == instance
}

func (s *trialServer) qualify(ctx context.Context, dir string, cases []task, preflight bool) error {
	if err := s.idle(ctx); err != nil {
		return err
	}
	id, err := s.instance()
	if err != nil {
		return err
	}
	receipt := filepath.Join(dir, "qualified")
	if !preflight && consumeReceipt(receipt, id, time.Now()) {
		fmt.Println("Using single-use preflight result for this model process")
		return nil
	}
	if err := os.Remove(receipt); err != nil && !os.IsNotExist(err) {
		return err
	}
	v, err := s.compare(ctx, dir, cases)
	if err != nil {
		return err
	}
	if err := v.approve(); err != nil {
		return err
	}
	after, err := s.instance()
	if err != nil {
		return err
	}
	if id != after {
		return errors.New("candidate restarted during qualification")
	}
	if preflight {
		return os.WriteFile(receipt, []byte(id), 0600)
	}
	return nil
}

func runTrial(argv []string) error {
	if len(argv) < 1 || !slices.Contains([]string{"compare", "history", "qualify", "serve", "coding"}, argv[0]) {
		return errors.New("usage: llm-trial compare [-url URL] [-unit UNIT] [-reasoning-effort LEVEL] | coding [-url URL] [-unit UNIT] [-max-tokens N] [-reasoning-effort LEVEL] | history | qualify | serve")
	}
	mode := argv[0]
	if mode == "coding" {
		return runCoding(argv[1:])
	}
	var compareURL, compareUnit, reasoningEffort string
	if mode == "compare" {
		fs := flag.NewFlagSet("compare", flag.ContinueOnError)
		fs.StringVar(&compareURL, "url", base, "OpenAI-compatible server base URL (without /v1)")
		fs.StringVar(&compareUnit, "unit", normal, "systemd user unit name for CPU metering")
		fs.StringVar(&reasoningEffort, "reasoning-effort", "", "optional reasoning_effort override (e.g. low, medium, high, xhigh)")
		if err := fs.Parse(argv[1:]); err != nil {
			return err
		}
		if fs.NArg() != 0 {
			return errors.New("usage: llm-trial compare [-url URL] [-unit UNIT] [-reasoning-effort LEVEL]")
		}
	} else if len(argv) != 1 {
		return errors.New("usage: llm-trial compare [-url URL] [-unit UNIT] [-reasoning-effort LEVEL] | history | qualify | serve")
	}
	dir, err := trialDir()
	if err != nil {
		return err
	}
	cases, err := trialFixtures()
	if err != nil {
		return err
	}
	if mode == "history" {
		return trialTable(os.Stdout, dir, cases)
	}
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	s := trialServer{
		client:          &http.Client{Transport: &http.Transport{}},
		url:             base,
		reasoningEffort: reasoningEffort,
	}
	unit := normal
	if mode == "compare" {
		s.url = strings.TrimRight(compareURL, "/")
		unit = compareUnit
	} else {
		s.url = trialBackend
		s.adaptive = true
		unit = candidateService
	}
	start, stop := context.WithTimeout(ctx, 2*time.Minute)
	defer stop()
	for {
		err = s.identify(start)
		if err == nil {
			break
		}
		if mode != "serve" || start.Err() != nil {
			return err
		}
		select {
		case <-start.Done():
			return start.Err()
		case <-time.After(time.Second):
		}
	}
	if mode != "compare" && s.alias != "qwen4-35b-a3b-local" {
		unit = candidateService
	}
	s.meter = meterFor(unit)
	if mode == "compare" {
		v, err := s.compare(ctx, dir, cases)
		if err != nil {
			return err
		}
		return v.approve()
	}
	if mode == "qualify" {
		return s.qualify(ctx, dir, cases, true)
	}
	backend, err := url.Parse(trialBackend)
	if err != nil {
		return err
	}
	return serveTrial(ctx, trialListen, trialHandler(backend), func(ctx context.Context) error {
		return s.qualify(ctx, dir, cases, false)
	})
}

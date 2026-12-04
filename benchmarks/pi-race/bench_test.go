package main

import (
	"context"
	"math"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestTasksFailUntouchedAndPassReferenceSolution(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()

	goCache := filepath.Join(t.TempDir(), "gocache")
	for _, task := range AllTasks() {
		t.Run(task.Name, func(t *testing.T) {
			totalBytes := 0
			for _, content := range task.Files {
				totalBytes += len(content)
			}
			if totalBytes < 55_000 {
				t.Fatalf("task %s corpus too small (%d bytes); want >= 55KB to trigger voluntary cuts", task.Name, totalBytes)
			}

			ws := filepath.Join(t.TempDir(), "ws")
			if err := materializeFiles(ws, task.Files); err != nil {
				t.Fatalf("materialize untouched: %v", err)
			}
			if ok, out := task.Verify(ctx, ws, goCache); ok {
				t.Fatalf("untouched task %s unexpectedly PASSED verifier:\n%s", task.Name, out)
			}

			if err := materializeFiles(ws, task.RefPatches); err != nil {
				t.Fatalf("apply reference patches: %v", err)
			}
			if ok, out := task.Verify(ctx, ws, goCache); !ok {
				t.Fatalf("reference solution for %s FAILED verifier:\n%s", task.Name, out)
			}
		})
	}
}

func TestParseSessionJSONLAndToolContract(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "sess.jsonl")
	content := strings.Join([]string{
		`{"type":"session","version":3,"id":"s1","timestamp":"2026-12-02T00:00:00Z","cwd":"/tmp/w"}`,
		`{"type":"message","id":"m1","parentId":null,"timestamp":"2026-12-02T00:00:01Z","message":{"role":"system","content":"sys","toolsAdded":[{"name":"read"},{"name":"bash"},{"name":"race_recall"}]}}`,
		`{"type":"message","id":"m2","parentId":"m1","timestamp":"2026-12-02T00:00:02Z","message":{"role":"assistant","stopReason":"toolUse","content":[{"type":"toolCall","id":"c1","name":"read","arguments":{}},{"type":"toolCall","id":"c2","name":"race_recall","arguments":{}}],"usage":{"input":1000,"output":200,"cacheRead":4000,"cacheWrite":0,"totalTokens":5200}}}`,
		`{"type":"message","id":"m3","parentId":"m2","timestamp":"2026-12-02T00:00:03Z","message":{"role":"assistant","stopReason":"stop","content":[{"type":"text","text":"done"}],"usage":{"input":500,"output":100,"cacheRead":4500,"cacheWrite":0,"totalTokens":5100}}}`,
	}, "\n") + "\n"
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}

	m, err := ParseSessionJSONL(path)
	if err != nil {
		t.Fatal(err)
	}
	if m.AssistantTurns != 2 || m.ToolCalls != 2 || m.RaceRecallCalls != 1 {
		t.Fatalf("unexpected counts: %+v", m)
	}
	if m.InputTokens != 1500 || m.CacheReadTokens != 8500 || m.OutputTokens != 300 || m.TotalTokens != 10300 {
		t.Fatalf("unexpected token totals: %+v", m)
	}
	if math.Abs(m.CacheHitRatio-0.85) > 1e-9 {
		t.Fatalf("CacheHitRatio = %v, want 0.85", m.CacheHitRatio)
	}

	if err := ValidateDeclaredTools("race-auto", m.DeclaredTools); err != nil {
		t.Fatalf("race-auto should pass: %v", err)
	}
	if err := ValidateDeclaredTools("plain", m.DeclaredTools); err == nil {
		t.Fatalf("plain must reject declared race_recall")
	}
	if err := ValidateDeclaredTools("race-auto", []string{"read", "bash"}); err == nil {
		t.Fatalf("race-auto must reject missing race_recall")
	}
}

func TestCounterfactualPricingCacheWriteZeroMapping(t *testing.T) {
	m := SessionMetrics{
		InputTokens:     1_000_000,
		CacheReadTokens: 1_000_000,
		CacheWriteToks:  0, // OpenAI/Gemini style: cache misses reported in InputTokens
		OutputTokens:    0,
	}
	claude := CounterfactualRateCards[3] // Claude-5m (10%/125%): $3.00 in, $0.30 read, $3.75 write
	got := ComputeCounterfactualUSD(m, claude)
	want := 3.75 + 0.30
	if math.Abs(got-want) > 1e-9 {
		t.Fatalf("Claude-5m counterfactual with cacheWrite==0 = %.4f, want %.4f (must apply 1.25x write surcharge)", got, want)
	}
	gpt62 := CounterfactualRateCards[5] // GPT-6.2-Sol (5%/125%): $2.00 in, $0.10 read, $2.50 write
	gotGpt := ComputeCounterfactualUSD(m, gpt62)
	wantGpt := 2.50 + 0.10
	if math.Abs(gotGpt-wantGpt) > 1e-9 {
		t.Fatalf("GPT-6.2-Sol counterfactual with cacheWrite==0 = %.4f, want %.4f", gotGpt, wantGpt)
	}
}

func TestAlternatingArmSchedule(t *testing.T) {
	arms := []string{"plain", "race-auto"}
	r1 := scheduleArmsForRepeat(arms, 1)
	r2 := scheduleArmsForRepeat(arms, 2)
	if r1[0] != "plain" || r1[1] != "race-auto" {
		t.Fatalf("repeat 1 order = %v", r1)
	}
	if r2[0] != "race-auto" || r2[1] != "plain" {
		t.Fatalf("repeat 2 order = %v", r2)
	}
}

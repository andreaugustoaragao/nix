package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

type RunRecord struct {
	Task        string           `json:"task"`
	Arm         string           `json:"arm"`
	Repeat      int              `json:"repeat"`
	OrderIndex  int              `json:"order_index"`
	Passed      bool             `json:"passed"`
	VerifyNote  string           `json:"verify_note"`
	ToolError   string           `json:"tool_error,omitempty"`
	ExitCode    int              `json:"exit_code"`
	WallSeconds float64          `json:"wall_seconds"`
	SessionFile string           `json:"session_file"`
	Session     SessionMetrics   `json:"session"`
	Telemetry   TelemetryMetrics `json:"telemetry"`
}

type BenchSummary struct {
	Timestamp     string      `json:"timestamp"`
	Model         string      `json:"model"`
	Thinking      string      `json:"thinking"`
	Arms          []string    `json:"arms"`
	Repeats       int         `json:"repeats"`
	WithPiRs      bool        `json:"with_pi_rs_rewrite"`
	CacheRatioOvr string      `json:"cache_ratio_override,omitempty"`
	CeilingOvr    string      `json:"ceiling_override,omitempty"`
	Runs          []RunRecord `json:"runs"`
}

func scheduleArmsForRepeat(arms []string, repeat int) []string {
	out := slices.Clone(arms)
	// Alternate order on even repeats so cold gateway prefix bias cancels out over even repeats.
	if repeat%2 == 0 {
		slices.Reverse(out)
	}
	return out
}

func copyIfExists(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	defer out.Close()
	_, err = io.Copy(out, in)
	return err
}

func prepareIsolatedAgentDir(agentDir string) error {
	if err := os.MkdirAll(agentDir, 0o700); err != nil {
		return err
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return err
	}
	srcDir := filepath.Join(home, ".pi", "agent")
	for _, name := range []string{"models.json", "models-store.json", "auth.json"} {
		if err := copyIfExists(filepath.Join(srcDir, name), filepath.Join(agentDir, name)); err != nil {
			return err
		}
	}
	settings := map[string]any{
		"defaultProjectTrust": "always",
		"cacheWarming":        "off",
		"httpIdleTimeoutMs":   90000,
		"retry": map[string]any{
			"enabled":    true,
			"maxRetries": 3,
			"provider": map[string]any{
				"timeoutMs": 90000,
			},
		},
		"compaction": map[string]any{
			"enabled":          true,
			"reserveTokens":    16384,
			"keepRecentTokens": 20000,
		},
	}
	raw, err := json.MarshalIndent(settings, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(agentDir, "settings.json"), raw, 0o600)
}

func findSingleSessionFile(dir string) (string, error) {
	var found []string
	err := filepath.WalkDir(dir, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if !d.IsDir() && strings.HasSuffix(d.Name(), ".jsonl") {
			found = append(found, path)
		}
		return nil
	})
	if err != nil {
		return "", err
	}
	if len(found) == 0 {
		return "", fmt.Errorf("no session .jsonl found in %s", dir)
	}
	slices.Sort(found)
	return found[len(found)-1], nil
}

func runSingleArm(
	ctx context.Context,
	piBin string,
	extPath string,
	piRsRewritePath string,
	model string,
	thinking string,
	cacheRatio string,
	ceiling string,
	task TaskSpec,
	arm string,
	repeat int,
	orderIdx int,
	runDir string,
) (RunRecord, error) {
	rec := RunRecord{
		Task:       task.Name,
		Arm:        arm,
		Repeat:     repeat,
		OrderIndex: orderIdx,
	}

	workspaceDir := filepath.Join(runDir, "workspace")
	sessionDir := filepath.Join(runDir, "sessions")
	agentDir := filepath.Join(runDir, "agent-dir")
	goCacheDir := filepath.Join(runDir, "gocache")
	telemetryFile := filepath.Join(runDir, "race-telemetry.jsonl")

	for _, d := range []string{workspaceDir, sessionDir, goCacheDir} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			return rec, err
		}
	}
	if err := materializeFiles(workspaceDir, task.Files); err != nil {
		return rec, err
	}
	if err := prepareIsolatedAgentDir(agentDir); err != nil {
		return rec, err
	}

	args := []string{
		"--mode", "json",
		"-p",
	}
	if prov, id, ok := strings.Cut(model, "/"); ok {
		args = append(args, "--provider", prov, "--model", id)
	} else {
		args = append(args, "--model", model)
	}
	args = append(args,
		"--thinking", thinking,
		"--session-dir", sessionDir,
		"--agent-dir", agentDir,
		"--no-extensions",
		"--no-skills",
		"--no-prompt-templates",
		"--no-context-files",
		"--no-mcp",
		"--approve",
		"-e", extPath,
	)
	if piRsRewritePath != "" {
		args = append(args, "-e", piRsRewritePath)
	}
	switch arm {
	case "plain":
		// Extension loaded with --race omitted (default OFF), verifying zero-leakage off mode.
	case "race-auto":
		args = append(args, "--race", "--race-policy", "auto")
	case "race-mask":
		args = append(args, "--race", "--race-policy", "mask")
	default:
		return rec, fmt.Errorf("unknown arm %q", arm)
	}
	if strings.HasPrefix(arm, "race") {
		if cacheRatio != "" {
			args = append(args, "--race-cache-ratio", cacheRatio)
		}
		if ceiling != "" {
			args = append(args, "--race-ceiling", ceiling)
		}
	}
	args = append(args, "--", task.Prompt)

	cmd := exec.CommandContext(ctx, piBin, args...)
	cmd.Dir = workspaceDir
	cmd.WaitDelay = 5 * time.Second
	cmd.Env = append(
		os.Environ(),
		"PI_CODING_AGENT_DIR="+agentDir,
		"GOCACHE="+goCacheDir,
		"CGO_ENABLED=0",
		"PI_RACE_TELEMETRY_FILE="+telemetryFile,
	)

	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr

	start := time.Now()
	runErr := cmd.Run()
	rec.WallSeconds = time.Since(start).Seconds()
	_ = os.WriteFile(filepath.Join(runDir, "pi.stdout.jsonl"), stdout.Bytes(), 0o600)
	_ = os.WriteFile(filepath.Join(runDir, "pi.stderr.txt"), stderr.Bytes(), 0o600)

	if runErr != nil {
		var exitErr *exec.ExitError
		if errors.As(runErr, &exitErr) {
			rec.ExitCode = exitErr.ExitCode()
		} else {
			rec.ExitCode = -1
		}
	}

	sessionFile, sErr := findSingleSessionFile(sessionDir)
	if sErr == nil {
		rec.SessionFile = sessionFile
		sm, pErr := ParseSessionJSONL(sessionFile)
		if pErr != nil {
			rec.ToolError = pErr.Error()
		} else {
			rec.Session = sm
			if vErr := ValidateDeclaredTools(arm, sm.DeclaredTools); vErr != nil {
				rec.ToolError = vErr.Error()
			}
		}
	} else {
		rec.ToolError = sErr.Error()
	}

	tm, tErr := ParseTelemetryJSONL(telemetryFile)
	if tErr == nil {
		rec.Telemetry = tm
	}

	verifyCtx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	passed, note := task.Verify(verifyCtx, workspaceDir, goCacheDir)
	rec.Passed = passed && rec.ToolError == ""
	if len(note) > 800 {
		note = note[len(note)-800:]
	}
	rec.VerifyNote = note
	return rec, nil
}

type ArmAggregate struct {
	Runs       int
	Passed     int
	Turns      int
	ToolCalls  int
	Recalls    int
	Epochs     int
	Breaks     int
	Compacts   int
	Input      int64
	CacheRead  int64
	CacheWrite int64
	Output     int64
	Total      int64
	WallSec    float64
}

func (a *ArmAggregate) Add(r RunRecord) {
	a.Runs++
	if r.Passed {
		a.Passed++
	}
	a.Turns += r.Session.AssistantTurns
	a.ToolCalls += r.Session.ToolCalls
	a.Recalls += r.Session.RaceRecallCalls
	a.Epochs += r.Telemetry.Epochs
	a.Breaks += r.Telemetry.PrefixBreaks
	a.Compacts += r.Session.Compactions
	a.Input += r.Session.InputTokens
	a.CacheRead += r.Session.CacheReadTokens
	a.CacheWrite += r.Session.CacheWriteToks
	a.Output += r.Session.OutputTokens
	a.Total += r.Session.TotalTokens
	a.WallSec += r.WallSeconds
}

func (a ArmAggregate) CacheHitPct() float64 {
	d := a.Input + a.CacheRead + a.CacheWrite
	if d == 0 {
		return 0
	}
	return 100.0 * float64(a.CacheRead) / float64(d)
}

func (a ArmAggregate) AsSessionMetrics() SessionMetrics {
	return SessionMetrics{
		InputTokens:     a.Input,
		CacheReadTokens: a.CacheRead,
		CacheWriteToks:  a.CacheWrite,
		OutputTokens:    a.Output,
		TotalTokens:     a.Total,
	}
}

func RenderMarkdownReport(s BenchSummary) string {
	var b strings.Builder
	fmt.Fprintf(&b, "# Pi RACE Mode Live A/B Benchmark Report\n\n")
	fmt.Fprintf(&b, "- **Timestamp:** %s\n", s.Timestamp)
	fmt.Fprintf(&b, "- **Model:** `%s` (thinking=`%s`)\n", s.Model, s.Thinking)
	fmt.Fprintf(&b, "- **Arms:** `%s` | **Repeats:** %d (alternating order)\n", strings.Join(s.Arms, "`, `"), s.Repeats)
	fmt.Fprintf(&b, "- **pi-rs-rewrite on both arms:** `%v`\n", s.WithPiRs)
	if s.CacheRatioOvr != "" {
		fmt.Fprintf(&b, "- **RACE cache ratio override:** `%s`\n", s.CacheRatioOvr)
	}
	if s.CeilingOvr != "" {
		fmt.Fprintf(&b, "- **RACE ceiling override:** `%s`\n", s.CeilingOvr)
	}
	b.WriteString("\n## 1. Per-Run Details\n\n")
	b.WriteString("| Task | Rep | Arm | Pass | Turns | Tools | Recalls | Epochs | Breaks | Input (uncached) | CacheWrite | CacheRead | CacheHit% | Output | Total | Wall(s) |\n")
	b.WriteString("|---|---:|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|\n")
	for _, r := range s.Runs {
		passStr := "PASS"
		if !r.Passed {
			passStr = "FAIL"
		}
		fmt.Fprintf(&b, "| %s | %d | %s | %s | %d | %d | %d | %d | %d | %d | %d | %d | %.1f%% | %d | %d | %.1f |\n",
			r.Task, r.Repeat, r.Arm, passStr,
			r.Session.AssistantTurns, r.Session.ToolCalls, r.Session.RaceRecallCalls,
			r.Telemetry.Epochs, r.Telemetry.PrefixBreaks,
			r.Session.InputTokens, r.Session.CacheWriteToks, r.Session.CacheReadTokens, r.Session.CacheHitRatio*100,
			r.Session.OutputTokens, r.Session.TotalTokens, r.WallSeconds)
	}

	// Aggregate all runs per arm
	allAgg := make(map[string]*ArmAggregate)
	for _, arm := range s.Arms {
		allAgg[arm] = &ArmAggregate{}
	}
	for _, r := range s.Runs {
		if a, ok := allAgg[r.Arm]; ok {
			a.Add(r)
		}
	}

	b.WriteString("\n## 2. Aggregate Summary (All Runs — Quality First)\n\n")
	b.WriteString("| Arm | Pass Rate | Turns | Tools | Recalls | Epochs | Breaks | Compacts | Uncached Input | CacheWrite | CacheRead | CacheHit% | Output | Total Tokens | Wall(s) |\n")
	b.WriteString("|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|\n")
	for _, arm := range s.Arms {
		a := allAgg[arm]
		fmt.Fprintf(&b, "| %s | %d/%d | %d | %d | %d | %d | %d | %d | %d | %d | %d | %.1f%% | %d | %d | %.1f |\n",
			arm, a.Passed, a.Runs, a.Turns, a.ToolCalls, a.Recalls, a.Epochs, a.Breaks, a.Compacts,
			a.Input, a.CacheWrite, a.CacheRead, a.CacheHitPct(), a.Output, a.Total, a.WallSec)
	}

	// Paired both-passed subset (plain vs race-auto) to prevent survivorship bias
	type pairKey struct {
		task   string
		repeat int
	}
	byKey := make(map[pairKey]map[string]RunRecord)
	for _, r := range s.Runs {
		k := pairKey{r.Task, r.Repeat}
		if byKey[k] == nil {
			byKey[k] = make(map[string]RunRecord)
		}
		byKey[k][r.Arm] = r
	}

	if slices.Contains(s.Arms, "plain") && slices.Contains(s.Arms, "race-auto") {
		var pPlain, pRace ArmAggregate
		for _, pair := range byKey {
			pl, ok1 := pair["plain"]
			ra, ok2 := pair["race-auto"]
			if ok1 && ok2 && pl.Passed && ra.Passed {
				pPlain.Add(pl)
				pRace.Add(ra)
			}
		}
		b.WriteString("\n## 3. Paired Both-Passed Comparison (`plain` vs `race-auto`)\n\n")
		if pPlain.Runs == 0 {
			b.WriteString("_No pairs where both `plain` and `race-auto` passed._\n")
		} else {
			pctDelta := func(base, treat float64) string {
				if base == 0 {
					return "n/a"
				}
				return fmt.Sprintf("%+.1f%%", 100.0*(treat-base)/base)
			}
			fmt.Fprintf(&b, "Matched passing pairs: **%d**\n\n", pPlain.Runs)
			b.WriteString("| Metric | `plain` | `race-auto` | Delta |\n")
			b.WriteString("|---|---:|---:|---:|\n")
			fmt.Fprintf(&b, "| Total Tokens | %d | %d | %s |\n", pPlain.Total, pRace.Total, pctDelta(float64(pPlain.Total), float64(pRace.Total)))
			fmt.Fprintf(&b, "| Uncached Input | %d | %d | %s |\n", pPlain.Input, pRace.Input, pctDelta(float64(pPlain.Input), float64(pRace.Input)))
			fmt.Fprintf(&b, "| CacheWrite | %d | %d | %s |\n", pPlain.CacheWrite, pRace.CacheWrite, pctDelta(float64(pPlain.CacheWrite), float64(pRace.CacheWrite)))
			fmt.Fprintf(&b, "| CacheRead | %d | %d | %s |\n", pPlain.CacheRead, pRace.CacheRead, pctDelta(float64(pPlain.CacheRead), float64(pRace.CacheRead)))
			fmt.Fprintf(&b, "| CacheHit%% | %.1f%% | %.1f%% | %+.1fpp |\n", pPlain.CacheHitPct(), pRace.CacheHitPct(), pRace.CacheHitPct()-pPlain.CacheHitPct())
			fmt.Fprintf(&b, "| Output Tokens | %d | %d | %s |\n", pPlain.Output, pRace.Output, pctDelta(float64(pPlain.Output), float64(pRace.Output)))
			fmt.Fprintf(&b, "| Assistant Turns | %d | %d | %s |\n", pPlain.Turns, pRace.Turns, pctDelta(float64(pPlain.Turns), float64(pRace.Turns)))
			fmt.Fprintf(&b, "| Wall Seconds | %.1f | %.1f | %s |\n", pPlain.WallSec, pRace.WallSec, pctDelta(pPlain.WallSec, pRace.WallSec))

			b.WriteString("\n### Counterfactual Re-Pricing (Provider-Reported Tokens, Paired Both-Passed)\n\n")
			b.WriteString("_Note: Counterfactual estimates re-price native token counts at published rate cards. For Anthropic 5m when provider `cacheWrite == 0`, `input` is priced at 1.25x cache-write._\n\n")
			b.WriteString("| Rate Card | `plain` USD | `race-auto` USD | Delta |\n")
			b.WriteString("|---|---:|---:|---:|\n")
			for _, card := range CounterfactualRateCards {
				uPlain := ComputeCounterfactualUSD(pPlain.AsSessionMetrics(), card)
				uRace := ComputeCounterfactualUSD(pRace.AsSessionMetrics(), card)
				fmt.Fprintf(&b, "| %s | $%.4f | $%.4f | %s |\n", card.Name, uPlain, uRace, pctDelta(uPlain, uRace))
			}
		}
	}

	return b.String()
}

func main() {
	var (
		piBin         = flag.String("pi-bin", "pi", "Path to pi executable")
		extPath       = flag.String("extension", "home/cli/pi-extensions/race/index.ts", "Path to race extension entry")
		piRsPath      = flag.String("pi-rs-rewrite", "", "Optional path to pi-rs-rewrite.ts loaded on BOTH arms")
		model         = flag.String("model", "litellm/gemini-4-neon", "Pi provider/model ID")
		thinking      = flag.String("thinking", "medium", "Thinking level")
		tasksFlag     = flag.String("tasks", "all", "Comma-separated task names or 'all'")
		armsFlag      = flag.String("arms", "plain,race-auto", "Comma-separated arms: plain,race-auto,race-mask")
		repeats       = flag.Int("repeats", 2, "Number of alternating repeats per task (even recommended)")
		cacheRatio    = flag.String("race-cache-ratio", "", "Optional --race-cache-ratio override for race arms")
		ceiling       = flag.String("race-ceiling", "", "Optional --race-ceiling override for race arms")
		outDir        = flag.String("out-dir", ".scratch/pi-race/bench-out", "Directory to write raw logs, results.json, report.md")
		timeoutSec    = flag.Int("timeout-sec", 420, "Timeout per Pi run in seconds")
		listTasks     = flag.Bool("list-tasks", false, "List available tasks and exit")
		pilotCheck    = flag.Bool("pilot-check", false, "Run 1 calibration check (race-auto) verifying passed && epochs>=1")
		resume        = flag.Bool("resume", false, "Reuse completed per-run run.json artifacts already present in --out-dir")
	)
	flag.Parse()

	if *listTasks {
		for _, t := range AllTasks() {
			totalBytes := 0
			for _, content := range t.Files {
				totalBytes += len(content)
			}
			fmt.Printf("%-28s %6d B  %s\n", t.Name, totalBytes, t.Description)
		}
		return
	}

	absExt, err := filepath.Abs(*extPath)
	if err != nil {
		fmt.Fprintf(os.Stderr, "resolve extension path: %v\n", err)
		os.Exit(1)
	}
	var absPiRs string
	if *piRsPath != "" {
		absPiRs, err = filepath.Abs(*piRsPath)
		if err != nil {
			fmt.Fprintf(os.Stderr, "resolve pi-rs-rewrite path: %v\n", err)
			os.Exit(1)
		}
	}

	var tasks []TaskSpec
	if *tasksFlag == "all" {
		tasks = AllTasks()
	} else {
		for _, name := range strings.Split(*tasksFlag, ",") {
			name = strings.TrimSpace(name)
			if name == "" {
				continue
			}
			t, ok := FindTask(name)
			if !ok {
				fmt.Fprintf(os.Stderr, "unknown task: %s\n", name)
				os.Exit(1)
			}
			tasks = append(tasks, t)
		}
	}
	var arms []string
	for _, a := range strings.Split(*armsFlag, ",") {
		a = strings.TrimSpace(a)
		if a != "" {
			arms = append(arms, a)
		}
	}
	if len(tasks) == 0 || len(arms) == 0 || *repeats <= 0 {
		fmt.Fprintf(os.Stderr, "tasks, arms, and repeats must be non-empty\n")
		os.Exit(1)
	}
	if *repeats%2 != 0 {
		fmt.Fprintf(os.Stderr, "warning: odd --repeats=%d gives unbalanced cold-cache ordering across arms; even repeats (2, 4, ...) recommended\n", *repeats)
	}

	absOutDir, err := filepath.Abs(*outDir)
	if err != nil {
		fmt.Fprintf(os.Stderr, "resolve out-dir: %v\n", err)
		os.Exit(1)
	}
	if err := os.MkdirAll(absOutDir, 0o755); err != nil {
		fmt.Fprintf(os.Stderr, "create out-dir: %v\n", err)
		os.Exit(1)
	}

	if *pilotCheck {
		t := tasks[0]
		if *tasksFlag == "all" {
			if lf, ok := FindTask("log-forensics-two-stage"); ok {
				t = lf
			}
		}
		runDir := filepath.Join(absOutDir, "pilot-"+t.Name)
		ctx, cancel := context.WithTimeout(context.Background(), time.Duration(*timeoutSec)*time.Second)
		rec, rErr := runSingleArm(ctx, *piBin, absExt, absPiRs, *model, *thinking, *cacheRatio, *ceiling, t, "race-auto", 0, 0, runDir)
		cancel()
		if rErr != nil {
			fmt.Fprintf(os.Stderr, "pilot error: %v\n", rErr)
			os.Exit(1)
		}
		fmt.Printf("PILOT %s: passed=%v turns=%d epochs=%d recalls=%d toolErr=%q totalTokens=%d cacheHit=%.1f%%\n",
			t.Name, rec.Passed, rec.Session.AssistantTurns, rec.Telemetry.Epochs, rec.Session.RaceRecallCalls,
			rec.ToolError, rec.Session.TotalTokens, rec.Session.CacheHitRatio*100)
		if rec.ToolError != "" || !rec.Passed || rec.Telemetry.Epochs < 1 {
			fmt.Fprintf(os.Stderr, "pilot calibration failed: passed=%v epochs=%d toolErr=%q\n", rec.Passed, rec.Telemetry.Epochs, rec.ToolError)
			os.Exit(2)
		}
		return
	}

	summary := BenchSummary{
		Timestamp:     time.Now().UTC().Format(time.RFC3339),
		Model:         *model,
		Thinking:      *thinking,
		Arms:          arms,
		Repeats:       *repeats,
		WithPiRs:      absPiRs != "",
		CacheRatioOvr: *cacheRatio,
		CeilingOvr:    *ceiling,
	}

	for rep := 1; rep <= *repeats; rep++ {
		orderedArms := scheduleArmsForRepeat(arms, rep)
		for _, task := range tasks {
			for orderIdx, arm := range orderedArms {
				runName := fmt.Sprintf("rep%02d-%s-%s", rep, task.Name, arm)
				runDir := filepath.Join(absOutDir, runName)
				runJSONPath := filepath.Join(runDir, "run.json")
				if *resume {
					if raw, err := os.ReadFile(runJSONPath); err == nil {
						var cached RunRecord
						if json.Unmarshal(raw, &cached) == nil && cached.SessionFile != "" {
							fmt.Printf("Reusing %s (pass=%v turns=%d epochs=%d totalTok=%d)\n",
								runName, cached.Passed, cached.Session.AssistantTurns, cached.Telemetry.Epochs, cached.Session.TotalTokens)
							summary.Runs = append(summary.Runs, cached)
							continue
						}
					}
				}
				fmt.Printf("Running %s (order=%d)...\n", runName, orderIdx)
				ctx, cancel := context.WithTimeout(context.Background(), time.Duration(*timeoutSec)*time.Second)
				rec, rErr := runSingleArm(ctx, *piBin, absExt, absPiRs, *model, *thinking, *cacheRatio, *ceiling, task, arm, rep, orderIdx, runDir)
				cancel()
				if rErr != nil {
					fmt.Fprintf(os.Stderr, "run %s failed to execute: %v\n", runName, rErr)
					os.Exit(1)
				}
				if rawRec, mErr := json.MarshalIndent(rec, "", "  "); mErr == nil {
					_ = os.WriteFile(runJSONPath, rawRec, 0o600)
				}
				fmt.Printf("  -> pass=%v turns=%d tools=%d recalls=%d epochs=%d breaks=%d totalTok=%d cacheHit=%.1f%% wall=%.1fs toolErr=%q\n",
					rec.Passed, rec.Session.AssistantTurns, rec.Session.ToolCalls, rec.Session.RaceRecallCalls,
					rec.Telemetry.Epochs, rec.Telemetry.PrefixBreaks, rec.Session.TotalTokens,
					rec.Session.CacheHitRatio*100, rec.WallSeconds, rec.ToolError)
				summary.Runs = append(summary.Runs, rec)
			}
		}
	}

	rawJSON, err := json.MarshalIndent(summary, "", "  ")
	if err != nil {
		fmt.Fprintf(os.Stderr, "marshal results: %v\n", err)
		os.Exit(1)
	}
	if err := os.WriteFile(filepath.Join(absOutDir, "results.json"), rawJSON, 0o644); err != nil {
		fmt.Fprintf(os.Stderr, "write results.json: %v\n", err)
		os.Exit(1)
	}
	report := RenderMarkdownReport(summary)
	if err := os.WriteFile(filepath.Join(absOutDir, "report.md"), []byte(report), 0o644); err != nil {
		fmt.Fprintf(os.Stderr, "write report.md: %v\n", err)
		os.Exit(1)
	}
	fmt.Printf("\nWrote %s and %s\n", filepath.Join(absOutDir, "results.json"), filepath.Join(absOutDir, "report.md"))
}

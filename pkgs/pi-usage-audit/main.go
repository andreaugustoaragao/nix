package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

type TokenSummary struct {
	Input       int64   `json:"input"`
	Output      int64   `json:"output"`
	CacheRead   int64   `json:"cacheRead"`
	CacheWrite  int64   `json:"cacheWrite"`
	CacheHitPct float64 `json:"cacheHitPct"`
}

type ToolStat struct {
	Name       string  `json:"name"`
	Calls      int     `json:"calls"`
	Errors     int     `json:"errors"`
	ErrorPct   float64 `json:"errorPct"`
	TotalChars int64   `json:"totalChars"`
	AvgChars   int64   `json:"avgChars"`
	P90Chars   int64   `json:"p90Chars"`
	MaxChars   int64   `json:"maxChars"`
}

type BashSummary struct {
	Calls               int `json:"calls"`
	RewritableByPiRs    int `json:"rewritableByPiRs"`
	ErgoTruncations     int `json:"ergoTruncations"`
	PiRsRecoveryEmitted int `json:"piRsRecoveryEmitted"`
	RecoveryRecalled    int `json:"recoveryRecalled"`
	TempBashLogs        int `json:"tempBashLogs"`
	Timeouts            int `json:"timeouts"`
}

type CodemodeSummary struct {
	Calls       int     `json:"calls"`
	Truncations int     `json:"truncations"`
	TotalChars  int64   `json:"totalChars"`
	SharePct    float64 `json:"sharePct"`
}

type LargeOutput struct {
	Chars   int64  `json:"chars"`
	Tool    string `json:"tool"`
	Session string `json:"session"`
	Summary string `json:"summary"`
}

type TransitionSummary struct {
	Count       int     `json:"count"`
	Input       int64   `json:"input"`
	CacheRead   int64   `json:"cacheRead"`
	CacheHitPct float64 `json:"cacheHitPct"`
	WastedUSD   float64 `json:"wastedUsd"`
}

type OrchestratorSummary struct {
	Sessions           int               `json:"sessions"`
	PlannerTurns       int               `json:"plannerTurns"`
	ExecutorTurns      int               `json:"executorTurns"`
	PlannerCostUSD     float64           `json:"plannerCostUsd"`
	ExecutorCostUSD    float64           `json:"executorCostUsd"`
	PlanToExec         TransitionSummary `json:"planToExec"`
	ExecToPlan         TransitionSummary `json:"execToPlan"`
	ExecuteHandoffs    int               `json:"executeHandoffs"`
	SkipReviewHandoffs int               `json:"skipReviewHandoffs"`
	ReviewHandoffs     int               `json:"reviewHandoffs"`
	ReplanHandoffs     int               `json:"replanHandoffs"`
	ReviewRepairs      int               `json:"reviewRepairs"`
	AutoReplans        int               `json:"autoReplans"`
	FallbackReviews    int               `json:"fallbackReviews"`
	ReadOnlyBlocks     int               `json:"readOnlyBlocks"`
	Warnings           []string          `json:"warnings,omitempty"`
}

type Report struct {
	Days               int                 `json:"days"`
	Sessions           int                 `json:"sessions"`
	TotalJSONLBytes    int64               `json:"totalJsonlBytes"`
	Turns              int                 `json:"turns"`
	Compactions        int                 `json:"compactions"`
	TotalCostUSD       float64             `json:"totalCostUsd"`
	Tokens             TokenSummary        `json:"tokens"`
	StopReasons        map[string]int      `json:"stopReasons"`
	AssistantErrors    int                 `json:"assistantErrors"`
	Tools              []ToolStat          `json:"tools"`
	Bash               BashSummary         `json:"bash"`
	Codemode           CodemodeSummary     `json:"codemode"`
	EditDiffsInjected  int                 `json:"editDiffsInjected"`
	EditDiffChars      int64               `json:"editDiffChars"`
	Orchestrator       OrchestratorSummary `json:"orchestrator"`
	LatestSystemPrompt map[string]int      `json:"latestSystemPrompt"`
	LargestOutputs     []LargeOutput       `json:"largestOutputs"`
}

type rawEntry struct {
	Type       string          `json:"type"`
	CustomType string          `json:"customType"`
	Data       json.RawMessage `json:"data"`
	Details    json.RawMessage `json:"details"`
	Message    json.RawMessage `json:"message"`
}

type costData struct {
	Cost         float64 `json:"cost"`
	ReplacedCost float64 `json:"replacedCost"`
}

type rawMessage struct {
	Role         string                     `json:"role"`
	Model        string                     `json:"model"`
	Provider     string                     `json:"provider"`
	StopReason   string                     `json:"stopReason"`
	ErrorMessage string                     `json:"errorMessage"`
	ToolCallID   string                     `json:"toolCallId"`
	ToolName     string                     `json:"toolName"`
	IsError      bool                       `json:"isError"`
	Sections     map[string]json.RawMessage `json:"sections"`
	Usage        *rawUsage                  `json:"usage"`
	Content      json.RawMessage            `json:"content"`
}

type rawUsage struct {
	Input      int64    `json:"input"`
	Output     int64    `json:"output"`
	CacheRead  int64    `json:"cacheRead"`
	CacheWrite int64    `json:"cacheWrite"`
	Cost       *rawCost `json:"cost"`
}

type rawCost struct {
	Total float64 `json:"total"`
}

type contentBlock struct {
	Type      string          `json:"type"`
	Text      string          `json:"text"`
	ID        string          `json:"id"`
	Name      string          `json:"name"`
	Arguments json.RawMessage `json:"arguments"`
}

type callMeta struct {
	Name string
	Args map[string]any
}

type auditOptions struct {
	SessionsDir              string
	Days                     int
	Top                      int
	PiRsBin                  string
	Now                      time.Time
	MinPlanToExecHitPct      float64
	MinPlanToExecTransitions int
}

func probePiRsRewrite(piRsBin, cmd string) bool {
	if piRsBin == "" || strings.TrimSpace(cmd) == "" {
		return false
	}
	c := exec.Command(piRsBin, "rewrite", "--", cmd)
	out, err := c.Output()
	if err != nil {
		return false
	}
	rewritten := strings.TrimSpace(string(out))
	return rewritten != "" && rewritten != strings.TrimSpace(cmd)
}

func summarizeArgs(tool string, args map[string]any) string {
	if args == nil {
		return ""
	}
	var s string
	switch tool {
	case "bash":
		s, _ = args["command"].(string)
	case "read", "edit", "write", "code_summary":
		s, _ = args["path"].(string)
	case "web_fetch":
		s, _ = args["url"].(string)
	case "web_search":
		s, _ = args["query"].(string)
	case "codemode":
		s, _ = args["code"].(string)
	default:
		b, _ := json.Marshal(args)
		s = string(b)
	}
	s = strings.ReplaceAll(s, "\n", " ")
	if len(s) > 100 {
		return s[:100] + "..."
	}
	return s
}

func runAudit(opts auditOptions) (*Report, error) {
	if opts.Now.IsZero() {
		opts.Now = time.Now()
	}
	var cutoff time.Time
	if opts.Days > 0 {
		cutoff = opts.Now.Add(-time.Duration(opts.Days) * 24 * time.Hour)
	}

	var resolvedPiRs string
	if opts.PiRsBin != "" {
		if p, err := exec.LookPath(opts.PiRsBin); err == nil {
			resolvedPiRs = p
		}
	}

	type sessionFile struct {
		path  string
		mtime time.Time
		size  int64
	}
	var files []sessionFile
	err := filepath.WalkDir(opts.SessionsDir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			if os.IsNotExist(err) {
				return nil
			}
			return err
		}
		if d.IsDir() || !strings.HasSuffix(d.Name(), ".jsonl") {
			return nil
		}
		info, err := d.Info()
		if err != nil {
			return nil
		}
		if !cutoff.IsZero() && info.ModTime().Before(cutoff) {
			return nil
		}
		files = append(files, sessionFile{path: path, mtime: info.ModTime(), size: info.Size()})
		return nil
	})
	if err != nil {
		return nil, err
	}
	sort.Slice(files, func(i, j int) bool { return files[i].mtime.Before(files[j].mtime) })

	rep := &Report{
		Days:               opts.Days,
		Sessions:           len(files),
		StopReasons:        make(map[string]int),
		LatestSystemPrompt: make(map[string]int),
	}

	type toolAccum struct {
		calls  int
		errors int
		sizes  []int64
		total  int64
	}
	toolsMap := make(map[string]*toolAccum)
	getTool := func(name string) *toolAccum {
		if name == "" {
			name = "unknown"
		}
		a, ok := toolsMap[name]
		if !ok {
			a = &toolAccum{}
			toolsMap[name] = a
		}
		return a
	}

	var allOutputs []LargeOutput
	var totalToolChars int64

	for _, sf := range files {
		rep.TotalJSONLBytes += sf.size
		sessName := filepath.Base(sf.path)
		if len(sessName) > 19 {
			sessName = sessName[:19]
		}
		f, err := os.Open(sf.path)
		if err != nil {
			return nil, err
		}
		callMap := make(map[string]callMeta)
		var prevOrchRole string
		var isOrchSession bool
		var inReview bool
		var planToExecSeen int
		var sessPlannerTurns, sessExecutorTurns int
		var sessPlannerCost, sessExecutorCost float64
		scanner := bufio.NewScanner(f)
		scanner.Buffer(make([]byte, 64*1024), 16*1024*1024)
		for scanner.Scan() {
			line := bytes.TrimSpace(scanner.Bytes())
			if len(line) == 0 {
				continue
			}
			var entry rawEntry
			if err := json.Unmarshal(line, &entry); err != nil {
				continue
			}
			switch entry.Type {
			case "compaction":
				rep.Compactions++
			case "custom_message":
				if entry.CustomType == "orchestrator.receipt.v1" {
					isOrchSession = true
					var det struct {
						Kind string `json:"kind"`
					}
					if json.Unmarshal(entry.Details, &det) == nil {
						switch det.Kind {
						case "auto-replan":
							rep.Orchestrator.AutoReplans++
							inReview = false
						case "fallback-review":
							rep.Orchestrator.FallbackReviews++
							inReview = true
						}
					}
				}
			case "custom":
				if entry.CustomType == "usage-footer:cost:v1" {
					var cd costData
					if json.Unmarshal(entry.Data, &cd) == nil && cd.Cost > 0 {
						delta := cd.Cost
						if cd.ReplacedCost > 0 {
							delta -= cd.ReplacedCost
						}
						rep.TotalCostUSD += delta
					}
				}
			case "message":
				var msg rawMessage
				if json.Unmarshal(entry.Message, &msg) != nil {
					continue
				}
				switch msg.Role {
				case "user":
					inReview = false
				case "system":
					if len(msg.Sections) > 1 {
						secs := make(map[string]int, len(msg.Sections))
						for k, raw := range msg.Sections {
							var str string
							if json.Unmarshal(raw, &str) == nil {
								secs[k] = len(str)
							} else {
								secs[k] = len(raw)
							}
						}
						rep.LatestSystemPrompt = secs
					}
				case "assistant":
					rep.Turns++
					if msg.StopReason != "" {
						rep.StopReasons[msg.StopReason]++
					}
					if msg.ErrorMessage != "" {
						rep.AssistantErrors++
					}
					if msg.Usage != nil {
						rep.Tokens.Input += msg.Usage.Input
						rep.Tokens.Output += msg.Usage.Output
						rep.Tokens.CacheRead += msg.Usage.CacheRead
						rep.Tokens.CacheWrite += msg.Usage.CacheWrite
						if msg.Usage.Cost != nil && msg.Usage.Cost.Total > 0 {
							rep.TotalCostUSD += msg.Usage.Cost.Total
						}
						var role string
						switch {
						case strings.Contains(msg.Model, "neon"):
							role = "planner"
						case strings.Contains(msg.Model, "helium") || strings.Contains(msg.Model, "hydrogen"):
							role = "executor"
						}
						if role != "" {
							if prevOrchRole != "" && prevOrchRole != role {
								isOrchSession = true
								if prevOrchRole == "planner" && role == "executor" {
									rep.Orchestrator.PlanToExec.Count++
									rep.Orchestrator.PlanToExec.Input += msg.Usage.Input
									rep.Orchestrator.PlanToExec.CacheRead += msg.Usage.CacheRead
									if planToExecSeen > 0 {
										tot := msg.Usage.Input + msg.Usage.CacheRead
										expectedIn := int64(0.05 * float64(tot))
										if msg.Usage.Input > expectedIn {
											rep.Orchestrator.PlanToExec.WastedUSD += float64(msg.Usage.Input-expectedIn) * (1.50 - 0.075) / 1e6
										}
									}
									planToExecSeen++
								} else if prevOrchRole == "executor" && role == "planner" {
									rep.Orchestrator.ExecToPlan.Count++
									rep.Orchestrator.ExecToPlan.Input += msg.Usage.Input
									rep.Orchestrator.ExecToPlan.CacheRead += msg.Usage.CacheRead
									tot := msg.Usage.Input + msg.Usage.CacheRead
									expectedIn := int64(0.05 * float64(tot))
									if msg.Usage.Input > expectedIn {
										rep.Orchestrator.ExecToPlan.WastedUSD += float64(msg.Usage.Input-expectedIn) * (3.00 - 0.15) / 1e6
									}
								}
							}
							if role == "planner" {
								sessPlannerTurns++
								if msg.Usage.Cost != nil {
									sessPlannerCost += msg.Usage.Cost.Total
								}
							} else {
								sessExecutorTurns++
								if msg.Usage.Cost != nil {
									sessExecutorCost += msg.Usage.Cost.Total
								}
							}
							prevOrchRole = role
						}
					}
					var blocks []contentBlock
					if json.Unmarshal(msg.Content, &blocks) == nil {
						for _, blk := range blocks {
							if blk.Type != "toolCall" {
								continue
							}
							var args map[string]any
							_ = json.Unmarshal(blk.Arguments, &args)
							callMap[blk.ID] = callMeta{Name: blk.Name, Args: args}
							getTool(blk.Name).calls++
							if blk.Name == "orchestrator_handoff" && args != nil {
								isOrchSession = true
								act, _ := args["action"].(string)
								switch act {
								case "execute":
									rep.Orchestrator.ExecuteHandoffs++
									if skip, _ := args["skipReview"].(bool); skip {
										rep.Orchestrator.SkipReviewHandoffs++
									}
									if inReview {
										rep.Orchestrator.ReviewRepairs++
										inReview = false
									}
								case "review":
									rep.Orchestrator.ReviewHandoffs++
									inReview = true
								case "replan":
									rep.Orchestrator.ReplanHandoffs++
									inReview = false
								}
							}
							if blk.Name == "read" && args != nil {
								if p, ok := args["path"].(string); ok && strings.Contains(p, "/pi-rs/tee/") {
									rep.Bash.RecoveryRecalled++
								}
							}
						}
					}
				case "toolResult":
					cm := callMap[msg.ToolCallID]
					tname := msg.ToolName
					if tname == "" {
						tname = cm.Name
					}
					ta := getTool(tname)
					if msg.IsError {
						ta.errors++
					}
					var blocks []contentBlock
					var textBuf strings.Builder
					if json.Unmarshal(msg.Content, &blocks) == nil {
						for i, blk := range blocks {
							if blk.Type == "text" {
								if i > 0 && textBuf.Len() > 0 {
									textBuf.WriteByte('\n')
								}
								textBuf.WriteString(blk.Text)
							}
						}
					}
					text := textBuf.String()
					if msg.IsError && strings.Contains(text, "Planner phase is read-only") {
						isOrchSession = true
						rep.Orchestrator.ReadOnlyBlocks++
					}
					n := int64(len(text))
					ta.total += n
					ta.sizes = append(ta.sizes, n)
					totalToolChars += n
					if n > 0 {
						allOutputs = append(allOutputs, LargeOutput{
							Chars:   n,
							Tool:    tname,
							Session: sessName,
							Summary: summarizeArgs(tname, cm.Args),
						})
					}

					switch tname {
					case "bash":
						rep.Bash.Calls++
						cmd, _ := cm.Args["command"].(string)
						if probePiRsRewrite(resolvedPiRs, cmd) {
							rep.Bash.RewritableByPiRs++
						}
						if strings.Contains(text, "chars omitted (lines ") || strings.Contains(text, "middle omitted from large output") {
							rep.Bash.ErgoTruncations++
						}
						if strings.Contains(text, "full output:") && strings.Contains(text, "/pi-rs/tee/") {
							rep.Bash.PiRsRecoveryEmitted++
						}
						if strings.Contains(cmd, "/pi-rs/tee/") || strings.Contains(cmd, "pi-rs recall") {
							rep.Bash.RecoveryRecalled++
						}
						if strings.Contains(text, "/tmp/pi-bash-") {
							rep.Bash.TempBashLogs++
						}
						if strings.Contains(text, "timed out after") {
							rep.Bash.Timeouts++
						}
					case "codemode":
						rep.Codemode.Calls++
						rep.Codemode.TotalChars += n
						if strings.Contains(text, "truncated output") || strings.Contains(text, "/tmp/pi-codemode-") {
							rep.Codemode.Truncations++
						}
					case "edit":
						if idx := strings.Index(text, "Changed lines (- old, + new):"); idx >= 0 {
							rep.EditDiffsInjected++
							rep.EditDiffChars += int64(len(text) - idx)
						}
					}
				}
			}
		}
		_ = f.Close()
		if isOrchSession {
			rep.Orchestrator.Sessions++
			rep.Orchestrator.PlannerTurns += sessPlannerTurns
			rep.Orchestrator.ExecutorTurns += sessExecutorTurns
			rep.Orchestrator.PlannerCostUSD += sessPlannerCost
			rep.Orchestrator.ExecutorCostUSD += sessExecutorCost
		}
	}

	if tot := rep.Orchestrator.PlanToExec.Input + rep.Orchestrator.PlanToExec.CacheRead; tot > 0 {
		rep.Orchestrator.PlanToExec.CacheHitPct = float64(rep.Orchestrator.PlanToExec.CacheRead) * 100 / float64(tot)
	}
	if tot := rep.Orchestrator.ExecToPlan.Input + rep.Orchestrator.ExecToPlan.CacheRead; tot > 0 {
		rep.Orchestrator.ExecToPlan.CacheHitPct = float64(rep.Orchestrator.ExecToPlan.CacheRead) * 100 / float64(tot)
	}

	minHit := opts.MinPlanToExecHitPct
	if minHit == 0 {
		minHit = 50.0
	}
	minTrans := opts.MinPlanToExecTransitions
	if minTrans == 0 {
		minTrans = 5
	}
	if minHit > 0 && minTrans > 0 && rep.Orchestrator.PlanToExec.Count >= minTrans && rep.Orchestrator.PlanToExec.CacheHitPct < minHit {
		rep.Orchestrator.Warnings = append(rep.Orchestrator.Warnings,
			fmt.Sprintf("plan->exec cacheHit %.1f%% < %.1f%% across %d transitions (est. wasted $%.2f)",
				rep.Orchestrator.PlanToExec.CacheHitPct, minHit, rep.Orchestrator.PlanToExec.Count, rep.Orchestrator.PlanToExec.WastedUSD))
	}

	promptTotal := rep.Tokens.Input + rep.Tokens.CacheRead + rep.Tokens.CacheWrite
	if promptTotal > 0 {
		rep.Tokens.CacheHitPct = float64(rep.Tokens.CacheRead) * 100 / float64(promptTotal)
	}
	if totalToolChars > 0 {
		rep.Codemode.SharePct = float64(rep.Codemode.TotalChars) * 100 / float64(totalToolChars)
	}

	for name, a := range toolsMap {
		sort.Slice(a.sizes, func(i, j int) bool { return a.sizes[i] < a.sizes[j] })
		var avg, p90, mx int64
		if len(a.sizes) > 0 {
			avg = a.total / int64(len(a.sizes))
			p90 = a.sizes[int(float64(len(a.sizes))*0.9)%len(a.sizes)]
			if idx := int(float64(len(a.sizes)-1) * 0.9); idx >= 0 && idx < len(a.sizes) {
				p90 = a.sizes[idx]
			}
			mx = a.sizes[len(a.sizes)-1]
		}
		var errPct float64
		if a.calls > 0 {
			errPct = float64(a.errors) * 100 / float64(a.calls)
		}
		rep.Tools = append(rep.Tools, ToolStat{
			Name:       name,
			Calls:      a.calls,
			Errors:     a.errors,
			ErrorPct:   errPct,
			TotalChars: a.total,
			AvgChars:   avg,
			P90Chars:   p90,
			MaxChars:   mx,
		})
	}
	sort.Slice(rep.Tools, func(i, j int) bool {
		if rep.Tools[i].Calls != rep.Tools[j].Calls {
			return rep.Tools[i].Calls > rep.Tools[j].Calls
		}
		return rep.Tools[i].Name < rep.Tools[j].Name
	})

	sort.Slice(allOutputs, func(i, j int) bool { return allOutputs[i].Chars > allOutputs[j].Chars })
	if opts.Top > 0 && len(allOutputs) > opts.Top {
		allOutputs = allOutputs[:opts.Top]
	}
	rep.LargestOutputs = allOutputs
	return rep, nil
}

func renderText(w io.Writer, r *Report) {
	window := "all-time"
	if r.Days > 0 {
		window = fmt.Sprintf("last %d days", r.Days)
	}
	fmt.Fprintf(w, "Pi usage audit (%s): %d sessions (%.2f MB), %d turns, %d compactions, $%.2f\n",
		window, r.Sessions, float64(r.TotalJSONLBytes)/1e6, r.Turns, r.Compactions, r.TotalCostUSD)
	fmt.Fprintf(w, "Tokens: in=%.2fM out=%.2fM cacheRead=%.2fM cacheWrite=%.2fM (cacheHit=%.1f%%)\n",
		float64(r.Tokens.Input)/1e6, float64(r.Tokens.Output)/1e6,
		float64(r.Tokens.CacheRead)/1e6, float64(r.Tokens.CacheWrite)/1e6, r.Tokens.CacheHitPct)

	if len(r.Tools) > 0 {
		fmt.Fprintln(w, "\nTools:")
		fmt.Fprintf(w, "  %-24s %6s %5s %6s %9s %7s %7s %7s\n",
			"Name", "Calls", "Errs", "Err%", "TotalKB", "AvgCh", "P90Ch", "MaxCh")
		for _, t := range r.Tools {
			fmt.Fprintf(w, "  %-24s %6d %5d %5.1f%% %8.1fK %7d %7d %7d\n",
				t.Name, t.Calls, t.Errors, t.ErrorPct, float64(t.TotalChars)/1024, t.AvgChars, t.P90Chars, t.MaxChars)
		}
	}

	var rewritePct float64
	if r.Bash.Calls > 0 {
		rewritePct = float64(r.Bash.RewritableByPiRs) * 100 / float64(r.Bash.Calls)
	}
	fmt.Fprintf(w, "\nBash & pi-rs: calls=%d rewritable=%d (%.1f%%) ergoTrunc=%d piRsTee=%d recalled=%d tmpLogs=%d timeouts=%d\n",
		r.Bash.Calls, r.Bash.RewritableByPiRs, rewritePct,
		r.Bash.ErgoTruncations, r.Bash.PiRsRecoveryEmitted, r.Bash.RecoveryRecalled,
		r.Bash.TempBashLogs, r.Bash.Timeouts)
	fmt.Fprintf(w, "Codemode: calls=%d truncated=%d output=%.1f KB (%.1f%% of all tool output)\n",
		r.Codemode.Calls, r.Codemode.Truncations, float64(r.Codemode.TotalChars)/1024, r.Codemode.SharePct)
	fmt.Fprintf(w, "Edit diffs injected: %d (%.1f KB)\n", r.EditDiffsInjected, float64(r.EditDiffChars)/1024)

	if r.Orchestrator.Sessions > 0 {
		o := r.Orchestrator
		fmt.Fprintf(w, "\nOrchestrator (%d sessions): planner=%d turns ($%.2f) executor=%d turns ($%.2f)\n",
			o.Sessions, o.PlannerTurns, o.PlannerCostUSD, o.ExecutorTurns, o.ExecutorCostUSD)
		fmt.Fprintf(w, "  Transitions: plan->exec=%d (cacheHit=%.1f%% wasted=$%.2f) exec->plan=%d (cacheHit=%.1f%% wasted=$%.2f)\n",
			o.PlanToExec.Count, o.PlanToExec.CacheHitPct, o.PlanToExec.WastedUSD,
			o.ExecToPlan.Count, o.ExecToPlan.CacheHitPct, o.ExecToPlan.WastedUSD)
		fmt.Fprintf(w, "  Handoffs: execute=%d (skipReview=%d) review=%d (repairs=%d) replan=%d | autoReplan=%d fallbackReview=%d readOnlyBlocks=%d\n",
			o.ExecuteHandoffs, o.SkipReviewHandoffs, o.ReviewHandoffs, o.ReviewRepairs, o.ReplanHandoffs,
			o.AutoReplans, o.FallbackReviews, o.ReadOnlyBlocks)
		for _, warn := range o.Warnings {
			fmt.Fprintf(w, "  WARNING: %s\n", warn)
		}
	}

	if len(r.LatestSystemPrompt) > 0 {
		type kv struct {
			k string
			v int
		}
		var secs []kv
		total := 0
		for k, v := range r.LatestSystemPrompt {
			secs = append(secs, kv{k, v})
			total += v
		}
		sort.Slice(secs, func(i, j int) bool { return secs[i].v > secs[j].v })
		fmt.Fprintf(w, "\nLatest system prompt: %d chars (~%d tok)\n", total, total/4)
		for _, s := range secs {
			fmt.Fprintf(w, "  %-20s %6d chars (~%d tok)\n", s.k, s.v, s.v/4)
		}
	}

	if len(r.LargestOutputs) > 0 {
		fmt.Fprintln(w, "\nLargest tool outputs:")
		for _, o := range r.LargestOutputs {
			fmt.Fprintf(w, "  %7d ch | %-12s | %s | %s\n", o.Chars, o.Tool, o.Session, o.Summary)
		}
	}
}

func main() {
	home, _ := os.UserHomeDir()
	defaultDir := filepath.Join(home, ".pi", "agent", "sessions")

	sessionsDir := flag.String("sessions-dir", defaultDir, "Directory containing Pi session JSONL logs")
	days := flag.Int("days", 30, "Lookback window in days (<=0 for all sessions)")
	top := flag.Int("top", 10, "Number of largest tool outputs to list")
	piRsBin := flag.String("pi-rs-bin", "pi-rs", "pi-rs binary for rewrite-coverage probing (empty to disable)")
	sessionSub := flag.String("session", "", "Filter session JSONL filename by substring")
	toolErrors := flag.Bool("tool-errors", false, "Report per-tool error counts and snippets for matching sessions")
	minPlanToExecHit := flag.Float64("min-plan-to-exec-hit", 50.0, "Warn when plan->exec cache hit % is below this threshold (<=0 to disable)")
	minPlanToExecTransitions := flag.Int("min-plan-to-exec-transitions", 5, "Minimum plan->exec transitions required before warning (<=0 to disable)")
	failOnWarn := flag.Bool("fail-on-warn", false, "Exit with code 2 when audit warnings are emitted")
	asJSON := flag.Bool("json", false, "Emit JSON report")
	flag.Parse()

	if *toolErrors {
		type toolErrEntry struct {
			Tool    string `json:"tool"`
			Snippet string `json:"snippet"`
		}
		var matches []toolErrEntry
		counts := map[string]int{}
		_ = filepath.WalkDir(*sessionsDir, func(p string, d os.DirEntry, walkErr error) error {
			if walkErr != nil || d.IsDir() || !strings.HasSuffix(d.Name(), ".jsonl") {
				return nil
			}
			if *sessionSub != "" && !strings.Contains(d.Name(), *sessionSub) {
				return nil
			}
			raw, rErr := os.ReadFile(p)
			if rErr != nil {
				return nil
			}
			for _, line := range strings.Split(string(raw), "\n") {
				if !strings.Contains(line, `"isError":true`) {
					continue
				}
				var rec struct {
					Message struct {
						ToolName string `json:"toolName"`
						IsError  bool   `json:"isError"`
						Content  []struct {
							Type string `json:"type"`
							Text string `json:"text"`
						} `json:"content"`
					} `json:"message"`
				}
				if json.Unmarshal([]byte(line), &rec) != nil || !rec.Message.IsError {
					continue
				}
				tool := rec.Message.ToolName
				if tool == "" {
					tool = "unknown"
				}
				counts[tool]++
				snip := ""
				for _, c := range rec.Message.Content {
					if c.Type == "text" && c.Text != "" {
						snip = strings.Join(strings.Fields(c.Text), " ")
						if len(snip) > 180 {
							snip = snip[:180]
						}
						break
					}
				}
				matches = append(matches, toolErrEntry{Tool: tool, Snippet: snip})
			}
			return nil
		})
		if *asJSON {
			_ = json.NewEncoder(os.Stdout).Encode(map[string]any{"counts": counts, "errors": matches})
			return
		}
		for k, v := range counts {
			fmt.Printf("%s: %d\n", k, v)
		}
		for i, e := range matches {
			fmt.Printf("%d. [%s] %s\n", i+1, e.Tool, e.Snippet)
		}
		return
	}

	rep, err := runAudit(auditOptions{
		SessionsDir:              *sessionsDir,
		Days:                     *days,
		Top:                      *top,
		PiRsBin:                  *piRsBin,
		MinPlanToExecHitPct:      *minPlanToExecHit,
		MinPlanToExecTransitions: *minPlanToExecTransitions,
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "pi-usage-audit: %v\n", err)
		os.Exit(1)
	}
	if *asJSON {
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		if err := enc.Encode(rep); err != nil {
			fmt.Fprintf(os.Stderr, "pi-usage-audit: %v\n", err)
			os.Exit(1)
		}
		if *failOnWarn && len(rep.Orchestrator.Warnings) > 0 {
			os.Exit(2)
		}
		return
	}
	renderText(os.Stdout, rep)
	if *failOnWarn && len(rep.Orchestrator.Warnings) > 0 {
		os.Exit(2)
	}
}

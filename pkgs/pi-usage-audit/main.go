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
	Name        string  `json:"name"`
	Calls       int     `json:"calls"`
	Results     int     `json:"results"`
	Errors      int     `json:"errors"`
	ErrorPct    float64 `json:"errorPct"`
	NonzeroExit int     `json:"nonzeroExit"`
	Flagged     int     `json:"flagged"`
	TotalChars  int64   `json:"totalChars"`
	AvgChars    int64   `json:"avgChars"`
	P90Chars    int64   `json:"p90Chars"`
	MaxChars    int64   `json:"maxChars"`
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
	Calls       int            `json:"calls"`
	Truncations int            `json:"truncations"`
	TotalChars  int64          `json:"totalChars"`
	SharePct    float64        `json:"sharePct"`
	Nested      *NestedSummary `json:"nested,omitempty"`
}

type EditModelStat struct {
	Results    int            `json:"results"`
	Errors     int            `json:"errors"`
	ErrorPct   float64        `json:"errorPct"`
	MatchTiers map[string]int `json:"matchTiers,omitempty"`
}

type EditSummary struct {
	Results       int                       `json:"results"`
	Errors        int                       `json:"errors"`
	ErrorPct      float64                   `json:"errorPct"`
	ReplacedCount int                       `json:"replacedCount"`
	MatchTiers    map[string]int            `json:"matchTiers,omitempty"`
	ByModel       map[string]*EditModelStat `json:"byModel,omitempty"`
}

type LargeOutput struct {
	Chars   int64  `json:"chars"`
	Tool    string `json:"tool"`
	Session string `json:"session"`
	Summary string `json:"summary"`
}

type toolError struct {
	Session string `json:"session"`
	Line    int    `json:"line"`
	Tool    string `json:"tool"`
	Snippet string `json:"snippet"`
}

type errorReport struct {
	Counts map[string]int `json:"counts"`
	Errors []toolError    `json:"errors"`
}

type Report struct {
	Date                string      `json:"date,omitempty"`
	MainCostUSD         float64     `json:"mainCostUsd"`
	FooterAdjustmentUSD float64     `json:"footerAdjustmentUsd"`
	Corrections         Corrections `json:"corrections"`
	SideSpend
	ToolErrors         errorReport         `json:"-"`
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
	Edit               EditSummary         `json:"edit"`
	Orchestrator       OrchestratorSummary `json:"orchestrator"`
	LatestSystemPrompt map[string]int      `json:"latestSystemPrompt"`
	LargestOutputs     []LargeOutput       `json:"largestOutputs"`
}

type rawEntry struct {
	ID         string          `json:"id"`
	Timestamp  time.Time       `json:"timestamp"`
	Provider   string          `json:"provider"`
	ModelID    string          `json:"modelId"`
	Model      string          `json:"model"`
	Kind       string          `json:"kind"`
	Usage      *rawUsage       `json:"usage"`
	Type       string          `json:"type"`
	CustomType string          `json:"customType"`
	Data       json.RawMessage `json:"data"`
	Details    json.RawMessage `json:"details"`
	Message    json.RawMessage `json:"message"`
}

type costData struct {
	Provider     string          `json:"provider"`
	Model        string          `json:"model"`
	Subagent     string          `json:"subagent"`
	SubagentID   json.RawMessage `json:"subagentId"`
	Cost         float64         `json:"cost"`
	ReplacedCost float64         `json:"replacedCost"`
}

type rawMessage struct {
	Timestamp         int64                      `json:"timestamp"`
	Details           json.RawMessage            `json:"details"`
	Role              string                     `json:"role"`
	Model             string                     `json:"model"`
	Provider          string                     `json:"provider"`
	StopReason        string                     `json:"stopReason"`
	ErrorMessage      string                     `json:"errorMessage"`
	ToolCallID        string                     `json:"toolCallId"`
	ToolName          string                     `json:"toolName"`
	IsError           bool                       `json:"isError"`
	StructuredContent json.RawMessage            `json:"structuredContent"`
	Sections          map[string]json.RawMessage `json:"sections"`
	Usage             *rawUsage                  `json:"usage"`
	Content           json.RawMessage            `json:"content"`
}

type rawUsage struct {
	Input      int64    `json:"input"`
	Output     int64    `json:"output"`
	CacheRead  int64    `json:"cacheRead"`
	CacheWrite int64    `json:"cacheWrite"`
	Cost       *rawCost `json:"cost"`
}

type rawCost struct {
	Input float64 `json:"input"`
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
	Source     *event
	Name       string
	Args       map[string]any
	key        [32]byte
	diagnostic bool
}

type auditOptions struct {
	Scorecard                bool
	history                  *scoreHistory
	notify                   bool
	Session                  string
	Date                     string
	ToolErrors               bool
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
	var cutoff, start, end time.Time
	if opts.Date != "" {
		var err error
		start, err = time.ParseInLocation(time.DateOnly, opts.Date, opts.Now.Location())
		if err != nil {
			return nil, fmt.Errorf("invalid --date %q (expected YYYY-MM-DD): %w", opts.Date, err)
		}
		end = start.AddDate(0, 0, 1)
		if opts.history != nil {
			start = start.AddDate(0, 0, 1-len(opts.history))
		}
		opts.Days = 0
	} else if opts.Days > 0 {
		cutoff = opts.Now.Add(-time.Duration(opts.Days) * 24 * time.Hour)
	}

	var resolvedPiRs string
	if !opts.ToolErrors && opts.PiRsBin != "" {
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
		if d.IsDir() || !strings.HasSuffix(d.Name(), ".jsonl") || !strings.Contains(d.Name(), opts.Session) {
			return nil
		}
		info, err := d.Info()
		if err != nil {
			if opts.Scorecard && !os.IsNotExist(err) {
				return err
			}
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
		Date:               opts.Date,
		ToolErrors:         errorReport{Counts: make(map[string]int), Errors: []toolError{}},
		StopReasons:        make(map[string]int),
		LatestSystemPrompt: make(map[string]int),
	}

	type toolAccum struct {
		calls                    int
		errors, nonzero, flagged int
		sizes                    []int64
		total                    int64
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
		sessName := strings.TrimSuffix(filepath.Base(sf.path), ".jsonl")
		matched := start.IsZero()
		if matched {
			rep.TotalJSONLBytes += sf.size
		}
		f, err := os.Open(sf.path)
		if err != nil {
			return nil, err
		}
		callMap := make(map[string]callMeta)
		seenAttempts := make(attemptsSeen)
		var openTask string
		var events []*event
		seenChildren := make(map[string]bool)
		lineNo := 0
		scanner := bufio.NewScanner(f)
		scanner.Buffer(make([]byte, 64*1024), 16*1024*1024)
		for scanner.Scan() {
			lineNo++
			line := bytes.TrimSpace(scanner.Bytes())
			if len(line) == 0 {
				continue
			}
			var entry rawEntry
			if err := json.Unmarshal(line, &entry); err != nil {
				continue
			}
			var msg rawMessage
			if entry.Type == "message" {
				if json.Unmarshal(entry.Message, &msg) != nil {
					continue
				}
				if entry.Timestamp.IsZero() && msg.Timestamp > 0 {
					entry.Timestamp = time.UnixMilli(msg.Timestamp)
				}
			}
			// Later responses and accepted handoffs can confirm an in-window
			// user or brief. Keep attribution context, never later usage.
			after := !end.IsZero() && !entry.Timestamp.Before(end)
			if after && (!matched || entry.Type != "message" && entry.Type != "model_change" && entry.CustomType != "orchestrator.pair.v1" && entry.CustomType != "usage-footer:cost:v1" && entry.CustomType != "orchestrator.acceptance.v1") {
				continue
			}
			count := !after && (start.IsZero() || !entry.Timestamp.Before(start))
			if count && !start.IsZero() {
				matched = true
				rep.TotalJSONLBytes += int64(len(scanner.Bytes())) + 1
			}
			e := &event{line: lineNo, at: entry.Timestamp, count: count, after: after}
			switch entry.Type {
			case "session":
				if entry.ID != "" {
					sessName = entry.ID
				}
			case "model_change":
				e.kind, e.name = entry.Type, modelName(entry.Provider, entry.ModelID)
			case "compaction", "usage", "branch_summary":
				if !count && (entry.Type != "usage" || entry.Kind != "next-step") {
					continue
				}
				if entry.Type == "compaction" {
					rep.Compactions++
				}
				if entry.Usage == nil {
					continue
				}
				e.kind, e.name = "background", entry.Kind
				if e.name == "" {
					e.name = entry.Type
				}
				e.setUsage(entry.Usage)
				if entry.Model == "" {
					entry.Model = entry.ModelID
				}
				e.model = safeModel(entry.Provider, entry.Model)
				if count {
					rep.SideSpend.add(e)
				}
			case "custom_message":
				if entry.CustomType == "orchestrator.receipt.v1" {
					var det struct {
						Kind string `json:"kind"`
					}
					if json.Unmarshal(entry.Details, &det) == nil {
						e.kind, e.name = "receipt", det.Kind
					}
				}
			case "custom":
				switch entry.CustomType {
				case "orchestrator.pair.v1":
					if json.Unmarshal(entry.Data, &e.pair) == nil && e.pair != nil {
						e.kind = "pair"
					}
				case "orchestrator.audit.v1":
					if json.Unmarshal(entry.Data, &e.audit) == nil && e.audit != nil {
						if seenAttempts.duplicate(e.audit) {
							continue
						}
						if e.audit.Kind == "task" {
							if e.audit.Status == "started" {
								openTask = e.audit.TaskID
							} else if e.audit.TaskID == openTask {
								openTask = ""
							}
						}
						e.kind = "audit"
					}
				case "orchestrator.acceptance.v1":
					if json.Unmarshal(entry.Data, &e.audit) == nil && e.audit != nil {
						e.kind = "grade"
					}
				case "next-step.audit.v1":
					if json.Unmarshal(entry.Data, &e.prediction) == nil && e.prediction != nil {
						e.kind = "prediction"
					}
				case "usage-footer:cost:v1":
					var cd costData
					if json.Unmarshal(entry.Data, &cd) != nil || cd.Cost <= 0 {
						continue
					}
					childID := string(cd.SubagentID)
					if childID == "null" {
						childID = ""
					}
					if cd.Subagent != "" || childID != "" {
						if childID != "" && seenChildren[childID] {
							continue
						}
						seenChildren[childID] = true
						if !count {
							continue
						}
						e.kind, e.name, e.cost = "subagent", cd.Subagent, cd.Cost
						rep.SideSpend.add(e)
					} else if cd.ReplacedCost >= 0 {
						e.kind, e.correction = "correction", &cd
					}
				}
			case "message":
				switch msg.Role {
				case "user":
					e.kind = "user"
				case "system":
					if !count {
						continue
					}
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
					e.kind, e.name, e.started = "assistant", modelName(msg.Provider, msg.Model), msg.Timestamp
					e.reason, e.failed = msg.StopReason, msg.ErrorMessage != "" || msg.StopReason == "error"
					e.setUsage(msg.Usage)
					if count {
						rep.Turns++
						if e.reason != "" {
							rep.StopReasons[e.reason]++
						}
						if e.failed {
							rep.AssistantErrors++
						}
						rep.Tokens.Input += e.usage.Input
						rep.Tokens.Output += e.usage.Output
						rep.Tokens.CacheRead += e.usage.CacheRead
						rep.Tokens.CacheWrite += e.usage.CacheWrite
						rep.MainCostUSD += e.cost
					}
					var blocks []contentBlock
					if json.Unmarshal(msg.Content, &blocks) == nil {
						for _, blk := range blocks {
							if blk.Type != "toolCall" {
								continue
							}
							var args map[string]any
							_ = json.Unmarshal(blk.Arguments, &args)
							cm := callMeta{Name: blk.Name, Args: args, Source: e}
							if blk.Name != "orchestrator_handoff" {
								cm.identify()
								if opts.Scorecard {
									cm.Args = nil
								}
							}
							callMap[blk.ID] = cm
							if !count || opts.Scorecard {
								continue
							}
							getTool(blk.Name).calls++
							if blk.Name == "read" && args != nil {
								if p, ok := args["path"].(string); ok && strings.Contains(p, "/pi-rs/tee/") {
									rep.Bash.RecoveryRecalled++
								}
							}
						}
					}
				case "toolResult":
					cm := callMap[msg.ToolCallID]
					delete(callMap, msg.ToolCallID)
					tname := msg.ToolName
					if tname == "" {
						tname = cm.Name
					}
					if tname == "" {
						tname = "unknown"
					}
					e.kind, e.source, e.failed, e.toolCallID = "tool", cm.Source, msg.IsError, msg.ToolCallID
					if tname == "orchestrator_handoff" {
						e.handoff(msg, cm)
					}
					// Pre-window tool results still belong to an open task that may
					// settle today. They must not inflate today's ordinary totals.
					if !count && (openTask == "" || after) {
						if e.kind == "accepted" {
							events = append(events, e)
						}
						continue
					}
					var text string
					if !opts.Scorecard || msg.IsError || tname == "bash" || tname == "shell" {
						text = resultText("", msg.Content)
					}
					if e.kind == "tool" {
						e.ordinary(tname, msg, cm, text)
					}
					// Private reports never summarize arguments, save bodies or probe rewrites.
					if opts.Scorecard || !count {
						break
					}
					ta := getTool(tname)
					if msg.IsError {
						ta.errors++
					}
					if e.tool.nonzero {
						ta.nonzero++
					}
					if e.failed {
						ta.flagged++
					}
					if opts.ToolErrors && e.failed {
						snippet := []rune(strings.Join(strings.Fields(text), " "))
						rep.ToolErrors.Counts[tname]++
						rep.ToolErrors.Errors = append(rep.ToolErrors.Errors, toolError{sessName, lineNo, tname, string(snippet[:min(180, len(snippet))])})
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
						if ns := e.tool.nested; ns != nil {
							rep.Codemode.addNested(ns)
						}
					case "edit":
						rep.Edit.Results++
						if msg.IsError {
							rep.Edit.Errors++
						}
						model := "unknown"
						if cm.Source != nil && cm.Source.name != "" {
							model = cm.Source.name
						}
						if rep.Edit.ByModel == nil {
							rep.Edit.ByModel = make(map[string]*EditModelStat)
						}
						ms, ok := rep.Edit.ByModel[model]
						if !ok {
							ms = &EditModelStat{}
							rep.Edit.ByModel[model] = ms
						}
						ms.Results++
						if msg.IsError {
							ms.Errors++
						} else if len(msg.Details) > 0 {
							var ed struct {
								MatchTiers    []string `json:"matchTiers"`
								ReplacedCount int      `json:"replacedCount"`
							}
							if json.Unmarshal(msg.Details, &ed) == nil {
								rep.Edit.ReplacedCount += ed.ReplacedCount
								for _, tier := range ed.MatchTiers {
									if tier == "" {
										continue
									}
									if rep.Edit.MatchTiers == nil {
										rep.Edit.MatchTiers = make(map[string]int)
									}
									rep.Edit.MatchTiers[tier]++
									if ms.MatchTiers == nil {
										ms.MatchTiers = make(map[string]int)
									}
									ms.MatchTiers[tier]++
								}
							}
						}
						if idx := strings.Index(text, "Changed lines (- old, + new):"); idx >= 0 {
							rep.EditDiffsInjected++
							rep.EditDiffChars += int64(len(text) - idx)
						}
					}
				}
			}
			if e.kind != "" {
				events = append(events, e)
			}
		}
		_ = f.Close()
		if err := scanner.Err(); err != nil {
			return nil, fmt.Errorf("%s: %w", sf.path, err)
		}
		if matched {
			rep.Sessions++
			applyCorrections(events, rep)
			if opts.history != nil {
				opts.history.addSession(sessName, events)
			} else {
				rep.Orchestrator.session(sessName, events)
			}
		}
	}
	if opts.history != nil {
		for i := range opts.history {
			opts.history[i].Orchestrator.totals()
		}
		rep = &opts.history[0].Report
	}
	rep.TotalCostUSD = rep.MainCostUSD + rep.FooterAdjustmentUSD + rep.BackgroundCostUSD + rep.SubagentCostUSD
	rep.Orchestrator.totals()
	rep.Orchestrator.Tasks.compareRoutes()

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
			fmt.Sprintf("plan->exec cacheHit %.1f%% < %.1f%% across %d transitions (modeled repeat-entry premium vs 95%% warm: $%.2f)",
				rep.Orchestrator.PlanToExec.CacheHitPct, minHit, rep.Orchestrator.PlanToExec.Count, rep.Orchestrator.PlanToExec.WastedUSD))
	}

	promptTotal := rep.Tokens.Input + rep.Tokens.CacheRead + rep.Tokens.CacheWrite
	if promptTotal > 0 {
		rep.Tokens.CacheHitPct = float64(rep.Tokens.CacheRead) * 100 / float64(promptTotal)
	}
	if totalToolChars > 0 {
		rep.Codemode.SharePct = float64(rep.Codemode.TotalChars) * 100 / float64(totalToolChars)
	}
	if rep.Edit.Results > 0 {
		rep.Edit.ErrorPct = float64(rep.Edit.Errors) * 100 / float64(rep.Edit.Results)
	}
	for _, ms := range rep.Edit.ByModel {
		if ms.Results > 0 {
			ms.ErrorPct = float64(ms.Errors) * 100 / float64(ms.Results)
		}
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
		// Results and calls can land on different days.
		if len(a.sizes) > 0 {
			errPct = float64(a.errors) * 100 / float64(len(a.sizes))
		}
		rep.Tools = append(rep.Tools, ToolStat{
			Name:        name,
			Calls:       a.calls,
			Results:     len(a.sizes),
			Errors:      a.errors,
			Flagged:     a.flagged,
			NonzeroExit: a.nonzero,
			ErrorPct:    errPct,
			TotalChars:  a.total,
			AvgChars:    avg,
			P90Chars:    p90,
			MaxChars:    mx,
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

func countsText(counts map[string]int) string {
	if len(counts) == 0 {
		return "not logged"
	}
	var parts []string
	for name, n := range counts {
		parts = append(parts, fmt.Sprintf("%s:%d", name, n))
	}
	sort.Strings(parts)
	return strings.Join(parts, ", ")
}

func renderText(w io.Writer, r *Report) {
	window := "all-time"
	if r.Date != "" {
		window = r.Date + " local"
	} else if r.Days > 0 {
		window = fmt.Sprintf("last %d days", r.Days)
	}
	fmt.Fprintf(w, "Pi usage audit (%s): %d sessions (%.2f MB), %d turns, %d compactions, $%.2f\n",
		window, r.Sessions, float64(r.TotalJSONLBytes)/1e6, r.Turns, r.Compactions, r.TotalCostUSD)
	fmt.Fprintf(w, "Tokens: in=%.2fM out=%.2fM cacheRead=%.2fM cacheWrite=%.2fM (cacheHit=%.1f%%)\n",
		float64(r.Tokens.Input)/1e6, float64(r.Tokens.Output)/1e6,
		float64(r.Tokens.CacheRead)/1e6, float64(r.Tokens.CacheWrite)/1e6, r.Tokens.CacheHitPct)

	if len(r.Tools) > 0 {
		fmt.Fprintln(w, "\nTools:")
		fmt.Fprintf(w, "  %-24s %6s %7s %5s %6s %9s %7s %7s %7s\n",
			"Name", "Calls", "Results", "Errs", "Err%", "TotalKB", "AvgCh", "P90Ch", "MaxCh")
		for _, t := range r.Tools {
			fmt.Fprintf(w, "  %-24s %6d %7d %5d %5.1f%% %8.1fK %7d %7d %7d\n",
				t.Name, t.Calls, t.Results, t.Errors, t.ErrorPct, float64(t.TotalChars)/1024, t.AvgChars, t.P90Chars, t.MaxChars)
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
	if n := r.Codemode.Nested; n != nil && n.Total > 0 {
		fmt.Fprintf(w, "Codemode nested: calls=%d ok=%d failed=%d (unresolved=%d recovered=%d blocked=%d cancelled=%d benign=%d unknown=%d) partialWrappers=%d recoveredWrappers=%d failedWrappers=%d",
			n.Total, n.Succeeded, n.Failed, n.Unresolved, n.Recovered, n.Blocked, n.Cancelled, n.Benign, n.Unknown,
			n.PartialWrappers, n.RecoveredWrappers, n.FailedWrappers)
		if len(n.ByErrorKind) > 0 {
			fmt.Fprintf(w, " errorKinds=%s", countsText(n.ByErrorKind))
		}
		fmt.Fprintln(w)
	}
	fmt.Fprintf(w, "Edit diffs injected: %d (%.1f KB)\n", r.EditDiffsInjected, float64(r.EditDiffChars)/1024)
	if r.Edit.Results > 0 {
		fmt.Fprintf(w, "Edit: results=%d errors=%d (%.1f%%)", r.Edit.Results, r.Edit.Errors, r.Edit.ErrorPct)
		if r.Edit.ReplacedCount > 0 {
			fmt.Fprintf(w, " replaced=%d", r.Edit.ReplacedCount)
		}
		if len(r.Edit.MatchTiers) > 0 {
			fmt.Fprintf(w, " tiers=%s", countsText(r.Edit.MatchTiers))
		}
		fmt.Fprintln(w)
		if len(r.Edit.ByModel) > 0 {
			models := make([]string, 0, len(r.Edit.ByModel))
			for m := range r.Edit.ByModel {
				models = append(models, m)
			}
			sort.Strings(models)
			for _, m := range models {
				ms := r.Edit.ByModel[m]
				fmt.Fprintf(w, "  %-32s %4d results %3d errs (%4.1f%%)", m, ms.Results, ms.Errors, ms.ErrorPct)
				if len(ms.MatchTiers) > 0 {
					fmt.Fprintf(w, " tiers=%s", countsText(ms.MatchTiers))
				}
				fmt.Fprintln(w)
			}
		}
	}

	fmt.Fprintf(w, "Spend: main=$%.2f footer adjustment=$%.2f background=$%.2f subagents=$%.2f\n", r.MainCostUSD, r.FooterAdjustmentUSD, r.BackgroundCostUSD, r.SubagentCostUSD)
	if r.Orchestrator.SelectedSessions > 0 || len(r.Orchestrator.PerSession) > 0 {
		o := r.Orchestrator
		fmt.Fprintf(w, "\nOrchestrator (%d sessions): planner=%d turns ($%.2f) executor=%d turns ($%.2f)\n",
			o.Sessions, o.PlannerTurns, o.PlannerCostUSD, o.ExecutorTurns, o.ExecutorCostUSD)
		fmt.Fprintf(w, "  Selected=%d planner-only=%d switches away=%d in-flight=%d user messages=%d delegated=%d\n", o.SelectedSessions, o.PlannerOnlySessions, o.SwitchesAway, o.InFlightTurns, o.UserMessages, o.DelegatedUserMessages)
		fmt.Fprintf(w, "  Recorded: main=$%.2f background=$%.2f subagents=$%.2f total=$%.2f\n", o.MainCostUSD, o.BackgroundCostUSD, o.SubagentCostUSD, o.RecordedCostUSD)
		fmt.Fprintf(w, "  Transitions: plan->exec=%d (cacheHit=%.1f%% cost=$%.2f) exec->plan=%d (cacheHit=%.1f%% cost=$%.2f)\n",
			o.PlanToExec.Count, o.PlanToExec.CacheHitPct, o.PlanToExec.CostUSD,
			o.ExecToPlan.Count, o.ExecToPlan.CacheHitPct, o.ExecToPlan.CostUSD)
		fmt.Fprintf(w, "  Accepted: execute=%d (skipReview=%d) review=%d replan=%d | rejected=%d (%d outside selection)\n", o.ExecuteHandoffs, o.SkipReviewHandoffs, o.ReviewHandoffs, o.ReplanHandoffs, o.RejectedHandoffs, o.RejectedOutsideSelection)
		if len(o.RejectedReasons) > 0 {
			fmt.Fprintf(w, "  Rejected handoff reasons: %s\n", countsText(o.RejectedReasons))
		}
		fmt.Fprintf(w, "  Stops=%d interruptions=%d (%d inferred) autoReplan=%d fallbackReview=%d readOnlyBlocks=%d\n", o.DirectStops, o.Interruptions, o.InferredInterruptions, o.AutoReplans, o.FallbackReviews, o.ReadOnlyBlocks)
		fmt.Fprintf(w, "  Explicit review: %d turns ($%.3f), re-executions=%d, outcomes: %s", o.ReviewTurns, o.ReviewCostUSD, o.ReviewReexecutes, countsText(o.Reviews))
		if len(o.Reviews) > 0 {
			fmt.Fprintf(w, ", observed repairs=%d", o.ReviewRepairs)
		}
		fmt.Fprintf(w, "\n  Verification: %s | final: %s | routing: %s\n", countsText(o.Verification), countsText(o.FinalVerification), countsText(o.Routing))
		fmt.Fprintf(w, "  Fallback review: %d turns ($%.3f), re-executions=%d; repair cycles started=%d edited=%d outcomes=%s\n", o.FallbackReviewTurns, o.FallbackReviewCostUSD, o.FallbackReviewReexecutes, o.Repairs.Started, o.Repairs.Edited, countsText(o.Repairs.Outcomes))
		fmt.Fprintf(w, "  Final verdicts: declared=%s implicit-only=%s unknown=%s; checks=%s stale=%d\n", countsText(o.FinalEvidence.Declared), countsText(o.FinalEvidence.ImplicitOnly), countsText(o.FinalEvidence.Unknown), countsText(o.FinalEvidence.Checks), o.FinalEvidence.StaleCount)
		fmt.Fprintf(w, "  Ordinary tool flags (raw / incl. nonzero exit / unresolved): planner=%d/%d/%d executor=%d/%d/%d\n", o.PlannerTools.Errors, o.PlannerTools.Flagged, o.PlannerTools.Unresolved, o.ExecutorTools.Errors, o.ExecutorTools.Flagged, o.ExecutorTools.Unresolved)
		if o.Nested.WrappersWithIssues > 0 || o.Nested.Total > 0 {
			fmt.Fprintf(w, "  Nested codemode outcomes (separate): wrappers(partial=%d recovered=%d failed=%d) calls=%d ok=%d unresolved=%d recovered=%d blocked=%d cancelled=%d benign=%d unknown=%d",
				o.Nested.PartialWrappers, o.Nested.RecoveredWrappers, o.Nested.FailedWrappers,
				o.Nested.Total, o.Nested.Succeeded, o.Nested.Unresolved, o.Nested.Recovered,
				o.Nested.Blocked, o.Nested.Cancelled, o.Nested.Benign, o.Nested.Unknown)
			if len(o.Nested.ByErrorKind) > 0 {
				fmt.Fprintf(w, " errorKinds=%s", countsText(o.Nested.ByErrorKind))
			}
			fmt.Fprintln(w)
		}
		for _, group := range []struct {
			label string
			spend SpendByName
		}{{"Virtual", o.VirtualModels}, {"Physical", o.PhysicalModels}, {"Background", o.Background}, {"Subagent", o.Subagents}} {
			var names []string
			for name := range group.spend {
				names = append(names, name)
			}
			sort.Strings(names)
			for _, name := range names {
				s := group.spend[name]
				fmt.Fprintf(w, "  %s %s: %d ($%.2f)\n", group.label, name, s.Calls, s.CostUSD)
			}
		}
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
	days := flag.Int("days", 30, "Lookback window in days by session mtime (<=0 for all sessions)")
	date := flag.String("date", "", "Local event date YYYY-MM-DD (overrides --days)")
	tasks := flag.Bool("tasks", false, "Emit only privacy-safe Orchestrator task and suggestion JSON (no prompts, arguments or session paths)")
	card := flag.Bool("scorecard", false, "Print the Orchestrator Markdown scorecard (default: yesterday, local time)")
	cardDir := flag.String("scorecard-dir", "", "Save a complete --scorecard privately in this directory instead of printing")
	notify := flag.Bool("notify", false, "Send a local regression alert once for yesterday's saved scorecard")
	top := flag.Int("top", 10, "Number of largest tool outputs to list")
	piRsBin := flag.String("pi-rs-bin", "pi-rs", "pi-rs binary for rewrite-coverage probing (empty to disable)")
	sessionSub := flag.String("session", "", "Filter session JSONL filename by substring")
	toolErrors := flag.Bool("tool-errors", false, "Report per-tool error counts and snippets for matching sessions")
	minPlanToExecHit := flag.Float64("min-plan-to-exec-hit", 50.0, "Warn when plan->exec cache hit % is below this threshold (<=0 to disable)")
	minPlanToExecTransitions := flag.Int("min-plan-to-exec-transitions", 5, "Minimum plan->exec transitions required before warning (<=0 to disable)")
	failOnWarn := flag.Bool("fail-on-warn", false, "Exit with code 2 when audit warnings are emitted")
	asJSON := flag.Bool("json", false, "Emit JSON report")
	flag.Parse()

	opts := auditOptions{
		SessionsDir:              *sessionsDir,
		notify:                   *notify,
		Session:                  *sessionSub,
		Date:                     *date,
		ToolErrors:               *toolErrors,
		Days:                     *days,
		Top:                      *top,
		PiRsBin:                  *piRsBin,
		MinPlanToExecHitPct:      *minPlanToExecHit,
		MinPlanToExecTransitions: *minPlanToExecTransitions,
	}
	if *tasks {
		if *card || *toolErrors {
			fmt.Fprintln(os.Stderr, "--tasks cannot be combined with --scorecard or --tool-errors")
			os.Exit(2)
		}
		opts.Scorecard, opts.PiRsBin = true, ""
	}
	if *notify && (!*card || *cardDir == "" || *date != "" || *sessionSub != "") {
		fmt.Fprintln(os.Stderr, "--notify requires --scorecard --scorecard-dir DIR without --date or --session")
		os.Exit(2)
	}
	if *cardDir != "" && !*card || *card && (*asJSON || *toolErrors || *failOnWarn) {
		fmt.Fprintln(os.Stderr, "use --scorecard [--scorecard-dir DIR] without --json, --tool-errors or --fail-on-warn")
		os.Exit(2)
	}
	if *card {
		if err := scorecard(os.Stdout, opts, *cardDir); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	rep, err := runAudit(opts)
	if err != nil {
		fmt.Fprintf(os.Stderr, "pi-usage-audit: %v\n", err)
		os.Exit(1)
	}
	if *tasks {
		if err := json.NewEncoder(os.Stdout).Encode(rep.Orchestrator.Tasks); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		if *failOnWarn && len(rep.Orchestrator.Warnings) > 0 {
			os.Exit(2)
		}
		return
	}
	if *toolErrors {
		if *asJSON {
			if err := json.NewEncoder(os.Stdout).Encode(rep.ToolErrors); err != nil {
				fmt.Fprintln(os.Stderr, err)
				os.Exit(1)
			}
			return
		}
		for _, t := range rep.Tools {
			if t.Flagged > 0 {
				fmt.Printf("%s: %d\n", t.Name, t.Flagged)
			}
		}
		for i, e := range rep.ToolErrors.Errors {
			fmt.Printf("%d. [%s] %s:%d %s\n", i+1, e.Tool, e.Session, e.Line, e.Snippet)
		}
		return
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

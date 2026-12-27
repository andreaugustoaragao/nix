package main

import (
	"crypto/sha256"
	"encoding/json"
	"path/filepath"
	"regexp"
	"strings"
)

// Errors retains Pi's raw isError count. Flagged is the union with nonzero
// shell exits; the six disposition counters partition Flagged.
type ToolResults struct {
	Results     int `json:"results"`
	Errors      int `json:"errors"`
	NonzeroExit int `json:"nonzeroExit"`
	Flagged     int `json:"flagged"`
	Benign      int `json:"benign"`
	Guard       int `json:"guard"`
	Blocked     int `json:"blocked"`
	Cancelled   int `json:"cancelled"`
	Recovered   int `json:"recovered"`
	Unresolved  int `json:"unresolved"`
	WaitContext int `json:"waitContext"`
}

// Extension attempts have no result ID. Keep their classifications separate
// from ordinary results: a codemode wrapper and child can both be flagged.
type ToolAttempts struct {
	TopLevel map[string]int `json:"topLevel,omitempty"`
	Nested   map[string]int `json:"nested,omitempty"`
}

func (t *ToolAttempts) add(a *auditEvent) {
	switch a.Category {
	case "benign", "blocked", "cancelled", "failed", "passed":
		if a.Nested {
			inc(&t.Nested, a.Category)
		} else {
			inc(&t.TopLevel, a.Category)
		}
	}
}

type toolMetadata struct {
	key                           [32]byte // local equality only, never emitted
	raw, nonzero, wait, recovered bool
	category                      string
	nested                        *nestedCallOutcome
}

// Nested codemode outcomes parsed from toolResult details.calls[] (legacy and
// current wrappers) or valid, attributable orchestrator.audit.v1 kind:"nested"
// events. Kept separate from ToolResults and ToolAttempts to prevent double-counting.
type NestedSummary struct {
	WrappersWithIssues int            `json:"wrappersWithIssues,omitempty"`
	PartialWrappers    int            `json:"partialWrappers,omitempty"`
	RecoveredWrappers  int            `json:"recoveredWrappers,omitempty"`
	FailedWrappers     int            `json:"failedWrappers,omitempty"`
	Total              int            `json:"total,omitempty"`
	Succeeded          int            `json:"succeeded,omitempty"`
	Failed             int            `json:"failed,omitempty"`
	Recovered          int            `json:"recovered,omitempty"`
	Unresolved         int            `json:"unresolved,omitempty"`
	Blocked            int            `json:"blocked,omitempty"`
	Cancelled          int            `json:"cancelled,omitempty"`
	Benign             int            `json:"benign,omitempty"`
	Unknown            int            `json:"unknown,omitempty"`
	ByStatus           map[string]int `json:"byStatus,omitempty"`
	ByTool             map[string]int `json:"byTool,omitempty"`
	ByErrorKind        map[string]int `json:"byErrorKind,omitempty"`
}

type nestedCallOutcome struct {
	total, succeeded, failed, recovered, unresolved, blocked, cancelled, benign, unknown int
	outerIsError                                                                         bool
	byStatus, byTool, byErrorKind                                                        map[string]int
}

func (n *nestedCallOutcome) hasIssues() bool {
	return n.failed > 0 || n.blocked > 0 || n.cancelled > 0
}

// wrapperState mirrors TS nestedWrapperState(). An outer error is NEVER
// classified as recovered, even if child records carry recovered flags.
func (n *nestedCallOutcome) wrapperState() string {
	if n.unresolved > 0 || n.blocked > 0 || n.cancelled > 0 {
		if n.outerIsError {
			return "failed"
		}
		return "partial_failure"
	}
	if n.recovered > 0 {
		if n.outerIsError {
			return "failed"
		}
		return "recovered"
	}
	if n.outerIsError {
		return "failed"
	}
	return "ok"
}

func addCounts(dst *map[string]int, src map[string]int) {
	for k, v := range src {
		if v <= 0 {
			continue
		}
		if *dst == nil {
			*dst = make(map[string]int)
		}
		(*dst)[k] += v
	}
}

func (s *NestedSummary) add(n *nestedCallOutcome) {
	if n == nil {
		return
	}
	s.Total += n.total
	s.Succeeded += n.succeeded
	s.Failed += n.failed
	s.Recovered += n.recovered
	s.Unresolved += n.unresolved
	s.Blocked += n.blocked
	s.Cancelled += n.cancelled
	s.Benign += n.benign
	s.Unknown += n.unknown
	if n.hasIssues() {
		s.WrappersWithIssues++
		switch n.wrapperState() {
		case "failed":
			s.FailedWrappers++
		case "partial_failure":
			s.PartialWrappers++
		case "recovered":
			s.RecoveredWrappers++
		}
	}
	addCounts(&s.ByStatus, n.byStatus)
	addCounts(&s.ByTool, n.byTool)
	addCounts(&s.ByErrorKind, n.byErrorKind)
}

func (c *CodemodeSummary) addNested(n *nestedCallOutcome) {
	if n == nil {
		return
	}
	if c.Nested == nil {
		c.Nested = &NestedSummary{}
	}
	c.Nested.add(n)
}

// Tracks applied valid attributable kind:"nested" audit events so a legacy
// details.calls[] summary is ONLY suppressed when a real producer event was
// actually recorded — never lost to invalid, inactive, or late audit entries.
type nestedTracker struct {
	auditedIDs map[string]bool
	pending    map[string][]*nestedCallOutcome
}

func (nt *nestedTracker) observeAudit(toolCallID string, out *nestedCallOutcome) bool {
	if out == nil {
		return false
	}
	if toolCallID != "" {
		if nt.auditedIDs[toolCallID] {
			return false
		}
		if nt.auditedIDs == nil {
			nt.auditedIDs = make(map[string]bool)
		}
		nt.auditedIDs[toolCallID] = true
		delete(nt.pending, toolCallID)
	}
	return true
}

func (nt *nestedTracker) observeLegacy(toolCallID string, out *nestedCallOutcome, flush func(*nestedCallOutcome)) {
	if out == nil {
		return
	}
	if toolCallID != "" && nt.auditedIDs[toolCallID] {
		return
	}
	if toolCallID == "" {
		flush(out)
		return
	}
	if nt.pending == nil {
		nt.pending = make(map[string][]*nestedCallOutcome)
	}
	nt.pending[toolCallID] = append(nt.pending[toolCallID], out)
}

func (nt *nestedTracker) flushPending(flush func(*nestedCallOutcome)) {
	for id, items := range nt.pending {
		if nt.auditedIDs[id] {
			continue
		}
		for _, out := range items {
			flush(out)
		}
	}
	clear(nt.pending)
}

var safeNestedToolAliases = map[string]string{
	"mcp__tyler__tyler_call":         "tyler_call",
	"mcp__tyler__call":               "tyler_call",
	"mcp__tyler__tyler_help":         "tyler_help",
	"mcp__tyler__help":               "tyler_help",
	"mcp__tyler__tyler_vault_status": "tyler_vault_status",
	"mcp__tyler__vault_status":       "tyler_vault_status",
}

var safeNestedToolNames = map[string]bool{
	"bash":                 true,
	"shell":                true,
	"read":                 true,
	"edit":                 true,
	"write":                true,
	"ast_edit":             true,
	"ast_grep":             true,
	"ls":                   true,
	"find":                 true,
	"grep":                 true,
	"code_search":          true,
	"code_summary":         true,
	"tool_search":          true,
	"session_search":       true,
	"race_recall":          true,
	"web_fetch":            true,
	"web_search":           true,
	"context7":             true,
	"nixos":                true,
	"lsp":                  true,
	"subagent":             true,
	"codemode":             true,
	"elevate":              true,
	"ask_user":             true,
	"work_plan":            true,
	"orchestrator_handoff": true,
	"tyler_help":           true,
	"tyler_call":           true,
	"tyler_vault_status":   true,
	"gws":                  true,
	"email-send":           true,
	"chat-send":            true,
	"other":                true,
}

func safeNestedTool(raw string) string {
	t := strings.TrimSpace(raw)
	if aliased, ok := safeNestedToolAliases[strings.ToLower(t)]; ok {
		return aliased
	}
	if safeNestedToolNames[t] {
		return t
	}
	return "other"
}

func safeNestedStatus(raw string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	switch s {
	case "ok", "success", "passed", "recovered", "error", "failed", "timeout",
		"blocked", "denied", "cancelled", "unavailable", "locked",
		"auth_failed", "benign":
		return s
	case "canceled":
		return "cancelled"
	case "policy_denied":
		return "denied"
	default:
		return "unknown"
	}
}

var safeNestedErrorKinds = map[string]bool{
	"invalid_argument": true,
	"action_failed":    true,
	"policy_denied":    true,
	"io_error":         true,
	"timeout":          true,
	"cancelled":        true,
	"rate_limit":       true,
	"unavailable":      true,
	"conflict":         true,
	"error":            true,
	"unknown":          true,
}

var nestedErrorAliases = map[string]string{
	"canceled":          "cancelled",
	"validation":        "invalid_argument",
	"validation_error":  "invalid_argument",
	"invalid_args":      "invalid_argument",
	"invalid_params":    "invalid_argument",
	"invalid_input":     "invalid_argument",
	"bad_request":       "invalid_argument",
	"denied":            "policy_denied",
	"blocked":           "policy_denied",
	"permission":        "policy_denied",
	"permission_denied": "policy_denied",
	"forbidden":         "policy_denied",
	"unauthorized":      "policy_denied",
	"auth_failed":       "policy_denied",
	"locked":            "policy_denied",
	"not_found":         "io_error",
	"enoent":            "io_error",
	"eacces":            "io_error",
	"eio":               "io_error",
	"network":           "io_error",
	"connection_error":  "io_error",
	"failed":            "action_failed",
}

var nestedErrorPatterns = []struct {
	re     *regexp.Regexp
	bucket string
}{
	{regexp.MustCompile(`(?i)\b(?:invalid[_ ]arg(?:ument)?s?|invalid[_ ]param(?:eter)?s?|validation failed|missing required|unknown argument|unexpected argument|schema validation)\b`), "invalid_argument"},
	{regexp.MustCompile(`(?i)\b(?:policy[_ ]denied|permission denied|not allowed|blocked|forbidden|unauthorized|auth[_ ]failed|access denied|approval required|operator denied|locked)\b`), "policy_denied"},
	{regexp.MustCompile(`(?i)\b(?:timed? ?out|deadline exceeded|etimedout)\b`), "timeout"},
	{regexp.MustCompile(`(?i)\b(?:cancel(?:l?ed)?|aborted)\b`), "cancelled"},
	{regexp.MustCompile(`(?i)\b(?:rate[_ ]limit|too many requests|429|quota exceeded)\b`), "rate_limit"},
	{regexp.MustCompile(`(?i)\b(?:unavailable|service unavailable|503|temporarily unavailable|busy)\b`), "unavailable"},
	{regexp.MustCompile(`(?i)\b(?:conflict|already exists|409|stale|precondition failed)\b`), "conflict"},
	{regexp.MustCompile(`(?i)\b(?:enoent|eio|epipe|econnrefused|econnreset|no such file|failed to read|failed to write|i/o error|io_error|network error|connection refused|broken pipe)\b`), "io_error"},
	{regexp.MustCompile(`(?i)\b(?:action[_ ]failed|command exited with code|exit(?:ed)? (?:with )?(?:status|code) [1-9]|execution failed)\b`), "action_failed"},
}

func safeNestedErrorKind(status, rawKind, rawError string) string {
	// 1. Explicit machine code takes precedence.
	if strings.TrimSpace(rawKind) != "" {
		lower := strings.ToLower(strings.TrimSpace(rawKind))
		if mapped, ok := nestedErrorAliases[lower]; ok {
			lower = mapped
		}
		if safeNestedErrorKinds[lower] && lower != "unknown" && lower != "error" {
			return lower
		}
	}
	// 2. Fixed patterns over free-form error text (strictly in memory; never
	//    retained) refine generic statuses like "failed" / "error".
	if strings.TrimSpace(rawError) != "" {
		for _, p := range nestedErrorPatterns {
			if p.re.MatchString(rawError) {
				return p.bucket
			}
		}
	}
	// 3. Fall back to bounded status alias mapping.
	if strings.TrimSpace(status) != "" {
		lower := strings.ToLower(strings.TrimSpace(status))
		if mapped, ok := nestedErrorAliases[lower]; ok {
			lower = mapped
		}
		if safeNestedErrorKinds[lower] && lower != "unknown" && lower != "error" {
			return lower
		}
	}
	if status == "error" {
		return "error"
	}
	return "unknown"
}

// Parse codemode details.calls[] into strictly bounded, sanitized counts.
// Never retains raw args, clipped previews, paths, outputs, or error text.
// Recovery is NEVER inferred from tool names or start-ordered calls[]; only
// explicit recovered=true / status=="recovered" counts, and never when
// outerIsError is true. Unknown statuses count as Unknown, never Succeeded.
func parseCodemodeCalls(details json.RawMessage, outerIsError bool) *nestedCallOutcome {
	if len(details) == 0 {
		return nil
	}
	var payload struct {
		Calls []json.RawMessage `json:"calls"`
	}
	if json.Unmarshal(details, &payload) != nil || len(payload.Calls) == 0 {
		return nil
	}
	out := &nestedCallOutcome{outerIsError: outerIsError}
	for _, raw := range payload.Calls {
		var rec struct {
			ToolName  string `json:"toolName"`
			Tool      string `json:"tool"`
			Name      string `json:"name"`
			Status    string `json:"status"`
			IsError   bool   `json:"isError"`
			Recovered bool   `json:"recovered"`
			ErrorKind string `json:"errorKind"`
			ErrorType string `json:"errorType"`
			Code      string `json:"code"`
			Kind      string `json:"kind"`
			Error     string `json:"error"`
		}
		if json.Unmarshal(raw, &rec) != nil {
			continue
		}
		name := rec.ToolName
		if name == "" {
			name = rec.Tool
		}
		if name == "" {
			name = rec.Name
		}
		toolName := safeNestedTool(name)
		status := safeNestedStatus(rec.Status)
		explicitRecovered := rec.Recovered || status == "recovered"
		cat := "unknown"
		switch status {
		case "recovered":
			cat = "recovered"
		case "cancelled":
			cat = "cancelled"
		case "blocked", "denied", "unavailable", "locked", "auth_failed":
			cat = "blocked"
		case "benign":
			cat = "benign"
		case "error", "failed", "timeout":
			cat = "failed"
		case "ok", "success", "passed":
			cat = "passed"
		default:
			if rec.IsError {
				cat = "failed"
				status = "error"
			}
		}
		rawKind := rec.ErrorKind
		if rawKind == "" {
			rawKind = rec.ErrorType
		}
		if rawKind == "" {
			rawKind = rec.Code
		}
		if rawKind == "" {
			rawKind = rec.Kind
		}
		out.total++
		inc(&out.byStatus, status)
		inc(&out.byTool, toolName)
		switch cat {
		case "passed":
			out.succeeded++
		case "benign":
			out.benign++
		case "unknown":
			out.unknown++
		case "blocked":
			out.blocked++
			out.failed++
			inc(&out.byErrorKind, safeNestedErrorKind(status, rawKind, rec.Error))
		case "cancelled":
			out.cancelled++
			out.failed++
			inc(&out.byErrorKind, safeNestedErrorKind(status, rawKind, rec.Error))
		case "recovered", "failed":
			out.failed++
			if !outerIsError && explicitRecovered {
				out.recovered++
			} else {
				out.unresolved++
			}
			inc(&out.byErrorKind, safeNestedErrorKind(status, rawKind, rec.Error))
		}
	}
	if out.total == 0 {
		return nil
	}
	return out
}

// Validate and sanitize a producer orchestrator.audit.v1 kind:"nested" entry.
// Returns nil for malformed, negative, or inconsistent entries so they can
// never suppress a valid legacy details.calls[] summary.
func nestedFromAudit(a *auditEvent) *nestedCallOutcome {
	if a == nil || a.Total <= 0 {
		return nil
	}
	if a.Succeeded < 0 || a.Failed < 0 || a.Recovered < 0 || a.Unresolved < 0 ||
		a.Blocked < 0 || a.Cancelled < 0 || a.Benign < 0 || a.Unknown < 0 {
		return nil
	}
	// Each call partitions into succeeded + failed + benign + unknown.
	if a.Succeeded+a.Failed+a.Benign+a.Unknown != a.Total {
		return nil
	}
	// Failed calls partition into recovered + unresolved + blocked + cancelled.
	if a.Recovered+a.Unresolved+a.Blocked+a.Cancelled != a.Failed {
		return nil
	}
	out := &nestedCallOutcome{
		total:        a.Total,
		succeeded:    a.Succeeded,
		failed:       a.Failed,
		recovered:    a.Recovered,
		unresolved:   a.Unresolved,
		blocked:      a.Blocked,
		cancelled:    a.Cancelled,
		benign:       a.Benign,
		unknown:      a.Unknown,
		outerIsError: a.OuterIsError,
	}
	if out.outerIsError && out.recovered > 0 {
		out.unresolved += out.recovered
		out.recovered = 0
	}
	for k, v := range a.ByStatus {
		if v > 0 {
			if out.byStatus == nil {
				out.byStatus = make(map[string]int)
			}
			out.byStatus[safeNestedStatus(k)] += v
		}
	}
	for k, v := range a.ByTool {
		if v > 0 {
			if out.byTool == nil {
				out.byTool = make(map[string]int)
			}
			out.byTool[safeNestedTool(k)] += v
		}
	}
	for k, v := range a.ByErrorKind {
		if v > 0 {
			if out.byErrorKind == nil {
				out.byErrorKind = make(map[string]int)
			}
			out.byErrorKind[safeNestedErrorKind("", k, "")] += v
		}
	}
	return out
}

func (t *ToolResults) add(e *event) {
	t.Results++
	if e.tool.raw {
		t.Errors++
	}
	if e.tool.nonzero {
		t.NonzeroExit++
	}
	if e.tool.wait {
		t.WaitContext++
	}
	if !e.failed {
		return
	}
	t.Flagged++
	switch e.tool.category {
	case "benign":
		t.Benign++
	case "guard":
		t.Guard++
	case "blocked":
		t.Blocked++
	case "cancelled":
		t.Cancelled++
	default:
		if e.tool.recovered {
			t.Recovered++
		} else {
			t.Unresolved++
		}
	}
}

// Conservative legacy fallback for ordinary results; don't guess at compound
// shell commands. The extension's richer classifications live in ToolAttempts.
func diagnostic(cmd string) bool {
	fields := strings.Fields(cmd)
	if len(fields) == 0 || strings.ContainsAny(cmd, "\n|;&`$<>") {
		return false
	}
	if fields[0] == "pi-rs" && len(fields) > 1 {
		fields = fields[1:]
	}
	switch filepath.Base(fields[0]) {
	case "rg", "grep", "egrep", "fgrep", "diff", "cmp", "test", "[", "pgrep":
		return true
	case "git":
		return len(fields) > 1 && (fields[1] == "diff" || fields[1] == "grep" || fields[1] == "check-ignore")
	case "systemctl":
		return len(fields) > 1 && (fields[1] == "is-active" || fields[1] == "is-enabled" || fields[1] == "is-failed")
	}
	return false
}

func (cm *callMeta) identify() {
	if cm.Args == nil {
		return
	}
	args, err := json.Marshal(cm.Args)
	if err != nil {
		return
	}
	cm.key = sha256.Sum256(append([]byte(cm.Name+"\x00"), args...))
	if cm.Name == "bash" || cm.Name == "shell" {
		cmd, _ := cm.Args["command"].(string)
		cm.diagnostic = diagnostic(cmd)
	}
}

func (e *event) ordinary(name string, msg rawMessage, cm callMeta, text string) {
	var details struct {
		Status string `json:"status"`
		Exit   *int   `json:"exitCode"`
		Code   *int   `json:"exit_code"`
	}
	_ = json.Unmarshal(msg.Details, &details)
	var shell struct {
		Code *int `json:"exit_code"`
		Exit *int `json:"exitCode"`
	}
	_ = json.Unmarshal(msg.StructuredContent, &shell)
	code := shell.Code
	if code == nil {
		code = shell.Exit
	}
	if code == nil {
		code = details.Code
	}
	if code == nil {
		code = details.Exit
	}
	t := &e.tool
	t.raw = msg.IsError
	t.nonzero = (name == "bash" || name == "shell") && code != nil && *code != 0
	if name == "codemode" {
		t.nested = parseCodemodeCalls(msg.Details, msg.IsError)
	}
	e.failed = t.raw || t.nonzero
	if cm.Name == name {
		t.key = cm.key
	}
	t.wait = (name == "bash" || name == "shell" || t.raw) && (strings.Contains(text, "waiting for another Nix process") || strings.Contains(text, "waiting for file lock on package cache"))
	if !e.failed {
		return
	}
	e.guardBlock = classifyGuardBlock(name, text)
	e.blocked = e.guardBlock == "review_readonly"
	switch details.Status {
	case "cancelled", "canceled":
		t.category = "cancelled"
	case "denied", "unavailable", "locked", "auth_failed", "blocked":
		t.category = "blocked"
	default:
		one := code != nil && *code == 1 || code == nil && strings.HasSuffix(strings.TrimSpace(text), "Command exited with code 1")
		switch {
		case e.guardBlock == "edit_mismatch":
			t.category = "benign"
			e.guardBlock = ""
		case e.guardBlock == "lock_contention":
			t.category = "blocked"
		case e.guardBlock != "":
			t.category = "guard"
		case cm.Name == name && one && cm.diagnostic:
			t.category = "benign"
		}
	}
}

// Only an identical successful retry before a boundary is evidence of
// recovery. A later green task or an unrelated successful bash is not.
func markRecoveries(events []*event) {
	passed := make(map[[32]byte]bool)
	for i := len(events) - 1; i >= 0; i-- {
		e := events[i]
		if e.after {
			continue
		}
		if e.kind == "user" || e.kind == "model_change" || e.kind == "audit" && (e.audit.Kind == "task" || e.audit.Kind == "interrupted") {
			clear(passed)
		} else if e.kind == "tool" && e.tool.key != [32]byte{} {
			e.tool.recovered = e.failed && passed[e.tool.key]
			if !e.failed {
				passed[e.tool.key] = true
			}
		}
	}
}

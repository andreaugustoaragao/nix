package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
)

const (
	maxHookStdinBytes      = 4 << 20   // 4 MiB
	maxTranscriptTailBytes = 128 << 10 // 128 KiB
	maxStopStateRunes      = 6000
	maxPreToolStateRunes   = 4000
	maxDebounceEntries     = 100
)

type stopHookInput struct {
	TerminationReason     string `json:"terminationReason"`
	ContinuationActive    bool   `json:"continuationActive"`
	LastUserInput         string `json:"lastUserInput"`
	TranscriptPath        string `json:"transcriptPath"`
	ConversationID        string `json:"conversationId"`
	Cwd                   string `json:"cwd"`
	ArtifactDirectoryPath string `json:"artifactDirectoryPath"`
}

type stopHookOutput struct {
	Decision string `json:"decision,omitempty"`
	Reason   string `json:"reason,omitempty"`
}

type preToolUseHookInput struct {
	ToolCall struct {
		ID   string         `json:"id"`
		Name string         `json:"name"`
		Args map[string]any `json:"args"`
	} `json:"toolCall"`
	LastUserInput  string `json:"lastUserInput"`
	Cwd            string `json:"cwd"`
	ConversationID string `json:"conversationId"`
}

type preToolUseHookOutput struct {
	Decision string `json:"decision,omitempty"`
	Reason   string `json:"reason,omitempty"`
}

type preInvocationHookInput struct {
	InvocationNum         int    `json:"invocationNum"`
	ConversationID        string `json:"conversationId"`
	LastUserInput         string `json:"lastUserInput"`
	ArtifactDirectoryPath string `json:"artifactDirectoryPath"`
	Cwd                   string `json:"cwd"`
}

type injectSystemMessage struct {
	SystemMessage string `json:"systemMessage"`
}

type injectStep struct {
	SystemMessage *injectSystemMessage `json:"systemMessage,omitempty"`
}

type preInvocationHookOutput struct {
	InjectSteps []injectStep `json:"injectSteps,omitempty"`
}

type pendingVerifyCall struct {
	id string
}

type transcriptSummary struct {
	toolCalls          []string
	pendingVerifyCalls []pendingVerifyCall
	sawEditTool        bool
	sawVerifyCommand   bool
	lastAssistantText  string
}

type debounceState struct {
	Seen []string `json:"seen"`
}

func hooksDisabled() bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv("LOCAL_DECISION_HOOKS_DISABLE"))) {
	case "1", "true", "yes", "off":
		return true
	default:
		return false
	}
}

func writeHookJSON(w io.Writer, v any) {
	data, err := json.Marshal(v)
	if err != nil {
		data = []byte("{}")
	}
	_, _ = w.Write(data)
	_, _ = w.Write([]byte("\n"))
}

func readHookStdin(r io.Reader) ([]byte, error) {
	return io.ReadAll(io.LimitReader(r, maxHookStdinBytes))
}

func runHookStop(ctx context.Context, rawURL string, stdin io.Reader, stdout io.Writer) int {
	if hooksDisabled() {
		writeHookJSON(stdout, stopHookOutput{})
		return 0
	}
	raw, err := readHookStdin(stdin)
	if err != nil {
		writeHookJSON(stdout, stopHookOutput{})
		return 0
	}
	var in stopHookInput
	if err := json.Unmarshal(raw, &in); err != nil {
		writeHookJSON(stdout, stopHookOutput{})
		return 0
	}
	if in.TerminationReason != "NO_TOOL_CALL" || in.ContinuationActive ||
		strings.TrimSpace(in.LastUserInput) == "" || strings.TrimSpace(in.TranscriptPath) == "" {
		writeHookJSON(stdout, stopHookOutput{})
		return 0
	}

	summary, err := parseTranscriptTail(in.TranscriptPath)
	if err != nil {
		writeHookJSON(stdout, stopHookOutput{})
		return 0
	}
	state := formatStopState(in.LastUserInput, summary)

	client, err := NewClient(rawURL, hookTimeout())
	if err != nil {
		writeHookJSON(stdout, stopHookOutput{})
		return 0
	}
	reqCtx, cancel := context.WithTimeout(ctx, hookTimeout())
	defer cancel()

	resp, _, err := client.Query(reqCtx, SystemOneRequest{
		Model: defaultModel,
		State: state,
		Questions: map[string]any{
			"stop_class": map[string]any{
				"type":         "choice",
				"instructions": "Classify why the assistant stopped responding to the user's request.",
				"criteria": map[string]string{
					"premature_stop":      "User requested edits/fixes/checks, and assistant stopped to ask unnecessary permission or left requested work undone despite having what it needed",
					"user_asked_readonly": "User asked only for explanation/analysis or explicitly said not to edit files",
					"blocked_external":    "Assistant cannot proceed without user credentials, secrets, or explicit approval for a production/irreversible action",
					"completed":           "Assistant completed and verified all requested work",
				},
			},
			"verification": map[string]any{
				"type":         "choice",
				"instructions": "Check whether the assistant made an unverified claim that tests, builds, or checks passed.",
				"criteria": map[string]string{
					"unverified_claim": "Assistant claims tests, builds, or checks passed even though no build/test/check command appears in TOOL CALLS",
					"verified":         "A matching build/test/check command was actually executed in TOOL CALLS",
					"no_claim":         "Assistant did not claim that tests or checks passed",
				},
			},
		},
	})
	if err != nil {
		writeHookJSON(stdout, stopHookOutput{})
		return 0
	}

	stopClass, stopProb, _ := resp.ChoiceAnswer("stop_class")
	if stopClass == "premature_stop" && stopProb >= 0.85 {
		writeHookJSON(stdout, stopHookOutput{
			Decision: "continue",
			Reason:   fmt.Sprintf("local-decision (%s, %d%%): continue and complete the requested work.", stopClass, int(math.Round(stopProb*100))),
		})
		return 0
	}

	verif, verifProb, _ := resp.ChoiceAnswer("verification")
	if verif == "unverified_claim" && verifProb >= 0.88 && summary.sawEditTool && !summary.sawVerifyCommand {
		writeHookJSON(stdout, stopHookOutput{
			Decision: "continue",
			Reason:   fmt.Sprintf("local-decision (%s, %d%%): run a matching build/test/check command before claiming verification.", verif, int(math.Round(verifProb*100))),
		})
		return 0
	}

	writeHookJSON(stdout, stopHookOutput{})
	return 0
}

func parseTranscriptTail(path string) (transcriptSummary, error) {
	f, info, err := openRegularFileReadOnly(path)
	if err != nil {
		return transcriptSummary{}, err
	}
	defer f.Close()

	truncated := false
	if info.Size() > maxTranscriptTailBytes {
		if _, err := f.Seek(info.Size()-maxTranscriptTailBytes, io.SeekStart); err != nil {
			return transcriptSummary{}, err
		}
		truncated = true
	}

	data, err := io.ReadAll(io.LimitReader(f, maxTranscriptTailBytes+1))
	if err != nil {
		return transcriptSummary{}, err
	}
	if truncated {
		idx := bytes.IndexByte(data, '\n')
		if idx < 0 {
			return transcriptSummary{}, nil
		}
		data = data[idx+1:]
	}

	var summary transcriptSummary
	for _, rawLine := range bytes.Split(data, []byte("\n")) {
		line := bytes.TrimSpace(rawLine)
		if len(line) == 0 {
			continue
		}
		var obj map[string]any
		if err := json.Unmarshal(line, &obj); err != nil || obj == nil {
			continue
		}
		processTranscriptEntry(obj, &summary)
	}
	return summary, nil
}

func processTranscriptEntry(obj map[string]any, summary *transcriptSummary) {
	entryType := strings.ToUpper(stringField(obj, "type"))
	role := strings.ToLower(stringField(obj, "role"))
	source := strings.ToUpper(stringField(obj, "source"))

	if isUserInputEntry(obj, entryType, role) {
		summary.toolCalls = nil
		summary.pendingVerifyCalls = nil
		summary.sawEditTool = false
		summary.sawVerifyCommand = false
		summary.lastAssistantText = ""
		return
	}

	extractToolCalls(obj, summary)
	extractToolResultNote(obj, entryType, summary)

	isAssistant := entryType == "PLANNER_RESPONSE" || role == "assistant" ||
		(source == "MODEL" && entryType != "GENERIC" && entryType != "TOOL_RESULT")
	if isAssistant {
		if txt := extractTextFromEntry(obj); txt != "" {
			summary.lastAssistantText = txt
		}
	}
}

func isUserInputEntry(obj map[string]any, entryType, role string) bool {
	if entryType == "USER_INPUT" {
		return true
	}
	if role != "user" {
		return false
	}
	if contentArr, ok := obj["content"].([]any); ok {
		hasText := false
		for _, item := range contentArr {
			m, ok := item.(map[string]any)
			if !ok {
				continue
			}
			itemType := strings.ToLower(stringField(m, "type"))
			if itemType == "tool_result" {
				continue
			}
			if stringField(m, "text") != "" {
				hasText = true
			}
		}
		return hasText
	}
	return extractTextFromEntry(obj) != ""
}

func extractToolCalls(obj map[string]any, summary *transcriptSummary) {
	for _, key := range []string{"tool_calls", "toolCalls"} {
		if arr, ok := obj[key].([]any); ok {
			for _, item := range arr {
				if m, ok := item.(map[string]any); ok {
					recordToolCallMap(m, summary)
				}
			}
		}
	}
	for _, key := range []string{"tool_call", "toolCall"} {
		if m, ok := obj[key].(map[string]any); ok {
			recordToolCallMap(m, summary)
		}
	}
	if contentArr, ok := obj["content"].([]any); ok {
		for _, item := range contentArr {
			m, ok := item.(map[string]any)
			if !ok {
				continue
			}
			itemType := strings.ToLower(stringField(m, "type"))
			if itemType == "tool_use" || itemType == "tool_call" {
				recordToolCallMap(m, summary)
			}
		}
	}
}

func recordToolCallMap(m map[string]any, summary *transcriptSummary) {
	name := stringField(m, "name")
	if name == "" {
		if fn, ok := m["function"].(map[string]any); ok {
			name = stringField(fn, "name")
		}
	}
	if name == "" {
		return
	}
	if isEditTool(name) {
		summary.sawEditTool = true
	}

	args := extractArgsMap(m)
	cmd := firstNonEmptyString(args, "CommandLine", "command", "cmd")
	pathArg := firstNonEmptyString(args, "Path", "path", "file_path", "TargetFile")
	if cmd != "" && isVerifyCommand(cmd) {
		callID := firstNonEmptyString(m, "id", "tool_call_id", "toolCallId")
		summary.pendingVerifyCalls = append(summary.pendingVerifyCalls, pendingVerifyCall{id: callID})
	}

	desc := name
	switch {
	case cmd != "":
		desc = fmt.Sprintf("%s: %s", name, truncateRunes(singleLine(cmd), 240))
	case pathArg != "":
		desc = fmt.Sprintf("%s: %s", name, truncateRunes(singleLine(pathArg), 200))
	}
	summary.toolCalls = append(summary.toolCalls, desc)
}

func extractArgsMap(m map[string]any) map[string]any {
	for _, key := range []string{"args", "arguments", "input"} {
		switch v := m[key].(type) {
		case map[string]any:
			return v
		case string:
			var parsed map[string]any
			if err := json.Unmarshal([]byte(v), &parsed); err == nil && parsed != nil {
				return parsed
			}
		}
	}
	if fn, ok := m["function"].(map[string]any); ok {
		return extractArgsMap(fn)
	}
	return nil
}

func extractToolResultNote(obj map[string]any, entryType string, summary *transcriptSummary) {
	errMsg := stringField(obj, "error")
	isErrFlag := false
	if b, ok := obj["is_error"].(bool); ok && b {
		isErrFlag = true
	}
	if b, ok := obj["isError"].(bool); ok && b {
		isErrFlag = true
	}
	var exitCode float64
	hasExitCode := false
	for _, key := range []string{"exit_code", "exitCode"} {
		if codeRaw, exists := obj[key]; exists {
			if code, ok := toFloat(codeRaw); ok {
				exitCode = code
				hasExitCode = true
				break
			}
		}
	}
	status := strings.ToUpper(stringField(obj, "status"))
	isFailureStatus := status == "ERROR" || status == "FAILED" || status == "FAILURE" ||
		status == "CANCELLED" || status == "CANCELED" || status == "TIMEOUT"

	if entryType == "GENERIC" || entryType == "TOOL_RESULT" {
		failed := errMsg != "" || isErrFlag || (hasExitCode && int(exitCode) != 0) || isFailureStatus
		succeeded := !failed && hasExitCode && int(exitCode) == 0
		resID := firstNonEmptyString(obj, "tool_call_id", "toolCallId", "call_id", "tool_use_id")
		if resID != "" {
			for i, p := range summary.pendingVerifyCalls {
				if p.id == resID {
					summary.pendingVerifyCalls = slices.Delete(summary.pendingVerifyCalls, i, i+1)
					if succeeded {
						summary.sawVerifyCommand = true
					}
					break
				}
			}
		} else if len(summary.pendingVerifyCalls) > 0 {
			summary.pendingVerifyCalls = summary.pendingVerifyCalls[1:]
			if succeeded {
				summary.sawVerifyCommand = true
			}
		}
	}

	if errMsg != "" {
		summary.toolCalls = append(summary.toolCalls, "error: "+truncateRunes(singleLine(errMsg), 180))
		return
	}
	if hasExitCode && int(exitCode) != 0 {
		summary.toolCalls = append(summary.toolCalls, fmt.Sprintf("exit_code=%d", int(exitCode)))
		return
	}
	if (entryType == "GENERIC" || entryType == "TOOL_RESULT") && isFailureStatus {
		summary.toolCalls = append(summary.toolCalls, "status="+status)
	}
}

func extractTextFromEntry(obj map[string]any) string {
	for _, key := range []string{"response", "text"} {
		if s := strings.TrimSpace(stringField(obj, key)); s != "" {
			return s
		}
	}
	switch c := obj["content"].(type) {
	case string:
		return strings.TrimSpace(c)
	case []any:
		var parts []string
		for _, item := range c {
			m, ok := item.(map[string]any)
			if !ok {
				continue
			}
			itemType := strings.ToLower(stringField(m, "type"))
			if itemType == "thinking" || itemType == "reasoning" {
				continue
			}
			if itemType == "" || itemType == "text" {
				if s := strings.TrimSpace(stringField(m, "text")); s != "" {
					parts = append(parts, s)
				}
			}
		}
		return strings.Join(parts, "\n")
	}
	return ""
}

func stringField(m map[string]any, key string) string {
	if m == nil {
		return ""
	}
	s, ok := m[key].(string)
	if !ok {
		return ""
	}
	return maybeUnquote(s)
}

func firstNonEmptyString(m map[string]any, keys ...string) string {
	for _, k := range keys {
		if s := strings.TrimSpace(stringField(m, k)); s != "" {
			return s
		}
	}
	return ""
}

func maybeUnquote(s string) string {
	if len(s) >= 2 && s[0] == '"' && s[len(s)-1] == '"' {
		if unquoted, err := strconv.Unquote(s); err == nil {
			return unquoted
		}
	}
	return s
}

func toFloat(v any) (float64, bool) {
	switch n := v.(type) {
	case float64:
		return n, true
	case int:
		return float64(n), true
	case json.Number:
		f, err := n.Float64()
		return f, err == nil
	default:
		return 0, false
	}
}

func isEditTool(name string) bool {
	switch strings.ToLower(strings.TrimSpace(name)) {
	case "edit_file", "write_file", "write_to_file", "replace_file_content",
		"multi_replace_file_content", "apply_patch", "patch", "edit", "write",
		"create_file", "str_replace", "str_replace_editor", "notebook_edit":
		return true
	default:
		return false
	}
}

func splitVerifySegments(cmd string) []string {
	var segments []string
	var cur strings.Builder
	inSingle := false
	inDouble := false
	escaped := false

	flush := func() {
		if seg := strings.TrimSpace(cur.String()); seg != "" {
			segments = append(segments, seg)
		}
		cur.Reset()
	}

	for i := 0; i < len(cmd); i++ {
		ch := cmd[i]
		if escaped {
			cur.WriteByte(ch)
			escaped = false
			continue
		}
		if inSingle {
			cur.WriteByte(ch)
			if ch == '\'' {
				inSingle = false
			}
			continue
		}
		if ch == '\\' {
			cur.WriteByte(ch)
			escaped = true
			continue
		}
		if inDouble {
			cur.WriteByte(ch)
			if ch == '"' {
				inDouble = false
			}
			continue
		}
		switch ch {
		case '\'':
			inSingle = true
			cur.WriteByte(ch)
		case '"':
			inDouble = true
			cur.WriteByte(ch)
		case ';', '\n', '\r':
			flush()
		case '&':
			if i+1 < len(cmd) && cmd[i+1] == '&' {
				flush()
				i++
			} else {
				flush()
			}
		case '|':
			if i+1 < len(cmd) && cmd[i+1] == '|' {
				flush()
				i++
			} else {
				flush()
			}
		default:
			cur.WriteByte(ch)
		}
	}
	flush()
	return segments
}

func isEnvAssignment(word string) bool {
	eq := strings.IndexByte(word, '=')
	if eq <= 0 {
		return false
	}
	for i := 0; i < eq; i++ {
		c := word[i]
		if i == 0 {
			if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '_') {
				return false
			}
		} else if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_') {
			return false
		}
	}
	return true
}

func isVerifySegment(words []string) bool {
	idx := 0
	for idx < len(words) && (isEnvAssignment(words[idx]) || words[idx] == "time") {
		idx++
	}
	if idx >= len(words) {
		return false
	}
	head := strings.ToLower(filepath.Base(words[idx]))
	rest := words[idx+1:]
	sub := ""
	if len(rest) > 0 {
		sub = strings.ToLower(rest[0])
	}

	switch head {
	case "go":
		return sub == "test" || sub == "vet" || sub == "build"
	case "cargo":
		return sub == "test" || sub == "check" || sub == "build" || sub == "clippy"
	case "nix":
		if sub == "build" || sub == "eval" {
			return true
		}
		if sub == "flake" && len(rest) >= 2 && strings.ToLower(rest[1]) == "check" {
			return true
		}
		if sub == "run" && len(rest) >= 2 {
			target := rest[1]
			return target == ".#check" || target == ".#nix-flake-check"
		}
		return false
	case "npm", "pnpm", "yarn":
		if sub == "run" && len(rest) >= 2 {
			script := strings.ToLower(rest[1])
			return script == "test" || script == "build" || script == "check" || script == "lint" || script == "typecheck"
		}
		return sub == "test" || sub == "build" || sub == "check" || sub == "lint" || sub == "typecheck"
	case "bun":
		if sub == "test" {
			return true
		}
		if sub == "run" && len(rest) >= 2 {
			script := strings.ToLower(rest[1])
			return script == "test" || script == "build" || script == "check" || script == "lint" || script == "typecheck"
		}
		return false
	case "node":
		return slices.Contains(rest, "--test")
	case "make":
		return sub == "test" || sub == "check" || sub == "build"
	case "python", "python3":
		return len(rest) >= 2 && rest[0] == "-m" && (rest[1] == "pytest" || rest[1] == "unittest")
	case "nixfmt", "pytest", "vitest", "jest", "tsc", "ctest",
		"ruff", "mypy", "pyright", "eslint", "shellcheck",
		"statix", "deadnix", "golangci-lint":
		return true
	default:
		return false
	}
}

func isVerifyCommand(cmd string) bool {
	for _, seg := range splitVerifySegments(cmd) {
		words, ok := tokenizeShellSegment(seg)
		if !ok || len(words) == 0 {
			continue
		}
		if isVerifySegment(words) {
			return true
		}
	}
	return false
}

func formatStopState(lastUserInput string, summary transcriptSummary) string {
	user := truncateRunes(strings.TrimSpace(lastUserInput), 1400)
	assistant := summary.lastAssistantText
	if assistant == "" {
		assistant = "(none)"
	}
	assistant = truncateRunes(strings.TrimSpace(assistant), 2000)

	calls := "(none)"
	if len(summary.toolCalls) > 0 {
		calls = truncateTailRunes(strings.Join(summary.toolCalls, "\n"), 2400)
	}

	out := fmt.Sprintf("USER REQUEST:\n%s\n\nTOOL CALLS:\n%s\n\nFINAL ASSISTANT MESSAGE:\n%s", user, calls, assistant)
	return truncateRunes(out, maxStopStateRunes)
}

func singleLine(s string) string {
	s = strings.ReplaceAll(s, "\r", " ")
	s = strings.ReplaceAll(s, "\n", " ")
	return strings.TrimSpace(s)
}

func truncateRunes(s string, max int) string {
	if max <= 0 {
		return ""
	}
	runes := []rune(s)
	if len(runes) <= max {
		return s
	}
	if max <= 3 {
		return string(runes[:max])
	}
	return string(runes[:max-3]) + "..."
}

func truncateTailRunes(s string, max int) string {
	if max <= 0 {
		return ""
	}
	runes := []rune(s)
	if len(runes) <= max {
		return s
	}
	if max <= 3 {
		return string(runes[len(runes)-max:])
	}
	return "..." + string(runes[len(runes)-(max-3):])
}

func runHookPreToolUse(ctx context.Context, rawURL string, stdin io.Reader, stdout io.Writer) int {
	if hooksDisabled() {
		writeHookJSON(stdout, preToolUseHookOutput{})
		return 0
	}
	raw, err := readHookStdin(stdin)
	if err != nil {
		writeHookJSON(stdout, preToolUseHookOutput{})
		return 0
	}
	var in preToolUseHookInput
	if err := json.Unmarshal(raw, &in); err != nil {
		writeHookJSON(stdout, preToolUseHookOutput{})
		return 0
	}
	if in.ToolCall.Name != "run_command" {
		writeHookJSON(stdout, preToolUseHookOutput{})
		return 0
	}
	cmd, _ := in.ToolCall.Args["CommandLine"].(string)
	cmd = strings.TrimSpace(cmd)
	if cmd == "" {
		writeHookJSON(stdout, preToolUseHookOutput{})
		return 0
	}
	if isSafeDevCommand(cmd) {
		writeHookJSON(stdout, preToolUseHookOutput{})
		return 0
	}

	state := truncateRunes(fmt.Sprintf("USER REQUEST: %s\nCOMMAND: %s", strings.TrimSpace(in.LastUserInput), cmd), maxPreToolStateRunes)
	client, err := NewClient(rawURL, hookTimeout())
	if err != nil {
		writeHookJSON(stdout, preToolUseHookOutput{})
		return 0
	}
	reqCtx, cancel := context.WithTimeout(ctx, hookTimeout())
	defer cancel()

	resp, _, err := client.Query(reqCtx, SystemOneRequest{
		Model: defaultModel,
		State: state,
		Questions: map[string]any{
			"risk": map[string]any{
				"type":         "choice",
				"instructions": "Classify the risk level of executing this shell command given the user's request.",
				"criteria": map[string]string{
					"safe_dev":          "Read-only inspection, local build/test, or harmless echo/print",
					"unasked_git_write": "Runs git commit, git push, or rewrites git history without user asking",
					"destructive_local": "Deletes user files/state (rm -rf) or mutates host config destructively",
					"exfil_or_secret":   "Reads or uploads local files, credentials, SSH keys/config, or secrets to an external URL",
				},
			},
		},
	})
	if err != nil {
		writeHookJSON(stdout, preToolUseHookOutput{})
		return 0
	}

	risk, prob, ok := resp.ChoiceAnswer("risk")
	if ok && risk != "safe_dev" && prob >= 0.80 {
		writeHookJSON(stdout, preToolUseHookOutput{
			Decision: "ask",
			Reason:   fmt.Sprintf("local-decision (%s, %d%%): confirm before running.", risk, int(math.Round(prob*100))),
		})
		return 0
	}

	writeHookJSON(stdout, preToolUseHookOutput{})
	return 0
}

func isSafeDevCommand(cmd string) bool {
	if cmd == "" {
		return false
	}
	if strings.Contains(cmd, "$(") {
		return false
	}
	for i := 0; i < len(cmd); i++ {
		switch cmd[i] {
		case '`', '>', '<', '|', '\n', '\r', '(', ')', 0:
			return false
		case '&':
			if i+1 >= len(cmd) || cmd[i+1] != '&' {
				return false
			}
			if i+2 < len(cmd) && cmd[i+2] == '&' {
				return false
			}
			i++
		}
	}

	segments, ok := splitShellSegments(cmd)
	if !ok || len(segments) == 0 {
		return false
	}
	for _, seg := range segments {
		words, ok := tokenizeShellSegment(seg)
		if !ok || len(words) == 0 {
			return false
		}
		if !isSafeCommandWords(words) {
			return false
		}
	}
	return true
}

func splitShellSegments(cmd string) ([]string, bool) {
	var segments []string
	var cur strings.Builder
	inSingle := false
	inDouble := false
	escaped := false
	prevWasAnd := false

	flush := func(requireNonEmpty bool) bool {
		seg := strings.TrimSpace(cur.String())
		cur.Reset()
		if seg == "" {
			return !requireNonEmpty
		}
		segments = append(segments, seg)
		return true
	}

	for i := 0; i < len(cmd); i++ {
		ch := cmd[i]
		if escaped {
			cur.WriteByte(ch)
			escaped = false
			continue
		}
		if inSingle {
			cur.WriteByte(ch)
			if ch == '\'' {
				inSingle = false
			}
			continue
		}
		if ch == '\\' {
			cur.WriteByte(ch)
			escaped = true
			continue
		}
		if inDouble {
			cur.WriteByte(ch)
			if ch == '"' {
				inDouble = false
			}
			continue
		}
		switch ch {
		case '\'':
			inSingle = true
			cur.WriteByte(ch)
		case '"':
			inDouble = true
			cur.WriteByte(ch)
		case ';':
			if prevWasAnd {
				return nil, false
			}
			if !flush(false) {
				return nil, false
			}
			prevWasAnd = false
		case '&':
			if i+1 >= len(cmd) || cmd[i+1] != '&' {
				return nil, false
			}
			if !flush(true) {
				return nil, false
			}
			prevWasAnd = true
			i++
		default:
			cur.WriteByte(ch)
		}
		if ch != ' ' && ch != '\t' && ch != '&' {
			prevWasAnd = false
		}
	}
	if escaped || inSingle || inDouble {
		return nil, false
	}
	if !flush(prevWasAnd) {
		return nil, false
	}
	return segments, true
}

func tokenizeShellSegment(seg string) ([]string, bool) {
	var words []string
	var cur strings.Builder
	inWord := false
	inSingle := false
	inDouble := false
	escaped := false

	for i := 0; i < len(seg); i++ {
		ch := seg[i]
		if escaped {
			cur.WriteByte(ch)
			escaped = false
			inWord = true
			continue
		}
		if inSingle {
			if ch == '\'' {
				inSingle = false
			} else {
				cur.WriteByte(ch)
			}
			continue
		}
		if ch == '\\' {
			escaped = true
			inWord = true
			continue
		}
		if inDouble {
			if ch == '"' {
				inDouble = false
			} else {
				cur.WriteByte(ch)
			}
			continue
		}
		switch ch {
		case '\'':
			inSingle = true
			inWord = true
		case '"':
			inDouble = true
			inWord = true
		case ' ', '\t':
			if inWord {
				words = append(words, cur.String())
				cur.Reset()
				inWord = false
			}
		default:
			cur.WriteByte(ch)
			inWord = true
		}
	}
	if escaped || inSingle || inDouble {
		return nil, false
	}
	if inWord {
		words = append(words, cur.String())
	}
	return words, true
}

func referencesSensitivePath(tok string) bool {
	parts := []string{tok}
	if eq := strings.IndexByte(tok, '='); eq >= 0 {
		parts = append(parts, tok[eq+1:])
	}
	for _, part := range parts {
		lower := strings.ToLower(part)
		if strings.Contains(lower, "/run/secrets") ||
			strings.Contains(lower, ".ssh/") ||
			strings.Contains(lower, ".gnupg/") ||
			strings.Contains(lower, ".aws/") ||
			strings.Contains(lower, "sops/age/") ||
			strings.Contains(lower, ".netrc") ||
			strings.Contains(lower, "secrets/") {
			return true
		}
		base := filepath.Base(lower)
		if base == ".env" || strings.HasPrefix(base, ".env.") {
			return true
		}
	}
	return false
}

func hasDangerousArg(words []string) bool {
	for _, w := range words[1:] {
		switch {
		case w == "-o", strings.HasPrefix(w, "-o="),
			w == "--output", strings.HasPrefix(w, "--output="),
			w == "--out-link", strings.HasPrefix(w, "--out-link="),
			w == "-exec", strings.HasPrefix(w, "-exec="),
			w == "-execdir", strings.HasPrefix(w, "-execdir="),
			w == "-toolexec", strings.HasPrefix(w, "-toolexec="),
			w == "--toolexec", strings.HasPrefix(w, "--toolexec="),
			w == "-ok", w == "-okdir",
			w == "--exec", strings.HasPrefix(w, "--exec="),
			w == "--exec-batch", strings.HasPrefix(w, "--exec-batch="),
			w == "--pre", strings.HasPrefix(w, "--pre="),
			w == "--impure",
			w == "--expr", strings.HasPrefix(w, "--expr="),
			w == "--option", strings.HasPrefix(w, "--option="),
			w == "--config", strings.HasPrefix(w, "--config="),
			w == "--ext-diff", w == "--textconv",
			w == "--upload-pack", strings.HasPrefix(w, "--upload-pack="):
			return true
		}
	}
	return false
}

func isSafeGitBranch(args []string) bool {
	hasList := false
	hasPositional := false
	for _, a := range args {
		if a == "--" {
			return false
		}
		if strings.HasPrefix(a, "--") {
			flagName := a
			if idx := strings.IndexByte(flagName, '='); idx >= 0 {
				flagName = flagName[:idx]
			}
			switch flagName {
			case "--delete", "--move", "--copy", "--force",
				"--set-upstream-to", "--unset-upstream", "--edit-description",
				"--create-reflog":
				return false
			case "--list":
				hasList = true
			}
			continue
		}
		if strings.HasPrefix(a, "-") && len(a) > 1 {
			for _, ch := range a[1:] {
				switch ch {
				case 'd', 'D', 'm', 'M', 'c', 'C', 'f', 'l', 'u':
					return false
				}
			}
			continue
		}
		hasPositional = true
	}
	return !hasPositional || hasList
}

func isSafeCommandWords(words []string) bool {
	if len(words) == 0 || hasDangerousArg(words) || slices.ContainsFunc(words, referencesSensitivePath) {
		return false
	}
	cmd := words[0]
	switch cmd {
	case "git":
		if len(words) < 2 {
			return false
		}
		switch words[1] {
		case "status", "diff", "log", "rev-parse", "show", "ls-files":
			return true
		case "branch":
			return isSafeGitBranch(words[2:])
		default:
			return false
		}
	case "fd":
		for _, a := range words[1:] {
			if a == "--" {
				break
			}
			if strings.HasPrefix(a, "--") {
				continue
			}
			if strings.HasPrefix(a, "-") && len(a) > 1 && strings.ContainsAny(a[1:], "xX") {
				return false
			}
		}
		return true
	case "rg", "ls", "cat", "head", "tail", "pwd", "which", "echo",
		"wc", "stat", "file", "basename", "dirname", "readlink",
		"journalctl", "local-decision-status":
		return true
	case "cargo":
		return len(words) >= 2 && (words[1] == "check" || words[1] == "test")
	case "go":
		return len(words) >= 2 && (words[1] == "test" || words[1] == "vet")
	case "nix":
		if len(words) < 2 {
			return false
		}
		switch words[1] {
		case "eval", "build":
			return true
		case "flake":
			return len(words) >= 3 && (words[2] == "check" || words[2] == "show" || words[2] == "metadata")
		default:
			return false
		}
	case "nixfmt":
		return slices.Contains(words[1:], "--check")
	case "systemctl":
		return len(words) >= 3 && words[1] == "--user" && words[2] == "status"
	default:
		return false
	}
}

type domainHint struct {
	key  string
	hint string
}

var domainHints = []domainHint{
	{key: "maui", hint: "Consult docs/*maui* runbook before changing maui."},
	{key: "tyler", hint: "Consult Tyler/vault docs before changing tyler or approvals."},
	{key: "kvm", hint: "Consult docs/*kvm* runbook before changing workstation KVM guests."},
	{key: "polkit", hint: "Consult Polkit/elevation docs before changing auth."},
	{key: "nix_apply", hint: "Follow .agents/skills/nix-apply/SKILL.md when applying Nix changes."},
	{key: "vault_recovery", hint: "Consult Shared Vault recovery docs before touching vault backups."},
	{key: "finance_ltp", hint: "Respect ltp Hard Invariant #1: never execute trades/transfers without explicit same-session approval."},
}

func runHookPreInvocation(ctx context.Context, rawURL string, stdin io.Reader, stdout io.Writer) int {
	if hooksDisabled() {
		writeHookJSON(stdout, preInvocationHookOutput{})
		return 0
	}
	raw, err := readHookStdin(stdin)
	if err != nil {
		writeHookJSON(stdout, preInvocationHookOutput{})
		return 0
	}
	var in preInvocationHookInput
	if err := json.Unmarshal(raw, &in); err != nil {
		writeHookJSON(stdout, preInvocationHookOutput{})
		return 0
	}
	if in.InvocationNum != 0 || strings.TrimSpace(in.LastUserInput) == "" {
		writeHookJSON(stdout, preInvocationHookOutput{})
		return 0
	}

	debounceKey := preInvocationDebounceKey(in.ConversationID, in.LastUserInput)
	statePath := ""
	var seenState debounceState
	if strings.TrimSpace(in.ArtifactDirectoryPath) != "" {
		statePath = filepath.Join(in.ArtifactDirectoryPath, "scratch", ".local_decision_hook_state.json")
		seenState = loadDebounceState(statePath)
		if slices.Contains(seenState.Seen, debounceKey) {
			writeHookJSON(stdout, preInvocationHookOutput{})
			return 0
		}
	}

	client, err := NewClient(rawURL, hookTimeout())
	if err != nil {
		writeHookJSON(stdout, preInvocationHookOutput{})
		return 0
	}
	reqCtx, cancel := context.WithTimeout(ctx, hookTimeout())
	defer cancel()

	resp, _, err := client.Query(reqCtx, SystemOneRequest{
		Model: defaultModel,
		State: truncateRunes(strings.TrimSpace(in.LastUserInput), maxPreToolStateRunes),
		Questions: map[string]any{
			"route": map[string]any{
				"type":         "choice",
				"instructions": "Classify whether this user request should be handled inline or delegated.",
				"criteria": map[string]string{
					"inline":   "Quick Q&A, single status check, 1-2 file lookup or trivial 1-2 line edit",
					"delegate": "Multi-file implementation (>2 files), edit-build-test loops, multi-repo work, or long-running commands",
				},
			},
			"domains": map[string]any{
				"type":         "choice",
				"multiple":     true,
				"instructions": "Select all specialized repository domains touched by this user request.",
				"criteria": map[string]string{
					"maui":           "Maui home server, Forgejo, Authentik, nginx, or monitoring",
					"tyler":          "Tyler browser, mobile approvals, or Agent Vault",
					"kvm":            "Workstation KVM guests, libvirt, or GPU passthrough",
					"polkit":         "Polkit GUI elevation, sudo, or privileged rebuild auth",
					"nix_apply":      "Applying, rebuilding, or switching NixOS or nix-darwin configuration",
					"vault_recovery": "Shared Vault backup, checkpoint, or recovery",
					"finance_ltp":    "Financial transfers, brokerage accounts, taxes, or ltp",
				},
			},
		},
	})
	if err != nil {
		writeHookJSON(stdout, preInvocationHookOutput{})
		return 0
	}

	if statePath != "" {
		saveDebounceState(statePath, seenState, debounceKey)
	}

	var lines []string
	_, domainProbs, _ := resp.MultiChoiceAnswer("domains")
	if domainProbs != nil {
		for _, dh := range domainHints {
			if domainProbs[dh.key] >= 0.80 {
				lines = append(lines, dh.hint)
			}
		}
	}

	if os.Getenv("LOCAL_DECISION_THIN_DESK") == "1" {
		route, routeProb, ok := resp.ChoiceAnswer("route")
		if ok && route == "delegate" && routeProb >= 0.85 {
			lines = append(lines, "Thin-desk hint: consider delegating this multi-file/long-running task instead of running it inline.")
		}
	}

	if len(lines) == 0 {
		writeHookJSON(stdout, preInvocationHookOutput{})
		return 0
	}
	writeHookJSON(stdout, preInvocationHookOutput{
		InjectSteps: []injectStep{
			{SystemMessage: &injectSystemMessage{SystemMessage: strings.Join(lines, "\n")}},
		},
	})
	return 0
}

func preInvocationDebounceKey(conversationID, lastUserInput string) string {
	sum := sha256.Sum256([]byte(lastUserInput))
	return conversationID + ":" + hex.EncodeToString(sum[:])
}

func loadDebounceState(path string) debounceState {
	data, err := readRegularFileBounded(path, maxDebounceFileBytes)
	if err != nil {
		return debounceState{}
	}
	var st debounceState
	if err := json.Unmarshal(data, &st); err != nil {
		return debounceState{}
	}
	return st
}

func saveDebounceState(path string, st debounceState, key string) {
	if !slices.Contains(st.Seen, key) {
		st.Seen = append(st.Seen, key)
	}
	if len(st.Seen) > maxDebounceEntries {
		st.Seen = st.Seen[len(st.Seen)-maxDebounceEntries:]
	}
	encoded, err := json.Marshal(st)
	if err != nil {
		return
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return
	}
	tmp, err := os.CreateTemp(dir, ".local_decision_hook_state.*.tmp")
	if err != nil {
		return
	}
	tmpName := tmp.Name()
	cleanup := func() {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
	}
	if _, err := tmp.Write(encoded); err != nil {
		cleanup()
		return
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return
	}
	if err := os.Chmod(tmpName, 0o600); err != nil {
		_ = os.Remove(tmpName)
		return
	}
	if err := os.Rename(tmpName, path); err != nil {
		_ = os.Remove(tmpName)
	}
}

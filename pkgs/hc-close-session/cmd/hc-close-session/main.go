package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"regexp"
	"slices"
	"strings"
	"time"
)

var safeIdentifierRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`)

type cmdResult struct {
	stdout   string
	stderr   string
	exitCode int
}

type runnerFn func(name string, args ...string) (cmdResult, error)

type hcTerminal struct {
	Address string  `json:"address"`
	State   string  `json:"state"`
	Keep    bool    `json:"keep"`
	Parent  *string `json:"parent"`
}

type hcErrorEnvelope struct {
	Error *struct {
		Kind    string `json:"kind"`
		Message string `json:"message"`
	} `json:"error"`
}

type appTabTerminal struct {
	Terminal string `json:"terminal"`
}

type appTab struct {
	ID        string           `json:"id"`
	Name      string           `json:"name"`
	Terminals []appTabTerminal `json:"terminals"`
}

type appSpace struct {
	Name string   `json:"name"`
	Tabs []appTab `json:"tabs"`
}

type appListOutput struct {
	Spaces []appSpace `json:"spaces"`
}

type closeReport struct {
	ClosedTabs      []string `json:"closedTabs"`
	KilledTerminals []string `json:"killedTerminals"`
	VerifiedGone    []string `json:"verifiedGone"`
	SkippedSelf     []string `json:"skippedSelf"`
}

type stringSliceFlag []string

func (s *stringSliceFlag) String() string {
	return strings.Join(*s, ",")
}

func (s *stringSliceFlag) Set(val string) error {
	val = strings.TrimSpace(val)
	if val == "" {
		return errors.New("empty value not allowed")
	}
	*s = append(*s, val)
	return nil
}

type options struct {
	tabs         []string
	terminals    []string
	forceSelf    bool
	selfTerminal string
	pollInterval time.Duration
	pollTimeout  time.Duration
}

func defaultRunner(name string, args ...string) (cmdResult, error) {
	cmd := exec.Command(name, args...)
	var outBuf, errBuf bytes.Buffer
	cmd.Stdout = &outBuf
	cmd.Stderr = &errBuf
	err := cmd.Run()
	res := cmdResult{
		stdout: outBuf.String(),
		stderr: errBuf.String(),
	}
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			res.exitCode = exitErr.ExitCode()
			return res, err
		}
		res.exitCode = -1
		return res, err
	}
	return res, nil
}

func uniqueSortedValidated(kind string, items []string) ([]string, error) {
	if len(items) == 0 {
		return []string{}, nil
	}
	seen := make(map[string]struct{}, len(items))
	out := make([]string, 0, len(items))
	for _, raw := range items {
		item := strings.TrimSpace(raw)
		if item == "" {
			continue
		}
		if !safeIdentifierRe.MatchString(item) {
			return nil, fmt.Errorf("invalid %s identifier %q", kind, item)
		}
		if _, ok := seen[item]; ok {
			continue
		}
		seen[item] = struct{}{}
		out = append(out, item)
	}
	slices.Sort(out)
	return out, nil
}

func listAppSpaces(run runnerFn) (*appListOutput, error) {
	res, err := run("herdr-app", "ls")
	if err != nil {
		msg := strings.TrimSpace(res.stderr)
		if msg == "" {
			msg = strings.TrimSpace(res.stdout)
		}
		return nil, fmt.Errorf("herdr-app ls failed: %w (%s)", err, msg)
	}
	var parsed appListOutput
	if err := json.Unmarshal([]byte(res.stdout), &parsed); err != nil {
		return nil, fmt.Errorf("parse herdr-app ls JSON: %w", err)
	}
	return &parsed, nil
}

// getCoreTerminal queries the terminal directly from its owning core (`hc get <id>`),
// distinguishing found, explicitly not_found, and transient/unreachable lookup errors.
func getCoreTerminal(run runnerFn, termID string) (*hcTerminal, bool, error) {
	res, err := run("hc", "get", termID)
	if err != nil {
		for _, blob := range []string{res.stdout, res.stderr} {
			var env hcErrorEnvelope
			if json.Unmarshal([]byte(strings.TrimSpace(blob)), &env) == nil && env.Error != nil {
				if env.Error.Kind == "not_found" {
					return nil, false, nil
				}
				return nil, false, fmt.Errorf("hc get %s failed (%s): %s", termID, env.Error.Kind, env.Error.Message)
			}
		}
		msg := strings.TrimSpace(res.stderr)
		if msg == "" {
			msg = strings.TrimSpace(res.stdout)
		}
		return nil, false, fmt.Errorf("hc get %s failed: %w (%s)", termID, err, msg)
	}
	var term hcTerminal
	if err := json.Unmarshal([]byte(res.stdout), &term); err != nil {
		return nil, false, fmt.Errorf("parse hc get %s JSON: %w", termID, err)
	}
	return &term, true, nil
}

func resolveProtectedAncestorChain(selfID string, run runnerFn) (map[string]struct{}, error) {
	protected := make(map[string]struct{})
	cur := strings.TrimSpace(selfID)
	for cur != "" {
		if _, seen := protected[cur]; seen {
			break
		}
		protected[cur] = struct{}{}
		term, found, err := getCoreTerminal(run, cur)
		if err != nil {
			return nil, fmt.Errorf("cannot verify ancestor chain from %q: %w", cur, err)
		}
		if !found {
			// If a declared parent record is missing while walking up from self, fail closed on self-protection.
			if cur != strings.TrimSpace(selfID) {
				return nil, fmt.Errorf("cannot verify complete ancestor chain: parent terminal %q not found", cur)
			}
			break
		}
		if term.Parent == nil {
			break
		}
		cur = strings.TrimSpace(*term.Parent)
	}
	return protected, nil
}

func isAlreadyClosedTabError(res cmdResult) bool {
	combined := strings.ToLower(res.stdout + " " + res.stderr)
	return strings.Contains(combined, "no tab") ||
		strings.Contains(combined, "not found") ||
		strings.Contains(combined, "unknown tab")
}

func closeSessions(opts options, run runnerFn, sleepFn func(time.Duration)) (closeReport, error) {
	report := closeReport{
		ClosedTabs:      []string{},
		KilledTerminals: []string{},
		VerifiedGone:    []string{},
		SkippedSelf:     []string{},
	}

	validTabs, err := uniqueSortedValidated("tab", opts.tabs)
	if err != nil {
		return report, err
	}
	validTerms, err := uniqueSortedValidated("terminal", opts.terminals)
	if err != nil {
		return report, err
	}
	if len(validTabs) == 0 && len(validTerms) == 0 {
		return report, errors.New("at least one terminal ID or --tab ID is required")
	}

	// Self and ancestor-chain guard FIRST via direct `hc get` walks before any destructive operation.
	selfID := strings.TrimSpace(opts.selfTerminal)
	var protected map[string]struct{}
	if selfID != "" && !opts.forceSelf {
		protected, err = resolveProtectedAncestorChain(selfID, run)
		if err != nil {
			return report, err
		}
	}

	targetTabs := make(map[string]struct{}, len(validTabs))
	for _, id := range validTabs {
		targetTabs[id] = struct{}{}
	}
	targetTerms := make(map[string]struct{}, len(validTerms))
	for _, id := range validTerms {
		targetTerms[id] = struct{}{}
	}

	// Only inspect Desktop inventory and close Desktop tabs when explicit --tab targets are given.
	// Implicit tab auto-closure from terminal IDs is intentionally disabled because `herdr-app ls`
	// omits non-terminal viewer panes.
	if len(validTabs) > 0 {
		appState, appErr := listAppSpaces(run)
		if appErr != nil {
			return report, fmt.Errorf("cannot verify explicit --tab targets without herdr-app ls: %w", appErr)
		}
		knownTabs := make(map[string]struct{})
		tabToTerms := make(map[string][]string)
		termToTabs := make(map[string][]string)
		for _, space := range appState.Spaces {
			for _, tab := range space.Tabs {
				knownTabs[tab.ID] = struct{}{}
				for _, t := range tab.Terminals {
					termID := strings.TrimSpace(t.Terminal)
					if termID == "" {
						continue
					}
					tabToTerms[tab.ID] = append(tabToTerms[tab.ID], termID)
					termToTabs[termID] = append(termToTabs[termID], tab.ID)
				}
			}
		}

		for _, tabID := range validTabs {
			if _, exists := knownTabs[tabID]; !exists {
				return report, fmt.Errorf("tab %q not found in herdr-app ls inventory", tabID)
			}
		}

		if len(protected) > 0 && !opts.forceSelf {
			for protID := range protected {
				for _, protTab := range termToTabs[protID] {
					if _, targeted := targetTabs[protTab]; targeted {
						if protID == selfID {
							return report, fmt.Errorf("refusing to close tab %q containing own terminal %q (pass --force-self to override)", protTab, selfID)
						}
						return report, fmt.Errorf("refusing to close tab %q containing ancestor terminal %q of %q (pass --force-self to override)", protTab, protID, selfID)
					}
				}
			}
		}

		for tabID := range targetTabs {
			for _, termID := range tabToTerms[tabID] {
				targetTerms[termID] = struct{}{}
			}
		}
	}

	if len(protected) > 0 && !opts.forceSelf {
		for protID := range protected {
			if _, targeted := targetTerms[protID]; targeted {
				if protID == selfID {
					return report, fmt.Errorf("refusing to close own terminal %q (pass --force-self to override)", selfID)
				}
				return report, fmt.Errorf("refusing to close ancestor terminal %q of %q (pass --force-self to override)", protID, selfID)
			}
		}
	}

	sortedTabs := make([]string, 0, len(targetTabs))
	for tabID := range targetTabs {
		sortedTabs = append(sortedTabs, tabID)
	}
	slices.Sort(sortedTabs)

	for _, tabID := range sortedTabs {
		// Desktop's control parser consumes alternating `--key`, `value` args (not `--key=value`).
		res, closeErr := run("herdr-app", "do", "tab.close", "--id", tabID, "--confirmed", "true")
		if closeErr != nil {
			if isAlreadyClosedTabError(res) {
				continue
			}
			if fresh, freshErr := listAppSpaces(run); freshErr == nil {
				stillExists := false
				for _, sp := range fresh.Spaces {
					for _, tb := range sp.Tabs {
						if tb.ID == tabID {
							stillExists = true
						}
					}
				}
				if !stillExists {
					continue
				}
			}
			detail := strings.TrimSpace(res.stderr)
			if detail == "" {
				detail = strings.TrimSpace(res.stdout)
			}
			return report, fmt.Errorf("herdr-app tab.close %s failed: %w (%s)", tabID, closeErr, detail)
		}
		report.ClosedTabs = append(report.ClosedTabs, tabID)
	}

	sortedTerms := make([]string, 0, len(targetTerms))
	for termID := range targetTerms {
		sortedTerms = append(sortedTerms, termID)
	}
	slices.Sort(sortedTerms)

	// Re-inspect each targeted terminal directly via `hc get`; keep:true terminals stay live after tab.close.
	for _, termID := range sortedTerms {
		term, found, getErr := getCoreTerminal(run, termID)
		if getErr != nil {
			return report, getErr
		}
		if found && term.State == "live" {
			res, killErr := run("hc", "kill", termID)
			if killErr != nil {
				detail := strings.TrimSpace(res.stderr)
				if detail == "" {
					detail = strings.TrimSpace(res.stdout)
				}
				return report, fmt.Errorf("hc kill %s failed: %w (%s)", termID, killErr, detail)
			}
			report.KilledTerminals = append(report.KilledTerminals, termID)
		}
	}

	// Verify every targeted terminal directly against its owning core (`hc get <id>`).
	pollInterval := opts.pollInterval
	if pollInterval <= 0 {
		pollInterval = 150 * time.Millisecond
	}
	pollTimeout := opts.pollTimeout
	if pollTimeout <= 0 {
		pollTimeout = 3 * time.Second
	}
	deadline := time.Now().Add(pollTimeout)
	for {
		var stillLive []string
		var lookupErrs []string
		for _, termID := range sortedTerms {
			term, found, getErr := getCoreTerminal(run, termID)
			if getErr != nil {
				lookupErrs = append(lookupErrs, fmt.Sprintf("%s: %v", termID, getErr))
				continue
			}
			if found && term.State == "live" {
				stillLive = append(stillLive, termID)
			}
		}
		if len(stillLive) == 0 && len(lookupErrs) == 0 {
			report.VerifiedGone = sortedTerms
			return report, nil
		}
		if time.Now().After(deadline) {
			if len(stillLive) > 0 {
				return report, fmt.Errorf("terminals still live in herdr-core after close/kill: %s", strings.Join(stillLive, ", "))
			}
			return report, fmt.Errorf("cannot verify terminal(s) gone from owning core: %s", strings.Join(lookupErrs, "; "))
		}
		sleepFn(pollInterval)
	}
}

func runCLI(args []string, envSelf string, stdout, stderr io.Writer, run runnerFn, sleepFn func(time.Duration)) int {
	fs := flag.NewFlagSet("hc-close-session", flag.ContinueOnError)
	fs.SetOutput(stderr)
	var tabs, terms stringSliceFlag
	var forceSelf bool
	var timeoutMs int
	fs.Var(&tabs, "tab", "Herdr Desktop tab ID to close (repeatable)")
	fs.Var(&terms, "terminal", "herdr-core terminal ID to close and kill if live (repeatable)")
	fs.BoolVar(&forceSelf, "force-self", false, "Allow closing the caller's own HC_TERMINAL_ID or ancestor chain")
	fs.IntVar(&timeoutMs, "timeout-ms", 3000, "Max milliseconds to wait for hc get verification")
	fs.Usage = func() {
		fmt.Fprintf(stderr, "Usage: hc-close-session [--tab <tab-id>]... [--terminal <term-id>]... [term-id...]\n")
		fs.PrintDefaults()
	}
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return 0
		}
		return 2
	}
	terms = append(terms, fs.Args()...)

	report, err := closeSessions(options{
		tabs:         tabs,
		terminals:    terms,
		forceSelf:    forceSelf,
		selfTerminal: envSelf,
		pollInterval: 100 * time.Millisecond,
		pollTimeout:  time.Duration(timeoutMs) * time.Millisecond,
	}, run, sleepFn)
	if err != nil {
		fmt.Fprintf(stderr, "hc-close-session: %v\n", err)
		return 1
	}
	enc := json.NewEncoder(stdout)
	enc.SetIndent("", "  ")
	if err := enc.Encode(report); err != nil {
		fmt.Fprintf(stderr, "hc-close-session: encode output: %v\n", err)
		return 1
	}
	return 0
}

func main() {
	os.Exit(runCLI(os.Args[1:], os.Getenv("HC_TERMINAL_ID"), os.Stdout, os.Stderr, defaultRunner, time.Sleep))
}

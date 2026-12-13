package main

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
)

func setDraft(args []string, depth int) error {
	kind := slices.Index(args, "--spec-type")
	limit := slices.Index(args, "--spec-draft-n-max")
	if depth < 0 || depth > 8 || kind < 0 || limit < 0 || kind+1 >= len(args) || limit+1 >= len(args) || args[kind+1] != "draft-mtp" || args[limit+1] != "2" {
		return fmt.Errorf("expected installed two-token MTP and trial depth 0..8")
	}
	if depth == 0 {
		args[kind+1] = "none"
	} else {
		args[limit+1] = strconv.Itoa(depth)
	}
	return nil
}

// Pin the model and library to the live calibrated Swift service. Its
// per-unit environment is not inherited by the transient server.
func (o options) mtpTrials(ctx context.Context) error {
	if o.pairs != 0 || o.swift != "" || o.router != "" || o.experts != 8 || o.alpha || o.single || o.syncVK || o.hip != "" || o.driver != "" || o.direct {
		return fmt.Errorf("MTP tests require the installed Swift configuration alone")
	}
	args, err := activeArgs()
	if err != nil {
		return err
	}
	m := slices.Index(args, "--model")
	if m < 0 || m+1 >= len(args) || filepath.Base(filepath.Dir(args[m+1])) != swiftVariant {
		return fmt.Errorf("expected installed Swift weights")
	}
	o.swift = filepath.Dir(args[m+1])
	pid, err := mainPID(normal)
	if err != nil {
		return err
	}
	env, err := os.ReadFile("/proc/" + pid + "/environ")
	if err != nil {
		return err
	}
	vars := strings.Split(string(env), "\x00")
	if !slices.Contains(vars, "LLAMA_QWEN4_K=10") || !slices.Contains(vars, "LLAMA_QWEN4_ALPHA=1") {
		return fmt.Errorf("expected calibrated K=10")
	}
	maps, err := os.ReadFile("/proc/" + pid + "/maps")
	if err != nil {
		return err
	}
	for line := range strings.SplitSeq(string(maps), "\n") {
		if strings.HasSuffix(line, "-llama-token-alpha-b13171/lib/libllama.so.1") {
			o.router = filepath.Dir(filepath.Dir(strings.Fields(line)[5]))
			break
		}
	}
	if o.router == "" {
		return fmt.Errorf("missing active calibration library")
	}
	o.mtpTrial = true
	o.experts = 10
	o.alpha = true
	depths := []int{o.draft}
	if o.sweep {
		if o.draft != -1 || o.all || o.reason != "" || o.extended || o.suite {
			return fmt.Errorf("use -mtp-sweep with -rounds alone")
		}
		depths = []int{2, 0, 1, 3, 4, 6, 2}
	}
	for _, d := range depths {
		current, err := activeArgs()
		if err != nil {
			return err
		}
		if !slices.Equal(current, args) {
			return fmt.Errorf("installed service changed during sweep")
		}
		o.draft = d
		fmt.Printf("MTP depth=%d\n", d)
		if err := o.run(ctx); err != nil {
			return err
		}
	}
	return nil
}

func verifyDraftStats(depth, drafts, accepted int, millis float64) error {
	if millis <= 0 || drafts < 0 || accepted < 0 || accepted > drafts || (depth == 0) != (drafts == 0) {
		return fmt.Errorf("inconsistent decoding statistics for depth %d: %d accepted of %d drafts in %.2f ms", depth, accepted, drafts, millis)
	}
	return nil
}

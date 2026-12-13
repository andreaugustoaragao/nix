package main

import (
	"context"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
)

type tuning struct {
	split        string
	batch, micro int
}

func (o *options) tune(args []string) ([]string, error) {
	if o.profile == "" && o.feedback == "" {
		return args, nil
	}
	split := slices.Index(args, "--tensor-split")
	if split < 0 || split+1 >= len(args) || args[split+1] != "92,8" {
		return nil, fmt.Errorf("expected workstation split 92,8")
	}
	settings, ok := map[string]tuning{
		"control":  {"92,8", 2048, 512},
		"balanced": {"84,16", 2048, 512},
		"primary":  {"95,5", 2048, 512},
		"small":    {"92,8", 1024, 512},
		"micro":    {"92,8", 2048, 256},
		"large":    {"92,8", 4096, 512},
		"wide":     {"92,8", 2048, 1024},
		"combined": {"95,5", 2048, 1024},
		"feedback": {"92,8", 2048, 512},
	}[o.profile]
	if !ok || !o.mtpTrial || o.sweep || o.draft != 2 || slices.Contains(args, "--batch-size") || slices.Contains(args, "--ubatch-size") {
		return nil, fmt.Errorf("select one supported profile with -mtp-depth 2")
	}
	if o.feedback != "" {
		lib, err := filepath.EvalSymlinks(o.feedback)
		if err != nil {
			return nil, err
		}
		if filepath.Dir(lib) != "/nix/store" || !strings.HasSuffix(lib, "-llama-feedback-b13171") || o.profile != "control" && o.profile != "feedback" {
			return nil, fmt.Errorf("expected b13171 feedback package and control or feedback profile")
		}
		if _, err := os.Stat(lib + "/lib/libllama-common.so.1"); err != nil {
			return nil, err
		}
		o.feedback = lib
	}
	if o.profile == "feedback" {
		if o.feedback == "" {
			return nil, fmt.Errorf("feedback profile requires -feedback-lib")
		}
		if err := setDraft(args, 3); err != nil {
			return nil, err
		}
	}
	args[split+1] = settings.split
	fmt.Printf("profile=%s split=%s batch=%d ubatch=%d\n", o.profile, settings.split, settings.batch, settings.micro)
	return append(args, "--batch-size", strconv.Itoa(settings.batch), "--ubatch-size", strconv.Itoa(settings.micro)), nil
}

func prefillChecks(ctx context.Context, c *http.Client) error {
	for _, code := range []string{"FAWN-7924", "MINT-5843"} {
		p := "The verification code is " + code + ". " + strings.Repeat("This is a filler sentence. ", 1360) + "What was the verification code? Return just the code."
		r, err := sample(ctx, c, p, 32)
		if err != nil {
			return err
		}
		if strings.TrimSpace(r.Content) != code || r.Timings.PromptTokens < 8100 || r.Timings.PromptMS <= 0 {
			return fmt.Errorf("prefill retrieval failed: %d tokens, %q", r.Timings.PromptTokens, r.Content)
		}
		fmt.Printf("prefill=%d tokens ms=%.1f rate=%.1f\n", r.Timings.PromptTokens, r.Timings.PromptMS, 1000*float64(r.Timings.PromptTokens)/r.Timings.PromptMS)
	}
	return nil
}

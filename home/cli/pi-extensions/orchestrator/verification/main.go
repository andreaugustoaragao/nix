package main

import (
	"context"
	"crypto/sha256"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const jarURL = "https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar"
const digest = "936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88"

func loadTLC() ([]byte, error) {
	path := os.Getenv("TLA2TOOLS")
	download := path == ""
	if download {
		cache, err := os.UserCacheDir()
		if err != nil {
			return nil, err
		}
		path = filepath.Join(cache, "network-verification", "tla2tools-1.7.4.jar")
	}
	data, err := os.ReadFile(path)
	if os.IsNotExist(err) && download {
		client := http.Client{Timeout: 45 * time.Second}
		res, err := client.Get(jarURL)
		if err != nil {
			return nil, err
		}
		defer res.Body.Close()
		if res.StatusCode != http.StatusOK {
			return nil, fmt.Errorf("TLC download: %s", res.Status)
		}
		data, err = io.ReadAll(io.LimitReader(res.Body, 4<<20))
		if err != nil {
			return nil, err
		}
		if fmt.Sprintf("%x", sha256.Sum256(data)) != digest {
			return nil, fmt.Errorf("downloaded TLC failed checksum")
		}
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			return nil, err
		}
		if err := os.WriteFile(path, data, 0600); err != nil {
			return nil, err
		}
	} else if err != nil {
		return nil, err
	}
	if fmt.Sprintf("%x", sha256.Sum256(data)) != digest {
		return nil, fmt.Errorf("use pinned TLC 1.7.4 for TLA2TOOLS or remove corrupt cache %s", path)
	}
	return data, nil
}

type checkCase struct{ model, mode, violation string }

var cases = []checkCase{
	{"Orchestrator", "fixed", ""},
	{"Orchestrator", "midturn_flip", "NoMidTurnPhaseFlip"},
	{"Orchestrator", "budget_overflow", "BoundedHandoffs"},
	{"EvidenceGate", "evidence", ""},
	{"EvidenceGate", "missing", "NoMissingCheck"},
	{"EvidenceGate", "failed", "NoFailedCheck"},
	{"EvidenceGate", "blocked", "NoBlockedCheck"},
	{"EvidenceGate", "keep_after_edit", "FreshEvidence"},
	{"EvidenceGate", "late_result", "FreshEvidence"},
	{"EvidenceGate", "mixed_deploy", "IsolatedDeployment"},
	{"EvidenceGate", "skip_ts", "ExtensionBuilt"},
	{"EvidenceGate", "startup", "RuntimeAccepted"},
	{"EvidenceGate", "no_probe", "ReplacementNeedsProbe"},
	{"EvidenceGate", "ignore_deploy_failure", "DeploymentSucceeded"},
	{"EvidenceGate", "status_only", "SubstantiveReview"},
	{"EvidenceGate", "skip_on_resume", "ReviewPreserved"},
	{"EvidenceGate", "unreviewable_review", "ReviewRequiresWork"},
	{"EvidenceGate", "deny_deploy", "GoodEvidenceUsable"},
	{"EvidenceGate", "shadow_route", "ShadowIndependent"},
	{"Recovery", "recovery", ""},
	{"Recovery", "skip_after_repair", "RuntimeReviewed"},
	{"Recovery", "clear_on_steer", "SteeringPreserved"},
	{"Recovery", "replace_on_steer", "SteeringPreserved"},
	{"Recovery", "empty_fallback", "NoWorkPauses"},
	{"Recovery", "free_repair", "RepairAccounting"},
	{"Recovery", "double_charge", "RepairAccounting"},
	{"Recovery", "charge_resume", "RepairAccounting"},
	{"Recovery", "mixed_recheck", "RecheckOnlyStale"},
	{"Recovery", "repeat_recheck", "BoundedRechecks"},
	{"Recovery", "deny_recheck", "RecheckAvailable"},
}

// Pinned TLC exits 12 on a safety violation. Match the entire diagnostic,
// not identifiers mentioned in traces, parse errors or other invariants.
func expectedResult(exit int, output, violation string) bool {
	var completed, violated bool
	for line := range strings.SplitSeq(output, "\n") {
		line = strings.TrimSuffix(line, "\r")
		switch line {
		case "Model checking completed. No error has been found.":
			completed = true
		case "Error: Invariant " + violation + " is violated.",
			"Error: Invariant " + violation + " is violated by the initial state:":
			if violated {
				return false
			}
			violated = true
		case "Error: The behavior up to this point is:":
			if !violated {
				return false
			}
		default:
			if strings.HasPrefix(line, "Error:") {
				return false
			}
		}
	}
	if violation == "" {
		return exit == 0 && completed && !violated
	}
	return exit == 12 && violated && !completed
}

func (tc checkCase) run(root string) error {
	dir := filepath.Join(root, tc.mode)
	if err := os.Mkdir(dir, 0700); err != nil {
		return err
	}
	spec := tc.model + ".tla"
	model, err := os.ReadFile(spec)
	if err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(dir, spec), model, 0600); err != nil {
		return err
	}
	cfg := tc.mode + ".cfg"
	switch tc.model {
	case "EvidenceGate":
		cfg = "evidence.cfg"
	case "Recovery":
		cfg = "recovery.cfg"
	}
	config, err := os.ReadFile(cfg)
	if err != nil {
		return err
	}
	if tc.model != "Orchestrator" && tc.violation != "" {
		config = []byte(strings.Replace(string(config), `Bug = "fixed"`, `Bug = "`+tc.mode+`"`, 1))
	}
	if err := os.WriteFile(filepath.Join(dir, "run.cfg"), config, 0600); err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "java", "-XX:+UseParallelGC", "-XX:TieredStopAtLevel=1", "-Xmx256m",
		"-Djava.io.tmpdir=.", "-cp", "../tlc.jar", "tlc2.TLC", "-workers", "1", "-fp", "0", "-seed", "1",
		"-cleanup", "-config", "run.cfg", spec)
	cmd.Dir = dir
	out, err := cmd.CombinedOutput()
	if ctx.Err() != nil {
		return fmt.Errorf("%s: %w\n%s", tc.mode, ctx.Err(), out)
	}
	if cmd.ProcessState == nil {
		return fmt.Errorf("%s: starting TLC: %w", tc.mode, err)
	}
	if !expectedResult(cmd.ProcessState.ExitCode(), string(out), tc.violation) {
		return fmt.Errorf("%s: unexpected TLC result (expected violation %q): %v\n%s", tc.mode, tc.violation, err, out)
	}
	return nil
}

func check() error {
	data, err := loadTLC()
	if err != nil {
		return err
	}
	dir, err := os.MkdirTemp("", "orchestrator-tla-*")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	if err := os.WriteFile(filepath.Join(dir, "tlc.jar"), data, 0600); err != nil {
		return err
	}
	// Isolate TLC's state and module extraction per case. Bound concurrent
	// JVMs and report in declaration order regardless of scheduling.
	errs := make([]error, len(cases))
	slots := make(chan struct{}, 3)
	var wg sync.WaitGroup
	for i, tc := range cases {
		slots <- struct{}{}
		wg.Add(1)
		go func() {
			defer wg.Done()
			errs[i] = tc.run(dir)
			<-slots
		}()
	}
	wg.Wait()
	for i, tc := range cases {
		if errs[i] != nil {
			return errs[i]
		}
		if tc.violation == "" {
			fmt.Printf("PASS %s\n", tc.mode)
		} else {
			fmt.Printf("REPLAYED %s -> %s\n", tc.mode, tc.violation)
		}
	}
	return nil
}

func main() {
	if err := check(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

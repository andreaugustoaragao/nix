package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"time"
)

const normal = "local-llm.service"
const trial = "llm-stability.service"
const base = "http://127.0.0.1:8080"

type slot struct {
	Busy *bool `json:"is_processing"`
	Size int   `json:"n_ctx"`
}

func request(ctx context.Context, c *http.Client, path string, body any, dst any) error {
	method := "GET"
	var data []byte
	if body != nil {
		method = "POST"
		var err error
		data, err = json.Marshal(body)
		if err != nil {
			return err
		}
	}
	r, err := http.NewRequestWithContext(ctx, method, base+path, bytes.NewReader(data))
	if err != nil {
		return err
	}
	r.Header.Set("Content-Type", "application/json")
	resp, err := c.Do(r)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return fmt.Errorf("%s: %s %s", path, resp.Status, b)
	}
	return json.NewDecoder(resp.Body).Decode(dst)
}

func check(ctx context.Context, c *http.Client, idle bool) error {
	var slots []slot
	if err := request(ctx, c, "/slots", nil, &slots); err != nil {
		return err
	}
	if len(slots) != 4 {
		return fmt.Errorf("expected 4 slots, got %d", len(slots))
	}
	for _, s := range slots {
		if s.Size != 262144 || s.Busy == nil {
			return errors.New("unexpected context or slot metadata")
		}
		if idle && *s.Busy {
			return errors.New("local LLM busy, refusing to interrupt requests")
		}
	}
	return nil
}

func ready(ctx context.Context, c *http.Client) error {
	ctx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	for {
		err := check(ctx, c, false)
		if err == nil {
			return nil
		}
		select {
		case <-ctx.Done():
			return fmt.Errorf("readiness: %w (%v)", ctx.Err(), err)
		case <-time.After(500 * time.Millisecond):
		}
	}
}

func command(name string, args ...string) (string, error) {
	b, err := exec.Command(name, args...).CombinedOutput()
	if err != nil {
		return "", fmt.Errorf("%s: %w: %s", name, err, b)
	}
	return strings.TrimSpace(string(b)), nil
}

func arguments(orig []string, socket string, single bool) ([]string, error) {
	if len(orig) == 0 || filepath.Base(orig[0]) != "llama-server" || !filepath.IsAbs(orig[0]) {
		return nil, errors.New("unexpected server executable")
	}
	a := slices.Clone(orig)
	for key, want := range map[string]string{"--host": "127.0.0.1", "--port": "8080", "--ctx-size": "262144", "--device": "Vulkan1,Vulkan2", "--tensor-split": "92,8", "--spec-type": "draft-mtp", "--spec-draft-n-max": "2"} {
		i := slices.Index(a, key)
		if i < 0 || i+1 >= len(a) || a[i+1] != want || slices.Contains(a[i+1:], key) {
			return nil, fmt.Errorf("expected stable workstation setting %s %s", key, want)
		}
	}
	a[slices.Index(a, "--host")+1] = socket
	if single {
		a[slices.Index(a, "--device")+1] = "Vulkan1"
		i := slices.Index(a, "--tensor-split")
		a = append(slices.Delete(a, i, i+2), "--batch-size", "1024", "--ubatch-size", "256")
	}
	return a, nil
}

func mainPID(unit string) (string, error) {
	return command("systemctl", "--user", "show", unit, "-p", "MainPID", "--value")
}

func activeArgs() ([]string, error) {
	pid, err := mainPID(normal)
	if err != nil {
		return nil, err
	}
	b, err := os.ReadFile("/proc/" + pid + "/cmdline")
	if err != nil {
		return nil, err
	}
	return strings.Split(strings.TrimSuffix(string(b), "\x00"), "\x00"), nil
}

type options struct {
	pairs                      int
	direct                     bool
	scores                     *[]score
	all                        bool
	router                     string
	experts                    int
	alpha, suite               bool
	single, syncVK, extended   bool
	driver, hip, swift, reason string
	rounds                     int
}

func main() {
	var o options
	flag.IntVar(&o.pairs, "compare", 0, "number of alternating paired 200-task comparisons against stock")
	flag.BoolVar(&o.direct, "direct", false, "disable thinking on candidate holdout requests")
	flag.BoolVar(&o.all, "holdout", false, "run the 200 new high-effort tasks")
	flag.StringVar(&o.router, "router", "", "Nix llama-token-alpha output for routing trials")
	flag.IntVar(&o.experts, "experts", 8, "active routed experts (6, 8, 10, 12, 16)")
	flag.BoolVar(&o.alpha, "alpha", false, "normalize routed weights using top-eight probability mass")
	flag.BoolVar(&o.suite, "suite", false, "include additional code, Portuguese, JSON and math tasks")
	flag.BoolVar(&o.single, "single", false, "test the R9700 alone (experimental)")
	flag.BoolVar(&o.syncVK, "sync", false, "disable asynchronous Vulkan execution for this trial")
	flag.StringVar(&o.driver, "icd", "", "absolute path of a Nix store RADV x86_64 ICD manifest")
	flag.StringVar(&o.hip, "rocm", "", "path to the Nix ROCm llama-server for an R9700-only trial")
	flag.StringVar(&o.swift, "swift", "", "directory containing Swift Q4_K_XL GGUF shards and BF16 projector")
	flag.StringVar(&o.reason, "reasoning", "", "score twelve exact-answer tasks at high or xhigh effort")
	flag.BoolVar(&o.extended, "extended", false, "also check vision, concurrency and 250k-token retrieval")
	flag.IntVar(&o.rounds, "rounds", 10, "number of coding and prose rounds")
	flag.Parse()
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	run := o.run
	if o.pairs != 0 {
		run = o.compare
	}
	if err := run(ctx); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func (o options) run(ctx context.Context) (err error) {
	if o.direct && !o.all {
		return errors.New("-direct requires -holdout or -compare")
	}
	o.single = o.single || o.hip != ""
	if o.suite && o.reason == "" {
		return errors.New("-suite requires -reasoning high or xhigh")
	}
	if o.reason != "" && o.reason != "high" && o.reason != "xhigh" {
		return errors.New("reasoning must be high or xhigh")
	}
	if o.rounds < 1 || o.rounds > 40 || flag.NArg() != 0 {
		return errors.New("expected 1-40 rounds and no positional arguments")
	}
	original, err := activeArgs()
	if err != nil {
		return err
	}
	dir, err := os.MkdirTemp("", "llm-stability-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	socket := filepath.Join(dir, "server.sock")
	args, err := arguments(original, socket, o.single)
	if err != nil {
		return err
	}
	if o.swift != "" {
		if err = swiftModel(args, o.swift); err != nil {
			return err
		}
	}
	ctl, err := exec.LookPath("systemctl")
	if err != nil {
		return err
	}
	// systemd owns restoration even if the benchmark client is killed.
	opts := []string{
		"--user", "--collect", "--unit=" + trial, "--service-type=exec",
		"-p", "Conflicts=" + normal, "-p", "After=" + normal,
		"-p", "ExecStopPost=" + ctl + " --user --no-block start " + normal,
		"-p", "RuntimeMaxSec=15min", "-p", "TimeoutStopSec=15s",
		"-p", "LimitCORE=0",
	}
	if o.all {
		opts[slices.Index(opts, "RuntimeMaxSec=15min")] = "RuntimeMaxSec=35min"
	}
	env, err := o.routerEnv(args[0])
	if err != nil {
		return err
	}
	opts = append(opts, env...)
	if o.hip != "" {
		if o.syncVK || o.driver != "" {
			return errors.New("ROCm cannot be combined with Vulkan options")
		}
		o.hip, err = filepath.EvalSymlinks(o.hip)
		if err != nil {
			return err
		}
		if !strings.HasPrefix(o.hip, "/nix/store/") || !strings.HasSuffix(o.hip, "-llama-cpp-rocm-b13171/bin/llama-server") {
			return errors.New("expected the llama-cpp-rocm b13171 Nix package")
		}
		devices, e := command("env", "-u", "HSA_OVERRIDE_GFX_VERSION", "ROCR_VISIBLE_DEVICES=0", o.hip, "--list-devices")
		if e != nil {
			return e
		}
		if !strings.Contains(devices, "ROCm0: AMD Radeon AI PRO R9700") || strings.Contains(devices, "ROCm1:") {
			return fmt.Errorf("expected isolated R9700, got %s", devices)
		}
		fmt.Println(devices)
		args[0] = o.hip
		args[slices.Index(args, "--device")+1] = "ROCm0"
		opts = append(opts, "-p", "UnsetEnvironment=HSA_OVERRIDE_GFX_VERSION", "--setenv=ROCR_VISIBLE_DEVICES=0")
	} else {
		opts = append(opts, "--setenv=AMD_VULKAN_ICD=RADV")
	}
	if o.syncVK {
		opts = append(opts, "--setenv=GGML_VK_DISABLE_ASYNC=1")
	}
	if o.driver != "" {
		o.driver, err = filepath.EvalSymlinks(o.driver)
		if err != nil {
			return err
		}
		if !strings.HasPrefix(o.driver, "/nix/store/") || filepath.Base(o.driver) != "radeon_icd.x86_64.json" {
			return errors.New("expected Nix store RADV manifest")
		}
		opts = append(opts, "--setenv=VK_DRIVER_FILES="+o.driver)
	}
	live := &http.Client{Timeout: 5 * time.Second}
	if err = check(ctx, live, true); err != nil {
		return err
	}
	started := time.Now()
	if _, err = command("systemd-run", append(opts, args...)...); err != nil {
		return err
	}
	defer func() {
		// StopPost also runs after startup failure, timeout or GPU crash.
		_, _ = command("systemctl", "--user", "stop", trial)
		if e := ready(context.Background(), live); e != nil {
			err = errors.Join(err, fmt.Errorf("restoration failed: %w", e))
			return
		}
		restored, e := activeArgs()
		if e != nil || !slices.Equal(original, restored) {
			err = errors.Join(err, errors.New("restored service arguments differ"))
			return
		}
		fmt.Println("restored local-llm.service, four 262144-token slots")
	}()
	c := &http.Client{Timeout: 45 * time.Second, Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", socket)
	}}}
	defer c.CloseIdleConnections()
	fmt.Printf("single=%t sync=%t icd=%q rounds=%d server=%s\n", o.single, o.syncVK, o.driver, o.rounds, args[0])
	if err = ready(ctx, c); err != nil {
		return err
	}
	pid, err := mainPID(trial)
	if err != nil {
		return err
	}
	maps, err := os.ReadFile("/proc/" + pid + "/maps")
	if err != nil {
		return err
	}
	path, err := loadedDriver(string(maps))
	if o.hip != "" {
		path, err = hipDriver(string(maps), filepath.Dir(o.hip))
	}
	if err != nil {
		return err
	}
	fmt.Printf("trial PID %s driver %s\n", pid, path)
	if o.router != "" && !strings.Contains(string(maps), o.router+"/lib/libllama.so.1\n") {
		return errors.New("trial did not load the selected router")
	}
	if o.driver != "" && !strings.HasPrefix(path, strings.Split(o.driver, "/share/vulkan/")[0]+"/lib/") {
		return errors.New("selected ICD did not load the requested driver")
	}
	err = benchmark(ctx, c, o.rounds)
	if err == nil && o.all {
		if o.scores == nil {
			o.scores = new([]score)
		}
		offset := len(*o.scores)
		err = runHoldout(ctx, c, o.scores, o.direct)
		if err == nil {
			var t totals
			t, err = summarize((*o.scores)[offset:])
			fmt.Printf("summary=%+v correct/min=%.2f\n", t, t.rate())
		}
	}
	if err == nil && o.reason != "" {
		problems := questions
		if o.suite {
			problems = slices.Concat(questions, extraTasks)
		}
		err = reasoningChecks(ctx, c, o.reason, problems)
	}
	if err == nil && o.extended {
		err = extendedChecks(ctx, c)
	}
	if err != nil {
		fmt.Fprintf(os.Stderr, "Check kernel messages for PID %s with journalctl -k --since @%d\n", pid, started.Unix())
	}
	return err
}

func hipDriver(maps, bin string) (string, error) {
	if !strings.Contains(maps, bin+"/libggml-hip.so\n") {
		return "", errors.New("trial did not load the requested HIP backend")
	}
	for line := range strings.SplitSeq(maps, "\n") {
		if strings.Contains(line, "/libamdhip64.so.") {
			return line[strings.Index(line, "/"):], nil
		}
	}
	return "", errors.New("trial did not load the HIP runtime")
}

func loadedDriver(maps string) (string, error) {
	for line := range strings.SplitSeq(maps, "\n") {
		if strings.HasSuffix(line, "/libvulkan_radeon.so") {
			return line[strings.Index(line, "/"):], nil
		}
	}
	return "", errors.New("trial has no mapped RADV driver")
}

func swiftModel(args []string, dir string) error {
	dir, err := filepath.Abs(dir)
	if err != nil {
		return err
	}
	const stem = "Swift-Qwen4-35B-A3B-Q4_K_XL-0000"
	for _, name := range []string{stem + "1-of-00002.gguf", stem + "2-of-00002.gguf", "mmproj-BF16.gguf"} {
		p := filepath.Join(dir, name)
		st, err := os.Stat(p)
		if err != nil {
			return err
		}
		if !st.Mode().IsRegular() || st.Size() == 0 {
			return fmt.Errorf("invalid model file %s", p)
		}
		if _, err := os.Stat(p + ".aria2"); !os.IsNotExist(err) {
			return fmt.Errorf("unfinished download %s", p)
		}
	}
	for k, v := range map[string]string{"--model": stem + "1-of-00002.gguf", "--mmproj": "mmproj-BF16.gguf"} {
		i := slices.Index(args, k)
		if i < 0 || i+1 >= len(args) {
			return fmt.Errorf("missing %s", k)
		}
		args[i+1] = filepath.Join(dir, v)
	}
	fmt.Println("Swift Q4_K_XL", dir)
	return nil
}

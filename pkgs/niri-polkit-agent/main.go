package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"syscall"
	"time"
)

type config struct {
	AgentBin     string
	InitialDelay time.Duration
	MaxDelay     time.Duration
	MaxAttempts  int
	ResetAfter   time.Duration
}

type sleepFunc func(context.Context, time.Duration) bool

func defaultSleep(ctx context.Context, d time.Duration) bool {
	if d <= 0 {
		return ctx.Err() == nil
	}
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return true
	}
}

func runOnce(ctx context.Context, agentBin string, stdout, stderr io.Writer) (int, bool, error) {
	cmd := exec.Command(agentBin)
	cmd.Stdout = stdout
	cmd.Stderr = stderr
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		return 1, ctx.Err() != nil, err
	}

	waitDone := make(chan error, 1)
	go func() {
		waitDone <- cmd.Wait()
	}()

	var waitErr error
	cancelled := false
	select {
	case waitErr = <-waitDone:
	case <-ctx.Done():
		cancelled = true
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGTERM)
		timer := time.NewTimer(2 * time.Second)
		select {
		case waitErr = <-waitDone:
			timer.Stop()
		case <-timer.C:
			_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
			waitErr = <-waitDone
		}
	}

	if cancelled {
		return 0, true, nil
	}
	if waitErr == nil {
		return 0, false, nil
	}
	var exitErr *exec.ExitError
	if errors.As(waitErr, &exitErr) {
		return exitErr.ExitCode(), false, nil
	}
	return 1, false, waitErr
}

func supervise(ctx context.Context, cfg config, stdout, stderr io.Writer, sleepFn sleepFunc) int {
	if cfg.AgentBin == "" {
		fmt.Fprintln(stderr, "niri-polkit-agent: missing -agent binary path")
		return 2
	}
	if cfg.MaxAttempts <= 0 {
		cfg.MaxAttempts = 10
	}
	if cfg.InitialDelay <= 0 {
		cfg.InitialDelay = time.Second
	}
	if cfg.MaxDelay < cfg.InitialDelay {
		cfg.MaxDelay = cfg.InitialDelay
	}

	delay := cfg.InitialDelay
	failures := 0

	for {
		start := time.Now()
		rc, cancelled, err := runOnce(ctx, cfg.AgentBin, stdout, stderr)
		if cancelled || rc == 0 {
			return 0
		}
		if err != nil {
			fmt.Fprintf(stderr, "niri-polkit-agent: start failed: %v\n", err)
		}

		if cfg.ResetAfter > 0 && time.Since(start) >= cfg.ResetAfter {
			failures = 0
			delay = cfg.InitialDelay
		}

		failures++
		if failures >= cfg.MaxAttempts {
			fmt.Fprintf(stderr, "niri-polkit-agent: giving up after %d consecutive failures (last exit %d)\n", failures, rc)
			return rc
		}

		fmt.Fprintf(stderr, "niri-polkit-agent: agent exited %d; retrying in %s (attempt %d/%d)\n", rc, delay, failures, cfg.MaxAttempts)
		if !sleepFn(ctx, delay) {
			return 0
		}

		delay *= 2
		if delay > cfg.MaxDelay {
			delay = cfg.MaxDelay
		}
	}
}

func main() {
	var cfg config
	flag.StringVar(&cfg.AgentBin, "agent", "", "Path to polkit agent binary")
	flag.DurationVar(&cfg.InitialDelay, "initial-delay", time.Second, "Initial retry backoff")
	flag.DurationVar(&cfg.MaxDelay, "max-delay", 30*time.Second, "Maximum retry backoff")
	flag.IntVar(&cfg.MaxAttempts, "max-attempts", 10, "Maximum consecutive quick failures before exiting")
	flag.DurationVar(&cfg.ResetAfter, "reset-after", 5*time.Second, "Uptime threshold that resets consecutive failure backoff")
	flag.Parse()

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGHUP, syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	os.Exit(supervise(ctx, cfg, os.Stdout, os.Stderr, defaultSleep))
}

package main

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"
)

const (
	minDaily    = 5
	minBaseline = 15
	minDrop     = 10 // percentage points, not percent of the baseline
)

// Keep desktop notifications short and independent of log contents. Never
// compare a day with a baseline containing that same day.
func (h *scoreHistory) regressions() (text string, alerts []string) {
	day, base := summarize(h[:1]), summarize(h[1:8])
	var b strings.Builder
	fmt.Fprintf(&b, "\n## Regression alerts\n\nReport day vs %s – %s. Alert at a drop of at least %d percentage points with ≥%d daily and ≥%d baseline samples.\n\n", h[7].Date, h[1].Date, minDrop, minDaily, minBaseline)
	check := func(name string, n, prior int, now, before float64) {
		if n < minDaily || prior < minBaseline {
			fmt.Fprintf(&b, "- %s: insufficient samples (%d vs %d).\n", name, n, prior)
			return
		}
		delta := now - before
		line := fmt.Sprintf("%s: %.1f%% vs %.1f%% (%+.1f pp; n=%d vs %d)", name, now, before, delta, n, prior)
		if delta <= -minDrop+1e-9 {
			alerts = append(alerts, line)
			line = "**Regression** — " + line
		}
		fmt.Fprintf(&b, "- %s.\n", line)
	}
	percent := func(n, total int) float64 { return 100 * float64(n) / float64(max(1, total)) }
	check("Final check evidence coverage (passed or failed vs all declared checks)", day.checks, base.checks, percent(day.evidenced, day.checks), percent(base.evidenced, base.checks))
	check("Executed final check pass rate (excludes missing and blocked)", day.evidenced, base.evidenced, percent(day.passed, day.evidenced), percent(base.passed, base.evidenced))
	cache := func(name string, a, z TransitionSummary) {
		if a.Input+a.CacheRead+a.CacheWrite == 0 || z.Input+z.CacheRead+z.CacheWrite == 0 {
			fmt.Fprintf(&b, "- %s: insufficient token data.\n", name)
			return
		}
		check(name, a.Count, z.Count, a.CacheHitPct, z.CacheHitPct)
	}
	cache("Executor entry cache", day.entry, base.entry)
	cache("Planner return cache", day.back, base.back)
	return b.String(), alerts
}

// Serialize timer and manual retries, and only mark a notification delivered
// after the OS accepted it. The marker contains no session data.
func notifyOnce(dir, date string, alerts []string, send func(string, string) error) error {
	if len(alerts) == 0 {
		return nil
	}
	lock, err := os.OpenFile(filepath.Join(dir, ".notify.lock"), os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return err
	}
	defer lock.Close()
	if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_EX); err != nil {
		return err
	}
	marker := ".notified-" + date
	if _, err := os.Stat(filepath.Join(dir, marker)); err == nil {
		return nil
	} else if !os.IsNotExist(err) {
		return err
	}
	if err := send("Pi Orchestrator · "+date, strings.Join(alerts, "\n")); err != nil {
		return err
	}
	return writeCard(dir, marker, []byte(date+"\n"))
}

func desktopAlert(title, body string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	var cmd *exec.Cmd
	if runtime.GOOS == "darwin" {
		cmd = exec.CommandContext(ctx, "/usr/bin/osascript", "-e", "on run argv", "-e", "display notification (item 1 of argv) with title (item 2 of argv)", "-e", "end run", "--", body, title)
	} else {
		cmd = exec.CommandContext(ctx, "notify-send", "--app-name=Pi Orchestrator", "--", title, body)
	}
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("scorecard saved, desktop alert failed: %w", err)
	}
	return nil
}

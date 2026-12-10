package main

import (
	"errors"
	"flag"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"faragao.net/vault-checkpoint/internal/checkpoint"
)

func defaultStateDir() string {
	if xdg := strings.TrimSpace(os.Getenv("XDG_STATE_HOME")); xdg != "" {
		return filepath.Join(xdg, "vault-checkpoint")
	}
	home, _ := os.UserHomeDir()
	return filepath.Join(home, ".local", "state", "vault-checkpoint")
}

func defaultEventsDir() string {
	if state := strings.TrimSpace(os.Getenv("FULCRUM_V2_STATE_DIR")); state != "" {
		return filepath.Join(state, "vault-write-events")
	}
	if xdg := strings.TrimSpace(os.Getenv("XDG_DATA_HOME")); xdg != "" {
		return filepath.Join(xdg, "fulcrum-v2", "app", "vault-write-events")
	}
	home, _ := os.UserHomeDir()
	return filepath.Join(home, ".local", "share", "fulcrum-v2", "app", "vault-write-events")
}

func defaultRepoDir() string {
	home, _ := os.UserHomeDir()
	return filepath.Join(home, "projects", "work", "notes")
}

func desktopNotifier(title, message string) {
	if runtime.GOOS == "darwin" {
		_ = exec.Command(
			"/usr/bin/osascript",
			"-e", "on run argv",
			"-e", "display notification (item 1 of argv) with title (item 2 of argv)",
			"-e", "end run",
			"--", message, title,
		).Run()
		return
	}
	if bin, err := exec.LookPath("notify-send"); err == nil {
		_ = exec.Command(bin, "--urgency=critical", "--app-name=Vault Checkpoint", "--", title, message).Run()
	}
}

func usage() {
	fmt.Fprintln(os.Stderr, "Usage: vault-checkpoint <commit|now|push|pull|lfs-prune|check> [flags]")
}

func main() {
	if len(os.Args) < 2 {
		usage()
		os.Exit(2)
	}
	sub := os.Args[1]
	fs := flag.NewFlagSet(sub, flag.ExitOnError)
	repoDir := fs.String("repo", defaultRepoDir(), "Path to Vault Directory Git repository")
	stateDir := fs.String("state-dir", defaultStateDir(), "Path to vault-checkpoint state directory")
	eventsDir := fs.String("events-dir", defaultEventsDir(), "Path to Fulcrum vault-write-events directory")
	host := fs.String("host", "", "Hostname override for commit trailers")
	gitBin := fs.String("git", os.Getenv("VAULT_CHECKPOINT_GIT"), "Path to git executable")
	requireLFS := fs.Bool("require-lfs", true, "Require git-lfs filter and pointer verification for LFS media/doc extensions")
	maxNonLFS := fs.Int64("max-non-lfs-bytes", checkpoint.DefaultMaxNonLFSBytes, "Hard byte size cap for non-LFS files")
	idleQuiet := fs.Duration("idle-quiet", checkpoint.DefaultIdleQuiet, "Idle quiet window before committing interactive edits")
	maxAge := fs.Duration("max-age", checkpoint.DefaultMaxAgeCeiling, "Max age ceiling before committing interactive edits")
	briefRollover := fs.Duration("brief-rollover", checkpoint.DefaultBriefRollover, "Rollover interval for brief-only inbox/briefs updates")
	notify := fs.Bool("notify", true, "Send deduplicated path-free desktop notifications on failure")

	if err := fs.Parse(os.Args[2:]); err != nil {
		os.Exit(2)
	}

	hostName := strings.TrimSpace(*host)
	if hostName == "" {
		hostName, _ = os.Hostname()
		hostName = strings.Split(hostName, ".")[0]
	}

	var alerts *checkpoint.AlertDeduplicator
	if *notify {
		alerts = &checkpoint.AlertDeduplicator{
			StateDir: *stateDir,
			Reminder: 24 * time.Hour,
			Notify:   desktopNotifier,
		}
	}

	cfg := &checkpoint.RunnerConfig{
		RepoDir:        *repoDir,
		StateDir:       *stateDir,
		EventsDir:      *eventsDir,
		Host:           hostName,
		GitBin:         *gitBin,
		RequireLFS:     *requireLFS,
		MaxNonLFSBytes: *maxNonLFS,
		IdleQuiet:      *idleQuiet,
		MaxAgeCeiling:  *maxAge,
		BriefRollover:  *briefRollover,
		Alerts:         alerts,
	}

	if sub == "check" {
		if err := cfg.CheckRepoHealth(true); err != nil {
			fmt.Fprintf(os.Stderr, "vault-checkpoint check: %v\n", err)
			os.Exit(1)
		}
		fmt.Println("vault-checkpoint: repository health OK")
		return
	}

	lock, err := checkpoint.AcquireRepoLock(*stateDir)
	if err != nil {
		if errors.Is(err, checkpoint.ErrLockBusy) {
			fmt.Fprintf(os.Stderr, "vault-checkpoint %s: %v (skipping concurrent tick)\n", sub, err)
			if sub == "now" {
				os.Exit(1)
			}
			os.Exit(0)
		}
		fmt.Fprintf(os.Stderr, "vault-checkpoint %s: lock error: %v\n", sub, err)
		if alerts != nil {
			alerts.ReportFailure(sub, "lock-io-error", "Vault Checkpoint Error", "Could not acquire checkpoint state lock. Inspect journalctl.")
		}
		os.Exit(1)
	}
	defer checkpoint.ReleaseRepoLock(lock)

	switch sub {
	case "commit":
		res, err := cfg.RunCommit()
		if err != nil {
			fmt.Fprintf(os.Stderr, "vault-checkpoint commit: %v\n", err)
			os.Exit(1)
		}
		if res.Committed > 0 {
			fmt.Printf("vault-checkpoint: created %d commit(s): %s\n", res.Committed, strings.Join(res.Commits, ", "))
		}
	case "now":
		sha, err := cfg.RunNow()
		if err != nil {
			fmt.Fprintf(os.Stderr, "vault-checkpoint now: %v\n", err)
			os.Exit(1)
		}
		if sha == "" {
			fmt.Println("vault-checkpoint: nothing to commit")
		} else {
			fmt.Printf("vault-checkpoint: committed %s\n", sha)
		}
	case "push":
		pushed, err := cfg.RunPush()
		if err != nil {
			fmt.Fprintf(os.Stderr, "vault-checkpoint push: %v\n", err)
			os.Exit(1)
		}
		if pushed {
			fmt.Println("vault-checkpoint: pushed main to origin")
		}
	case "pull":
		updated, err := cfg.RunPull()
		if err != nil {
			fmt.Fprintf(os.Stderr, "vault-checkpoint pull: %v\n", err)
			os.Exit(1)
		}
		if updated {
			fmt.Println("vault-checkpoint: fast-forwarded main from origin")
		}
	case "lfs-prune":
		if err := cfg.RunLFSPrune(); err != nil {
			fmt.Fprintf(os.Stderr, "vault-checkpoint lfs-prune: %v\n", err)
			os.Exit(1)
		}
		fmt.Println("vault-checkpoint: pruned stale local Git LFS objects")
	default:
		usage()
		os.Exit(2)
	}
}

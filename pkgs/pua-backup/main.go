// Freeze only the assistant for a bounded local copy. Always thaw before
// network I/O. A restored device must never connect to the homeserver.
package main

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"time"
)

const state = "/var/lib/pua"
const work = "/var/lib/pua-backup"
const metrics = "/var/lib/node_exporter/textfile/pua_backup.prom"

func run(dir string, timeout time.Duration, prog string, args ...string) error {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, prog, args...)
	cmd.Dir = dir
	return cmd.Run()
}

func snapshot(dir string) (err error) {
	if run("/", 5*time.Second, "systemctl", "is-active", "--quiet", "pua.service") == nil {
		if err = run("/", 10*time.Second, "systemctl", "freeze", "pua.service"); err != nil {
			return
		}
		defer func() {
			if e := run("/", 10*time.Second, "systemctl", "thaw", "pua.service"); e != nil {
				err = e
			}
		}()
	}
	files := []string{"-a", "--reflink=auto", "matrix", "archive.db"}
	for _, extra := range []string{"archive.db-shm", "archive.db-wal", "archive.db-journal"} {
		if _, e := os.Lstat(filepath.Join(state, extra)); e == nil {
			files = append(files, extra)
		} else if !os.IsNotExist(e) {
			return e
		}
	}
	return run(state, 15*time.Second, "cp", append(files, dir)...)
}

func backup() string {
	if os.Getenv("RESTIC_TEKA_REPO") != "rclone:teka:infra-backups/tala" || os.Getenv("RESTIC_PASSWORD") == "" {
		return "configuration"
	}
	os.Setenv("RESTIC_REPOSITORY", "rclone:teka:infra-backups/pua")
	os.Setenv("RCLONE_CONFIG", filepath.Join(os.Getenv("CREDENTIALS_DIRECTORY"), "rclone"))
	for _, v := range []string{"AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "RESTIC_R2_REPO"} {
		os.Unsetenv(v)
	}
	dir, e := os.MkdirTemp(work, "snapshot-")
	if e != nil {
		return "scratch"
	}
	defer os.RemoveAll(dir)
	source := filepath.Join(dir, "state")
	restore := filepath.Join(dir, "restore")
	if os.Mkdir(source, 0700) != nil || snapshot(source) != nil {
		return "snapshot"
	}
	call := func(args ...string) error { return run(source, 8*time.Minute, "restic", args...) }
	if call("cat", "config") != nil && call("init") != nil {
		return "repository"
	}
	if call("backup", "--host", "tala", "--tag", "pua", ".") != nil {
		return "backup"
	}
	if call("restore", "latest", "--host", "tala", "--tag", "pua", "--verify", "--target", restore) != nil {
		return "restore"
	}
	if run("/", 2*time.Minute, "diff", "-qr", "--no-dereference", source, restore) != nil {
		return "comparison"
	}
	// Compare encrypted bytes before recovery of any SQLite write-ahead log.
	os.Setenv("PUA_STATE", restore)
	os.Setenv("PUA_KEY_FILE", filepath.Join(os.Getenv("CREDENTIALS_DIRECTORY"), "key"))
	if run("/", 2*time.Minute, "pua", "check") != nil {
		return "integrity"
	}
	cmd := exec.Command("pua", "stats")
	stats, e := cmd.Output()
	if e != nil || !bytes.HasPrefix(stats, []byte("pua_paths ")) {
		return "metrics"
	}
	f, e := os.CreateTemp(filepath.Dir(metrics), ".pua-")
	if e != nil {
		return "metrics"
	}
	defer os.Remove(f.Name())
	_, e = fmt.Fprintf(f, "%spua_backup_verified_seconds %d\n", stats, time.Now().Unix())
	if e != nil || f.Chmod(0644) != nil || f.Close() != nil || os.Rename(f.Name(), metrics) != nil {
		return "publish"
	}
	return ""
}

func main() {
	if stage := backup(); stage != "" {
		fmt.Fprintln(os.Stderr, "Pua backup failed during", stage)
		os.Exit(1)
	}
	fmt.Println("Pua isolated restore verified")
}

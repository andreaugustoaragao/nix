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

func check() error {
	data, err := loadTLC()
	if err != nil {
		return err
	}
	dir, err := os.MkdirTemp("", "matrix-changes-*")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	if err := os.WriteFile(filepath.Join(dir, "tlc.jar"), data, 0600); err != nil {
		return err
	}
	spec, err := os.ReadFile("verification/Changes.tla")
	if err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(dir, "Changes.tla"), spec, 0600); err != nil {
		return err
	}
	for _, tc := range []struct{ mode, violation string }{
		{"fixed", ""}, {"restart", "NoOverlapReplay"}, {"partial", "CompletePoll"}, {"retry", "SameTransaction"}, {"write", "DurableCursor"}, {"parallel", "SinglePoll"}, {"busy", "NoSkippedEvent"},
	} {
		config, err := os.ReadFile("verification/" + tc.mode + ".cfg")
		if err != nil {
			return err
		}
		if err := os.WriteFile(filepath.Join(dir, "run.cfg"), config, 0600); err != nil {
			return err
		}
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		cmd := exec.CommandContext(ctx, "java", "-XX:+UseParallelGC", "-Xmx256m", "-cp", "tlc.jar", "tlc2.TLC", "-workers", "1", "-config", "run.cfg", "Changes.tla")
		cmd.Dir = dir
		out, err := cmd.CombinedOutput()
		cancel()
		if tc.violation == "" && err == nil && strings.Contains(string(out), "Model checking completed. No error has been found.") {
			fmt.Println("Changes: all invariants hold, no deadlock")
			continue
		}
		if exit, ok := err.(*exec.ExitError); ok && exit.ExitCode() == 12 && tc.violation != "" && strings.Contains(string(out), "Error: Invariant "+tc.violation+" is violated.") {
			fmt.Printf("%s replay reproduced %s\n", tc.mode, tc.violation)
			continue
		}
		return fmt.Errorf("unexpected TLC result for %s (%v), check Changes.tla and %s.cfg\n%s", tc.mode, err, tc.mode, out)
	}
	cmd := exec.Command("go", "test", "-count=1", "./internal/changes", "./internal/state")
	cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
	return cmd.Run()
}

func main() {
	if err := check(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

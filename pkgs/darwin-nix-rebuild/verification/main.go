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
	dir, err := os.MkdirTemp("", "darwin-rebuild-tla-*")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	if err := os.WriteFile(filepath.Join(dir, "tlc.jar"), data, 0600); err != nil {
		return err
	}
	spec, err := os.ReadFile("DarwinRebuild.tla")
	if err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(dir, "DarwinRebuild.tla"), spec, 0600); err != nil {
		return err
	}
	for _, tc := range []struct{ mode, violation string }{
		{"fixed", ""},
		{"no_launch_lock", "AtMostOneActiveRunner"},
		{"early_unlock", "AtMostOneActiveRunner"},
	} {
		config, err := os.ReadFile(tc.mode + ".cfg")
		if err != nil {
			return err
		}
		if err := os.WriteFile(filepath.Join(dir, "run.cfg"), config, 0600); err != nil {
			return err
		}
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		cmd := exec.CommandContext(ctx, "java", "-XX:+UseParallelGC", "-cp", "tlc.jar", "tlc2.TLC", "-workers", "1", "-cleanup", "-config", "run.cfg", "DarwinRebuild.tla")
		cmd.Dir = dir
		out, err := cmd.CombinedOutput()
		cancel()
		text := string(out)
		if tc.violation == "" {
			if err != nil || !strings.Contains(text, "No error has been found") {
				return fmt.Errorf("%s failed: %v\n%s", tc.mode, err, text)
			}
			fmt.Printf("PASS %s\n", tc.mode)
			continue
		}
		if err == nil || !strings.Contains(text, tc.violation) {
			return fmt.Errorf("%s expected violation %s:\n%s", tc.mode, tc.violation, text)
		}
		fmt.Printf("REPLAYED %s -> %s\n", tc.mode, tc.violation)
	}
	return nil
}

func main() {
	if err := check(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

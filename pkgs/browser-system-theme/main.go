package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"syscall"
)

type policyConfig struct {
	Directory   string         `json:"directory"`
	Preferences map[string]any `json:"preferences"`
}

func overlay(current, desired map[string]any) {
	for k, v := range desired {
		if dv, ok := v.(map[string]any); ok {
			cv, ok2 := current[k].(map[string]any)
			if !ok2 {
				cv = map[string]any{}
				current[k] = cv
			}
			overlay(cv, dv)
		} else {
			current[k] = v
		}
	}
}

func merge(path string, desired map[string]any) error {
	current := map[string]any{}
	if raw, err := os.ReadFile(path); err == nil {
		if err := json.Unmarshal(raw, &current); err != nil {
			return err
		}
	}
	before, err := json.Marshal(current)
	if err != nil {
		return err
	}
	overlay(current, desired)
	after, err := json.Marshal(current)
	if err != nil {
		return err
	}
	if _, err := os.Stat(path); err == nil && bytes.Equal(before, after) {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), ".nix-theme-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	defer os.Remove(tmpName)
	_ = tmp.Chmod(0o600)
	if _, err := tmp.Write(append(after, '\n')); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmpName, path)
}

func flagValue(args []string, name, def string) string {
	val := def
	for i := 0; i < len(args); i++ {
		a := args[i]
		if a == "--" {
			break
		}
		if strings.HasPrefix(a, name+"=") {
			val = a[len(name)+1:]
		} else if a == name && i+1 < len(args) {
			i++
			val = args[i]
		}
	}
	return val
}

func prepare(policy policyConfig, args []string) error {
	cfgDir := os.Getenv("CHROME_CONFIG_HOME")
	if cfgDir == "" {
		cfgDir = os.Getenv("XDG_CONFIG_HOME")
	}
	if cfgDir == "" {
		home, _ := os.UserHomeDir()
		cfgDir = filepath.Join(home, ".config")
	}
	defaultRoot := os.Getenv("CHROME_USER_DATA_DIR")
	if defaultRoot == "" {
		defaultRoot = filepath.Join(cfgDir, policy.Directory)
	}
	root := flagValue(args, "--user-data-dir", defaultRoot)
	if err := os.MkdirAll(root, 0o700); err != nil {
		return err
	}
	lockFile, err := os.OpenFile(filepath.Join(root, ".nix-system-theme.lock"), os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	defer lockFile.Close()
	if err := syscall.Flock(int(lockFile.Fd()), syscall.LOCK_EX); err != nil {
		return err
	}
	defer syscall.Flock(int(lockFile.Fd()), syscall.LOCK_UN)

	if _, err := os.Lstat(filepath.Join(root, "SingletonLock")); err == nil {
		return nil
	}

	lastUsed := "Default"
	if raw, err := os.ReadFile(filepath.Join(root, "Local State")); err == nil {
		var ls struct {
			Profile struct {
				LastUsed string `json:"last_used"`
			} `json:"profile"`
		}
		if json.Unmarshal(raw, &ls) == nil && ls.Profile.LastUsed != "" {
			lastUsed = ls.Profile.LastUsed
		}
	}
	profile := flagValue(args, "--profile-directory", lastUsed)
	if profile == "" || filepath.Base(profile) != profile || profile == "." || profile == ".." || strings.ContainsRune(profile, '/') {
		return fmt.Errorf("expected a profile directory name, got %q", profile)
	}

	pathSet := map[string]bool{
		filepath.Join(root, profile, "Preferences"): true,
	}
	if matches, err := filepath.Glob(filepath.Join(root, "*", "Preferences")); err == nil {
		for _, m := range matches {
			pathSet[m] = true
		}
	}
	var paths []string
	for p := range pathSet {
		paths = append(paths, p)
	}
	sort.Strings(paths)
	for _, p := range paths {
		if filepath.Base(filepath.Dir(p)) == "System Profile" {
			continue
		}
		if err := merge(p, policy.Preferences); err != nil {
			return err
		}
	}
	return nil
}

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "usage: browser-system-theme <policy.json> [browser-args...]")
		os.Exit(2)
	}
	raw, err := os.ReadFile(os.Args[1])
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	var policy policyConfig
	if err := json.Unmarshal(raw, &policy); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	if err := prepare(policy, os.Args[2:]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

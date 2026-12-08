package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestSkipsWhenInputsUnchangedAndReRunsOnChange(t *testing.T) {
	dir := t.TempDir()
	stamp := filepath.Join(dir, "stamps", "test.sha256")
	target := filepath.Join(dir, "target.json")
	counter := filepath.Join(dir, "count")

	script := filepath.Join(dir, "run.sh")
	if err := os.WriteFile(script, []byte("#!/bin/sh\necho x >> "+counter+"\necho '{\"a\":1}' > "+target+"\n"), 0o755); err != nil {
		t.Fatal(err)
	}

	args := []string{"--stamp", stamp, "--store", "/nix/store/aaa", "--file", target, "--", script}
	if rc := run(args, func(string) string { return "" }); rc != 0 {
		t.Fatalf("first run exit %d", rc)
	}
	// Second run with unchanged inputs must skip.
	if rc := run(args, func(string) string { return "" }); rc != 0 {
		t.Fatalf("second run exit %d", rc)
	}
	b, err := os.ReadFile(counter)
	if err != nil {
		t.Fatal(err)
	}
	if string(b) != "x\n" {
		t.Fatalf("expected script to run once, got %q", string(b))
	}

	// Mutating watched file invalidates the stamp.
	if err := os.WriteFile(target, []byte(`{"a":2}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if rc := run(args, func(string) string { return "" }); rc != 0 {
		t.Fatalf("third run exit %d", rc)
	}
	b, _ = os.ReadFile(counter)
	if string(b) != "x\nx\n" {
		t.Fatalf("expected script to re-run after file edit, got %q", string(b))
	}

	// Changing --store invalidates the stamp.
	argsStore2 := []string{"--stamp", stamp, "--store", "/nix/store/bbb", "--file", target, "--", script}
	if rc := run(argsStore2, func(string) string { return "" }); rc != 0 {
		t.Fatalf("fourth run exit %d", rc)
	}
	b, _ = os.ReadFile(counter)
	if string(b) != "x\nx\nx\n" {
		t.Fatalf("expected script to re-run after store change, got %q", string(b))
	}
}

func TestRequireUnsetForcesExecution(t *testing.T) {
	dir := t.TempDir()
	stamp := filepath.Join(dir, "stamp")
	counter := filepath.Join(dir, "count")
	script := filepath.Join(dir, "run.sh")
	if err := os.WriteFile(script, []byte("#!/bin/sh\necho x >> "+counter+"\n"), 0o755); err != nil {
		t.Fatal(err)
	}

	args := []string{"--stamp", stamp, "--require-unset", "WAYLAND_DISPLAY", "--", script}
	if rc := run(args, func(string) string { return "" }); rc != 0 {
		t.Fatalf("offline run failed: %d", rc)
	}
	if rc := run(args, func(k string) string {
		if k == "WAYLAND_DISPLAY" {
			return "wayland-1"
		}
		return ""
	}); rc != 0 {
		t.Fatalf("online run failed: %d", rc)
	}
	b, _ := os.ReadFile(counter)
	if string(b) != "x\nx\n" {
		t.Fatalf("expected require-unset env to bypass skip, got %q", string(b))
	}
	if rc := run(args, func(string) string { return "" }); rc != 0 {
		t.Fatalf("offline run after online activation failed: %d", rc)
	}
	b, _ = os.ReadFile(counter)
	if string(b) != "x\nx\nx\n" {
		t.Fatalf("online activation must invalidate offline receipt, got %q", string(b))
	}
}

func TestFailedCommandDoesNotWriteStamp(t *testing.T) {
	dir := t.TempDir()
	stamp := filepath.Join(dir, "stamp")
	args := []string{"--stamp", stamp, "--", "/bin/sh", "-c", "exit 7"}
	if rc := run(args, func(string) string { return "" }); rc != 7 {
		t.Fatalf("expected exit 7, got %d", rc)
	}
	if _, err := os.Stat(stamp); !os.IsNotExist(err) {
		t.Fatalf("stamp must not be written on failure")
	}
}

func TestChangingSymlinkTargetContentInvalidatesReceipt(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "target")
	link := filepath.Join(dir, "link")
	counter := filepath.Join(dir, "counter")
	if err := os.Symlink("target", link); err != nil {
		t.Fatal(err)
	}
	args := []string{"--stamp", filepath.Join(dir, "stamp"), "--file", link, "--", "/bin/sh", "-c", `echo ran >> "$1"`, "sh", counter}
	for _, content := range []string{"a", "a", "b"} {
		if err := os.WriteFile(target, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
		if rc := run(args, func(string) string { return "" }); rc != 0 {
			t.Fatalf("exit %d", rc)
		}
	}
	if b, err := os.ReadFile(counter); err != nil || string(b) != "ran\nran\n" {
		t.Fatalf("expected rerun only on content drift: %q, %v", b, err)
	}
}

func TestPrepareAndApplyShareOnlySettledReceipts(t *testing.T) {
	dir := t.TempDir()
	stamp := filepath.Join(dir, "stamp")
	phase := filepath.Join(dir, "activation.json")
	target := filepath.Join(dir, "client.json")
	state := filepath.Join(dir, "state")
	if err := os.Mkdir(state, 0o700); err != nil {
		t.Fatal(err)
	}
	log := filepath.Join(dir, "calls")
	const reconcile = `printf '%s\n' "$1" >> "$3"; printf '%s\n' "$1" > "$2"`
	runPhase := func(id, mode, script string) int {
		t.Helper()
		args := []string{"--stamp", stamp, "--id", id, "--file", phase, "--file", target, "--file", state}
		if mode == "prepared" {
			args = append(args, "--prepare-only")
		}
		args = append(args, "--", "/bin/sh", "-c", script, "sh", mode, phase, log)
		return run(args, func(string) string { return "" })
	}
	step := func(id, mode string) {
		t.Helper()
		if rc := runPhase(id, mode, reconcile); rc != 0 {
			t.Fatalf("%s: exit %d", mode, rc)
		}
	}
	check := func(wantPhase, wantCalls string, settled bool) {
		t.Helper()
		for path, want := range map[string]string{phase: wantPhase + "\n", log: wantCalls} {
			if got, err := os.ReadFile(path); err != nil || string(got) != want {
				t.Fatalf("%s: got %q (%v), want %q", path, got, err, want)
			}
		}
		_, err := os.Stat(stamp)
		if (settled && err != nil) || (!settled && !os.IsNotExist(err)) {
			t.Fatalf("settled=%t, stamp stat error: %v", settled, err)
		}
	}

	step("v1", "prepared")
	check("prepared", "prepared\n", false)
	step("v1", "settled")
	step("v1", "prepared")
	step("v1", "settled")
	check("settled", "prepared\nsettled\n", true)

	// A writer between the two phases must invalidate apply's fast path.
	step("v1", "prepared")
	if err := os.WriteFile(target, []byte("drift"), 0o600); err != nil {
		t.Fatal(err)
	}
	step("v1", "settled")
	check("settled", "prepared\nsettled\nsettled\n", true)

	// A changed identity forces prepare, and failed apply cannot publish.
	step("v2", "prepared")
	check("prepared", "prepared\nsettled\nsettled\nprepared\n", false)
	if rc := runPhase("v2", "settled", "exit 7"); rc != 7 {
		t.Fatalf("failed apply: exit %d", rc)
	}
	check("prepared", "prepared\nsettled\nsettled\nprepared\n", false)
	step("v2", "prepared")
	step("v2", "settled")
	check("settled", "prepared\nsettled\nsettled\nprepared\nprepared\nsettled\n", true)
	if err := os.Chmod(state, 0o755); err != nil {
		t.Fatal(err)
	}
	step("v2", "prepared")
	check("prepared", "prepared\nsettled\nsettled\nprepared\nprepared\nsettled\nprepared\n", false)
}

package main

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"testing"
)

func buildTestBin(t *testing.T) string {
	t.Helper()
	bin := filepath.Join(t.TempDir(), "agent-host-context")
	cmd := exec.Command("go", "build", "-o", bin, ".")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("go build failed: %v\n%s", err, out)
	}
	return bin
}

func runContext(t *testing.T, bin string, extraEnv map[string]string) report {
	t.Helper()
	cmd := exec.Command(bin)
	env := []string{"PATH="}
	if p, ok := extraEnv["PATH"]; ok {
		env[0] = "PATH=" + p
	}
	for k, v := range extraEnv {
		if k == "PATH" {
			continue
		}
		env = append(env, k+"="+v)
	}
	cmd.Env = env
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("run failed: %v", err)
	}
	var got report
	if err := json.Unmarshal(out, &got); err != nil {
		t.Fatalf("unmarshal failed: %v\n%s", err, out)
	}
	return got
}

func TestEnvironmentIsFreshAndPreservesPartialAndOverlappingHosts(t *testing.T) {
	bin := buildTestBin(t)
	cases := []map[string]string{
		{},
		{"HERDR_ENV": "1", "HERDR_PANE_ID": "w1:p1", "HERDR_SOCKET_PATH": "/missing/tui.sock"},
		{"HC_TERMINAL_ID": "t8", "HC_TERMINAL_SOCKET": "/missing/core.sock"},
		{"ORCA_PANE_KEY": "pane-1", "ORCA_TAB_ID": "tab-1", "ORCA_CLI_COMMAND": "/opt/Orca/bin/orca"},
		{"ORCA_STRUCTURED_SESSION": "1", "ORCA_AGENT_SESSION_ID": "agent-1"},
		{"HC_TERMINAL_ID": "t9"},
		{"HERDR_ENV": "0"},
		{"HC_TERMINAL_ID": ""},
		{
			"HERDR_ENV": "1", "HERDR_PANE_ID": "w1:p1", "HERDR_SOCKET_PATH": "/missing/tui.sock",
			"HC_TERMINAL_ID": "t8", "HC_TERMINAL_SOCKET": "/missing/core.sock",
			"ORCA_PANE_KEY": "pane-1", "ORCA_TAB_ID": "tab-1", "ORCA_CLI_COMMAND": "/opt/Orca/bin/orca",
		},
	}
	for _, tc := range cases {
		env := map[string]string{
			"API_KEY":               "do-not-report",
			"TERM_PROGRAM":          "ghostty",
			"ORCA_AGENT_HOOK_TOKEN": "do-not-report",
			"ORCA_ENVIRONMENT":      "remote-target",
		}
		for k, v := range tc {
			env[k] = v
		}
		got := runContext(t, bin, env)
		if !reflect.DeepEqual(got.Environment, tc) {
			t.Fatalf("env mismatch: got %v want %v", got.Environment, tc)
		}
		for cmdName, p := range got.Commands {
			if p != nil {
				t.Fatalf("expected nil path for %s with empty PATH, got %s", cmdName, *p)
			}
		}
	}
}

func TestCommandPresenceDoesNotClaimHostOrExecuteCommand(t *testing.T) {
	bin := buildTestBin(t)
	dir := t.TempDir()
	hc := filepath.Join(dir, "hc")
	if err := os.WriteFile(hc, []byte("#!/bin/sh\nexit 99\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	got := runContext(t, bin, map[string]string{"PATH": dir})
	if len(got.Environment) != 0 {
		t.Fatalf("expected empty env, got %v", got.Environment)
	}
	if got.Commands["hc"] == nil || *got.Commands["hc"] != hc {
		t.Fatalf("expected hc=%q, got %v", hc, got.Commands["hc"])
	}
	if got.Commands["herdr"] != nil {
		t.Fatalf("expected herdr=nil, got %v", *got.Commands["herdr"])
	}
}

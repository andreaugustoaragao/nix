package main

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
)

var variables = []string{
	"HERDR_ENV",
	"HERDR_PANE_ID",
	"HERDR_SOCKET_PATH",
	"HC_TERMINAL_ID",
	"HC_TERMINAL_SOCKET",
	"ORCA_PANE_KEY",
	"ORCA_TAB_ID",
	"ORCA_WORKTREE_ID",
	"ORCA_STRUCTURED_SESSION",
	"ORCA_AGENT_SESSION_ID",
	"ORCA_CLI_COMMAND",
	"ORCA_DEV_REPO_ROOT",
}

var commands = []string{
	"herdr",
	"hc",
	"herdr-app",
	"orca",
	"orca-ide",
	"orca-desktop",
	"orca-dev",
}

type report struct {
	Environment map[string]string  `json:"environment"`
	Commands    map[string]*string `json:"commands"`
}

func collect() report {
	env := make(map[string]string)
	for _, k := range variables {
		if v, ok := os.LookupEnv(k); ok {
			env[k] = v
		}
	}
	cmds := make(map[string]*string, len(commands))
	for _, c := range commands {
		if p, err := exec.LookPath(c); err == nil {
			cp := p
			cmds[c] = &cp
		} else {
			cmds[c] = nil
		}
	}
	return report{Environment: env, Commands: cmds}
}

func main() {
	out, err := json.MarshalIndent(collect(), "", "  ")
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	fmt.Println(string(out))
}

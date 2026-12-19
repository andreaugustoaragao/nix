// tyler-vault-pair lets the owner associate three public registration IDs
// with MCP clients. Only Tyler can verify the profile and authorize access.
package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"syscall"
)

const title = "--title=Pair Tyler Agent Vault"

var publicID = regexp.MustCompile(`^[A-Za-z0-9_-]{43}$`)

// Mirror Tyler's agent_registration checks without opening any proof files.
func private(info os.FileInfo) bool {
	return info.Mode().Perm()&0077 == 0 && info.Sys().(*syscall.Stat_t).Uid == uint32(os.Getuid())
}

func available(dir string) []string {
	for _, p := range []string{filepath.Dir(dir), dir} {
		info, err := os.Lstat(p)
		if err != nil || !info.IsDir() || !private(info) {
			return nil
		}
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil
	}
	var ids []string
	for _, entry := range entries {
		if !publicID.MatchString(entry.Name()) {
			continue
		}
		info, err := entry.Info()
		if err == nil && info.Mode().IsRegular() && private(info) && info.Size() == 43 && info.Sys().(*syscall.Stat_t).Nlink == 1 {
			ids = append(ids, entry.Name())
		}
	}
	return ids
}

type client struct {
	Kind    string         `json:"kind"`
	Target  string         `json:"target"`
	Desired map[string]any `json:"desired"`
}

type command func(string, ...string) ([]byte, error)

func pair(run command) error {
	home := os.Getenv("HOME")
	data := os.Getenv("XDG_DATA_HOME")
	if data == "" {
		data = filepath.Join(home, ".local/share")
	}
	state := os.Getenv("XDG_STATE_HOME")
	if state == "" {
		state = filepath.Join(home, ".local/state")
	}
	if !filepath.IsAbs(home) || !filepath.IsAbs(data) || !filepath.IsAbs(state) {
		return errors.New("HOME and XDG directories must be absolute paths.")
	}
	dir := filepath.Join(data, "tyler/agent-vault/registrations")
	choices := available(dir)
	if len(choices) < 3 {
		return errors.New("Register Codex, Pi and OMP separately in Tyler’s automation-personal profile under Agent Vault → Agents, then run pairing again. Each registration needs a private local file.")
	}
	values := "--combo-values=Choose a public ID|" + strings.Join(choices, "|")
	out, err := run("zenity", "--forms", title, "--ok-label=Pair", "--separator=|",
		"--text=Match each client to the public ID after --registration in Tyler’s automation-personal dialog.\nChoose three different IDs. Never enter keys or passwords.",
		"--add-combo=Codex", values, "--add-combo=Pi", values, "--add-combo=OMP", values)
	if err != nil {
		var exit *exec.ExitError
		if errors.As(err, &exit) && exit.ExitCode() == 1 {
			return errCanceled
		}
		return errors.New("Could not open the pairing dialog. Run tyler-vault-pair from a graphical session.")
	}
	selected := strings.Split(strings.TrimSuffix(string(out), "\n"), "|")
	clients := []client{
		{"codex", filepath.Join(home, ".codex/config.toml"), map[string]any{"startup_timeout_sec": 20, "tool_timeout_sec": 120}},
		{"pi", filepath.Join(home, ".pi/agent/mcp.json"), map[string]any{"timeout": 120}},
		{"omp", filepath.Join(home, ".omp/agent/mcp.json"), map[string]any{"type": "stdio", "timeout": 120000}},
	}
	invalid := errors.New("Choose a different local registration for each client. Reopen pairing if the registrations have changed.")
	if len(selected) != len(clients) {
		return invalid
	}
	// Registrations may have been revoked while the form was open.
	current := available(dir)
	for i, id := range selected {
		if !slices.Contains(choices, id) || !slices.Contains(current, id) || slices.Contains(selected[:i], id) {
			return invalid
		}
		clients[i].Desired["command"] = filepath.Join(home, ".local/bin/tyler-vault-mcp")
		clients[i].Desired["args"] = []string{id}
	}
	manifest := map[string]any{"version": 1, "name": "tyler_vault", "clients": clients}
	file, err := os.CreateTemp("", "tyler-vault-pair-*.json")
	if err != nil {
		return errors.New("Could not create a private pairing file.")
	}
	defer os.Remove(file.Name())
	err = json.NewEncoder(file).Encode(manifest)
	if closeErr := file.Close(); err != nil || closeErr != nil {
		return errors.New("Could not save the pairing file.")
	}
	stateDir := filepath.Join(state, "tyler-browser/vault-registrations")
	for _, phase := range []string{"--prepare", "--apply", "--check"} {
		if _, err := run("tyler-vault-configure", "--manifest", file.Name(), "--state-directory", stateDir, phase); err != nil {
			if phase == "--prepare" {
				return errors.New("Pairing stopped before changing client files. Check for conflicting tyler_vault entries or unreadable configurations.")
			}
			return errors.New("Could not verify all three configurations. Some entries may have changed. Check client settings and run pairing again.")
		}
	}
	return nil
}

var errCanceled = errors.New("pairing canceled")

func main() {
	if len(os.Args) != 1 {
		fmt.Fprintln(os.Stderr, "Usage: tyler-vault-pair")
		os.Exit(2)
	}
	err := pair(func(name string, args ...string) ([]byte, error) { return exec.Command(name, args...).Output() })
	if err == errCanceled {
		return
	}
	dialog, message := "--info", "Configured tyler_vault for Codex, Pi and OMP. Restart each client to load it. Manage permissions in Tyler’s Agent Vault."
	if err != nil {
		dialog, message = "--error", err.Error()
	}
	if exec.Command("zenity", dialog, title, "--text="+message).Run() != nil {
		fmt.Fprintln(os.Stderr, message)
	}
	if err != nil {
		os.Exit(1)
	}
}

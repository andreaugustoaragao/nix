// tyler-vault-pair lets the owner associate three public registration IDs
// with MCP clients. Only Tyler can verify the profile and authorize access.
package main

import (
	"encoding/json"
	"errors"
	"flag"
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

func xdgDirs() (home, data, state string, err error) {
	home = os.Getenv("HOME")
	data = os.Getenv("XDG_DATA_HOME")
	if data == "" {
		data = filepath.Join(home, ".local/share")
	}
	state = os.Getenv("XDG_STATE_HOME")
	if state == "" {
		state = filepath.Join(home, ".local/state")
	}
	if !filepath.IsAbs(home) || !filepath.IsAbs(data) || !filepath.IsAbs(state) {
		return "", "", "", errors.New("HOME and XDG directories must be absolute paths.")
	}
	return home, data, state, nil
}

func clientSpec(name, home string) (client, error) {
	switch name {
	case "codex":
		return client{"codex", filepath.Join(home, ".codex/config.toml"), map[string]any{"startup_timeout_sec": 20, "tool_timeout_sec": 120}}, nil
	case "pi":
		return client{"pi", filepath.Join(home, ".pi/agent/mcp.json"), map[string]any{"timeout": 120}}, nil
	case "omp":
		return client{"omp", filepath.Join(home, ".omp/agent/mcp.json"), map[string]any{"type": "stdio", "timeout": 120000}}, nil
	case "cursor":
		return client{"cursor", filepath.Join(home, ".cursor/mcp.json"), map[string]any{}}, nil
	case "agy":
		return client{"antigravity", filepath.Join(home, ".gemini/config/mcp_config.json"), map[string]any{}}, nil
	default:
		return client{}, errors.New("Unsupported client. Expected pi, omp, codex, cursor, or agy.")
	}
}

func normalizeProfile(raw string) (string, error) {
	switch strings.TrimSpace(raw) {
	case "", "personal", "automation-personal":
		return "automation-personal", nil
	case "work", "automation-work":
		return "automation-work", nil
	default:
		return "", errors.New("Unsupported profile. Expected automation-personal, automation-work, personal, or work.")
	}
}

func applyManifest(run command, serverName, stateDir string, clients []client) error {
	manifest := map[string]any{"version": 1, "name": serverName, "clients": clients}
	file, err := os.CreateTemp("", "tyler-vault-pair-*.json")
	if err != nil {
		return errors.New("Could not create a private pairing file.")
	}
	defer os.Remove(file.Name())
	err = json.NewEncoder(file).Encode(manifest)
	if closeErr := file.Close(); err != nil || closeErr != nil {
		return errors.New("Could not save the pairing file.")
	}
	for _, phase := range []string{"--prepare", "--apply", "--check"} {
		if _, err := run("tyler-vault-configure", "--manifest", file.Name(), "--state-directory", stateDir, phase); err != nil {
			if phase == "--prepare" {
				return fmt.Errorf("Pairing stopped before changing client files. Check for conflicting %s entries or unreadable configurations.", serverName)
			}
			return errors.New("Could not verify client configurations. Some entries may have changed. Check client settings and run pairing again.")
		}
	}
	return nil
}

func pairSingle(run command, clientName, profileArg, regID string) (string, error) {
	profile, err := normalizeProfile(profileArg)
	if err != nil {
		return "", err
	}
	home, data, state, err := xdgDirs()
	if err != nil {
		return "", err
	}
	entry, err := clientSpec(clientName, home)
	if err != nil {
		return "", err
	}
	if !publicID.MatchString(regID) {
		return "", errors.New("Registration must be a valid 43-character public ID.")
	}
	dir := filepath.Join(data, "tyler/agent-vault/registrations")
	if !slices.Contains(available(dir), regID) {
		return "", errors.New("Registration ID was not found as a private local file in Agent Vault registrations.")
	}
	serverName := "tyler_vault"
	stateDir := filepath.Join(state, "tyler-browser/vault-registrations")
	args := []string{regID}
	if profile == "automation-work" {
		serverName = "tyler_vault_work"
		stateDir = filepath.Join(state, "tyler-browser/vault-registrations-work")
		args = []string{"--profile", "automation-work", regID}
	}
	entry.Desired["command"] = filepath.Join(home, ".local/bin/tyler-vault-mcp")
	entry.Desired["args"] = args
	if err := applyManifest(run, serverName, stateDir, []client{entry}); err != nil {
		return "", err
	}
	return fmt.Sprintf("Configured %s for %s (%s). Restart %s to load it.", serverName, clientName, profile, clientName), nil
}

func pair(run command) error {
	home, data, state, err := xdgDirs()
	if err != nil {
		return err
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
	stateDir := filepath.Join(state, "tyler-browser/vault-registrations")
	return applyManifest(run, "tyler_vault", stateDir, clients)
}

var errCanceled = errors.New("pairing canceled")

func main() {
	run := func(name string, args ...string) ([]byte, error) { return exec.Command(name, args...).Output() }
	if len(os.Args) > 1 {
		fs := flag.NewFlagSet("tyler-vault-pair", flag.ContinueOnError)
		fs.SetOutput(os.Stderr)
		clientFlag := fs.String("client", "", "Client to pair: pi, omp, codex, cursor, or agy")
		profileFlag := fs.String("profile", "automation-personal", "Target profile: automation-personal, automation-work, personal, or work")
		regFlag := fs.String("registration", "", "Public 43-character Agent Vault registration ID")
		usage := "Usage: tyler-vault-pair [--client <pi|omp|codex|cursor|agy> --profile <automation-personal|automation-work> --registration <id>]"
		if err := fs.Parse(os.Args[1:]); err != nil || fs.NArg() != 0 || *clientFlag == "" || *regFlag == "" {
			fmt.Fprintln(os.Stderr, usage)
			os.Exit(2)
		}
		msg, err := pairSingle(run, *clientFlag, *profileFlag, *regFlag)
		if err != nil {
			fmt.Fprintln(os.Stderr, err.Error())
			os.Exit(1)
		}
		fmt.Println(msg)
		return
	}
	err := pair(run)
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

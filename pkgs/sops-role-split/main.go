package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
)

const (
	defaultHostAgeKey    = "/var/lib/sops-nix/key.txt"
	defaultWorkVaultMail = "aragao@avaya.com"
)

type bundleSpec struct {
	relPath  string
	payload  map[string]any
	optional bool
}

func buildBundles(src map[string]any, workVaultEmail, workPasswordHash string) ([]bundleSpec, error) {
	reqStr := func(key string) (string, error) {
		v, ok := src[key]
		if !ok {
			return "", fmt.Errorf("missing required secret key %q in secrets.yaml", key)
		}
		s, ok := v.(string)
		if !ok || strings.TrimSpace(s) == "" {
			return "", fmt.Errorf("secret key %q must be a non-empty string", key)
		}
		return s, nil
	}
	reqMap := func(key string, subkeys ...string) (map[string]any, error) {
		v, ok := src[key]
		if !ok {
			return nil, fmt.Errorf("missing required secret map %q in secrets.yaml", key)
		}
		m, ok := v.(map[string]any)
		if !ok {
			return nil, fmt.Errorf("secret key %q must be a map", key)
		}
		out := make(map[string]any, len(subkeys))
		for _, sub := range subkeys {
			sv, ok := m[sub]
			if !ok {
				return nil, fmt.Errorf("missing %s.%s in secrets.yaml", key, sub)
			}
			s, ok := sv.(string)
			if !ok || strings.TrimSpace(s) == "" {
				return nil, fmt.Errorf("secret key %s.%s must be a non-empty string", key, sub)
			}
			out[sub] = s
		}
		return out, nil
	}
	pickStrings := func(keys ...string) (map[string]any, error) {
		out := make(map[string]any, len(keys))
		for _, k := range keys {
			s, err := reqStr(k)
			if err != nil {
				return nil, err
			}
			out[k] = s
		}
		return out, nil
	}

	personal, err := pickStrings(
		"ssh_key_github_personal",
		"ssh_pubkey_github_personal",
		"ssh_passphrase_personal",
		"gpg_key_personal",
		"gpg_passphrase_personal",
		"anthropic_api_key",
		"open_ai_key",
	)
	if err != nil {
		return nil, err
	}

	work, err := pickStrings(
		"ssh_key_github_work",
		"ssh_pubkey_github_work",
		"ssh_passphrase_work",
		"gpg_key_work",
		"gpg_passphrase_work",
		"litellm_api_key",
		"litellm_base_url",
		"git_email_work",
	)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(workVaultEmail) == "" {
		return nil, errors.New("vault_email_work must be non-empty")
	}
	work["vault_email_work"] = workVaultEmail

	cursorBridge, err := reqMap("cursor-bridge", "cert", "key")
	if err != nil {
		return nil, err
	}

	userPass, err := reqStr("user_password")
	if err != nil {
		return nil, err
	}
	rootPass, err := reqStr("root_password")
	if err != nil {
		return nil, err
	}
	wifiEnv, err := reqStr("wifi_env")
	if err != nil {
		return nil, err
	}
	matrixMap, err := reqMap("matrix", "bot_token", "alert_room_id")
	if err != nil {
		return nil, err
	}

	workUserPass := workPasswordHash
	if workUserPass == "" {
		workUserPass = userPass
	}

	wsHost := map[string]any{
		"user_password":      userPass,
		"work_user_password": workUserPass,
		"root_password":      rootPass,
		"wifi_env":           wifiEnv,
		"matrix":             matrixMap,
	}
	prlHost := map[string]any{
		"user_password": userPass,
		"root_password": rootPass,
	}
	vmwHost := map[string]any{
		"user_password": userPass,
		"root_password": rootPass,
	}

	return []bundleSpec{
		{relPath: "secrets/personal.yaml", payload: personal},
		{relPath: "secrets/work.yaml", payload: work},
		{relPath: "secrets/cursor-bridge.yaml", payload: map[string]any{"cursor-bridge": cursorBridge}},
		{relPath: "secrets/hosts/workstation.yaml", payload: wsHost},
		{relPath: "secrets/hosts/prl-dev-vm.yaml", payload: prlHost},
		{relPath: "secrets/hosts/vmw-dev-vm.yaml", payload: vmwHost},
	}, nil
}

func runSops(env []string, stdin []byte, args ...string) ([]byte, error) {
	cmd := exec.Command("sops", args...)
	cmd.Env = env
	if stdin != nil {
		cmd.Stdin = bytes.NewReader(stdin)
	}
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return nil, fmt.Errorf("sops %v failed: %w (%s)", args, err, strings.TrimSpace(stderr.String()))
	}
	return stdout.Bytes(), nil
}

func resolveEnv() []string {
	env := os.Environ()
	hasKey := false
	for _, entry := range env {
		if strings.HasPrefix(entry, "SOPS_AGE_KEY_FILE=") || strings.HasPrefix(entry, "SOPS_AGE_KEY=") {
			if !strings.HasSuffix(entry, "=") {
				hasKey = true
			}
		}
	}
	if !hasKey && os.Geteuid() == 0 {
		if _, err := os.Stat(defaultHostAgeKey); err == nil {
			env = append(env, "SOPS_AGE_KEY_FILE="+defaultHostAgeKey)
		}
	}
	return env
}

func repoOwnerIDs(repo string) (int, int, bool) {
	info, err := os.Stat(filepath.Join(repo, ".sops.yaml"))
	if err != nil {
		return 0, 0, false
	}
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return 0, 0, false
	}
	return int(st.Uid), int(st.Gid), true
}

func writeAtomic(path string, data []byte, uid, gid int, chown bool) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	if chown && os.Geteuid() == 0 {
		_ = os.Chown(dir, uid, gid)
	}
	tmp, err := os.CreateTemp(dir, ".sops-split-*")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if chown && os.Geteuid() == 0 {
		if err := os.Chown(tmpPath, uid, gid); err != nil {
			return err
		}
	}
	if err := os.Rename(tmpPath, path); err != nil {
		return err
	}
	cleanup = false
	return nil
}

func sortedKeys(m map[string]any) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	return keys
}

func equalJSON(a, b map[string]any) bool {
	ab, errA := json.Marshal(a)
	bb, errB := json.Marshal(b)
	return errA == nil && errB == nil && bytes.Equal(ab, bb)
}

func splitSecrets(repo, workVaultEmail, workPasswordHash string, force, removeLegacy bool, out io.Writer) error {
	absRepo, err := filepath.Abs(repo)
	if err != nil {
		return err
	}
	sopsCfg := filepath.Join(absRepo, ".sops.yaml")
	if _, err := os.Stat(sopsCfg); err != nil {
		return fmt.Errorf("missing %s: %w", sopsCfg, err)
	}
	legacySecrets := filepath.Join(absRepo, "secrets", "secrets.yaml")
	if _, err := os.Stat(legacySecrets); err != nil {
		return fmt.Errorf("missing %s: %w", legacySecrets, err)
	}

	env := resolveEnv()
	raw, err := runSops(env, nil, "--decrypt", "--output-type", "json", legacySecrets)
	if err != nil {
		return err
	}
	var src map[string]any
	if err := json.Unmarshal(raw, &src); err != nil {
		return fmt.Errorf("parse decrypted secrets.yaml json: %w", err)
	}

	bundles, err := buildBundles(src, workVaultEmail, workPasswordHash)
	if err != nil {
		return err
	}

	uid, gid, hasOwner := repoOwnerIDs(absRepo)

	for _, b := range bundles {
		dest := filepath.Join(absRepo, filepath.FromSlash(b.relPath))
		if !force {
			if _, err := os.Stat(dest); err == nil {
				return fmt.Errorf("destination %s already exists (pass --force to overwrite)", b.relPath)
			}
		}
	}

	for _, b := range bundles {
		dest := filepath.Join(absRepo, filepath.FromSlash(b.relPath))
		plain, err := json.Marshal(b.payload)
		if err != nil {
			return err
		}
		enc, err := runSops(
			env,
			plain,
			"--encrypt",
			"--config", sopsCfg,
			"--input-type", "json",
			"--output-type", "yaml",
			"--filename-override", b.relPath,
			"/dev/stdin",
		)
		if err != nil {
			return fmt.Errorf("encrypt %s: %w", b.relPath, err)
		}
		if !bytes.Contains(enc, []byte("\nsops:\n")) && !bytes.HasPrefix(enc, []byte("sops:\n")) {
			return fmt.Errorf("encrypted %s lacks sops metadata", b.relPath)
		}
		if err := writeAtomic(dest, enc, uid, gid, hasOwner); err != nil {
			return fmt.Errorf("write %s: %w", b.relPath, err)
		}
		decRaw, err := runSops(env, nil, "--decrypt", "--output-type", "json", dest)
		if err != nil {
			return fmt.Errorf("verify decrypt %s: %w", b.relPath, err)
		}
		var roundTrip map[string]any
		if err := json.Unmarshal(decRaw, &roundTrip); err != nil {
			return fmt.Errorf("parse verified %s: %w", b.relPath, err)
		}
		if !equalJSON(b.payload, roundTrip) {
			return fmt.Errorf("round-trip mismatch for %s", b.relPath)
		}
		fmt.Fprintf(out, "wrote %s (%s)\n", b.relPath, strings.Join(sortedKeys(b.payload), ", "))
	}

	if removeLegacy {
		for _, oldRel := range []string{"secrets/secrets.yaml", "secrets/bitwarden.yaml"} {
			oldPath := filepath.Join(absRepo, filepath.FromSlash(oldRel))
			if err := os.Remove(oldPath); err == nil {
				fmt.Fprintf(out, "removed %s\n", oldRel)
			} else if !errors.Is(err, os.ErrNotExist) {
				return fmt.Errorf("remove %s: %w", oldRel, err)
			}
		}
	}

	fmt.Fprintln(out, "reminder: rotate distinct user/root passwords in secrets/hosts/{workstation,prl-dev-vm,vmw-dev-vm}.yaml and work-scoped github_token in secrets/workers/workstation-worker.yaml")
	return nil
}

func main() {
	var (
		repo             string
		workVaultEmail   string
		workPasswordHash string
		force            bool
		removeLegacy     bool
	)
	flag.StringVar(&repo, "repo", ".", "Path to the Nix flake repository root")
	flag.StringVar(&workVaultEmail, "vault-email-work", defaultWorkVaultMail, "Work Vaultwarden email written to secrets/work.yaml")
	flag.StringVar(&workPasswordHash, "work-password-hash", "", "Optional pre-hashed password for aragao-work (defaults to seeding from user_password)")
	flag.BoolVar(&force, "force", false, "Overwrite existing split secret files")
	flag.BoolVar(&removeLegacy, "remove-legacy", true, "Remove secrets/secrets.yaml and secrets/bitwarden.yaml after verified split")
	flag.Parse()

	if err := splitSecrets(repo, workVaultEmail, workPasswordHash, force, removeLegacy, os.Stdout); err != nil {
		fmt.Fprintf(os.Stderr, "sops-role-split: %v\n", err)
		os.Exit(1)
	}
}

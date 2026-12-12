package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func ageKeygen(t *testing.T, path string) string {
	t.Helper()
	cmd := exec.Command("age-keygen", "-o", path)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		t.Fatalf("age-keygen %s failed: %v (%s)", path, err, stderr.String())
	}
	out, err := exec.Command("age-keygen", "-y", path).Output()
	if err != nil {
		t.Fatalf("age-keygen -y %s failed: %v", path, err)
	}
	return strings.TrimSpace(string(out))
}

func decryptWithKey(t *testing.T, keyFile, yamlPath string) (map[string]any, error) {
	t.Helper()
	cmd := exec.Command("sops", "--decrypt", "--output-type", "json", yamlPath)
	cmd.Env = append(os.Environ(), "SOPS_AGE_KEY_FILE="+keyFile)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return nil, fmt.Errorf("%w: %s", err, string(out))
	}
	var m map[string]any
	if err := json.Unmarshal(out, &m); err != nil {
		return nil, err
	}
	return m, nil
}

func TestSplitSecretsEnforcesRoleRecipientBoundaries(t *testing.T) {
	tmp := t.TempDir()
	repo := filepath.Join(tmp, "repo")
	if err := os.MkdirAll(filepath.Join(repo, "secrets"), 0o755); err != nil {
		t.Fatal(err)
	}

	adminPriv := filepath.Join(tmp, "admin.key")
	wsPriv := filepath.Join(tmp, "ws.key")
	macWorkPriv := filepath.Join(tmp, "mac-work.key")
	prlPriv := filepath.Join(tmp, "prl.key")
	prlAltPriv := filepath.Join(tmp, "prl-alt.key")

	adminPub := ageKeygen(t, adminPriv)
	wsPub := ageKeygen(t, wsPriv)
	macWorkPub := ageKeygen(t, macWorkPriv)
	prlPub := ageKeygen(t, prlPriv)
	prlAltPub := ageKeygen(t, prlAltPriv)

	sopsYAML := fmt.Sprintf(`keys:
  - &admin_key %s
  - &workstation_key %s
  - &mac_work_key %s
  - &prl_dev_vm_key %s
  - &prl_dev_vm_alt_key %s
creation_rules:
  - path_regex: secrets/personal\.yaml$
    key_groups:
      - age:
          - *admin_key
          - *workstation_key
  - path_regex: secrets/work\.yaml$
    key_groups:
      - age:
          - *admin_key
          - *workstation_key
          - *mac_work_key
          - *prl_dev_vm_key
          - *prl_dev_vm_alt_key
  - path_regex: secrets/cursor-bridge\.yaml$
    key_groups:
      - age:
          - *admin_key
          - *workstation_key
          - *prl_dev_vm_key
          - *prl_dev_vm_alt_key
  - path_regex: secrets/hosts/workstation\.yaml$
    key_groups:
      - age:
          - *admin_key
          - *workstation_key
  - path_regex: secrets/hosts/prl-dev-vm\.yaml$
    key_groups:
      - age:
          - *admin_key
          - *workstation_key
          - *prl_dev_vm_key
          - *prl_dev_vm_alt_key
  - path_regex: secrets/hosts/vmw-dev-vm\.yaml$
    key_groups:
      - age:
          - *admin_key
          - *workstation_key
          - *prl_dev_vm_alt_key
  - path_regex: secrets/secrets\.yaml$
    key_groups:
      - age:
          - *admin_key
          - *workstation_key
`, adminPub, wsPub, macWorkPub, prlPub, prlAltPub)

	sopsCfg := filepath.Join(repo, ".sops.yaml")
	if err := os.WriteFile(sopsCfg, []byte(sopsYAML), 0o600); err != nil {
		t.Fatal(err)
	}

	legacy := map[string]any{
		"user_password":              "hash-user",
		"root_password":              "hash-root",
		"wifi_env":                   "wifi=secret",
		"ssh_key_github_personal":    "priv-personal",
		"ssh_pubkey_github_personal": "pub-personal",
		"ssh_passphrase_personal":    "pass-personal",
		"gpg_key_personal":           "gpg-personal",
		"gpg_passphrase_personal":    "gpg-pass-personal",
		"anthropic_api_key":          "ant-key",
		"open_ai_key":                "oai-key",
		"ssh_key_github_work":        "priv-work",
		"ssh_pubkey_github_work":     "pub-work",
		"ssh_passphrase_work":        "pass-work",
		"gpg_key_work":               "gpg-work",
		"gpg_passphrase_work":        "gpg-pass-work",
		"litellm_api_key":            "litellm-key",
		"litellm_base_url":           "https://litellm.invalid",
		"git_email_work":             "aragao@avaya.com",
		"cloudflare_dns_token":       "TBD",
		"lldap":                      map[string]any{"admin_password": "TBD"},
		"authelia":                   map[string]any{"jwt_secret": "TBD"},
		"matrix":                     map[string]any{"bot_token": "mx-tok", "alert_room_id": "!room:faragao.net"},
		"cursor-bridge":              map[string]any{"cert": "cb-cert", "key": "cb-key"},
	}
	legacyJSON, err := json.Marshal(legacy)
	if err != nil {
		t.Fatal(err)
	}

	cmd := exec.Command("sops", "--encrypt", "--config", sopsCfg, "--input-type", "json", "--output-type", "yaml", "--filename-override", "secrets/secrets.yaml", "/dev/stdin")
	cmd.Stdin = bytes.NewReader(legacyJSON)
	enc, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("encrypt fixture failed: %v (%s)", err, string(enc))
	}
	if err := os.WriteFile(filepath.Join(repo, "secrets/secrets.yaml"), enc, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, "secrets/bitwarden.yaml"), []byte("dummy\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	t.Setenv("SOPS_AGE_KEY_FILE", wsPriv)
	var log bytes.Buffer
	if err := splitSecrets(repo, "aragao@avaya.com", "", false, true, &log); err != nil {
		t.Fatalf("splitSecrets failed: %v", err)
	}

	// Legacy bundles must be removed.
	for _, old := range []string{"secrets/secrets.yaml", "secrets/bitwarden.yaml"} {
		if _, err := os.Stat(filepath.Join(repo, old)); !os.IsNotExist(err) {
			t.Fatalf("expected %s to be removed", old)
		}
	}

	// mac-work decrypts work.yaml (including vault_email_work), NOT personal or host bundles.
	workMap, err := decryptWithKey(t, macWorkPriv, filepath.Join(repo, "secrets/work.yaml"))
	if err != nil {
		t.Fatalf("mac-work should decrypt work.yaml: %v", err)
	}
	if workMap["vault_email_work"] != "aragao@avaya.com" {
		t.Fatalf("unexpected vault_email_work: %v", workMap["vault_email_work"])
	}
	for _, forbidden := range []string{"ssh_key_github_personal", "gpg_key_personal", "open_ai_key", "user_password", "cloudflare_dns_token"} {
		if _, exists := workMap[forbidden]; exists {
			t.Fatalf("work.yaml leaked %s", forbidden)
		}
	}

	for _, denied := range []string{
		"secrets/personal.yaml",
		"secrets/cursor-bridge.yaml",
		"secrets/hosts/workstation.yaml",
		"secrets/hosts/prl-dev-vm.yaml",
		"secrets/hosts/vmw-dev-vm.yaml",
	} {
		if _, err := decryptWithKey(t, macWorkPriv, filepath.Join(repo, denied)); err == nil {
			t.Fatalf("mac-work unexpectedly decrypted %s", denied)
		}
	}

	// prl-dev-vm decrypts work, cursor-bridge, hosts/prl-dev-vm, NOT personal or workstation host bundle.
	if _, err := decryptWithKey(t, prlPriv, filepath.Join(repo, "secrets/cursor-bridge.yaml")); err != nil {
		t.Fatalf("prl-dev-vm should decrypt cursor-bridge.yaml: %v", err)
	}
	if _, err := decryptWithKey(t, prlPriv, filepath.Join(repo, "secrets/hosts/prl-dev-vm.yaml")); err != nil {
		t.Fatalf("prl-dev-vm should decrypt hosts/prl-dev-vm.yaml: %v", err)
	}
	for _, denied := range []string{"secrets/personal.yaml", "secrets/hosts/workstation.yaml"} {
		if _, err := decryptWithKey(t, prlPriv, filepath.Join(repo, denied)); err == nil {
			t.Fatalf("prl-dev-vm unexpectedly decrypted %s", denied)
		}
	}

	// workstation decrypts personal.yaml and hosts/workstation.yaml (including work_user_password).
	personalMap, err := decryptWithKey(t, wsPriv, filepath.Join(repo, "secrets/personal.yaml"))
	if err != nil {
		t.Fatalf("workstation should decrypt personal.yaml: %v", err)
	}
	if _, exists := personalMap["ssh_key_github_work"]; exists {
		t.Fatalf("personal.yaml leaked work key")
	}
	wsHostMap, err := decryptWithKey(t, wsPriv, filepath.Join(repo, "secrets/hosts/workstation.yaml"))
	if err != nil {
		t.Fatalf("workstation should decrypt hosts/workstation.yaml: %v", err)
	}
	if wsHostMap["work_user_password"] != "hash-user" {
		t.Fatalf("unexpected work_user_password: %v", wsHostMap["work_user_password"])
	}
}

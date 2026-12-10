package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const sampleRust = `
pub struct OtherStruct {
    pub ignored: bool,
}

#[derive(Debug)]
pub struct AgentConfig {
    pub enabled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_provider: Option<String>,
    pub eval_js: EvalJsPolicy,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub dev_inspect_origins: Vec<String>,
    pub ephemeral_password_fill: bool,
    pub providers: BTreeMap<String, AgentProviderConfig>,
}
`

func writeFixture(t *testing.T, rust, nixJSON, cfgJSON string) (string, string, string) {
	t.Helper()
	dir := t.TempDir()
	r := filepath.Join(dir, "agent.rs")
	n := filepath.Join(dir, "nix.json")
	c := filepath.Join(dir, "config.json")
	if err := os.WriteFile(r, []byte(rust), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(n, []byte(nixJSON), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(c, []byte(cfgJSON), 0o600); err != nil {
		t.Fatal(err)
	}
	return r, n, c
}

func TestVerifyParity_PassesOnExactMatch(t *testing.T) {
	r, n, c := writeFixture(
		t,
		sampleRust,
		`["default_provider","dev_inspect_origins","enabled","ephemeral_password_fill","eval_js","providers"]`,
		`{"agent":{"enabled":true,"default_provider":"local","eval_js":"ephemeral_and_loopback","dev_inspect_origins":["https://parity.invalid"],"ephemeral_password_fill":false,"providers":{"parity":{}}}}`,
	)
	if err := verifyParity(r, n, c); err != nil {
		t.Fatalf("expected parity pass, got %v", err)
	}
}

func TestVerifyParity_FailsWhenRenderedTomlOmitsInheritedField(t *testing.T) {
	r, n, c := writeFixture(
		t,
		sampleRust,
		`["default_provider","dev_inspect_origins","enabled","ephemeral_password_fill","eval_js","providers"]`,
		`{"agent":{"enabled":true,"default_provider":"local","dev_inspect_origins":["https://parity.invalid"],"ephemeral_password_fill":false,"providers":{"parity":{}}}}`,
	)
	err := verifyParity(r, n, c)
	if err == nil {
		t.Fatal("expected failure when rendered [agent] TOML omits eval_js")
	}
	if !strings.Contains(err.Error(), "eval_js") {
		t.Fatalf("expected error to name eval_js, got %v", err)
	}
}

func TestVerifyParity_FailsWhenNixOptionMissingOrExtra(t *testing.T) {
	r, n, c := writeFixture(
		t,
		sampleRust,
		`["default_provider","enabled","ephemeral_password_fill","eval_js","providers","stale_opt"]`,
		`{"agent":{"enabled":true,"default_provider":"local","eval_js":"ephemeral_and_loopback","dev_inspect_origins":["https://parity.invalid"],"ephemeral_password_fill":false,"providers":{"parity":{}}}}`,
	)
	err := verifyParity(r, n, c)
	if err == nil {
		t.Fatal("expected failure when Nix options diverge from AgentConfig")
	}
	if !strings.Contains(err.Error(), "dev_inspect_origins") || !strings.Contains(err.Error(), "stale_opt") {
		t.Fatalf("expected missing dev_inspect_origins and extra stale_opt in error, got %v", err)
	}
}

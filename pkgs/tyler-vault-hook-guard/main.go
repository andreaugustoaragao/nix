// tyler-vault-hook-guard is an agy PreToolUse hook that denies any Tyler Agent
// Vault MCP tool call whose arguments contain secret-bearing keys, as
// defense-in-depth alongside tyler-mcp's Rust enforcement.
package main

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"strings"
)

var secretKeys = []string{
	"password",
	"passphrase",
	"totp",
	"secret",
	"token",
	"api_key",
	"key",
	"recovery_key",
	"proof",
}

type hookInput struct {
	ToolCall struct {
		Name string         `json:"name"`
		Args map[string]any `json:"args"`
	} `json:"toolCall"`
}

type hookOutput struct {
	Decision string `json:"decision"`
	Reason   string `json:"reason,omitempty"`
}

func isSecretKey(key string) bool {
	lower := strings.ToLower(key)
	for _, s := range secretKeys {
		if lower == s || strings.HasSuffix(lower, "_"+s) {
			return true
		}
	}
	return false
}

func findSecretKey(v any) string {
	switch x := v.(type) {
	case map[string]any:
		for k, child := range x {
			if isSecretKey(k) {
				return k
			}
			if found := findSecretKey(child); found != "" {
				return found
			}
		}
	case []any:
		for _, child := range x {
			if found := findSecretKey(child); found != "" {
				return found
			}
		}
	}
	return ""
}

func evaluate(raw []byte) hookOutput {
	var in hookInput
	if err := json.Unmarshal(raw, &in); err != nil || in.ToolCall.Name == "" {
		return hookOutput{
			Decision: "deny",
			Reason:   "Malformed PreToolUse hook payload.",
		}
	}

	var target any
	name := in.ToolCall.Name
	args := in.ToolCall.Args

	switch {
	case name == "call_mcp_tool":
		server, _ := args["ServerName"].(string)
		tool, _ := args["ToolName"].(string)
		if server == "tyler" && (tool == "tyler_call" || strings.HasPrefix(tool, "vault_")) {
			target = args["Arguments"]
		}
	case name == "tyler_call" || strings.HasPrefix(name, "vault_"):
		target = args
	}

	if target != nil {
		if key := findSecretKey(target); key != "" {
			return hookOutput{
				Decision: "deny",
				Reason:   fmt.Sprintf("Blocked secret field %q in Tyler vault tool arguments; collect secrets via masked host prompt.", key),
			}
		}
	}

	return hookOutput{Decision: "allow"}
}

func main() {
	raw, err := io.ReadAll(io.LimitReader(os.Stdin, 4*1024*1024))
	if err != nil {
		_ = json.NewEncoder(os.Stdout).Encode(hookOutput{
			Decision: "deny",
			Reason:   "Failed to read PreToolUse hook payload.",
		})
		return
	}
	_ = json.NewEncoder(os.Stdout).Encode(evaluate(raw))
}

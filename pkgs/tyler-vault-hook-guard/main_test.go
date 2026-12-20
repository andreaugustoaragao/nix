package main

import (
	"encoding/json"
	"strings"
	"testing"
)

func evalJSON(t *testing.T, v any) hookOutput {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return evaluate(b)
}

func TestEvaluate(t *testing.T) {
	t.Run("deny nested secret in call_mcp_tool tyler_call", func(t *testing.T) {
		out := evalJSON(t, map[string]any{
			"toolCall": map[string]any{
				"name": "call_mcp_tool",
				"args": map[string]any{
					"ServerName": "tyler",
					"ToolName":   "tyler_call",
					"Arguments": map[string]any{
						"tool": "vault_prompt_action",
						"arguments": map[string]any{
							"action":   "unlock",
							"defaults": map[string]any{"password": "leak"},
						},
					},
				},
			},
		})
		if out.Decision != "deny" || !strings.Contains(out.Reason, `"password"`) {
			t.Fatalf("unexpected result: %+v", out)
		}
	})

	t.Run("deny suffixed secret in call_mcp_tool vault_prompt_action", func(t *testing.T) {
		out := evalJSON(t, map[string]any{
			"toolCall": map[string]any{
				"name": "call_mcp_tool",
				"args": map[string]any{
					"ServerName": "tyler",
					"ToolName":   "vault_prompt_action",
					"Arguments": map[string]any{
						"action":   "create",
						"defaults": map[string]any{"master_password": "leak"},
					},
				},
			},
		})
		if out.Decision != "deny" || !strings.Contains(out.Reason, `"master_password"`) {
			t.Fatalf("unexpected result: %+v", out)
		}
	})

	t.Run("deny direct vault_prompt_action secret", func(t *testing.T) {
		out := evalJSON(t, map[string]any{
			"toolCall": map[string]any{
				"name": "vault_prompt_action",
				"args": map[string]any{
					"action":   "save_item",
					"defaults": map[string]any{"nested": []any{map[string]any{"totp": "123456"}}},
				},
			},
		})
		if out.Decision != "deny" || !strings.Contains(out.Reason, `"totp"`) {
			t.Fatalf("unexpected result: %+v", out)
		}
	})

	t.Run("allow safe tyler vault call", func(t *testing.T) {
		out := evalJSON(t, map[string]any{
			"toolCall": map[string]any{
				"name": "call_mcp_tool",
				"args": map[string]any{
					"ServerName": "tyler",
					"ToolName":   "vault_prompt_action",
					"Arguments": map[string]any{
						"action":   "enroll_agent",
						"defaults": map[string]any{"name": "agy-personal"},
					},
				},
			},
		})
		if out.Decision != "allow" {
			t.Fatalf("expected allow, got: %+v", out)
		}
	})

	t.Run("allow non-tyler tool even with key field", func(t *testing.T) {
		out := evalJSON(t, map[string]any{
			"toolCall": map[string]any{
				"name": "call_mcp_tool",
				"args": map[string]any{
					"ServerName": "other",
					"ToolName":   "set_config",
					"Arguments":  map[string]any{"key": "theme"},
				},
			},
		})
		if out.Decision != "allow" {
			t.Fatalf("expected allow, got: %+v", out)
		}
	})

	t.Run("fail closed on malformed json", func(t *testing.T) {
		out := evaluate([]byte("{bad"))
		if out.Decision != "deny" {
			t.Fatalf("expected deny on malformed JSON, got: %+v", out)
		}
	})
}

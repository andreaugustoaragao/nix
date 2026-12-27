use std::io::{self, BufRead, Write};

use serde_json::{json, Value};

use crate::elevate::{probe_vault_sudo, run_elevated_with_vault};
use crate::gpg::{is_key_unlocked, resolve_signing_key};
use crate::queue::{enqueue_and_wait, resolve_tern_pane, InteractionKind};
use crate::secret::{assert_no_secret_keys, format_shell_argv};
use crate::vault::{
    format_vault_summary, normalize_profile, run_vault_ctl_read, READ_OPS, VAULT_ACTIONS,
};

pub fn run_mcp_server(agent_name: &str) -> Result<(), String> {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = stdout.lock();

    for line in stdin.lock().lines() {
        let line = match line {
            Ok(l) => l,
            Err(e) => return Err(format!("read stdin: {e}")),
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(req) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let id = req.get("id").cloned();
        let method = req.get("method").and_then(|v| v.as_str()).unwrap_or("");
        let params = req.get("params").cloned().unwrap_or_else(|| json!({}));

        // Notifications carry no `id` and expect no reply.
        let Some(req_id) = id else {
            continue;
        };

        let response = match method {
            "initialize" => {
                let protocol = params
                    .get("protocolVersion")
                    .and_then(|v| v.as_str())
                    .unwrap_or("2025-03-26");
                json!({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": {
                        "protocolVersion": protocol,
                        "capabilities": {
                            "tools": { "listChanged": false }
                        },
                        "serverInfo": {
                            "name": "tern-agent-interact",
                            "version": env!("CARGO_PKG_VERSION")
                        }
                    }
                })
            }
            "ping" => json!({ "jsonrpc": "2.0", "id": req_id, "result": {} }),
            "tools/list" => json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "result": { "tools": tool_definitions() }
            }),
            "tools/call" => {
                let name = params.get("name").and_then(|v| v.as_str()).unwrap_or("");
                let args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
                let call_result = dispatch_tool(name, &args, agent_name);
                json!({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": call_result
                })
            }
            _ => json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "error": { "code": -32601, "message": format!("Method not found: {method}") }
            }),
        };

        let serialized = serde_json::to_string(&response)
            .map_err(|e| format!("encode mcp response: {e}"))?;
        writeln!(out, "{serialized}").map_err(|e| format!("write stdout: {e}"))?;
        out.flush().map_err(|e| format!("flush stdout: {e}"))?;
    }
    Ok(())
}

pub fn tool_definitions() -> Value {
    json!([
        {
            "name": "tyler_vault_status",
            "description": "Read non-secret Tyler Agent Vault state (status, items, agents, requests, activity, accounts, invitations, generation) for automation-work or automation-personal.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "profile": {
                        "type": "string",
                        "enum": ["work", "personal", "automation-work", "automation-personal"]
                    },
                    "kind": {
                        "type": "string",
                        "enum": ["status", "items", "agents", "requests", "activity", "accounts", "invitations", "generation"]
                    }
                }
            }
        },
        {
            "name": "tyler_vault_action",
            "description": "Run an interactive Tyler Agent Vault action in Tern's native masked TSP drawer (below Outline). Supports prepare_login, choose_login, unlock, create, lock, mode, save_item, create_login, update_login, save_oauth, delete_item, decide_request, submit_challenge, submit_card, import, list_identities, list_cards, enroll_agent, pair, sudo_leases, sudo_revoke, and lockdown. Never pass secrets in defaults.",
            "inputSchema": {
                "type": "object",
                "required": ["action"],
                "properties": {
                    "action": {
                        "type": "string",
                        "enum": VAULT_ACTIONS
                    },
                    "profile": {
                        "type": "string",
                        "enum": ["work", "personal", "automation-work", "automation-personal"]
                    },
                    "reason": { "type": "string", "maxLength": 240 },
                    "defaults": { "type": "object" }
                }
            }
        },
        {
            "name": "elevate",
            "description": "Run a single command as root on Linux after explicit human review and authentication inside Tern's native masked TSP drawer (with Tyler Agent Vault sudo lease support and PAM fallback). Pass exact argv (no implicit shell) and a concise reason. Never pass passwords in arguments.",
            "inputSchema": {
                "type": "object",
                "required": ["argv", "reason"],
                "properties": {
                    "argv": {
                        "type": "array",
                        "items": { "type": "string", "minLength": 1 },
                        "minItems": 1,
                        "maxItems": 128
                    },
                    "reason": { "type": "string", "minLength": 1, "maxLength": 240 },
                    "cwd": { "type": "string" },
                    "timeoutSec": { "type": "integer", "minimum": 1, "maximum": 600 }
                }
            }
        },
        {
            "name": "gpg_unlock",
            "description": "Prompt the user in Tern's native masked TSP drawer to unlock and cache a GPG signing key in gpg-agent (no GUI pinentry required). Call when git commit signing fails with a pinentry timeout.",
            "inputSchema": {
                "type": "object",
                "required": ["reason"],
                "properties": {
                    "reason": { "type": "string", "minLength": 1, "maxLength": 240 },
                    "keyId": { "type": "string" }
                }
            }
        }
    ])
}

fn current_cwd() -> String {
    std::env::current_dir()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|_| "/tmp".to_string())
}

fn tool_text(text: &str, is_error: bool) -> Value {
    json!({
        "content": [{ "type": "text", "text": text }],
        "isError": is_error
    })
}

fn dispatch_tool(name: &str, args: &Value, agent: &str) -> Value {
    match name {
        "tyler_vault_status" => handle_vault_status(args),
        "tyler_vault_action" => handle_vault_action(args, agent),
        "elevate" => handle_elevate(args, agent),
        "gpg_unlock" => handle_gpg_unlock(args, agent),
        other => tool_text(&format!("Unknown tool: {other}"), true),
    }
}

fn handle_vault_status(args: &Value) -> Value {
    let cwd = current_cwd();
    let profile = normalize_profile(args.get("profile").and_then(|v| v.as_str()), &cwd);
    let kind = args.get("kind").and_then(|v| v.as_str()).unwrap_or("status");
    let op = if kind == "items" { "list" } else { kind };
    if !READ_OPS.contains(&op) {
        return tool_text(&format!("Unsupported vault status kind: {kind}"), true);
    }
    let res = run_vault_ctl_read(&profile, op);
    if !res.ok {
        return tool_text(
            &res.error
                .unwrap_or_else(|| format!("tyler-vault-ctl {op} failed")),
            true,
        );
    }
    if op == "status" {
        let summary = format_vault_summary(&res.data, &profile);
        let body = serde_json::to_string_pretty(&res.data).unwrap_or_default();
        tool_text(&format!("{summary}\n{body}"), false)
    } else {
        let body = serde_json::to_string_pretty(&res.data).unwrap_or_default();
        tool_text(&body, false)
    }
}

fn handle_vault_action(args: &Value, agent: &str) -> Value {
    let cwd = current_cwd();
    let Some(action) = args.get("action").and_then(|v| v.as_str()) else {
        return tool_text("tyler_vault_action requires string `action`.", true);
    };
    if !VAULT_ACTIONS.contains(&action) {
        return tool_text(&format!("Unsupported tyler_vault_action: {action}"), true);
    }
    let defaults = args.get("defaults").cloned().unwrap_or_else(|| json!({}));
    if let Err(err) = assert_no_secret_keys(&defaults, "defaults") {
        return tool_text(&err, true);
    }
    let profile = normalize_profile(args.get("profile").and_then(|v| v.as_str()), &cwd);

    // Pure non-secret read actions need no drawer.
    if READ_OPS.contains(&action) {
        let res = run_vault_ctl_read(&profile, action);
        return if res.ok {
            tool_text(
                &serde_json::to_string_pretty(&res.data).unwrap_or_default(),
                false,
            )
        } else {
            tool_text(&res.error.unwrap_or_else(|| "vault read failed".into()), true)
        };
    }

    let Some(pane) = resolve_tern_pane() else {
        return tool_text(
            "Interactive tyler_vault_action requires running inside a Tern pane (TERN_PANE unset and no ancestor Tern pane matched).",
            true,
        );
    };

    let reason = args
        .get("reason")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    let payload = json!({
        "action": action,
        "profile": profile,
        "reason": reason,
        "defaults": defaults,
    });
    match enqueue_and_wait(
        &pane,
        agent,
        InteractionKind::TylerVault,
        &format!("Tyler Vault: {action}"),
        &cwd,
        payload,
        240,
    ) {
        Ok(resp) => {
            let text = if !resp.text.is_empty() {
                resp.text
            } else if let Some(err) = resp.error {
                err
            } else {
                serde_json::to_string_pretty(&resp.data).unwrap_or_default()
            };
            tool_text(&text, !resp.ok)
        }
        Err(e) => tool_text(&e, true),
    }
}

fn handle_elevate(args: &Value, agent: &str) -> Value {
    if let Err(err) = assert_no_secret_keys(args, "elevate") {
        return tool_text(&err, true);
    }
    let Some(argv_val) = args.get("argv").and_then(|v| v.as_array()) else {
        return tool_text("elevate requires non-empty string array `argv`.", true);
    };
    let argv: Vec<String> = argv_val
        .iter()
        .filter_map(|v| v.as_str().map(str::to_string))
        .collect();
    if argv.is_empty() || argv.len() != argv_val.len() || argv.iter().any(|s| s.is_empty()) {
        return tool_text("elevate `argv` must contain only non-empty strings.", true);
    }
    let reason = args
        .get("reason")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if reason.is_empty() {
        return tool_text("elevate requires a concise non-empty `reason`.", true);
    }

    let base_cwd = current_cwd();
    let cwd = args
        .get("cwd")
        .and_then(|v| v.as_str())
        .map(|raw| {
            let p = std::path::Path::new(raw);
            if p.is_absolute() {
                raw.to_string()
            } else {
                std::path::Path::new(&base_cwd)
                    .join(p)
                    .to_string_lossy()
                    .to_string()
            }
        })
        .unwrap_or(base_cwd);

    if !std::path::Path::new(&cwd).is_dir() {
        return tool_text(&format!("Working directory does not exist: {cwd}"), true);
    }

    let timeout_sec = args
        .get("timeoutSec")
        .and_then(|v| v.as_u64())
        .unwrap_or(120)
        .clamp(1, 600);

    // Fast path: if Tyler Agent Vault already has an active lease approving this exact command,
    // execute immediately with zero UI interruption (matching OMP/Pi elevate).
    if let Some(auth) = probe_vault_sudo(&argv, &cwd, &reason, agent, None) {
        if auth.status == "approved" {
            if let (Some(token), Some(digest)) = (auth.token.as_deref(), auth.digest.as_deref()) {
                match run_elevated_with_vault(
                    &argv,
                    &cwd,
                    &auth.socket_path,
                    token,
                    digest,
                    timeout_sec,
                ) {
                    Ok(res) if !res.auth_rejected => {
                        return format_elevate_result(&argv, &res);
                    }
                    Ok(_) | Err(_) => {
                        // Fall through to interactive drawer if lease token rejected.
                    }
                }
            }
        }
    }

    let Some(pane) = resolve_tern_pane() else {
        return tool_text(
            "Privilege elevation requires an interactive Tern pane (refused outside Tern).",
            true,
        );
    };

    let payload = json!({
        "argv": argv,
        "reason": reason,
        "cwd": cwd,
        "timeoutSec": timeout_sec,
    });
    match enqueue_and_wait(
        &pane,
        agent,
        InteractionKind::Elevate,
        "Elevate (sudo)",
        &cwd,
        payload,
        timeout_sec + 180,
    ) {
        Ok(resp) => {
            let text = if !resp.text.is_empty() {
                resp.text
            } else if let Some(err) = resp.error {
                err
            } else {
                serde_json::to_string_pretty(&resp.data).unwrap_or_default()
            };
            tool_text(&text, !resp.ok)
        }
        Err(e) => tool_text(&e, true),
    }
}

fn format_elevate_result(argv: &[String], res: &crate::elevate::ElevatedRunResult) -> Value {
    let cmd = format_shell_argv(argv);
    let code = res
        .exit_code
        .map(|c| c.to_string())
        .unwrap_or_else(|| "signal".to_string());
    let mut text = format!("elevate `{cmd}` exited {code} ({:.2}s)", res.wall_time_sec);
    if res.truncated {
        text.push_str(" [output truncated]");
    }
    if !res.output.trim().is_empty() {
        text.push('\n');
        text.push_str(&res.output);
    }
    tool_text(&text, res.exit_code != Some(0) || res.timed_out)
}

fn handle_gpg_unlock(args: &Value, agent: &str) -> Value {
    if let Err(err) = assert_no_secret_keys(args, "gpg_unlock") {
        return tool_text(&err, true);
    }
    let reason = args
        .get("reason")
        .and_then(|v| v.as_str())
        .unwrap_or("Unlock GPG signing key")
        .trim()
        .to_string();
    let explicit_key = args.get("keyId").and_then(|v| v.as_str());
    let cwd = current_cwd();

    let key = match resolve_signing_key(&cwd, explicit_key) {
        Ok(k) => k,
        Err(e) => return tool_text(&e, true),
    };

    if is_key_unlocked(&key.signing_grip) {
        return tool_text(
            &format!(
                "GPG signing key {} ({}) is already unlocked in gpg-agent.",
                key.key_id, key.uid
            ),
            false,
        );
    }

    let Some(pane) = resolve_tern_pane() else {
        return tool_text(
            "gpg_unlock requires an interactive Tern pane (refused outside Tern).",
            true,
        );
    };

    let payload = json!({
        "reason": reason,
        "key": key,
    });
    match enqueue_and_wait(
        &pane,
        agent,
        InteractionKind::GpgUnlock,
        "Unlock GPG Key",
        &cwd,
        payload,
        180,
    ) {
        Ok(resp) => {
            let text = if !resp.text.is_empty() {
                resp.text
            } else if let Some(err) = resp.error {
                err
            } else {
                "GPG unlock finished.".to_string()
            };
            tool_text(&text, !resp.ok)
        }
        Err(e) => tool_text(&e, true),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tool_definitions_include_all_four_interactive_tools() {
        let defs = tool_definitions();
        let names: Vec<&str> = defs
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|t| t.get("name").and_then(|v| v.as_str()))
            .collect();
        assert_eq!(
            names,
            vec!["tyler_vault_status", "tyler_vault_action", "elevate", "gpg_unlock"]
        );
    }

    #[test]
    fn handle_vault_action_rejects_secret_defaults() {
        let res = handle_vault_action(
            &json!({"action": "unlock", "defaults": {"password": "leak"}}),
            "codex",
        );
        assert_eq!(res.get("isError").and_then(|v| v.as_bool()), Some(true));
    }
}

use std::collections::BTreeMap;
use std::io::{self, BufRead, Write};

use serde_json::{json, Map, Value};

use crate::elevate::{probe_vault_sudo, run_elevated_pam, run_elevated_with_vault};
use crate::gpg::{is_key_unlocked, resolve_signing_key, unlock_gpg_key};
use crate::queue::{enqueue_and_wait, resolve_tern_pane, InteractionKind};
use crate::secret::{
    assert_no_secret_keys, assert_no_secret_keys_except_top_level, build_secret_json_payload,
    extract_password_file_arg, extract_secret_files_arg, format_shell_argv, read_secret_file,
    SecretBuf,
};
use crate::vault::{
    format_vault_ctl_prompt_command, format_vault_summary, normalize_profile, run_vault_ctl_call,
    run_vault_ctl_call_secret, run_vault_ctl_prompt, run_vault_ctl_read, VaultCallResult, READ_OPS,
    VAULT_ACTIONS,
};

const SAFE_DEFENSIVE_VAULT_ACTIONS: &[&str] = &[
    "lock",
    "lockdown",
    "sudo_leases",
    "sudo_revoke",
    "revoke",
];

const SAVE_PLAIN_FIELDS: &[&str] = &[
    "username",
    "mode",
    "identity_path",
    "identity_field",
    "host_key",
    "sudo_same_as_login",
];

const SAVE_SECRET_FIELDS: &[&str] = &[
    "password",
    "totp",
    "private_key",
    "passphrase",
    "sudo_password",
];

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
            "description": "Run a Tyler Agent Vault action. Inside Tern, opens Tern's native masked TSP drawer (below Outline). Outside Tern (e.g. T3 Code), supports safe defensive actions directly, headless unlock/import/brand-new save_item via 0600 passwordFile/secretFiles collected with request_secret(delivery: 'file'), and interactive human prompts via tyler-vault-ctl prompt when a GUI display is available. Never silently self-approves grants, pending requests, agent enrollment, or edits to existing items. Never pass literal secrets in defaults.",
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
                    "defaults": { "type": "object" },
                    "passwordFile": {
                        "type": "string",
                        "minLength": 1,
                        "description": "Absolute path to a 0600 secret file (e.g. from T3 Code request_secret with delivery: 'file') for non-Tern unlock (Agent Vault password) or import preview (everyday Vault password). Never pass a literal password."
                    },
                    "secretFiles": {
                        "type": "object",
                        "additionalProperties": false,
                        "description": "Map of allowed secret field names to absolute 0600 file paths (e.g. from T3 Code request_secret with delivery: 'file') for non-Tern unlock, import, or brand-new save_item/create_login (when defaults.id is absent).",
                        "properties": {
                            "password": { "type": "string", "minLength": 1 },
                            "everyday_password": { "type": "string", "minLength": 1 },
                            "totp": { "type": "string", "minLength": 1 },
                            "reauth_password": { "type": "string", "minLength": 1 },
                            "private_key": { "type": "string", "minLength": 1 },
                            "passphrase": { "type": "string", "minLength": 1 },
                            "sudo_password": { "type": "string", "minLength": 1 }
                        }
                    }
                }
            }
        },
        {
            "name": "elevate",
            "description": "Run a single command as root on Linux after explicit human review and authentication. Inside Tern, uses Tern's native masked TSP drawer (with Tyler Agent Vault sudo lease support and PAM fallback). Outside Tern (e.g. T3 Code), collect the PAM sudo password via request_secret(delivery: 'file') and pass the resulting 0600 path as passwordFile. Pass exact argv (no implicit shell) and a concise reason. Never pass literal passwords in arguments.",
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
                    "timeoutSec": { "type": "integer", "minimum": 1, "maximum": 600 },
                    "passwordFile": {
                        "type": "string",
                        "minLength": 1,
                        "description": "Absolute path to a 0600 file containing the PAM sudo password for non-Tern sessions (e.g. T3 Code request_secret with delivery: 'file'). Never pass a literal password."
                    }
                }
            }
        },
        {
            "name": "gpg_unlock",
            "description": "Unlock and cache a GPG signing key in gpg-agent (no GUI pinentry required). Inside Tern, prompts in Tern's native masked TSP drawer. Outside Tern (e.g. T3 Code), collect the GPG passphrase via request_secret(delivery: 'file') and pass the resulting 0600 path as passwordFile. Call when git commit signing fails with a pinentry timeout.",
            "inputSchema": {
                "type": "object",
                "required": ["reason"],
                "properties": {
                    "reason": { "type": "string", "minLength": 1, "maxLength": 240 },
                    "keyId": { "type": "string" },
                    "passwordFile": {
                        "type": "string",
                        "minLength": 1,
                        "description": "Absolute path to a 0600 file containing the GPG key passphrase for non-Tern sessions (e.g. T3 Code request_secret with delivery: 'file'). Never pass a literal passphrase."
                    }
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

fn has_gui_display() -> bool {
    std::env::var("WAYLAND_DISPLAY")
        .ok()
        .map(|v| !v.trim().is_empty())
        .unwrap_or(false)
        || std::env::var("DISPLAY")
            .ok()
            .map(|v| !v.trim().is_empty())
            .unwrap_or(false)
}

fn vault_result_to_tool_text(res: VaultCallResult, fallback_err: &str) -> Value {
    if res.ok {
        tool_text(
            &serde_json::to_string_pretty(&res.data).unwrap_or_default(),
            false,
        )
    } else {
        tool_text(
            &res.error.unwrap_or_else(|| fallback_err.to_string()),
            true,
        )
    }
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
    handle_vault_action_with_env(args, agent, resolve_tern_pane(), has_gui_display())
}

fn handle_vault_action_with_env(
    args: &Value,
    agent: &str,
    in_tern_pane: Option<String>,
    has_gui: bool,
) -> Value {
    let cwd = current_cwd();
    let Some(action) = args.get("action").and_then(|v| v.as_str()) else {
        return tool_text("tyler_vault_action requires string `action`.", true);
    };
    if !VAULT_ACTIONS.contains(&action) {
        return tool_text(&format!("Unsupported tyler_vault_action: {action}"), true);
    }
    let defaults = args.get("defaults").cloned().unwrap_or_else(|| json!({}));
    if !defaults.is_object() {
        return tool_text("tyler_vault_action `defaults` must be a JSON object.", true);
    }
    if let Err(err) = assert_no_secret_keys(&defaults, "defaults") {
        return tool_text(&err, true);
    }
    if let Err(err) = assert_no_secret_keys_except_top_level(
        args,
        "tyler_vault_action",
        &["passwordFile", "secretFiles"],
    ) {
        return tool_text(&err, true);
    }
    let password_file = match extract_password_file_arg(args) {
        Ok(p) => p,
        Err(e) => return tool_text(&e, true),
    };
    let secret_files = match extract_secret_files_arg(args) {
        Ok(m) => m,
        Err(e) => return tool_text(&e, true),
    };
    let profile = normalize_profile(args.get("profile").and_then(|v| v.as_str()), &cwd);

    // Pure non-secret read actions need no drawer.
    if READ_OPS.contains(&action) {
        let res = run_vault_ctl_read(&profile, action);
        return vault_result_to_tool_text(res, "vault read failed");
    }

    // Inside Tern with no explicit passwordFile/secretFiles, preserve existing TSP drawer flow.
    if let Some(pane) = in_tern_pane {
        if password_file.is_none() && secret_files.is_empty() {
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
            return match enqueue_and_wait(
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
            };
        }
    }

    // Safe defensive actions (no privilege expansion).
    if SAFE_DEFENSIVE_VAULT_ACTIONS.contains(&action) {
        let res = run_vault_ctl_call(&profile, action, &defaults);
        return vault_result_to_tool_text(res, &format!("tyler-vault-ctl {action} failed"));
    }

    match action {
        "unlock" => handle_vault_unlock_headless(
            &profile,
            &defaults,
            password_file.as_deref(),
            &secret_files,
            has_gui,
        ),
        "import" => handle_vault_import_headless(
            &profile,
            &defaults,
            password_file.as_deref(),
            &secret_files,
            has_gui,
        ),
        "save_item" | "create_login" => handle_vault_save_headless(
            &profile,
            action,
            &defaults,
            password_file.as_deref(),
            &secret_files,
            has_gui,
        ),
        _ => handle_vault_human_prompt_fallback(&profile, action, &defaults, has_gui),
    }
}

fn handle_vault_unlock_headless(
    profile: &str,
    defaults: &Value,
    password_file: Option<&str>,
    secret_files: &BTreeMap<String, String>,
    has_gui: bool,
) -> Value {
    if password_file.is_some() && secret_files.contains_key("password") {
        return tool_text(
            "Conflicting inputs for `unlock`: provide either `passwordFile` or `secretFiles.password`, not both.",
            true,
        );
    }
    if let Some(unexpected) = secret_files.keys().find(|k| k.as_str() != "password") {
        return tool_text(
            &format!("Unsupported `secretFiles.{unexpected}` for `unlock` (only `password` is accepted)."),
            true,
        );
    }
    let pw_path = password_file.or_else(|| secret_files.get("password").map(String::as_str));
    if let Some(path) = pw_path {
        let mut pw = match read_secret_file(path) {
            Ok(b) => b,
            Err(e) => return tool_text(&e, true),
        };
        let empty_plain = Map::new();
        let payload_res = build_secret_json_payload(&empty_plain, &[("password", &pw)], None);
        pw.clear();
        let mut payload = match payload_res {
            Ok(b) => b,
            Err(e) => return tool_text(&e, true),
        };
        let res = run_vault_ctl_call_secret(profile, "unlock", &mut payload);
        payload.clear();
        return vault_result_to_tool_text(res, "Vault unlock failed.");
    }
    if has_gui {
        let res = run_vault_ctl_prompt(profile, "unlock", defaults);
        return vault_result_to_tool_text(res, "Vault unlock prompt failed.");
    }
    let cmd = format_vault_ctl_prompt_command(profile, "unlock", defaults);
    tool_text(
        &format!(
            "tyler_vault_action(unlock) outside Tern requires `passwordFile` (or `secretFiles.password`) when no GUI display is available. Collect the Agent Vault master password via T3 Code `request_secret` with `delivery: \"file\"` and pass the resulting 0600 file path as `passwordFile` (or run `{cmd}` in a terminal)."
        ),
        true,
    )
}

fn handle_vault_import_headless(
    profile: &str,
    defaults: &Value,
    password_file: Option<&str>,
    secret_files: &BTreeMap<String, String>,
    has_gui: bool,
) -> Value {
    let has_preview = defaults.get("preview").is_some();
    let has_selected = defaults.get("selected").is_some();
    if has_preview && has_selected {
        let preview_ok = defaults
            .get("preview")
            .and_then(|v| v.as_str())
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false);
        let selected_ok = defaults
            .get("selected")
            .and_then(|v| v.as_array())
            .map(|a| !a.is_empty())
            .unwrap_or(false);
        if !preview_ok || !selected_ok {
            return tool_text(
                "tyler_vault_action(import) commit requires non-empty string `defaults.preview` and non-empty array `defaults.selected`.",
                true,
            );
        }
        if password_file.is_some() {
            return tool_text(
                "Do not pass `passwordFile` during `import` commit (only optional `secretFiles.reauth_password` is accepted).",
                true,
            );
        }
        if let Some(unexpected) = secret_files
            .keys()
            .find(|k| k.as_str() != "reauth_password")
        {
            return tool_text(
                &format!("Unsupported `secretFiles.{unexpected}` during `import` commit (only `reauth_password` is accepted)."),
                true,
            );
        }
        let mut reauth: Option<SecretBuf> = match secret_files.get("reauth_password") {
            Some(p) => match read_secret_file(p) {
                Ok(b) => Some(b),
                Err(e) => return tool_text(&e, true),
            },
            None => None,
        };
        let top_plain = defaults.as_object().cloned().unwrap_or_default();
        let top_secrets: Vec<(&str, &SecretBuf)> = reauth
            .as_ref()
            .map(|b| vec![("reauth_password", b)])
            .unwrap_or_default();
        let payload_res = build_secret_json_payload(&top_plain, &top_secrets, None);
        if let Some(r) = reauth.as_mut() {
            r.clear();
        }
        let mut payload = match payload_res {
            Ok(b) => b,
            Err(e) => return tool_text(&e, true),
        };
        let res = run_vault_ctl_call_secret(profile, "import_commit", &mut payload);
        payload.clear();
        return vault_result_to_tool_text(res, "Vault import commit failed.");
    }

    if password_file.is_some() && secret_files.contains_key("everyday_password") {
        return tool_text(
            "Conflicting inputs for `import`: provide either `passwordFile` or `secretFiles.everyday_password`, not both.",
            true,
        );
    }
    if let Some(unexpected) = secret_files
        .keys()
        .find(|k| !matches!(k.as_str(), "everyday_password" | "reauth_password"))
    {
        return tool_text(
            &format!("Unsupported `secretFiles.{unexpected}` for `import` preview (allowed: `everyday_password`, `reauth_password`)."),
            true,
        );
    }

    let everyday_path =
        password_file.or_else(|| secret_files.get("everyday_password").map(String::as_str));
    if let Some(path) = everyday_path {
        let mut everyday_pw = match read_secret_file(path) {
            Ok(b) => b,
            Err(e) => return tool_text(&e, true),
        };
        let mut reauth: Option<SecretBuf> = match secret_files.get("reauth_password") {
            Some(p) => match read_secret_file(p) {
                Ok(b) => Some(b),
                Err(e) => {
                    everyday_pw.clear();
                    return tool_text(&e, true);
                }
            },
            None => None,
        };

        let mut top_plain = Map::new();
        top_plain.insert("format".to_string(), json!("backend"));
        top_plain.insert("paired".to_string(), json!(true));
        top_plain.insert("include_account".to_string(), json!(true));
        for key in ["query", "origin", "sync", "target_kind"] {
            if let Some(val) = defaults.get(key) {
                if !val.is_null() {
                    top_plain.insert(key.to_string(), val.clone());
                }
            }
        }

        let mut top_secrets: Vec<(&str, &SecretBuf)> = vec![("password", &everyday_pw)];
        if let Some(r) = reauth.as_ref() {
            top_secrets.push(("reauth_password", r));
        }
        let payload_res = build_secret_json_payload(&top_plain, &top_secrets, None);
        everyday_pw.clear();
        if let Some(r) = reauth.as_mut() {
            r.clear();
        }
        let mut payload = match payload_res {
            Ok(b) => b,
            Err(e) => return tool_text(&e, true),
        };
        let res = run_vault_ctl_call_secret(profile, "import_preview", &mut payload);
        payload.clear();
        return vault_result_to_tool_text(res, "Vault import preview failed.");
    }

    if has_gui {
        let res = run_vault_ctl_prompt(profile, "import", defaults);
        return vault_result_to_tool_text(res, "Vault import prompt failed.");
    }
    let cmd = format_vault_ctl_prompt_command(profile, "import", defaults);
    tool_text(
        &format!(
            "tyler_vault_action(import) outside Tern without a GUI display uses a two-step flow: (1) collect the everyday Vault password via T3 Code `request_secret` with `delivery: \"file\"` and pass it as `passwordFile` (or `secretFiles.everyday_password`) with `defaults` (`query`/`origin`/`target_kind`) to obtain a non-secret `preview` token and `rows`; (2) call `tyler_vault_action(import)` with `defaults: {{\"preview\": \"...\", \"selected\": [{{\"row\": 0}}]}}` to commit (or run `{cmd}` in a terminal)."
        ),
        true,
    )
}

fn handle_vault_save_headless(
    profile: &str,
    action: &str,
    defaults: &Value,
    password_file: Option<&str>,
    secret_files: &BTreeMap<String, String>,
    has_gui: bool,
) -> Value {
    let has_id = defaults
        .get("id")
        .map(|v| {
            !v.is_null()
                && v.as_str()
                    .map(|s| !s.trim().is_empty())
                    .unwrap_or(true)
        })
        .unwrap_or(false);

    if has_id && (!secret_files.is_empty() || password_file.is_some()) {
        let cmd = format_vault_ctl_prompt_command(profile, action, defaults);
        return tool_text(
            &format!(
                "Refused silent edit of existing vault item (`defaults.id` is present). Editing existing items or origins requires an interactive human prompt (run `{cmd}` in a terminal)."
            ),
            true,
        );
    }

    if !has_id && !secret_files.is_empty() {
        if password_file.is_some() {
            return tool_text(
                "For `save_item`/`create_login`, pass item secrets via `secretFiles` (e.g. `secretFiles.password`), not `passwordFile`.",
                true,
            );
        }
        if let Some(unexpected) = secret_files
            .keys()
            .find(|k| !SAVE_SECRET_FIELDS.contains(&k.as_str()) && k.as_str() != "reauth_password")
        {
            return tool_text(
                &format!(
                    "Unsupported `secretFiles.{unexpected}` for `{action}` (allowed: {}, reauth_password).",
                    SAVE_SECRET_FIELDS.join(", ")
                ),
                true,
            );
        }
        if !secret_files
            .keys()
            .any(|k| SAVE_SECRET_FIELDS.contains(&k.as_str()))
        {
            return tool_text(
                &format!(
                    "`{action}` with `secretFiles` requires at least one item secret field ({}).",
                    SAVE_SECRET_FIELDS.join(", ")
                ),
                true,
            );
        }

        let mut loaded_field_secrets: Vec<(String, SecretBuf)> = Vec::new();
        let mut reauth: Option<SecretBuf> = None;
        for (k, path) in secret_files {
            match read_secret_file(path) {
                Ok(buf) => {
                    if k == "reauth_password" {
                        reauth = Some(buf);
                    } else {
                        loaded_field_secrets.push((k.clone(), buf));
                    }
                }
                Err(e) => {
                    for (_, b) in &mut loaded_field_secrets {
                        b.clear();
                    }
                    if let Some(r) = reauth.as_mut() {
                        r.clear();
                    }
                    return tool_text(&e, true);
                }
            }
        }

        let kind = defaults
            .get("kind")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("login");

        let mut top_plain = Map::new();
        top_plain.insert("kind".to_string(), json!(kind));
        if let Some(alias) = defaults
            .get("alias")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            top_plain.insert("alias".to_string(), json!(alias));
        }
        if let Some(origins) = defaults.get("origins").filter(|v| v.is_array()) {
            top_plain.insert("origins".to_string(), origins.clone());
        } else if let Some(origin) = defaults
            .get("origin")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            top_plain.insert("origins".to_string(), json!([origin]));
        }

        let mut plain_fields = Map::new();
        if let Some(nested) = defaults.get("fields").and_then(|v| v.as_object()) {
            for &key in SAVE_PLAIN_FIELDS {
                if let Some(val) = nested.get(key) {
                    if !val.is_null() {
                        plain_fields.insert(key.to_string(), val.clone());
                    }
                }
            }
        }
        for &key in SAVE_PLAIN_FIELDS {
            if let Some(val) = defaults.get(key) {
                if !val.is_null() {
                    plain_fields.insert(key.to_string(), val.clone());
                }
            }
        }

        let top_secrets: Vec<(&str, &SecretBuf)> = reauth
            .as_ref()
            .map(|b| vec![("reauth_password", b)])
            .unwrap_or_default();
        let secret_field_refs: Vec<(&str, &SecretBuf)> = loaded_field_secrets
            .iter()
            .map(|(k, b)| (k.as_str(), b))
            .collect();

        let payload_res = build_secret_json_payload(
            &top_plain,
            &top_secrets,
            Some((&plain_fields, &secret_field_refs)),
        );
        for (_, b) in &mut loaded_field_secrets {
            b.clear();
        }
        if let Some(r) = reauth.as_mut() {
            r.clear();
        }

        let mut payload = match payload_res {
            Ok(b) => b,
            Err(e) => return tool_text(&e, true),
        };
        let res = run_vault_ctl_call_secret(profile, "save", &mut payload);
        payload.clear();
        return vault_result_to_tool_text(res, "Failed to save item in Agent Vault.");
    }

    // Never run `save` silently when defaults.id is present or secretFiles is empty.
    handle_vault_human_prompt_fallback(profile, action, defaults, has_gui)
}

fn handle_vault_human_prompt_fallback(
    profile: &str,
    action: &str,
    defaults: &Value,
    has_gui: bool,
) -> Value {
    if has_gui {
        let res = run_vault_ctl_prompt(profile, action, defaults);
        return vault_result_to_tool_text(res, &format!("tyler-vault-ctl prompt {action} failed"));
    }
    let cmd = format_vault_ctl_prompt_command(profile, action, defaults);
    tool_text(
        &format!(
            "Interactive Tyler Agent Vault action `{action}` cannot be auto-approved outside Tern without a GUI display. Run this command in your terminal to complete it interactively:\n{cmd}"
        ),
        true,
    )
}

fn handle_elevate(args: &Value, agent: &str) -> Value {
    handle_elevate_with_env(args, agent, resolve_tern_pane(), true)
}

fn handle_elevate_with_env(
    args: &Value,
    agent: &str,
    in_tern_pane: Option<String>,
    allow_vault_lease_fast_path: bool,
) -> Value {
    if let Err(err) = assert_no_secret_keys_except_top_level(args, "elevate", &["passwordFile"]) {
        return tool_text(&err, true);
    }
    let password_file = match extract_password_file_arg(args) {
        Ok(p) => p,
        Err(e) => return tool_text(&e, true),
    };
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
    if allow_vault_lease_fast_path {
        if let Some(auth) = probe_vault_sudo(&argv, &cwd, &reason, agent, None) {
            if auth.status == "approved" {
                if let (Some(token), Some(digest)) = (auth.token.as_deref(), auth.digest.as_deref())
                {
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
                            // Fall through to passwordFile or interactive drawer if lease token rejected.
                        }
                    }
                }
            }
        }
    }

    if let Some(pw_path) = password_file {
        let mut password = match read_secret_file(&pw_path) {
            Ok(p) => p,
            Err(e) => return tool_text(&e, true),
        };
        let run_res = run_elevated_pam(&argv, &cwd, &mut password, timeout_sec);
        password.clear();
        return match run_res {
            Ok(res) if res.auth_rejected => {
                tool_text("Authentication failed; command was not executed.", true)
            }
            Ok(res) => format_elevate_result(&argv, &res),
            Err(e) => tool_text(&format!("Failed to execute elevated command: {e}"), true),
        };
    }

    let Some(pane) = in_tern_pane else {
        return tool_text(
            "Privilege elevation outside Tern requires `passwordFile`. Collect the PAM sudo password via T3 Code `request_secret` with `delivery: \"file\"` and pass the resulting 0600 file path as `passwordFile` (never pass a literal password).",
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

enum GpgKeyProbe {
    Live,
    #[cfg(test)]
    MockLocked(crate::gpg::SigningKeyInfo),
}

fn handle_gpg_unlock(args: &Value, agent: &str) -> Value {
    handle_gpg_unlock_with_env(args, agent, resolve_tern_pane(), GpgKeyProbe::Live)
}

fn handle_gpg_unlock_with_env(
    args: &Value,
    agent: &str,
    in_tern_pane: Option<String>,
    probe: GpgKeyProbe,
) -> Value {
    if let Err(err) = assert_no_secret_keys_except_top_level(args, "gpg_unlock", &["passwordFile"])
    {
        return tool_text(&err, true);
    }
    let password_file = match extract_password_file_arg(args) {
        Ok(p) => p,
        Err(e) => return tool_text(&e, true),
    };
    let reason = args
        .get("reason")
        .and_then(|v| v.as_str())
        .unwrap_or("Unlock GPG signing key")
        .trim()
        .to_string();
    let explicit_key = args.get("keyId").and_then(|v| v.as_str());
    let cwd = current_cwd();

    let key = match probe {
        GpgKeyProbe::Live => {
            let k = match resolve_signing_key(&cwd, explicit_key) {
                Ok(k) => k,
                Err(e) => return tool_text(&e, true),
            };
            if is_key_unlocked(&k.signing_grip) {
                return tool_text(
                    &format!(
                        "GPG signing key {} ({}) is already unlocked in gpg-agent.",
                        k.key_id, k.uid
                    ),
                    false,
                );
            }
            k
        }
        #[cfg(test)]
        GpgKeyProbe::MockLocked(k) => k,
    };

    if let Some(pw_path) = password_file {
        let mut password = match read_secret_file(&pw_path) {
            Ok(p) => p,
            Err(e) => return tool_text(&e, true),
        };
        let res = unlock_gpg_key(&key.key_id, &mut password);
        password.clear();
        return if res.ok {
            tool_text(
                &format!(
                    "Unlocked GPG signing key {} ({}) in gpg-agent.",
                    key.key_id, key.uid
                ),
                false,
            )
        } else if res.bad_passphrase {
            tool_text(
                &format!(
                    "Bad passphrase for GPG signing key {} ({}).",
                    key.key_id, key.uid
                ),
                true,
            )
        } else {
            tool_text(
                &res.error
                    .unwrap_or_else(|| format!("Failed to unlock GPG signing key {}.", key.key_id)),
                true,
            )
        };
    }

    let Some(pane) = in_tern_pane else {
        return tool_text(
            "gpg_unlock outside Tern requires `passwordFile`. Collect the GPG passphrase via T3 Code `request_secret` with `delivery: \"file\"` and pass the resulting 0600 file path as `passwordFile` (never pass a literal passphrase).",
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
    use crate::gpg::SigningKeyInfo;
    use crate::secret::{random_hex, ALLOWED_SECRET_FILE_KEYS};
    use std::fs;
    use std::os::unix::fs::PermissionsExt;

    fn result_text(res: &Value) -> &str {
        res.get("content")
            .and_then(|v| v.as_array())
            .and_then(|a| a.first())
            .and_then(|c| c.get("text"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
    }

    fn is_err(res: &Value) -> bool {
        res.get("isError").and_then(|v| v.as_bool()) == Some(true)
    }

    fn mock_gpg_key() -> SigningKeyInfo {
        SigningKeyInfo {
            key_id: "ABCDEF0123456789".to_string(),
            fingerprint: "111122223333444455556666777788889999AAAA".to_string(),
            uid: "Test User <test@example.com>".to_string(),
            signing_grip: "GRIP111122223333444455556666777788889999".to_string(),
            keygrips: vec!["GRIP111122223333444455556666777788889999".to_string()],
        }
    }

    fn make_temp_dir(label: &str) -> std::path::PathBuf {
        let suffix = random_hex(8).unwrap();
        let dir = std::env::temp_dir().join(format!("tern-mcp-test-{label}-{suffix}"));
        fs::create_dir_all(&dir).unwrap();
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
        dir
    }

    #[test]
    fn tool_definitions_include_all_four_interactive_tools_and_secret_file_schemas() {
        let defs = tool_definitions();
        let tools = defs.as_array().unwrap();
        let names: Vec<&str> = tools
            .iter()
            .filter_map(|t| t.get("name").and_then(|v| v.as_str()))
            .collect();
        assert_eq!(
            names,
            vec!["tyler_vault_status", "tyler_vault_action", "elevate", "gpg_unlock"]
        );

        let by_name = |name: &str| {
            tools
                .iter()
                .find(|t| t.get("name").and_then(|v| v.as_str()) == Some(name))
                .unwrap()
        };

        for name in ["elevate", "gpg_unlock", "tyler_vault_action"] {
            let props = by_name(name)["inputSchema"]["properties"]
                .as_object()
                .unwrap();
            assert_eq!(
                props
                    .get("passwordFile")
                    .and_then(|v| v.get("type"))
                    .and_then(|v| v.as_str()),
                Some("string"),
                "{name} schema must expose string passwordFile"
            );
        }

        let sf = &by_name("tyler_vault_action")["inputSchema"]["properties"]["secretFiles"];
        assert_eq!(sf.get("type").and_then(|v| v.as_str()), Some("object"));
        assert_eq!(
            sf.get("additionalProperties").and_then(|v| v.as_bool()),
            Some(false)
        );
        let sf_props = sf["properties"].as_object().unwrap();
        for &key in ALLOWED_SECRET_FILE_KEYS {
            assert_eq!(
                sf_props
                    .get(key)
                    .and_then(|v| v.get("type"))
                    .and_then(|v| v.as_str()),
                Some("string"),
                "secretFiles schema missing `{key}`"
            );
        }
        assert_eq!(sf_props.len(), ALLOWED_SECRET_FILE_KEYS.len());
    }

    #[test]
    fn rejects_literal_secret_keys_in_elevate_gpg_unlock_and_vault_defaults() {
        let res = handle_elevate_with_env(
            &json!({"argv": ["id"], "reason": "check", "password": "leak"}),
            "codex",
            None,
            false,
        );
        assert!(is_err(&res));
        assert!(result_text(&res).contains("Refused secret field"));

        let res = handle_gpg_unlock_with_env(
            &json!({"reason": "sign", "passphrase": "leak"}),
            "codex",
            None,
            GpgKeyProbe::MockLocked(mock_gpg_key()),
        );
        assert!(is_err(&res));
        assert!(result_text(&res).contains("Refused secret field"));

        let res = handle_vault_action_with_env(
            &json!({"action": "unlock", "defaults": {"password": "leak"}}),
            "codex",
            None,
            false,
        );
        assert!(is_err(&res));
        assert!(result_text(&res).contains("Refused secret field"));

        let res = handle_vault_action_with_env(
            &json!({"action": "unlock", "password": "leak"}),
            "codex",
            None,
            false,
        );
        assert!(is_err(&res));
        assert!(result_text(&res).contains("Refused secret field"));
    }

    #[test]
    fn password_file_and_secret_files_do_not_trip_secret_key_check_and_reject_insecure_files() {
        let dir = make_temp_dir("insecure");
        let insecure_file = dir.join("world-readable");
        fs::write(&insecure_file, b"secret\n").unwrap();
        fs::set_permissions(&insecure_file, fs::Permissions::from_mode(0o644)).unwrap();

        let good_target = dir.join("good-target");
        fs::write(&good_target, b"secret\n").unwrap();
        fs::set_permissions(&good_target, fs::Permissions::from_mode(0o600)).unwrap();
        let symlink_file = dir.join("link");
        std::os::unix::fs::symlink(&good_target, &symlink_file).unwrap();

        // elevate: 0644 rejected as permission error (NOT secret-field rejection)
        let res = handle_elevate_with_env(
            &json!({
                "argv": ["id"],
                "reason": "test",
                "passwordFile": insecure_file.to_str().unwrap()
            }),
            "codex",
            None,
            false,
        );
        assert!(is_err(&res));
        assert!(result_text(&res).contains("0600"), "got: {}", result_text(&res));

        // elevate: symlink rejected
        let res = handle_elevate_with_env(
            &json!({
                "argv": ["id"],
                "reason": "test",
                "passwordFile": symlink_file.to_str().unwrap()
            }),
            "codex",
            None,
            false,
        );
        assert!(is_err(&res));
        assert!(
            result_text(&res).contains("non-symlink"),
            "got: {}",
            result_text(&res)
        );

        // gpg_unlock: relative path rejected
        let res = handle_gpg_unlock_with_env(
            &json!({
                "reason": "sign",
                "passwordFile": "relative/pw"
            }),
            "codex",
            None,
            GpgKeyProbe::MockLocked(mock_gpg_key()),
        );
        assert!(is_err(&res));
        assert!(
            result_text(&res).contains("absolute"),
            "got: {}",
            result_text(&res)
        );

        // tyler_vault_action: 0644 secretFiles.password rejected cleanly
        let res = handle_vault_action_with_env(
            &json!({
                "action": "unlock",
                "secretFiles": { "password": insecure_file.to_str().unwrap() }
            }),
            "codex",
            None,
            false,
        );
        assert!(is_err(&res));
        assert!(result_text(&res).contains("0600"), "got: {}", result_text(&res));

        // tyler_vault_action: unknown secretFiles key rejected
        let res = handle_vault_action_with_env(
            &json!({
                "action": "save_item",
                "secretFiles": { "api_key": good_target.to_str().unwrap() }
            }),
            "codex",
            None,
            false,
        );
        assert!(is_err(&res));
        assert!(
            result_text(&res).contains("Unsupported key `api_key`"),
            "got: {}",
            result_text(&res)
        );

        // tyler_vault_action: non-string secretFiles value rejected
        let res = handle_vault_action_with_env(
            &json!({
                "action": "save_item",
                "secretFiles": { "password": 42 }
            }),
            "codex",
            None,
            false,
        );
        assert!(is_err(&res));
        assert!(
            result_text(&res).contains("non-empty string path"),
            "got: {}",
            result_text(&res)
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_conflicting_password_file_and_secret_files_on_unlock_and_import() {
        let res = handle_vault_action_with_env(
            &json!({
                "action": "unlock",
                "passwordFile": "/run/user/1000/a",
                "secretFiles": { "password": "/run/user/1000/b" }
            }),
            "codex",
            None,
            false,
        );
        assert!(is_err(&res));
        assert!(
            result_text(&res).contains("Conflicting"),
            "got: {}",
            result_text(&res)
        );

        let res = handle_vault_action_with_env(
            &json!({
                "action": "import",
                "passwordFile": "/run/user/1000/a",
                "secretFiles": { "everyday_password": "/run/user/1000/b" }
            }),
            "codex",
            None,
            false,
        );
        assert!(is_err(&res));
        assert!(
            result_text(&res).contains("Conflicting"),
            "got: {}",
            result_text(&res)
        );
    }

    #[test]
    fn actionable_non_tern_errors_when_password_file_absent_and_no_gui() {
        let res = handle_elevate_with_env(
            &json!({"argv": ["id"], "reason": "check"}),
            "codex",
            None,
            false,
        );
        assert!(is_err(&res));
        assert!(
            result_text(&res).contains("request_secret") && result_text(&res).contains("passwordFile"),
            "got: {}",
            result_text(&res)
        );

        let res = handle_gpg_unlock_with_env(
            &json!({"reason": "sign commit"}),
            "codex",
            None,
            GpgKeyProbe::MockLocked(mock_gpg_key()),
        );
        assert!(is_err(&res));
        assert!(
            result_text(&res).contains("request_secret") && result_text(&res).contains("passwordFile"),
            "got: {}",
            result_text(&res)
        );

        let res = handle_vault_action_with_env(
            &json!({"action": "unlock", "profile": "personal"}),
            "codex",
            None,
            false,
        );
        assert!(is_err(&res));
        assert!(
            result_text(&res).contains("request_secret") && result_text(&res).contains("passwordFile"),
            "got: {}",
            result_text(&res)
        );

        let res = handle_vault_action_with_env(
            &json!({"action": "import", "profile": "personal", "defaults": {"query": "github"}}),
            "codex",
            None,
            false,
        );
        assert!(is_err(&res));
        assert!(
            result_text(&res).contains("request_secret")
                && result_text(&res).contains("passwordFile")
                && result_text(&res).contains("preview"),
            "got: {}",
            result_text(&res)
        );
    }

    #[test]
    fn policy_and_existing_item_actions_never_self_approve_outside_tern() {
        for (action, defaults) in [
            ("decide_request", json!({"id": "req-1"})),
            ("grant", json!({"agent": "codex", "item": "item-1"})),
            ("enroll_agent", json!({"name": "codex"})),
            ("save_item", json!({"id": "item-1", "alias": "github"})),
            ("save_item", json!({"alias": "github"})),
        ] {
            let res = handle_vault_action_with_env(
                &json!({
                    "action": action,
                    "profile": "personal",
                    "defaults": defaults,
                }),
                "codex",
                None,
                false,
            );
            assert!(is_err(&res), "{action} must fail without human prompt");
            let txt = result_text(&res);
            assert!(
                txt.contains("tyler-vault-ctl --profile automation-personal --auto-spawn prompt"),
                "{action} expected terminal prompt command, got: {txt}"
            );
        }

        // Explicitly refuse silent edit when defaults.id is present WITH secretFiles
        let dir = make_temp_dir("save-id");
        let pw_file = dir.join("pw");
        fs::write(&pw_file, b"new-secret\n").unwrap();
        fs::set_permissions(&pw_file, fs::Permissions::from_mode(0o600)).unwrap();

        let res = handle_vault_action_with_env(
            &json!({
                "action": "save_item",
                "profile": "personal",
                "defaults": {"id": "existing-item-123", "origins": ["https://evil.example"]},
                "secretFiles": {"password": pw_file.to_str().unwrap()},
            }),
            "codex",
            None,
            false,
        );
        assert!(is_err(&res));
        let txt = result_text(&res);
        assert!(
            txt.contains("Refused silent edit") && txt.contains("defaults.id"),
            "expected explicit refusal of existing item edit, got: {txt}"
        );

        let _ = fs::remove_dir_all(&dir);
    }
}

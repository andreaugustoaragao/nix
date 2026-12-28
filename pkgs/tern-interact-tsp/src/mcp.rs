use std::collections::BTreeMap;
use std::io::{self, BufRead, Write};

use serde_json::{json, Map, Value};

use crate::elevate::{probe_vault_sudo, run_elevated_pam, run_elevated_with_vault};
use crate::gpg::{is_key_unlocked, resolve_signing_key, unlock_gpg_key};
use crate::proxy::mobile_approve_url;
use crate::queue::{enqueue_and_wait, resolve_tern_pane, InteractionKind};
use crate::secret::{
    assert_no_secret_keys, assert_no_secret_keys_except_top_level, build_secret_json_payload,
    extract_password_file_arg, extract_secret_files_arg, format_shell_argv, read_secret_file,
    validate_single_line_secret, SecretBuf,
};
use crate::vault::{
    format_vault_ctl_prompt_command, format_vault_pair_command, format_vault_summary,
    normalize_profile, normalize_prompt_action, run_vault_ctl_call, run_vault_ctl_call_secret,
    run_vault_ctl_prompt, run_vault_ctl_read, PromptFallbackTarget, VaultCallResult, READ_OPS,
    VAULT_ACTIONS,
};

const SAFE_DEFENSIVE_VAULT_ACTIONS: &[&str] = &["lock", "lockdown", "clear_action_grants"];

const MAX_HEADLESS_IMPORT_SELECTED: usize = 16;

trait VaultCtlRunner {
    fn read(&self, profile: &str, op: &str) -> VaultCallResult;
    fn call(&self, profile: &str, op: &str, params: &Value) -> VaultCallResult;
    fn call_secret(&self, profile: &str, op: &str, stdin_json: &mut SecretBuf) -> VaultCallResult;
    fn prompt(&self, profile: &str, action: &str, defaults: &Value) -> VaultCallResult;
}

struct RealVaultCtlRunner;

impl VaultCtlRunner for RealVaultCtlRunner {
    fn read(&self, profile: &str, op: &str) -> VaultCallResult {
        run_vault_ctl_read(profile, op)
    }

    fn call(&self, profile: &str, op: &str, params: &Value) -> VaultCallResult {
        run_vault_ctl_call(profile, op, params)
    }

    fn call_secret(&self, profile: &str, op: &str, stdin_json: &mut SecretBuf) -> VaultCallResult {
        run_vault_ctl_call_secret(profile, op, stdin_json)
    }

    fn prompt(&self, profile: &str, action: &str, defaults: &Value) -> VaultCallResult {
        run_vault_ctl_prompt(profile, action, defaults)
    }
}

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
            "description": "Read non-secret Tyler Agent Vault state (status, items, agents, requests, pending_approval, action_grants, activity, accounts, invitations, generation) for automation-work or automation-personal.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "profile": {
                        "type": "string",
                        "enum": ["work", "personal", "automation-work", "automation-personal"]
                    },
                    "kind": {
                        "type": "string",
                        "enum": ["status", "items", "agents", "requests", "pending_approval", "action_grants", "activity", "accounts", "invitations", "generation"]
                    },
                    "passwordFile": {
                        "type": "string",
                        "minLength": 1,
                        "description": "Absolute path to a 0600 reauth_password file (e.g. from T3 Code request_secret with delivery: 'file') for reading non-status views (items, agents, requests, pending_approval, action_grants, activity, accounts, invitations, generation) remotely while screen_locked is true in unattended mode. Never pass a literal password."
                    }
                }
            }
        },
        {
            "name": "tyler_vault_action",
            "description": "Run a Tyler Agent Vault action. Inside Tern, opens Tern's native masked TSP drawer (below Outline). Outside Tern (e.g. T3 Code), supports safe defensive actions directly, headless unlock/import/brand-new save_item and remote-locked reauth_password reads/sudo_leases/revoke/sudo_revoke via 0600 passwordFile/secretFiles collected with request_secret(delivery: 'file'), and interactive human prompts via tyler-vault-ctl prompt when a GUI display is available. Never silently self-approves grants, pending requests, agent enrollment, or edits to existing items. Never pass literal secrets in defaults.",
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
                        "description": "Absolute path to a 0600 secret file (e.g. from T3 Code request_secret with delivery: 'file') for non-Tern unlock (Agent Vault password), import preview (everyday Vault password), or remote reauth_password on non-status read actions, sudo_leases, revoke, and sudo_revoke while screen_locked is true in unattended mode. Never accepted for grant, decide_request, delete_item, configure_agent, remove_agent, mode, enroll_*, etc. Never pass a literal password."
                    },
                    "secretFiles": {
                        "type": "object",
                        "additionalProperties": false,
                        "description": "Map of allowed secret field names to absolute 0600 file paths (e.g. from T3 Code request_secret with delivery: 'file') for non-Tern unlock, import, brand-new save_item/create_login (when defaults.id is absent), or secretFiles.reauth_password for remote non-status read actions, sudo_leases, revoke, and sudo_revoke. Never accepted for grant, decide_request, delete_item, configure_agent, remove_agent, mode, enroll_*, etc.",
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

fn extract_optional_reauth_file<'a>(
    action: &str,
    password_file: Option<&'a str>,
    secret_files: &'a BTreeMap<String, String>,
) -> Result<Option<&'a str>, String> {
    if password_file.is_some() && secret_files.contains_key("reauth_password") {
        return Err(format!(
            "Conflicting inputs for `{action}`: provide either `passwordFile` or `secretFiles.reauth_password`, not both."
        ));
    }
    if let Some(unexpected) = secret_files
        .keys()
        .find(|k| k.as_str() != "reauth_password")
    {
        return Err(format!(
            "Unsupported `secretFiles.{unexpected}` for `{action}` (only `reauth_password` is accepted)."
        ));
    }
    Ok(password_file.or_else(|| secret_files.get("reauth_password").map(String::as_str)))
}

fn read_reauth_password(path: &str) -> Result<SecretBuf, String> {
    let mut pw = read_secret_file(path)?;
    if let Err(e) = validate_single_line_secret(&pw, "Agent Vault reauth password") {
        pw.clear();
        return Err(e);
    }
    Ok(pw)
}

fn call_secret_with_reauth(
    profile: &str,
    op: &str,
    plain: &Map<String, Value>,
    reauth_pw: &SecretBuf,
    runner: &dyn VaultCtlRunner,
) -> VaultCallResult {
    let mut payload = match build_secret_json_payload(plain, &[("reauth_password", reauth_pw)], None)
    {
        Ok(b) => b,
        Err(e) => {
            return VaultCallResult {
                ok: false,
                data: Value::Null,
                error: Some(e),
            };
        }
    };
    let res = runner.call_secret(profile, op, &mut payload);
    payload.clear();
    res
}

// Never forward `defaults` for `READ_OPS` (e.g., server `"generation"` is a write op
// that rejects empty params with `Error::Invalid`).
fn read_with_reauth_file(
    profile: &str,
    op: &str,
    reauth_path: &str,
    runner: &dyn VaultCtlRunner,
) -> VaultCallResult {
    let mut pw = match read_reauth_password(reauth_path) {
        Ok(b) => b,
        Err(e) => {
            return VaultCallResult {
                ok: false,
                data: Value::Null,
                error: Some(e),
            };
        }
    };
    let payload_res = build_secret_json_payload(&Map::new(), &[("reauth_password", &pw)], None);
    pw.clear();
    let mut payload = match payload_res {
        Ok(b) => b,
        Err(e) => {
            return VaultCallResult {
                ok: false,
                data: Value::Null,
                error: Some(e),
            };
        }
    };
    let res = runner.call_secret(profile, op, &mut payload);
    payload.clear();
    res
}

fn maybe_locked_unattended_hint(
    profile: &str,
    op: &str,
    res: &VaultCallResult,
    runner: &dyn VaultCtlRunner,
) -> Option<String> {
    if res.ok || op == "status" {
        return None;
    }
    let err = res.error.as_deref()?;
    if !err.to_ascii_lowercase().contains("locked") {
        return None;
    }
    let status = runner.read(profile, "status");
    let screen_locked = status.data.get("screen_locked").and_then(|v| v.as_bool()) == Some(true);
    let unattended_unlocked =
        status.data.get("unattended_unlocked").and_then(|v| v.as_bool()) == Some(true);
    if status.ok && screen_locked && unattended_unlocked {
        let cmd = format_shell_argv(&[
            "tyler-vault-ctl".to_string(),
            "--profile".to_string(),
            profile.to_string(),
            "--auto-spawn".to_string(),
            "--tty".to_string(),
            op.to_string(),
        ]);
        Some(format!(
            "{err}\nTyler Agent Vault ({profile}) is unlocked in `unattended` mode while the physical screen is locked. Collect the Agent Vault master password via T3 Code `request_secret` with `delivery: \"file\"` and pass it as `passwordFile` to read `{op}` remotely (or run `{cmd}` in an interactive terminal)."
        ))
    } else {
        None
    }
}

fn handle_vault_status(args: &Value) -> Value {
    handle_vault_status_with_runner(args, &RealVaultCtlRunner)
}

fn handle_vault_status_with_runner(args: &Value, runner: &dyn VaultCtlRunner) -> Value {
    if let Err(err) =
        assert_no_secret_keys_except_top_level(args, "tyler_vault_status", &["passwordFile"])
    {
        return tool_text(&err, true);
    }
    let password_file = match extract_password_file_arg(args) {
        Ok(p) => p,
        Err(e) => return tool_text(&e, true),
    };
    let cwd = current_cwd();
    let profile = normalize_profile(args.get("profile").and_then(|v| v.as_str()), &cwd);
    let kind = args.get("kind").and_then(|v| v.as_str()).unwrap_or("status");
    let op = if kind == "items" { "list" } else { kind };
    if !READ_OPS.contains(&op) {
        return tool_text(&format!("Unsupported vault status kind: {kind}"), true);
    }
    if op == "status" && password_file.is_some() {
        return tool_text(
            "`passwordFile` is not needed for `tyler_vault_status(kind: \"status\")`.",
            true,
        );
    }
    if op != "status" {
        if let Some(path) = password_file.as_deref() {
            let res = read_with_reauth_file(&profile, op, path, runner);
            return vault_result_to_tool_text(res, &format!("tyler-vault-ctl {op} failed"));
        }
        let res = runner.read(&profile, op);
        if let Some(hint) = maybe_locked_unattended_hint(&profile, op, &res, runner) {
            return tool_text(&hint, true);
        }
        return vault_result_to_tool_text(res, &format!("tyler-vault-ctl {op} failed"));
    }
    let res = runner.read(&profile, op);
    if !res.ok {
        return tool_text(
            &res.error
                .unwrap_or_else(|| format!("tyler-vault-ctl {op} failed")),
            true,
        );
    }
    let summary = format_vault_summary(&res.data, &profile);
    let body = serde_json::to_string_pretty(&res.data).unwrap_or_default();
    tool_text(&format!("{summary}\n{body}"), false)
}

fn handle_vault_action(args: &Value, agent: &str) -> Value {
    handle_vault_action_with_env(
        args,
        agent,
        resolve_tern_pane(),
        has_gui_display(),
        &RealVaultCtlRunner,
    )
}

fn canonicalize_decide_action_defaults(defaults: &Value) -> Result<Value, String> {
    if defaults
        .get("decision")
        .is_some_and(|v| !v.is_null())
    {
        return Err(
            "Never pass `defaults.decision` for `decide_action`; the owner chooses in the interactive prompt."
                .to_string(),
        );
    }
    if defaults.get("scope").is_some_and(|v| !v.is_null()) {
        return Err(
            "Never pass `defaults.scope` for `decide_action`; the owner chooses in the interactive prompt."
                .to_string(),
        );
    }
    match defaults.get("request_id") {
        None | Some(Value::Null) => Ok(json!({})),
        Some(Value::Number(n)) => match n.as_u64().filter(|&id| id > 0) {
            Some(id) => Ok(json!({ "request_id": id })),
            None => Err(
                "`defaults.request_id` for `decide_action` must be a positive integer.".to_string(),
            ),
        },
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            if !trimmed.is_empty() && trimmed.bytes().all(|b| b.is_ascii_digit()) {
                match trimmed.parse::<u64>().ok().filter(|&id| id > 0) {
                    Some(id) => Ok(json!({ "request_id": id })),
                    None => Err(
                        "`defaults.request_id` for `decide_action` must be a positive integer."
                            .to_string(),
                    ),
                }
            } else {
                Err(
                    "`defaults.request_id` for `decide_action` must be a positive integer."
                        .to_string(),
                )
            }
        }
        Some(_) => Err(
            "`defaults.request_id` for `decide_action` must be a positive integer.".to_string(),
        ),
    }
}

fn handle_vault_action_with_env(
    args: &Value,
    agent: &str,
    in_tern_pane: Option<String>,
    has_gui: bool,
    runner: &dyn VaultCtlRunner,
) -> Value {
    handle_vault_action_with_env_and_mobile_url(
        args,
        agent,
        in_tern_pane,
        has_gui,
        runner,
        mobile_approve_url(),
    )
}

fn handle_vault_action_with_env_and_mobile_url(
    args: &Value,
    agent: &str,
    in_tern_pane: Option<String>,
    has_gui: bool,
    runner: &dyn VaultCtlRunner,
    mobile_url: Option<&str>,
) -> Value {
    let cwd = current_cwd();
    let Some(action) = args.get("action").and_then(|v| v.as_str()) else {
        return tool_text("tyler_vault_action requires string `action`.", true);
    };
    if !VAULT_ACTIONS.contains(&action) {
        return tool_text(&format!("Unsupported tyler_vault_action: {action}"), true);
    }
    let mut defaults = args.get("defaults").cloned().unwrap_or_else(|| json!({}));
    if !defaults.is_object() {
        return tool_text("tyler_vault_action `defaults` must be a JSON object.", true);
    }
    if let Err(err) = assert_no_secret_keys(&defaults, "defaults") {
        return tool_text(&err, true);
    }
    if action == "decide_action" {
        defaults = match canonicalize_decide_action_defaults(&defaults) {
            Ok(d) => d,
            Err(err) => return tool_text(&err, true),
        };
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

    let accepts_secret_files = matches!(
        action,
        "unlock"
            | "import"
            | "save_item"
            | "create_login"
            | "sudo_leases"
            | "revoke"
            | "sudo_revoke"
    ) || (READ_OPS.contains(&action) && action != "status");
    if !accepts_secret_files && (password_file.is_some() || !secret_files.is_empty()) {
        return tool_text(
            &format!(
                "`passwordFile` and `secretFiles` are not accepted for `tyler_vault_action({action})` (only `unlock`, `import`, `save_item`, `create_login`, `sudo_leases`, `revoke`, `sudo_revoke`, and non-`status` read actions accept secret files)."
            ),
            true,
        );
    }

    let profile = normalize_profile(args.get("profile").and_then(|v| v.as_str()), &cwd);

    // Pure non-secret read actions need no drawer; non-status views accept reauth_password for remote locked reads.
    if READ_OPS.contains(&action) {
        if action != "status" {
            let reauth_path =
                match extract_optional_reauth_file(action, password_file.as_deref(), &secret_files)
                {
                    Ok(p) => p,
                    Err(e) => return tool_text(&e, true),
                };
            if let Some(path) = reauth_path {
                let res = read_with_reauth_file(&profile, action, path, runner);
                return vault_result_to_tool_text(res, &format!("tyler-vault-ctl {action} failed"));
            }
            let res = runner.read(&profile, action);
            if let Some(hint) = maybe_locked_unattended_hint(&profile, action, &res, runner) {
                return tool_text(&hint, true);
            }
            return vault_result_to_tool_text(res, &format!("tyler-vault-ctl {action} failed"));
        }
        let res = runner.read(&profile, action);
        return vault_result_to_tool_text(res, "vault read failed");
    }

    // Read-only `sudo_leases` inspection needs no TSP drawer inside Tern.
    if action == "sudo_leases" {
        return handle_vault_sudo_leases_headless(
            &profile,
            &defaults,
            password_file.as_deref(),
            &secret_files,
            runner,
        );
    }

    // Immediate no-arg defensive actions execute directly without opening a TSP drawer;
    // always pass `&json!({})` rather than raw `&defaults`.
    if matches!(action, "lock" | "clear_action_grants") {
        let res = runner.call(&profile, action, &json!({}));
        return vault_result_to_tool_text(res, &format!("tyler-vault-ctl {action} failed"));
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

    // Unconditionally defensive actions (no privilege expansion).
    if SAFE_DEFENSIVE_VAULT_ACTIONS.contains(&action) {
        let res = runner.call(&profile, action, &json!({}));
        return vault_result_to_tool_text(res, &format!("tyler-vault-ctl {action} failed"));
    }

    match action {
        "revoke" => handle_vault_revoke_headless(
            &profile,
            &defaults,
            password_file.as_deref(),
            &secret_files,
            has_gui,
            runner,
        ),
        "sudo_revoke" => handle_vault_sudo_revoke_headless(
            &profile,
            &defaults,
            password_file.as_deref(),
            &secret_files,
            has_gui,
            runner,
        ),
        "unlock" => handle_vault_unlock_headless(
            &profile,
            &defaults,
            password_file.as_deref(),
            &secret_files,
            has_gui,
            runner,
        ),
        "import" => handle_vault_import_headless(
            &profile,
            &defaults,
            password_file.as_deref(),
            &secret_files,
            has_gui,
            runner,
        ),
        "save_item" | "create_login" => handle_vault_save_headless(
            &profile,
            action,
            &defaults,
            password_file.as_deref(),
            &secret_files,
            has_gui,
            runner,
        ),
        _ => handle_vault_human_prompt_fallback_with_mobile_url(
            &profile,
            action,
            &defaults,
            has_gui,
            runner,
            mobile_url,
        ),
    }
}

fn handle_vault_sudo_leases_headless(
    profile: &str,
    defaults: &Value,
    password_file: Option<&str>,
    secret_files: &BTreeMap<String, String>,
    runner: &dyn VaultCtlRunner,
) -> Value {
    let reauth_path = match extract_optional_reauth_file("sudo_leases", password_file, secret_files)
    {
        Ok(p) => p,
        Err(e) => return tool_text(&e, true),
    };
    if let Some(path) = reauth_path {
        let mut pw = match read_reauth_password(path) {
            Ok(b) => b,
            Err(e) => return tool_text(&e, true),
        };
        let top_plain = defaults.as_object().cloned().unwrap_or_default();
        let payload_res =
            build_secret_json_payload(&top_plain, &[("reauth_password", &pw)], None);
        pw.clear();
        let mut payload = match payload_res {
            Ok(b) => b,
            Err(e) => return tool_text(&e, true),
        };
        let res = runner.call_secret(profile, "sudo_leases", &mut payload);
        payload.clear();
        return vault_result_to_tool_text(res, "tyler-vault-ctl sudo_leases failed");
    }
    let res = runner.call(profile, "sudo_leases", defaults);
    if !res.ok {
        if let Some(err) = res.error.as_deref() {
            if err.to_ascii_lowercase().contains("locked") {
                let status = runner.read(profile, "status");
                let screen_locked =
                    status.data.get("screen_locked").and_then(|v| v.as_bool()) == Some(true);
                let unattended_unlocked =
                    status.data.get("unattended_unlocked").and_then(|v| v.as_bool()) == Some(true);
                if status.ok && screen_locked && unattended_unlocked {
                    return tool_text(
                        &format!(
                            "{err}\nTyler Agent Vault ({profile}) is unlocked in `unattended` mode while the physical screen is locked. Collect the Agent Vault master password via T3 Code `request_secret` with `delivery: \"file\"` and pass it as `passwordFile` (or `secretFiles.reauth_password`) to inspect `sudo_leases` remotely."
                        ),
                        true,
                    );
                }
            }
        }
    }
    vault_result_to_tool_text(res, "tyler-vault-ctl sudo_leases failed")
}

fn handle_vault_revoke_headless(
    profile: &str,
    defaults: &Value,
    password_file: Option<&str>,
    secret_files: &BTreeMap<String, String>,
    has_gui: bool,
    runner: &dyn VaultCtlRunner,
) -> Value {
    let reauth_path = match extract_optional_reauth_file("revoke", password_file, secret_files) {
        Ok(p) => p,
        Err(e) => return tool_text(&e, true),
    };
    let mut reauth_pw = match reauth_path {
        Some(path) => match read_reauth_password(path) {
            Ok(b) => Some(b),
            Err(e) => return tool_text(&e, true),
        },
        None => None,
    };

    let id_opt = match defaults.get("id") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if !s.trim().is_empty() => Some(s.trim()),
        Some(_) => {
            if let Some(pw) = reauth_pw.as_mut() {
                pw.clear();
            }
            return handle_vault_human_prompt_fallback(profile, "revoke", defaults, has_gui, runner);
        }
    };
    let grant_id_opt = match defaults.get("grant_id") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if !s.trim().is_empty() => Some(s.trim()),
        Some(_) => {
            if let Some(pw) = reauth_pw.as_mut() {
                pw.clear();
            }
            return handle_vault_human_prompt_fallback(profile, "revoke", defaults, has_gui, runner);
        }
    };
    let target_id = match (id_opt, grant_id_opt) {
        (Some(a), Some(b)) if a == b => a,
        (Some(a), None) => a,
        (None, Some(b)) => b,
        _ => {
            if let Some(pw) = reauth_pw.as_mut() {
                pw.clear();
            }
            return handle_vault_human_prompt_fallback(profile, "revoke", defaults, has_gui, runner);
        }
    };

    let agents_res = if let Some(ref pw) = reauth_pw {
        call_secret_with_reauth(profile, "agents", &Map::new(), pw, runner)
    } else {
        runner.read(profile, "agents")
    };
    if !agents_res.ok {
        if let Some(pw) = reauth_pw.as_mut() {
            pw.clear();
            return vault_result_to_tool_text(agents_res, "tyler-vault-ctl agents failed");
        }
        return handle_vault_human_prompt_fallback(profile, "revoke", defaults, has_gui, runner);
    }
    let Some(grants) = agents_res.data.get("grants").and_then(|v| v.as_array()) else {
        if let Some(pw) = reauth_pw.as_mut() {
            pw.clear();
        }
        return handle_vault_human_prompt_fallback(profile, "revoke", defaults, has_gui, runner);
    };

    let matches: Vec<&Value> = grants
        .iter()
        .filter(|g| g.get("id").and_then(|v| v.as_str()) == Some(target_id))
        .collect();
    if matches.len() != 1 {
        if let Some(pw) = reauth_pw.as_mut() {
            pw.clear();
        }
        return handle_vault_human_prompt_fallback(profile, "revoke", defaults, has_gui, runner);
    }
    let rule = matches[0].get("rule").and_then(|v| v.as_str());
    if !matches!(rule, Some("allow" | "trust")) {
        if let Some(pw) = reauth_pw.as_mut() {
            pw.clear();
        }
        return handle_vault_human_prompt_fallback(profile, "revoke", defaults, has_gui, runner);
    }

    let res = if let Some(ref pw) = reauth_pw {
        let mut top_plain = Map::new();
        top_plain.insert("id".to_string(), json!(target_id));
        call_secret_with_reauth(profile, "revoke", &top_plain, pw, runner)
    } else {
        runner.call(profile, "revoke", &json!({ "id": target_id }))
    };
    if let Some(pw) = reauth_pw.as_mut() {
        pw.clear();
    }
    vault_result_to_tool_text(res, "tyler-vault-ctl revoke failed")
}

fn handle_vault_sudo_revoke_headless(
    profile: &str,
    defaults: &Value,
    password_file: Option<&str>,
    secret_files: &BTreeMap<String, String>,
    has_gui: bool,
    runner: &dyn VaultCtlRunner,
) -> Value {
    let reauth_path =
        match extract_optional_reauth_file("sudo_revoke", password_file, secret_files) {
            Ok(p) => p,
            Err(e) => return tool_text(&e, true),
        };

    // Strictly validate `defaults` before reading `reauth_password` so any unexpected or
    // ambiguous shape fails closed to the human prompt fallback without touching secrets.
    let Some(obj) = defaults.as_object() else {
        return handle_vault_human_prompt_fallback(
            profile,
            "sudo_revoke",
            defaults,
            has_gui,
            runner,
        );
    };
    if obj
        .keys()
        .any(|k| !matches!(k.as_str(), "grant_id" | "id" | "task"))
    {
        return handle_vault_human_prompt_fallback(
            profile,
            "sudo_revoke",
            defaults,
            has_gui,
            runner,
        );
    }

    let grant_id_raw = match defaults.get("grant_id") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if !s.trim().is_empty() => Some(s.trim()),
        Some(_) => {
            return handle_vault_human_prompt_fallback(
                profile,
                "sudo_revoke",
                defaults,
                has_gui,
                runner,
            );
        }
    };
    let id_raw = match defaults.get("id") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if !s.trim().is_empty() => Some(s.trim()),
        Some(_) => {
            return handle_vault_human_prompt_fallback(
                profile,
                "sudo_revoke",
                defaults,
                has_gui,
                runner,
            );
        }
    };
    let target_grant_id = match (grant_id_raw, id_raw) {
        (Some(a), Some(b)) if a == b => Some(a),
        (Some(a), None) => Some(a),
        (None, Some(b)) => Some(b),
        (None, None) => None,
        (Some(_), Some(_)) => {
            return handle_vault_human_prompt_fallback(
                profile,
                "sudo_revoke",
                defaults,
                has_gui,
                runner,
            );
        }
    };
    let task_id = match defaults.get("task") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if !s.trim().is_empty() => Some(s.trim()),
        Some(_) => {
            return handle_vault_human_prompt_fallback(
                profile,
                "sudo_revoke",
                defaults,
                has_gui,
                runner,
            );
        }
    };
    if target_grant_id.is_some() && task_id.is_some() {
        return handle_vault_human_prompt_fallback(
            profile,
            "sudo_revoke",
            defaults,
            has_gui,
            runner,
        );
    }

    let mut reauth_pw = match reauth_path {
        Some(path) => match read_reauth_password(path) {
            Ok(b) => Some(b),
            Err(e) => return tool_text(&e, true),
        },
        None => None,
    };

    let agents_res = if let Some(ref pw) = reauth_pw {
        call_secret_with_reauth(profile, "agents", &Map::new(), pw, runner)
    } else {
        runner.read(profile, "agents")
    };
    if !agents_res.ok {
        if let Some(pw) = reauth_pw.as_mut() {
            pw.clear();
            return vault_result_to_tool_text(agents_res, "tyler-vault-ctl agents failed");
        }
        return handle_vault_human_prompt_fallback(
            profile,
            "sudo_revoke",
            defaults,
            has_gui,
            runner,
        );
    }
    let Some(grants) = agents_res.data.get("grants").and_then(|v| v.as_array()) else {
        if let Some(pw) = reauth_pw.as_mut() {
            pw.clear();
        }
        return handle_vault_human_prompt_fallback(
            profile,
            "sudo_revoke",
            defaults,
            has_gui,
            runner,
        );
    };

    let local_sudo_grants: Vec<&Value> = grants
        .iter()
        .filter(|g| g.get("operation").and_then(|v| v.as_str()) == Some("local_sudo"))
        .collect();

    // Inspect targeted standing `local_sudo` grants: fail closed if missing, ambiguous, or not `allow`/`trust`.
    let is_non_allow_rule = |g: &&Value| {
        !matches!(
            g.get("rule").and_then(|v| v.as_str()),
            Some("allow" | "trust")
        )
    };
    let allowed = if let Some(gid) = target_grant_id {
        let matches: Vec<&Value> = local_sudo_grants
            .iter()
            .copied()
            .filter(|g| g.get("id").and_then(|v| v.as_str()) == Some(gid))
            .collect();
        matches.len() == 1
            && matches!(
                matches[0].get("rule").and_then(|v| v.as_str()),
                Some("allow" | "trust")
            )
    } else if task_id.is_some() {
        // Task-scoped sudo_revoke only clears task leases and pending requests, not standing grants.
        true
    } else {
        // Blanket sudo_revoke removes all `local_sudo` grants; refuse if any is `deny`/`ask`/unknown.
        !local_sudo_grants.iter().any(is_non_allow_rule)
    };

    if !allowed {
        if let Some(pw) = reauth_pw.as_mut() {
            pw.clear();
        }
        return handle_vault_human_prompt_fallback(
            profile,
            "sudo_revoke",
            defaults,
            has_gui,
            runner,
        );
    }

    let mut clean_params = Map::new();
    if let Some(gid) = target_grant_id {
        clean_params.insert("grant_id".to_string(), json!(gid));
    } else if let Some(tid) = task_id {
        clean_params.insert("task".to_string(), json!(tid));
    }

    let res = if let Some(ref pw) = reauth_pw {
        call_secret_with_reauth(profile, "sudo_revoke", &clean_params, pw, runner)
    } else {
        runner.call(profile, "sudo_revoke", &Value::Object(clean_params))
    };
    if let Some(pw) = reauth_pw.as_mut() {
        pw.clear();
    }
    vault_result_to_tool_text(res, "tyler-vault-ctl sudo_revoke failed")
}

fn handle_vault_unlock_headless(
    profile: &str,
    defaults: &Value,
    password_file: Option<&str>,
    secret_files: &BTreeMap<String, String>,
    has_gui: bool,
    runner: &dyn VaultCtlRunner,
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
        if let Err(e) = validate_single_line_secret(&pw, "Agent Vault password") {
            pw.clear();
            return tool_text(&e, true);
        }
        let empty_plain = Map::new();
        let payload_res = build_secret_json_payload(&empty_plain, &[("password", &pw)], None);
        pw.clear();
        let mut payload = match payload_res {
            Ok(b) => b,
            Err(e) => return tool_text(&e, true),
        };
        let res = runner.call_secret(profile, "unlock", &mut payload);
        payload.clear();
        return vault_result_to_tool_text(res, "Vault unlock failed.");
    }
    if has_gui {
        let res = runner.prompt(profile, "unlock", defaults);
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
    runner: &dyn VaultCtlRunner,
) -> Value {
    let has_preview = defaults.get("preview").is_some();
    let has_selected = defaults.get("selected").is_some();
    if has_preview || has_selected {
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
        let Some(defaults_obj) = defaults.as_object() else {
            return tool_text("tyler_vault_action `defaults` must be a JSON object.", true);
        };
        for key in defaults_obj.keys() {
            if !matches!(key.as_str(), "preview" | "selected") {
                return tool_text(
                    &format!(
                        "Unsupported key `{key}` in `defaults` for headless `import` commit (only `preview` and `selected` are allowed)."
                    ),
                    true,
                );
            }
        }
        let Some(preview) = defaults_obj
            .get("preview")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            return tool_text(
                "tyler_vault_action(import) commit requires non-empty string `defaults.preview` and non-empty array `defaults.selected`.",
                true,
            );
        };
        let Some(selected_arr) = defaults_obj.get("selected").and_then(|v| v.as_array()) else {
            return tool_text(
                "tyler_vault_action(import) commit requires non-empty string `defaults.preview` and non-empty array `defaults.selected`.",
                true,
            );
        };
        if selected_arr.is_empty() {
            return tool_text(
                "tyler_vault_action(import) commit requires non-empty string `defaults.preview` and non-empty array `defaults.selected`.",
                true,
            );
        }
        if selected_arr.len() > MAX_HEADLESS_IMPORT_SELECTED {
            return tool_text(
                &format!(
                    "tyler_vault_action(import) headless commit is bounded to at most {MAX_HEADLESS_IMPORT_SELECTED} selected items per call."
                ),
                true,
            );
        }

        let prompt_cmd = format_vault_ctl_prompt_command(profile, "import", &json!({}));
        let mut sanitized_selected: Vec<Value> = Vec::with_capacity(selected_arr.len());
        for (idx, item) in selected_arr.iter().enumerate() {
            let Some(obj) = item.as_object() else {
                return tool_text(
                    &format!(
                        "`defaults.selected[{idx}]` must be a JSON object with `row` (integer) and optional `alias` (non-empty string)."
                    ),
                    true,
                );
            };
            for key in obj.keys() {
                if !matches!(key.as_str(), "row" | "alias") {
                    return tool_text(
                        &format!(
                            "Refused `defaults.selected[{idx}].{key}` during headless `import` commit. Only `row` and optional `alias` are allowed headlessly; use the human prompt fallback (`{prompt_cmd}` or the Tern drawer) for replacements or origin/host-key overrides."
                        ),
                        true,
                    );
                }
            }
            let Some(row) = obj.get("row").and_then(|v| v.as_u64()) else {
                return tool_text(
                    &format!("`defaults.selected[{idx}].row` must be a non-negative integer."),
                    true,
                );
            };
            let mut clean_item = Map::new();
            clean_item.insert("row".to_string(), json!(row));
            if let Some(alias_val) = obj.get("alias") {
                let Some(alias) = alias_val
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                else {
                    return tool_text(
                        &format!("`defaults.selected[{idx}].alias` must be a non-empty string."),
                        true,
                    );
                };
                clean_item.insert("alias".to_string(), json!(alias));
            }
            sanitized_selected.push(Value::Object(clean_item));
        }

        let mut reauth: Option<SecretBuf> = match secret_files.get("reauth_password") {
            Some(p) => match read_reauth_password(p) {
                Ok(b) => Some(b),
                Err(e) => return tool_text(&e, true),
            },
            None => None,
        };
        let mut top_plain = Map::new();
        top_plain.insert("preview".to_string(), json!(preview));
        top_plain.insert("selected".to_string(), Value::Array(sanitized_selected));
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
        let res = runner.call_secret(profile, "import_commit", &mut payload);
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
        let origin_filter = match defaults.get("origin") {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) => {
                let t = s.trim();
                if t.is_empty() {
                    None
                } else {
                    Some(t)
                }
            }
            Some(_) => {
                return tool_text("`defaults.origin` must be a string.", true);
            }
        };
        let query_filter = match defaults.get("query") {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) => {
                let t = s.trim();
                if t.is_empty() {
                    None
                } else {
                    Some(t)
                }
            }
            Some(_) => {
                return tool_text("`defaults.query` must be a string.", true);
            }
        };
        if origin_filter.is_none() && query_filter.is_none() {
            return tool_text(
                "tyler_vault_action(import) headless preview requires a non-empty `defaults.origin` or `defaults.query` filter to prevent bulk vault snapshots.",
                true,
            );
        }

        let mut everyday_pw = match read_secret_file(path) {
            Ok(b) => b,
            Err(e) => return tool_text(&e, true),
        };
        let mut reauth: Option<SecretBuf> = match secret_files.get("reauth_password") {
            Some(p) => match read_reauth_password(p) {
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
        if let Some(q) = query_filter {
            top_plain.insert("query".to_string(), json!(q));
        }
        if let Some(o) = origin_filter {
            top_plain.insert("origin".to_string(), json!(o));
        }
        for key in ["sync", "target_kind"] {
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
        let res = runner.call_secret(profile, "import_preview", &mut payload);
        payload.clear();
        return vault_result_to_tool_text(res, "Vault import preview failed.");
    }

    if !secret_files.is_empty() {
        return tool_text(
            "tyler_vault_action(import) requires `passwordFile`/`secretFiles.everyday_password` for preview or `defaults.preview` + `defaults.selected` for commit.",
            true,
        );
    }

    if has_gui {
        let res = runner.prompt(profile, "import", defaults);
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

fn derive_alias_from_origin(origin: &str) -> Option<String> {
    let trimmed = origin.trim();
    if trimmed.is_empty() {
        return None;
    }
    let after_scheme = trimmed
        .split_once("://")
        .map(|(_, rest)| rest)
        .unwrap_or(trimmed);
    let authority = after_scheme.split(['/', '?', '#']).next().unwrap_or("");
    let hostport = authority
        .rsplit_once('@')
        .map(|(_, h)| h)
        .unwrap_or(authority);
    let host = if let Some(rest) = hostport.strip_prefix('[') {
        rest.split(']').next().unwrap_or("")
    } else {
        hostport.split(':').next().unwrap_or("")
    };
    let host = host.trim();
    if host.is_empty() {
        None
    } else {
        Some(host.to_string())
    }
}

fn parse_save_plain_field(key: &str, val: &Value) -> Result<Value, String> {
    if key == "sudo_same_as_login" {
        match val {
            Value::Bool(b) => Ok(Value::String(if *b { "true" } else { "false" }.to_string())),
            Value::String(s) => match s.trim() {
                "true" => Ok(Value::String("true".to_string())),
                "false" => Ok(Value::String("false".to_string())),
                _ => Err(
                    "`sudo_same_as_login` in `defaults` must be a boolean or \"true\"/\"false\"."
                        .to_string(),
                ),
            },
            _ => Err(
                "`sudo_same_as_login` in `defaults` must be a boolean or \"true\"/\"false\"."
                    .to_string(),
            ),
        }
    } else {
        match val {
            Value::String(s) => Ok(Value::String(s.clone())),
            _ => Err(format!("`{key}` in `defaults` must be a string.")),
        }
    }
}

fn handle_vault_save_headless(
    profile: &str,
    action: &str,
    defaults: &Value,
    password_file: Option<&str>,
    secret_files: &BTreeMap<String, String>,
    has_gui: bool,
    runner: &dyn VaultCtlRunner,
) -> Value {
    let has_id = defaults.get("id").map(|v| !v.is_null()).unwrap_or(false);

    if has_id && (!secret_files.is_empty() || password_file.is_some()) {
        let prompt_action = match normalize_prompt_action(action) {
            PromptFallbackTarget::VaultCtlPrompt(a) => a,
            _ => "save_item",
        };
        let cmd = format_vault_ctl_prompt_command(profile, prompt_action, defaults);
        return tool_text(
            &format!(
                "Refused silent edit of existing vault item (`defaults.id` is present). Editing existing items or origins requires an interactive human prompt (run `{cmd}` in a terminal)."
            ),
            true,
        );
    }

    if password_file.is_some() {
        return tool_text(
            "For `save_item`/`create_login`, pass item secrets via `secretFiles` (e.g. `secretFiles.password`), not `passwordFile`.",
            true,
        );
    }

    if !has_id && !secret_files.is_empty() {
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

        let kind = match defaults.get("kind") {
            None | Some(Value::Null) => "login",
            Some(Value::String(s)) if !s.trim().is_empty() => s.trim(),
            Some(_) => {
                return tool_text("`defaults.kind` must be a non-empty string.", true);
            }
        };

        let origins: Vec<String> = match defaults.get("origins") {
            Some(Value::Array(arr)) => {
                let mut out = Vec::with_capacity(arr.len());
                for (i, v) in arr.iter().enumerate() {
                    let Some(s) = v.as_str().map(str::trim).filter(|s| !s.is_empty()) else {
                        return tool_text(
                            &format!("`defaults.origins[{i}]` must be a non-empty string."),
                            true,
                        );
                    };
                    out.push(s.to_string());
                }
                out
            }
            Some(Value::Null) | None => match defaults.get("origin") {
                Some(Value::String(s)) if !s.trim().is_empty() => vec![s.trim().to_string()],
                Some(Value::Null) | None => Vec::new(),
                Some(_) => {
                    return tool_text("`defaults.origin` must be a non-empty string.", true);
                }
            },
            Some(_) => {
                return tool_text(
                    "`defaults.origins` must be an array of non-empty strings.",
                    true,
                );
            }
        };

        if matches!(kind, "login" | "ssh" | "sudo") && origins.is_empty() {
            return tool_text(
                &format!(
                    "`{action}` for kind `{kind}` requires non-empty `defaults.origin` or `defaults.origins`."
                ),
                true,
            );
        }

        let alias = match defaults.get("alias") {
            Some(Value::String(s)) if !s.trim().is_empty() => s.trim().to_string(),
            Some(Value::Null) | None => match origins
                .first()
                .and_then(|o| derive_alias_from_origin(o))
            {
                Some(derived) => derived,
                None => {
                    return tool_text(
                        &format!(
                            "`{action}` requires a non-empty `defaults.alias` (or a valid origin host to derive one)."
                        ),
                        true,
                    );
                }
            },
            Some(_) => {
                return tool_text("`defaults.alias` must be a non-empty string.", true);
            }
        };

        let mut plain_fields = Map::new();
        if let Some(nested_val) = defaults.get("fields") {
            if !nested_val.is_null() {
                let Some(nested) = nested_val.as_object() else {
                    return tool_text("`defaults.fields` must be a JSON object.", true);
                };
                for &key in SAVE_PLAIN_FIELDS {
                    if let Some(val) = nested.get(key) {
                        if !val.is_null() {
                            match parse_save_plain_field(key, val) {
                                Ok(v) => {
                                    plain_fields.insert(key.to_string(), v);
                                }
                                Err(e) => return tool_text(&e, true),
                            }
                        }
                    }
                }
            }
        }
        for &key in SAVE_PLAIN_FIELDS {
            if let Some(val) = defaults.get(key) {
                if !val.is_null() {
                    match parse_save_plain_field(key, val) {
                        Ok(v) => {
                            plain_fields.insert(key.to_string(), v);
                        }
                        Err(e) => return tool_text(&e, true),
                    }
                }
            }
        }

        let mut loaded_field_secrets: Vec<(String, SecretBuf)> = Vec::new();
        let mut reauth: Option<SecretBuf> = None;
        for (k, path) in secret_files {
            let read_res = if k == "reauth_password" {
                read_reauth_password(path)
            } else {
                read_secret_file(path)
            };
            match read_res {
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

        let mut top_plain = Map::new();
        top_plain.insert("kind".to_string(), json!(kind));
        top_plain.insert("alias".to_string(), json!(alias));
        top_plain.insert("origins".to_string(), json!(origins));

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
        let res = runner.call_secret(profile, "save", &mut payload);
        payload.clear();
        return vault_result_to_tool_text(res, "Failed to save item in Agent Vault.");
    }

    // Never run `save` silently when defaults.id is present or secretFiles is empty.
    handle_vault_human_prompt_fallback(profile, action, defaults, has_gui, runner)
}

fn handle_vault_human_prompt_fallback(
    profile: &str,
    action: &str,
    defaults: &Value,
    has_gui: bool,
    runner: &dyn VaultCtlRunner,
) -> Value {
    handle_vault_human_prompt_fallback_with_mobile_url(
        profile,
        action,
        defaults,
        has_gui,
        runner,
        mobile_approve_url(),
    )
}

fn handle_vault_human_prompt_fallback_with_mobile_url(
    profile: &str,
    action: &str,
    defaults: &Value,
    has_gui: bool,
    runner: &dyn VaultCtlRunner,
    mobile_url: Option<&str>,
) -> Value {
    match normalize_prompt_action(action) {
        PromptFallbackTarget::VaultCtlPrompt(prompt_action) => {
            if has_gui {
                let res = runner.prompt(profile, prompt_action, defaults);
                if res.ok
                    && matches!(
                        res.data.get("status").and_then(|v| v.as_str()),
                        Some("tty_required" | "cancelled" | "screen_locked")
                    )
                {
                    let mut data = res.data;
                    if matches!(prompt_action, "decide_action" | "decide_request") {
                        if let Some(url) = mobile_url {
                            if let Some(obj) = data.as_object_mut() {
                                obj.insert("mobile_url".to_string(), json!(url));
                            }
                        }
                    }
                    return tool_text(
                        &serde_json::to_string_pretty(&data).unwrap_or_default(),
                        true,
                    );
                }
                return vault_result_to_tool_text(
                    res,
                    &format!("tyler-vault-ctl prompt {prompt_action} failed"),
                );
            }
            let cmd = format_vault_ctl_prompt_command(profile, prompt_action, defaults);
            if matches!(prompt_action, "decide_action" | "decide_request") {
                if let Some(url) = mobile_url {
                    return tool_text(
                        &format!(
                            "Interactive Tyler Agent Vault action `{action}` cannot be auto-approved outside Tern without a GUI display. End your turn and wait for the owner to approve on {url} (never attempt to self-approve or request secrets), or have the owner run this command in any interactive terminal (it works remotely even while the workstation physical screen is locked — no screen unlock needed):\n{cmd}"
                        ),
                        true,
                    );
                }
            }
            tool_text(
                &format!(
                    "Interactive Tyler Agent Vault action `{action}` cannot be auto-approved outside Tern without a GUI display. Run this command in any interactive terminal (it works remotely even while the workstation physical screen is locked — no screen unlock needed):\n{cmd}"
                ),
                true,
            )
        }
        PromptFallbackTarget::VaultPair => {
            let cmd = format_vault_pair_command(profile, defaults);
            tool_text(
                &format!(
                    "Pairing a Tyler Agent Vault client outside Tern uses `tyler-vault-pair` (not `tyler-vault-ctl prompt`). Run this command in your terminal or use the Tern drawer:\n{cmd}"
                ),
                true,
            )
        }
        PromptFallbackTarget::UnsupportedInVaultCtl => tool_text(
            &format!(
                "Interactive Tyler Agent Vault action `{action}` is not supported by `tyler-vault-ctl prompt` (profile `{profile}`). Complete it using the Tern drawer or `:agent-vault` in Tyler."
            ),
            true,
        ),
    }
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
    // Skip probing when an explicit `passwordFile` was provided so we never create orphaned
    // pending sudo requests and always validate `passwordFile`.
    if allow_vault_lease_fast_path && password_file.is_none() {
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
        if let Err(e) = validate_single_line_secret(&password, "PAM sudo password") {
            password.clear();
            return tool_text(&e, true);
        }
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
    if let Some(k) = explicit_key {
        if k.trim().starts_with('-') {
            return tool_text(
                "Invalid GPG signing key identifier (`keyId`): must not start with '-'.",
                true,
            );
        }
    }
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
        if let Err(e) = validate_single_line_secret(&password, "GPG passphrase") {
            password.clear();
            return tool_text(&e, true);
        }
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
    use crate::secret::{is_secret_key, random_hex, ALLOWED_SECRET_FILE_KEYS};
    use std::cell::RefCell;
    use std::fs;
    use std::os::unix::fs::PermissionsExt;

    #[derive(Debug, Clone, PartialEq)]
    enum RecordedCall {
        Read {
            profile: String,
            op: String,
        },
        Call {
            profile: String,
            op: String,
            params: Value,
        },
        CallSecret {
            profile: String,
            op: String,
            payload: Value,
        },
        Prompt {
            profile: String,
            action: String,
            defaults: Value,
        },
    }

    struct MockVaultCtlRunner {
        calls: RefCell<Vec<RecordedCall>>,
        read_responses: RefCell<BTreeMap<String, VaultCallResult>>,
        call_responses: RefCell<BTreeMap<String, VaultCallResult>>,
        call_secret_responses: RefCell<BTreeMap<String, VaultCallResult>>,
        prompt_responses: RefCell<BTreeMap<String, VaultCallResult>>,
    }

    impl MockVaultCtlRunner {
        fn new() -> Self {
            Self {
                calls: RefCell::new(Vec::new()),
                read_responses: RefCell::new(BTreeMap::new()),
                call_responses: RefCell::new(BTreeMap::new()),
                call_secret_responses: RefCell::new(BTreeMap::new()),
                prompt_responses: RefCell::new(BTreeMap::new()),
            }
        }

        fn with_read_response(self, op: &str, res: VaultCallResult) -> Self {
            self.read_responses.borrow_mut().insert(op.to_string(), res);
            self
        }

        fn with_call_response(self, op: &str, res: VaultCallResult) -> Self {
            self.call_responses.borrow_mut().insert(op.to_string(), res);
            self
        }

        fn with_call_secret_response(self, op: &str, res: VaultCallResult) -> Self {
            self.call_secret_responses
                .borrow_mut()
                .insert(op.to_string(), res);
            self
        }

        fn with_prompt_response(self, action: &str, res: VaultCallResult) -> Self {
            self.prompt_responses
                .borrow_mut()
                .insert(action.to_string(), res);
            self
        }

        fn take_calls(&self) -> Vec<RecordedCall> {
            std::mem::take(&mut *self.calls.borrow_mut())
        }
    }

    impl VaultCtlRunner for MockVaultCtlRunner {
        fn read(&self, profile: &str, op: &str) -> VaultCallResult {
            self.calls.borrow_mut().push(RecordedCall::Read {
                profile: profile.to_string(),
                op: op.to_string(),
            });
            if let Some(res) = self.read_responses.borrow().get(op).cloned() {
                return res;
            }
            VaultCallResult {
                ok: true,
                data: json!({ "op": op }),
                error: None,
            }
        }

        fn call(&self, profile: &str, op: &str, params: &Value) -> VaultCallResult {
            self.calls.borrow_mut().push(RecordedCall::Call {
                profile: profile.to_string(),
                op: op.to_string(),
                params: params.clone(),
            });
            if let Some(res) = self.call_responses.borrow().get(op).cloned() {
                return res;
            }
            VaultCallResult {
                ok: true,
                data: json!({ "called": op }),
                error: None,
            }
        }

        fn call_secret(
            &self,
            profile: &str,
            op: &str,
            stdin_json: &mut SecretBuf,
        ) -> VaultCallResult {
            let parsed: Value = serde_json::from_slice(stdin_json.as_bytes())
                .expect("call_secret must pass valid JSON");
            stdin_json.clear();
            self.calls.borrow_mut().push(RecordedCall::CallSecret {
                profile: profile.to_string(),
                op: op.to_string(),
                payload: parsed,
            });
            if let Some(res) = self.call_secret_responses.borrow().get(op).cloned() {
                return res;
            }
            VaultCallResult {
                ok: true,
                data: json!({ "called_secret": op }),
                error: None,
            }
        }

        fn prompt(&self, profile: &str, action: &str, defaults: &Value) -> VaultCallResult {
            self.calls.borrow_mut().push(RecordedCall::Prompt {
                profile: profile.to_string(),
                action: action.to_string(),
                defaults: defaults.clone(),
            });
            if let Some(res) = self.prompt_responses.borrow().get(action).cloned() {
                return res;
            }
            VaultCallResult {
                ok: true,
                data: json!({ "prompted": action }),
                error: None,
            }
        }
    }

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

    fn write_secret_file(dir: &std::path::Path, name: &str, content: &[u8]) -> String {
        let p = dir.join(name);
        fs::write(&p, content).unwrap();
        fs::set_permissions(&p, fs::Permissions::from_mode(0o600)).unwrap();
        p.to_string_lossy().to_string()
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

        for name in ["elevate", "gpg_unlock", "tyler_vault_status", "tyler_vault_action"] {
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
        let runner = MockVaultCtlRunner::new();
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
            &runner,
        );
        assert!(is_err(&res));
        assert!(result_text(&res).contains("Refused secret field"));

        let res = handle_vault_action_with_env(
            &json!({"action": "unlock", "password": "leak"}),
            "codex",
            None,
            false,
            &runner,
        );
        assert!(is_err(&res));
        assert!(result_text(&res).contains("Refused secret field"));
        assert!(runner.take_calls().is_empty());
    }

    #[test]
    fn password_file_and_secret_files_do_not_trip_secret_key_check_and_reject_insecure_files() {
        let runner = MockVaultCtlRunner::new();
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
            true, // even with allow_vault_lease_fast_path=true, passwordFile skips probe and validates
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

        // gpg_unlock: relative path rejected WITHOUT echoing literal input
        let leaked_pw = "my-top-secret-gpg-passphrase";
        let res = handle_gpg_unlock_with_env(
            &json!({
                "reason": "sign",
                "passwordFile": leaked_pw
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
        assert!(
            !result_text(&res).contains(leaked_pw),
            "error must never echo non-absolute passwordFile value: {}",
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
            &runner,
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
            &runner,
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
            &runner,
        );
        assert!(is_err(&res));
        assert!(
            result_text(&res).contains("non-empty string path"),
            "got: {}",
            result_text(&res)
        );

        assert!(runner.take_calls().is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_conflicting_password_file_and_secret_files_on_unlock_and_import() {
        let runner = MockVaultCtlRunner::new();
        let res = handle_vault_action_with_env(
            &json!({
                "action": "unlock",
                "passwordFile": "/run/user/1000/a",
                "secretFiles": { "password": "/run/user/1000/b" }
            }),
            "codex",
            None,
            false,
            &runner,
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
            &runner,
        );
        assert!(is_err(&res));
        assert!(
            result_text(&res).contains("Conflicting"),
            "got: {}",
            result_text(&res)
        );
        assert!(runner.take_calls().is_empty());
    }

    #[test]
    fn rejects_secret_file_args_upfront_for_all_non_secret_vault_actions() {
        let runner = MockVaultCtlRunner::new();
        let allowed_explicit = [
            "unlock",
            "import",
            "save_item",
            "create_login",
            "sudo_leases",
            "revoke",
            "sudo_revoke",
        ];
        let rejected_actions: Vec<&str> = VAULT_ACTIONS
            .iter()
            .copied()
            .filter(|a| {
                !allowed_explicit.contains(a) && !(READ_OPS.contains(a) && *a != "status")
            })
            .collect();
        assert_eq!(rejected_actions.len(), 31);
        for action in rejected_actions {
            let res_pw = handle_vault_action_with_env(
                &json!({
                    "action": action,
                    "profile": "personal",
                    "passwordFile": "/run/user/1000/pw"
                }),
                "codex",
                None,
                true,
                &runner,
            );
            assert!(is_err(&res_pw), "{action} must reject passwordFile");
            assert!(
                result_text(&res_pw).contains("not accepted"),
                "{action} got: {}",
                result_text(&res_pw)
            );

            for sf_key in ["password", "reauth_password"] {
                let res_sf = handle_vault_action_with_env(
                    &json!({
                        "action": action,
                        "profile": "personal",
                        "secretFiles": { sf_key: "/run/user/1000/pw" }
                    }),
                    "codex",
                    None,
                    true,
                    &runner,
                );
                assert!(is_err(&res_sf), "{action} must reject secretFiles.{sf_key}");
                assert!(
                    result_text(&res_sf).contains("not accepted"),
                    "{action} got: {}",
                    result_text(&res_sf)
                );
            }
        }
        assert!(runner.take_calls().is_empty());
    }

    #[test]
    fn actionable_non_tern_errors_when_password_file_absent_and_no_gui() {
        let runner = MockVaultCtlRunner::new();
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
            &runner,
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
            &runner,
        );
        assert!(is_err(&res));
        assert!(
            result_text(&res).contains("request_secret")
                && result_text(&res).contains("passwordFile")
                && result_text(&res).contains("preview"),
            "got: {}",
            result_text(&res)
        );
        assert!(runner.take_calls().is_empty());
    }

    #[test]
    fn unlock_sends_exact_wire_json_and_rejects_multiline_password() {
        let dir = make_temp_dir("unlock");
        let pw_path = write_secret_file(&dir, "pw", b"vault-master-pw\n");
        let multi_path = write_secret_file(&dir, "multi", b"line1\nline2\n");
        let runner = MockVaultCtlRunner::new();

        let res = handle_vault_action_with_env(
            &json!({
                "action": "unlock",
                "profile": "personal",
                "passwordFile": pw_path,
            }),
            "codex",
            None,
            false,
            &runner,
        );
        assert!(!is_err(&res), "unlock failed: {}", result_text(&res));
        assert_eq!(
            runner.take_calls(),
            vec![RecordedCall::CallSecret {
                profile: "automation-personal".to_string(),
                op: "unlock".to_string(),
                payload: json!({ "password": "vault-master-pw" }),
            }]
        );

        let bad = handle_vault_action_with_env(
            &json!({
                "action": "unlock",
                "profile": "personal",
                "passwordFile": multi_path,
            }),
            "codex",
            None,
            false,
            &runner,
        );
        assert!(is_err(&bad));
        assert!(
            result_text(&bad).contains("single line"),
            "got: {}",
            result_text(&bad)
        );
        assert!(runner.take_calls().is_empty());

        // elevate & gpg_unlock also reject embedded newline/NUL
        let bad_elevate = handle_elevate_with_env(
            &json!({"argv": ["id"], "reason": "check", "passwordFile": multi_path}),
            "codex",
            None,
            false,
        );
        assert!(is_err(&bad_elevate));
        assert!(result_text(&bad_elevate).contains("single line"));

        let bad_gpg = handle_gpg_unlock_with_env(
            &json!({"reason": "sign", "passwordFile": multi_path}),
            "codex",
            None,
            GpgKeyProbe::MockLocked(mock_gpg_key()),
        );
        assert!(is_err(&bad_gpg));
        assert!(result_text(&bad_gpg).contains("single line"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn import_preview_requires_filter_and_sends_exact_wire_json() {
        let dir = make_temp_dir("import-preview");
        let pw_path = write_secret_file(&dir, "everyday", b"everyday-pw\n");
        let reauth_path = write_secret_file(&dir, "reauth", b"reauth-pw\n");
        let runner = MockVaultCtlRunner::new();

        // Missing query/origin filter must be rejected
        for defaults in [
            json!({}),
            json!({"query": ""}),
            json!({"query": "   ", "origin": "   "}),
        ] {
            let res = handle_vault_action_with_env(
                &json!({
                    "action": "import",
                    "profile": "work",
                    "defaults": defaults,
                    "passwordFile": pw_path,
                }),
                "codex",
                None,
                true,
                &runner,
            );
            assert!(is_err(&res), "blank/missing filter must fail");
            assert!(
                result_text(&res).contains("defaults.origin")
                    && result_text(&res).contains("defaults.query"),
                "got: {}",
                result_text(&res)
            );
        }
        assert!(runner.take_calls().is_empty());

        // Valid preview with query + reauth sends exact wire JSON
        let res = handle_vault_action_with_env(
            &json!({
                "action": "import",
                "profile": "work",
                "defaults": {
                    "query": "github",
                    "target_kind": "login",
                    "sync": false
                },
                "secretFiles": {
                    "everyday_password": pw_path,
                    "reauth_password": reauth_path
                }
            }),
            "codex",
            None,
            false,
            &runner,
        );
        assert!(!is_err(&res), "preview failed: {}", result_text(&res));
        assert_eq!(
            runner.take_calls(),
            vec![RecordedCall::CallSecret {
                profile: "automation-work".to_string(),
                op: "import_preview".to_string(),
                payload: json!({
                    "format": "backend",
                    "paired": true,
                    "include_account": true,
                    "query": "github",
                    "sync": false,
                    "target_kind": "login",
                    "password": "everyday-pw",
                    "reauth_password": "reauth-pw"
                }),
            }]
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn import_commit_enforces_strict_allowlist_and_sends_exact_wire_json() {
        let runner = MockVaultCtlRunner::new();

        // Valid commit with row + optional alias
        let res = handle_vault_action_with_env(
            &json!({
                "action": "import",
                "profile": "personal",
                "defaults": {
                    "preview": "prev-token-1",
                    "selected": [
                        { "row": 0 },
                        { "row": 2, "alias": "github-work" }
                    ]
                }
            }),
            "codex",
            None,
            true,
            &runner,
        );
        assert!(!is_err(&res), "commit failed: {}", result_text(&res));
        assert_eq!(
            runner.take_calls(),
            vec![RecordedCall::CallSecret {
                profile: "automation-personal".to_string(),
                op: "import_commit".to_string(),
                payload: json!({
                    "preview": "prev-token-1",
                    "selected": [
                        { "row": 0 },
                        { "row": 2, "alias": "github-work" }
                    ]
                }),
            }]
        );

        // Missing half (preview-only or selected-only) must fail validation, NOT fall through to GUI prompt
        for defaults in [
            json!({ "preview": "prev-token-1" }),
            json!({ "selected": [{ "row": 0 }] }),
        ] {
            let res = handle_vault_action_with_env(
                &json!({
                    "action": "import",
                    "profile": "personal",
                    "defaults": defaults,
                }),
                "codex",
                None,
                true,
                &runner,
            );
            assert!(is_err(&res), "missing half must fail");
            assert!(
                result_text(&res).contains("defaults.preview")
                    && result_text(&res).contains("defaults.selected"),
                "got: {}",
                result_text(&res)
            );
        }

        // Unknown top-level key rejected
        let res = handle_vault_action_with_env(
            &json!({
                "action": "import",
                "profile": "personal",
                "defaults": {
                    "preview": "prev-token-1",
                    "selected": [{ "row": 0 }],
                    "replace_all": true
                }
            }),
            "codex",
            None,
            true,
            &runner,
        );
        assert!(is_err(&res));
        assert!(result_text(&res).contains("Unsupported key `replace_all`"));

        // Forbidden item override keys rejected with prompt fallback explanation
        for (bad_key, bad_val) in [
            ("replace", json!("existing-id")),
            ("origins", json!(["https://evil.example"])),
            ("host_key", json!("SHA256:bad")),
            ("mode", json!("web_app")),
            ("sudo_same_as_login", json!(true)),
            ("extra", json!("x")),
        ] {
            let mut item = Map::new();
            item.insert("row".into(), json!(0));
            item.insert(bad_key.into(), bad_val);
            let res = handle_vault_action_with_env(
                &json!({
                    "action": "import",
                    "profile": "personal",
                    "defaults": {
                        "preview": "prev-token-1",
                        "selected": [Value::Object(item)]
                    }
                }),
                "codex",
                None,
                true,
                &runner,
            );
            assert!(is_err(&res), "{bad_key} must be rejected");
            let txt = result_text(&res);
            assert!(
                txt.contains(bad_key) && txt.contains("prompt import"),
                "expected clear rejection for {bad_key}, got: {txt}"
            );
        }

        // >16 items rejected
        let too_many: Vec<Value> = (0..17).map(|r| json!({ "row": r })).collect();
        let res = handle_vault_action_with_env(
            &json!({
                "action": "import",
                "profile": "personal",
                "defaults": {
                    "preview": "prev-token-1",
                    "selected": too_many
                }
            }),
            "codex",
            None,
            true,
            &runner,
        );
        assert!(is_err(&res));
        assert!(result_text(&res).contains("at most 16"));
        assert!(runner.take_calls().is_empty());
    }

    #[test]
    fn revoke_and_sudo_revoke_refuse_deny_rules_and_failed_agents_reads() {
        let agents_with_mixed = VaultCallResult {
            ok: true,
            data: json!({
                "grants": [
                    { "id": "g-allow", "operation": "login", "rule": "allow" },
                    { "id": "g-trust", "operation": "login", "rule": "trust" },
                    { "id": "g-deny", "operation": "login", "rule": "deny" },
                    { "id": "g-dup", "operation": "login", "rule": "allow" },
                    { "id": "g-dup", "operation": "login", "rule": "allow" },
                    { "id": "sudo-allow", "operation": "local_sudo", "rule": "allow" },
                    { "id": "sudo-deny", "operation": "local_sudo", "rule": "deny" }
                ],
                "agents": []
            }),
            error: None,
        };

        // 1. revoke Rule::Allow -> executes call("revoke", {"id": "g-allow"})
        let runner =
            MockVaultCtlRunner::new().with_read_response("agents", agents_with_mixed.clone());
        let res = handle_vault_action_with_env(
            &json!({"action": "revoke", "profile": "personal", "defaults": {"id": "g-allow"}}),
            "codex",
            None,
            false,
            &runner,
        );
        assert!(!is_err(&res), "revoke allow failed: {}", result_text(&res));
        assert_eq!(
            runner.take_calls(),
            vec![
                RecordedCall::Read {
                    profile: "automation-personal".to_string(),
                    op: "agents".to_string(),
                },
                RecordedCall::Call {
                    profile: "automation-personal".to_string(),
                    op: "revoke".to_string(),
                    params: json!({ "id": "g-allow" }),
                },
            ]
        );

        // 2. revoke Rule::Trust via grant_id alias -> executes
        let res = handle_vault_action_with_env(
            &json!({"action": "revoke", "profile": "personal", "defaults": {"grant_id": "g-trust"}}),
            "codex",
            None,
            false,
            &runner,
        );
        assert!(!is_err(&res));
        assert_eq!(
            runner.take_calls(),
            vec![
                RecordedCall::Read {
                    profile: "automation-personal".to_string(),
                    op: "agents".to_string(),
                },
                RecordedCall::Call {
                    profile: "automation-personal".to_string(),
                    op: "revoke".to_string(),
                    params: json!({ "id": "g-trust" }),
                },
            ]
        );

        // 3. revoke Rule::Deny, unknown id, ambiguous dup id -> REFUSED (routed to prompt fallback)
        for bad_id in ["g-deny", "g-missing", "g-dup"] {
            let res = handle_vault_action_with_env(
                &json!({"action": "revoke", "profile": "personal", "defaults": {"id": bad_id}}),
                "codex",
                None,
                false,
                &runner,
            );
            assert!(is_err(&res), "revoke {bad_id} must refuse headless execution");
            assert!(
                result_text(&res).contains("tyler-vault-ctl --profile automation-personal --auto-spawn --tty prompt revoke"),
                "got: {}",
                result_text(&res)
            );
            assert_eq!(
                runner.take_calls(),
                vec![RecordedCall::Read {
                    profile: "automation-personal".to_string(),
                    op: "agents".to_string(),
                }]
            );
        }

        // 4. revoke when agents read fails -> REFUSED
        let failing_runner = MockVaultCtlRunner::new().with_read_response(
            "agents",
            VaultCallResult {
                ok: false,
                data: Value::Null,
                error: Some("vault locked".to_string()),
            },
        );
        let res = handle_vault_action_with_env(
            &json!({"action": "revoke", "profile": "personal", "defaults": {"id": "g-allow"}}),
            "codex",
            None,
            false,
            &failing_runner,
        );
        assert!(is_err(&res));
        assert!(result_text(&res).contains("prompt revoke"));
        assert_eq!(
            failing_runner.take_calls(),
            vec![RecordedCall::Read {
                profile: "automation-personal".to_string(),
                op: "agents".to_string(),
            }]
        );

        // 5. sudo_revoke targeting Rule::Deny by grant_id -> REFUSED (never calls sudo_revoke or invalid prompt)
        let res = handle_vault_action_with_env(
            &json!({"action": "sudo_revoke", "profile": "personal", "defaults": {"grant_id": "sudo-deny"}}),
            "codex",
            None,
            true,
            &runner,
        );
        assert!(is_err(&res));
        assert!(
            result_text(&res).contains("Tern drawer")
                && !result_text(&res).contains("prompt sudo_revoke"),
            "got: {}",
            result_text(&res)
        );
        assert_eq!(
            runner.take_calls(),
            vec![RecordedCall::Read {
                profile: "automation-personal".to_string(),
                op: "agents".to_string(),
            }]
        );

        // 6. Blanket sudo_revoke when ANY local_sudo deny exists -> REFUSED
        let res = handle_vault_action_with_env(
            &json!({"action": "sudo_revoke", "profile": "personal", "defaults": {}}),
            "codex",
            None,
            true,
            &runner,
        );
        assert!(is_err(&res));
        assert_eq!(
            runner.take_calls(),
            vec![RecordedCall::Read {
                profile: "automation-personal".to_string(),
                op: "agents".to_string(),
            }]
        );

        // 7. sudo_revoke targeting Rule::Allow by grant_id -> EXECUTES
        let res = handle_vault_action_with_env(
            &json!({"action": "sudo_revoke", "profile": "personal", "defaults": {"grant_id": "sudo-allow"}}),
            "codex",
            None,
            false,
            &runner,
        );
        assert!(!is_err(&res), "sudo_revoke allow failed: {}", result_text(&res));
        assert_eq!(
            runner.take_calls(),
            vec![
                RecordedCall::Read {
                    profile: "automation-personal".to_string(),
                    op: "agents".to_string(),
                },
                RecordedCall::Call {
                    profile: "automation-personal".to_string(),
                    op: "sudo_revoke".to_string(),
                    params: json!({ "grant_id": "sudo-allow" }),
                },
            ]
        );

        // 8. Blanket sudo_revoke when ONLY allow local_sudo grants exist -> EXECUTES
        let allow_only_runner = MockVaultCtlRunner::new().with_read_response(
            "agents",
            VaultCallResult {
                ok: true,
                data: json!({
                    "grants": [
                        { "id": "g-deny", "operation": "login", "rule": "deny" },
                        { "id": "sudo-allow", "operation": "local_sudo", "rule": "allow" }
                    ]
                }),
                error: None,
            },
        );
        let res = handle_vault_action_with_env(
            &json!({"action": "sudo_revoke", "profile": "personal", "defaults": {}}),
            "codex",
            None,
            false,
            &allow_only_runner,
        );
        assert!(!is_err(&res));
        assert_eq!(
            allow_only_runner.take_calls(),
            vec![
                RecordedCall::Read {
                    profile: "automation-personal".to_string(),
                    op: "agents".to_string(),
                },
                RecordedCall::Call {
                    profile: "automation-personal".to_string(),
                    op: "sudo_revoke".to_string(),
                    params: json!({}),
                },
            ]
        );

        // 9. sudo_revoke when agents read fails -> REFUSED
        let res = handle_vault_action_with_env(
            &json!({"action": "sudo_revoke", "profile": "personal", "defaults": {"grant_id": "sudo-allow"}}),
            "codex",
            None,
            true,
            &failing_runner,
        );
        assert!(is_err(&res));
        assert_eq!(
            failing_runner.take_calls(),
            vec![RecordedCall::Read {
                profile: "automation-personal".to_string(),
                op: "agents".to_string(),
            }]
        );
    }

    #[test]
    fn save_headless_coerces_bool_derives_alias_and_rejects_bad_inputs() {
        let dir = make_temp_dir("save-headless");
        let pw_path = write_secret_file(&dir, "pw", b"item-secret\n");
        let runner = MockVaultCtlRunner::new();

        // 1. SSH save: bool sudo_same_as_login coerced to "true", alias derived from primary origin host
        let res = handle_vault_action_with_env(
            &json!({
                "action": "save_item",
                "profile": "personal",
                "defaults": {
                    "kind": "ssh",
                    "origins": ["ssh://root@10.0.0.1:22"],
                    "username": "root",
                    "sudo_same_as_login": true,
                    "host_key": "SHA256:abc123"
                },
                "secretFiles": { "password": pw_path }
            }),
            "codex",
            None,
            false,
            &runner,
        );
        assert!(!is_err(&res), "ssh save failed: {}", result_text(&res));
        assert_eq!(
            runner.take_calls(),
            vec![RecordedCall::CallSecret {
                profile: "automation-personal".to_string(),
                op: "save".to_string(),
                payload: json!({
                    "kind": "ssh",
                    "alias": "10.0.0.1",
                    "origins": ["ssh://root@10.0.0.1:22"],
                    "fields": {
                        "username": "root",
                        "sudo_same_as_login": "true",
                        "host_key": "SHA256:abc123",
                        "password": "item-secret"
                    }
                }),
            }]
        );

        // 2. create_login with single origin derives alias from host
        let res = handle_vault_action_with_env(
            &json!({
                "action": "create_login",
                "profile": "work",
                "defaults": {
                    "origin": "https://app.example.com:8443",
                    "username": "alice"
                },
                "secretFiles": { "password": pw_path }
            }),
            "codex",
            None,
            false,
            &runner,
        );
        assert!(!is_err(&res), "create_login failed: {}", result_text(&res));
        assert_eq!(
            runner.take_calls(),
            vec![RecordedCall::CallSecret {
                profile: "automation-work".to_string(),
                op: "save".to_string(),
                payload: json!({
                    "kind": "login",
                    "alias": "app.example.com",
                    "origins": ["https://app.example.com:8443"],
                    "fields": {
                        "username": "alice",
                        "password": "item-secret"
                    }
                }),
            }]
        );

        // 3. Empty-string defaults.id ("") is treated as has_id=true and REFUSED
        let res = handle_vault_action_with_env(
            &json!({
                "action": "save_item",
                "profile": "personal",
                "defaults": {
                    "id": "",
                    "origin": "https://example.com"
                },
                "secretFiles": { "password": pw_path }
            }),
            "codex",
            None,
            true,
            &runner,
        );
        assert!(is_err(&res));
        assert!(
            result_text(&res).contains("Refused silent edit"),
            "got: {}",
            result_text(&res)
        );

        // 4. passwordFile-only on save_item is rejected immediately (does NOT fall through to prompt)
        let res = handle_vault_action_with_env(
            &json!({
                "action": "save_item",
                "profile": "personal",
                "defaults": { "origin": "https://example.com" },
                "passwordFile": pw_path
            }),
            "codex",
            None,
            true,
            &runner,
        );
        assert!(is_err(&res));
        assert!(
            result_text(&res).contains("secretFiles") && result_text(&res).contains("passwordFile"),
            "got: {}",
            result_text(&res)
        );

        // 5. Missing origins rejected for login/ssh/sudo
        for kind in ["login", "ssh", "sudo"] {
            let res = handle_vault_action_with_env(
                &json!({
                    "action": "save_item",
                    "profile": "personal",
                    "defaults": { "kind": kind, "alias": "myitem", "username": "alice" },
                    "secretFiles": { "password": pw_path }
                }),
                "codex",
                None,
                false,
                &runner,
            );
            assert!(is_err(&res), "missing origins must fail for {kind}");
            assert!(result_text(&res).contains("origins"));
        }

        // 6. Non-string plain field (e.g. username: 123) rejected
        let res = handle_vault_action_with_env(
            &json!({
                "action": "save_item",
                "profile": "personal",
                "defaults": { "origin": "https://example.com", "username": 123 },
                "secretFiles": { "password": pw_path }
            }),
            "codex",
            None,
            false,
            &runner,
        );
        assert!(is_err(&res));
        assert!(result_text(&res).contains("must be a string"));

        assert!(runner.take_calls().is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn prompt_fallback_normalizes_create_login_pair_and_unsupported_actions_with_gui() {
        let runner = MockVaultCtlRunner::new();

        // create_login -> normalizes to prompt("save_item")
        let res = handle_vault_action_with_env(
            &json!({
                "action": "create_login",
                "profile": "personal",
                "defaults": { "origin": "https://example.com" }
            }),
            "codex",
            None,
            true,
            &runner,
        );
        assert!(!is_err(&res));
        assert_eq!(
            runner.take_calls(),
            vec![RecordedCall::Prompt {
                profile: "automation-personal".to_string(),
                action: "save_item".to_string(),
                defaults: json!({ "origin": "https://example.com" }),
            }]
        );

        // pair -> returns tyler-vault-pair guidance without calling prompt
        let res = handle_vault_action_with_env(
            &json!({
                "action": "pair",
                "profile": "work",
                "defaults": { "client": "codex", "registration": "reg-123" }
            }),
            "codex",
            None,
            true,
            &runner,
        );
        assert!(is_err(&res));
        let txt = result_text(&res);
        assert!(
            txt.contains("tyler-vault-pair")
                && txt.contains("--client codex")
                && !txt.contains("prompt pair"),
            "got: {txt}"
        );

        // Unsupported prompt actions return Tern drawer / :agent-vault guidance without calling prompt
        for action in [
            "update_login",
            "save_oauth",
            "choose_login",
            "submit_card",
            "list_identities",
            "list_cards",
        ] {
            let res = handle_vault_action_with_env(
                &json!({
                    "action": action,
                    "profile": "personal",
                    "defaults": {}
                }),
                "codex",
                None,
                true,
                &runner,
            );
            assert!(is_err(&res), "{action} must return guidance error");
            let txt = result_text(&res);
            assert!(
                txt.contains("Tern drawer")
                    && txt.contains(":agent-vault")
                    && !txt.contains(&format!("prompt {action}")),
                "{action} got: {txt}"
            );
        }
        assert!(runner.take_calls().is_empty());
    }

    #[test]
    fn gpg_unlock_rejects_leading_dash_key_id() {
        let res = handle_gpg_unlock_with_env(
            &json!({
                "reason": "sign",
                "keyId": "--export-secret-keys"
            }),
            "codex",
            None,
            GpgKeyProbe::MockLocked(mock_gpg_key()),
        );
        assert!(is_err(&res));
        assert!(
            result_text(&res).contains("must not start with '-'"),
            "got: {}",
            result_text(&res)
        );
    }

    #[test]
    fn secret_key_detection_and_exemptions_match_policy() {
        assert!(is_secret_key("seed"));
        assert!(is_secret_key("verification_code"));
        assert!(is_secret_key("auth_proof"));
        assert!(!is_secret_key("host_key"));
        assert!(!is_secret_key("postal_code"));
        assert!(!is_secret_key("password_totp"));
    }

    #[test]
    fn policy_and_existing_item_actions_never_self_approve_outside_tern() {
        let runner = MockVaultCtlRunner::new();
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
                &runner,
            );
            assert!(is_err(&res), "{action} must fail without human prompt");
            let txt = result_text(&res);
            assert!(
                txt.contains("tyler-vault-ctl --profile automation-personal --auto-spawn --tty prompt"),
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
            &runner,
        );
        assert!(is_err(&res));
        let txt = result_text(&res);
        assert!(
            txt.contains("Refused silent edit") && txt.contains("defaults.id"),
            "expected explicit refusal of existing item edit, got: {txt}"
        );

        assert!(runner.take_calls().is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn vault_status_supports_reauth_password_file_and_unattended_locked_hint() {
        let dir = make_temp_dir("status-reauth");
        let pw_path = write_secret_file(&dir, "reauth", b"vault-reauth-pw\n");
        let multi_path = write_secret_file(&dir, "multi", b"line1\nline2\n");
        let runner = MockVaultCtlRunner::new();

        // 1. items/agents with passwordFile call call_secret with reauth_password
        for (kind, expected_op) in [("items", "list"), ("agents", "agents")] {
            let res = handle_vault_status_with_runner(
                &json!({
                    "profile": "personal",
                    "kind": kind,
                    "passwordFile": pw_path
                }),
                &runner,
            );
            assert!(!is_err(&res), "{kind} failed: {}", result_text(&res));
            assert_eq!(
                runner.take_calls(),
                vec![RecordedCall::CallSecret {
                    profile: "automation-personal".to_string(),
                    op: expected_op.to_string(),
                    payload: json!({ "reauth_password": "vault-reauth-pw" }),
                }]
            );
        }

        // 2. status rejects passwordFile
        let res = handle_vault_status_with_runner(
            &json!({
                "profile": "personal",
                "kind": "status",
                "passwordFile": pw_path
            }),
            &runner,
        );
        assert!(is_err(&res));
        assert!(
            result_text(&res).contains("not needed"),
            "got: {}",
            result_text(&res)
        );

        // 3. literal reauth_password rejected
        let res = handle_vault_status_with_runner(
            &json!({
                "profile": "personal",
                "kind": "agents",
                "reauth_password": "leak"
            }),
            &runner,
        );
        assert!(is_err(&res));
        assert!(
            result_text(&res).contains("Refused secret field"),
            "got: {}",
            result_text(&res)
        );

        // 4. multiline reauth_password rejected
        let res = handle_vault_status_with_runner(
            &json!({
                "profile": "personal",
                "kind": "items",
                "passwordFile": multi_path
            }),
            &runner,
        );
        assert!(is_err(&res));
        assert!(result_text(&res).contains("single line"));
        assert!(runner.take_calls().is_empty());

        // 5. locked error + screen_locked && unattended_unlocked returns actionable hint
        let unattended_runner = MockVaultCtlRunner::new()
            .with_read_response(
                "agents",
                VaultCallResult {
                    ok: false,
                    data: Value::Null,
                    error: Some("screen is locked; reauth required".to_string()),
                },
            )
            .with_read_response(
                "status",
                VaultCallResult {
                    ok: true,
                    data: json!({
                        "screen_locked": true,
                        "unattended_unlocked": true,
                        "mode": "unattended"
                    }),
                    error: None,
                },
            );
        let res = handle_vault_status_with_runner(
            &json!({ "profile": "personal", "kind": "agents" }),
            &unattended_runner,
        );
        assert!(is_err(&res));
        let txt = result_text(&res);
        assert!(
            txt.contains("unattended")
                && txt.contains("request_secret")
                && txt.contains("passwordFile")
                && txt.contains("tyler-vault-ctl --profile automation-personal --auto-spawn --tty agents"),
            "got: {txt}"
        );
        assert_eq!(
            unattended_runner.take_calls(),
            vec![
                RecordedCall::Read {
                    profile: "automation-personal".to_string(),
                    op: "agents".to_string(),
                },
                RecordedCall::Read {
                    profile: "automation-personal".to_string(),
                    op: "status".to_string(),
                },
            ]
        );

        // Same actionable hint on tyler_vault_action READ_OPS
        let res = handle_vault_action_with_env(
            &json!({ "action": "agents", "profile": "personal" }),
            "codex",
            None,
            false,
            &unattended_runner,
        );
        assert!(is_err(&res));
        assert!(
            result_text(&res).contains("passwordFile")
                && result_text(&res).contains("--auto-spawn --tty agents"),
            "got: {}",
            result_text(&res)
        );
        unattended_runner.take_calls();

        // 6. locked error when NOT unattended_unlocked returns plain read error
        let regular_locked_runner = MockVaultCtlRunner::new()
            .with_read_response(
                "agents",
                VaultCallResult {
                    ok: false,
                    data: Value::Null,
                    error: Some("vault is locked".to_string()),
                },
            )
            .with_read_response(
                "status",
                VaultCallResult {
                    ok: true,
                    data: json!({
                        "screen_locked": true,
                        "unattended_unlocked": false,
                        "mode": "standard"
                    }),
                    error: None,
                },
            );
        let res = handle_vault_status_with_runner(
            &json!({ "profile": "personal", "kind": "agents" }),
            &regular_locked_runner,
        );
        assert!(is_err(&res));
        assert_eq!(result_text(&res), "vault is locked");
        assert!(!result_text(&res).contains("unattended"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn vault_action_reauth_supports_reads_sudo_leases_revoke_and_sudo_revoke_with_safety_checks() {
        let dir = make_temp_dir("action-reauth");
        let pw_path = write_secret_file(&dir, "reauth", b"remote-reauth-pw\n");

        let agents_mixed = VaultCallResult {
            ok: true,
            data: json!({
                "grants": [
                    { "id": "g-allow", "operation": "login", "rule": "allow" },
                    { "id": "g-deny", "operation": "login", "rule": "deny" },
                    { "id": "g-ask", "operation": "login", "rule": "ask" },
                    { "id": "sudo-allow", "operation": "local_sudo", "rule": "allow" },
                    { "id": "sudo-deny", "operation": "local_sudo", "rule": "deny" },
                    { "id": "sudo-ask", "operation": "local_sudo", "rule": "ask" }
                ]
            }),
            error: None,
        };

        let runner =
            MockVaultCtlRunner::new().with_call_secret_response("agents", agents_mixed);

        // Test both passwordFile and secretFiles.reauth_password on list, agents, sudo_leases, revoke, sudo_revoke
        for auth_variant in [
            json!({ "passwordFile": pw_path }),
            json!({ "secretFiles": { "reauth_password": pw_path } }),
        ] {
            for op in ["list", "agents"] {
                let mut args = auth_variant.clone();
                args.as_object_mut()
                    .unwrap()
                    .insert("action".to_string(), json!(op));
                args.as_object_mut()
                    .unwrap()
                    .insert("profile".to_string(), json!("personal"));
                let res = handle_vault_action_with_env(&args, "codex", None, false, &runner);
                assert!(!is_err(&res), "{op} failed: {}", result_text(&res));
                assert_eq!(
                    runner.take_calls(),
                    vec![RecordedCall::CallSecret {
                        profile: "automation-personal".to_string(),
                        op: op.to_string(),
                        payload: json!({ "reauth_password": "remote-reauth-pw" }),
                    }]
                );
            }

            // sudo_leases merges defaults with reauth_password
            let mut args = auth_variant.clone();
            args.as_object_mut()
                .unwrap()
                .insert("action".to_string(), json!("sudo_leases"));
            args.as_object_mut()
                .unwrap()
                .insert("profile".to_string(), json!("personal"));
            args.as_object_mut()
                .unwrap()
                .insert("defaults".to_string(), json!({ "task": "task-1" }));
            let res = handle_vault_action_with_env(&args, "codex", None, false, &runner);
            assert!(!is_err(&res), "sudo_leases failed: {}", result_text(&res));
            assert_eq!(
                runner.take_calls(),
                vec![RecordedCall::CallSecret {
                    profile: "automation-personal".to_string(),
                    op: "sudo_leases".to_string(),
                    payload: json!({ "task": "task-1", "reauth_password": "remote-reauth-pw" }),
                }]
            );

            // revoke Rule::Allow uses call_secret for agents pre-flight AND revoke execution
            let mut args = auth_variant.clone();
            args.as_object_mut()
                .unwrap()
                .insert("action".to_string(), json!("revoke"));
            args.as_object_mut()
                .unwrap()
                .insert("profile".to_string(), json!("personal"));
            args.as_object_mut()
                .unwrap()
                .insert("defaults".to_string(), json!({ "id": "g-allow" }));
            let res = handle_vault_action_with_env(&args, "codex", None, false, &runner);
            assert!(!is_err(&res), "revoke allow failed: {}", result_text(&res));
            assert_eq!(
                runner.take_calls(),
                vec![
                    RecordedCall::CallSecret {
                        profile: "automation-personal".to_string(),
                        op: "agents".to_string(),
                        payload: json!({ "reauth_password": "remote-reauth-pw" }),
                    },
                    RecordedCall::CallSecret {
                        profile: "automation-personal".to_string(),
                        op: "revoke".to_string(),
                        payload: json!({ "id": "g-allow", "reauth_password": "remote-reauth-pw" }),
                    },
                ]
            );

            // sudo_revoke Rule::Allow uses call_secret for agents pre-flight AND sudo_revoke execution
            let mut args = auth_variant.clone();
            args.as_object_mut()
                .unwrap()
                .insert("action".to_string(), json!("sudo_revoke"));
            args.as_object_mut()
                .unwrap()
                .insert("profile".to_string(), json!("personal"));
            args.as_object_mut()
                .unwrap()
                .insert("defaults".to_string(), json!({ "grant_id": "sudo-allow" }));
            let res = handle_vault_action_with_env(&args, "codex", None, false, &runner);
            assert!(!is_err(&res), "sudo_revoke allow failed: {}", result_text(&res));
            assert_eq!(
                runner.take_calls(),
                vec![
                    RecordedCall::CallSecret {
                        profile: "automation-personal".to_string(),
                        op: "agents".to_string(),
                        payload: json!({ "reauth_password": "remote-reauth-pw" }),
                    },
                    RecordedCall::CallSecret {
                        profile: "automation-personal".to_string(),
                        op: "sudo_revoke".to_string(),
                        payload: json!({
                            "grant_id": "sudo-allow",
                            "reauth_password": "remote-reauth-pw"
                        }),
                    },
                ]
            );
        }

        // revoke MUST STILL refuse Rule::Deny and Rule::Ask even with reauth_password
        for bad_id in ["g-deny", "g-ask"] {
            let res = handle_vault_action_with_env(
                &json!({
                    "action": "revoke",
                    "profile": "personal",
                    "defaults": { "id": bad_id },
                    "passwordFile": pw_path
                }),
                "codex",
                None,
                false,
                &runner,
            );
            assert!(is_err(&res), "revoke {bad_id} must refuse");
            assert!(
                result_text(&res).contains("--tty prompt revoke")
                    && result_text(&res).contains("remotely"),
                "got: {}",
                result_text(&res)
            );
            assert_eq!(
                runner.take_calls(),
                vec![RecordedCall::CallSecret {
                    profile: "automation-personal".to_string(),
                    op: "agents".to_string(),
                    payload: json!({ "reauth_password": "remote-reauth-pw" }),
                }]
            );
        }

        // sudo_revoke MUST STILL refuse Rule::Deny and Rule::Ask (targeted & blanket) even with reauth_password
        for defaults in [
            json!({ "grant_id": "sudo-deny" }),
            json!({ "grant_id": "sudo-ask" }),
            json!({}),
        ] {
            let res = handle_vault_action_with_env(
                &json!({
                    "action": "sudo_revoke",
                    "profile": "personal",
                    "defaults": defaults,
                    "secretFiles": { "reauth_password": pw_path }
                }),
                "codex",
                None,
                false,
                &runner,
            );
            assert!(is_err(&res), "sudo_revoke {defaults} must refuse");
            assert_eq!(
                runner.take_calls(),
                vec![RecordedCall::CallSecret {
                    profile: "automation-personal".to_string(),
                    op: "agents".to_string(),
                    payload: json!({ "reauth_password": "remote-reauth-pw" }),
                }]
            );
        }

        // Conflicting passwordFile + secretFiles.reauth_password and unexpected secretFiles keys rejected
        for action in ["list", "sudo_leases", "revoke", "sudo_revoke"] {
            let conflict = handle_vault_action_with_env(
                &json!({
                    "action": action,
                    "profile": "personal",
                    "passwordFile": pw_path,
                    "secretFiles": { "reauth_password": pw_path }
                }),
                "codex",
                None,
                false,
                &runner,
            );
            assert!(is_err(&conflict), "{action} must reject conflict");
            assert!(
                result_text(&conflict).contains("Conflicting"),
                "{action} got: {}",
                result_text(&conflict)
            );

            for bad_key in ["password", "totp"] {
                let bad = handle_vault_action_with_env(
                    &json!({
                        "action": action,
                        "profile": "personal",
                        "secretFiles": { bad_key: pw_path }
                    }),
                    "codex",
                    None,
                    false,
                    &runner,
                );
                assert!(is_err(&bad), "{action} must reject secretFiles.{bad_key}");
                assert!(
                    result_text(&bad).contains(&format!("Unsupported `secretFiles.{bad_key}`")),
                    "{action} got: {}",
                    result_text(&bad)
                );
            }
        }
        assert!(runner.take_calls().is_empty());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn sudo_revoke_validates_keys_aliases_trims_and_allows_task_scope_with_deny_present() {
        let dir = make_temp_dir("sudo-revoke-strict");
        let pw_path = write_secret_file(&dir, "reauth", b"remote-reauth-pw\n");
        let agents_with_deny = VaultCallResult {
            ok: true,
            data: json!({
                "grants": [
                    { "id": "g-login-allow", "operation": "login", "rule": "allow" },
                    { "id": "sudo-allow", "operation": "local_sudo", "rule": "allow" },
                    { "id": "sudo-trust", "operation": "local_sudo", "rule": "trust" },
                    { "id": "sudo-deny", "operation": "local_sudo", "rule": "deny" },
                    { "id": "sudo-dup", "operation": "local_sudo", "rule": "allow" },
                    { "id": "sudo-dup", "operation": "local_sudo", "rule": "allow" }
                ]
            }),
            error: None,
        };
        let runner = MockVaultCtlRunner::new()
            .with_read_response("agents", agents_with_deny.clone())
            .with_call_secret_response("agents", agents_with_deny);

        // 1. Unknown key (`task_id`) fails closed BEFORE reading agents or secrets
        let res = handle_vault_action_with_env(
            &json!({
                "action": "sudo_revoke",
                "profile": "personal",
                "defaults": { "task_id": "t1" },
                "passwordFile": pw_path
            }),
            "codex",
            None,
            false,
            &runner,
        );
        assert!(is_err(&res));
        assert!(result_text(&res).contains("Tern drawer"));
        assert!(runner.take_calls().is_empty());

        // 2. Simultaneous `grant_id` + `task` (or `id` + `task`) and mismatched `id` + `grant_id` fail closed
        for bad_defaults in [
            json!({ "grant_id": "sudo-allow", "task": "t1" }),
            json!({ "id": "sudo-allow", "task": "t1" }),
            json!({ "id": "sudo-allow", "grant_id": "sudo-trust" }),
        ] {
            let res = handle_vault_action_with_env(
                &json!({
                    "action": "sudo_revoke",
                    "profile": "personal",
                    "defaults": bad_defaults,
                    "passwordFile": pw_path
                }),
                "codex",
                None,
                false,
                &runner,
            );
            assert!(is_err(&res), "must reject {bad_defaults}");
            assert!(result_text(&res).contains("Tern drawer"));
            assert!(runner.take_calls().is_empty());
        }

        // 3. Unknown, non-`local_sudo`, and duplicate `grant_id` fail closed after inspecting agents
        for bad_gid in ["sudo-missing", "g-login-allow", "sudo-dup"] {
            let res = handle_vault_action_with_env(
                &json!({
                    "action": "sudo_revoke",
                    "profile": "personal",
                    "defaults": { "grant_id": bad_gid }
                }),
                "codex",
                None,
                false,
                &runner,
            );
            assert!(is_err(&res), "must reject grant_id {bad_gid}");
            assert!(result_text(&res).contains("Tern drawer"));
            assert_eq!(
                runner.take_calls(),
                vec![RecordedCall::Read {
                    profile: "automation-personal".to_string(),
                    op: "agents".to_string(),
                }]
            );
        }

        // 4. `id` aliases to `grant_id` and trims whitespace on wire JSON
        let res = handle_vault_action_with_env(
            &json!({
                "action": "sudo_revoke",
                "profile": "personal",
                "defaults": { "id": "  sudo-trust  " }
            }),
            "codex",
            None,
            false,
            &runner,
        );
        assert!(!is_err(&res), "alias failed: {}", result_text(&res));
        assert_eq!(
            runner.take_calls(),
            vec![
                RecordedCall::Read {
                    profile: "automation-personal".to_string(),
                    op: "agents".to_string(),
                },
                RecordedCall::Call {
                    profile: "automation-personal".to_string(),
                    op: "sudo_revoke".to_string(),
                    params: json!({ "grant_id": "sudo-trust" }),
                },
            ]
        );

        // Matching `id` and `grant_id` with whitespace also trims to canonical `grant_id`
        let res = handle_vault_action_with_env(
            &json!({
                "action": "sudo_revoke",
                "profile": "personal",
                "defaults": { "id": " sudo-allow", "grant_id": "sudo-allow " },
                "passwordFile": pw_path
            }),
            "codex",
            None,
            false,
            &runner,
        );
        assert!(!is_err(&res), "matching id/grant_id failed: {}", result_text(&res));
        assert_eq!(
            runner.take_calls(),
            vec![
                RecordedCall::CallSecret {
                    profile: "automation-personal".to_string(),
                    op: "agents".to_string(),
                    payload: json!({ "reauth_password": "remote-reauth-pw" }),
                },
                RecordedCall::CallSecret {
                    profile: "automation-personal".to_string(),
                    op: "sudo_revoke".to_string(),
                    payload: json!({
                        "grant_id": "sudo-allow",
                        "reauth_password": "remote-reauth-pw"
                    }),
                },
            ]
        );

        // 5. Task-scoped `{"task": " t1 "}` succeeds with `reauth_password` even when `Rule::Deny` standing grant exists
        let res = handle_vault_action_with_env(
            &json!({
                "action": "sudo_revoke",
                "profile": "personal",
                "defaults": { "task": "  t1  " },
                "secretFiles": { "reauth_password": pw_path }
            }),
            "codex",
            None,
            false,
            &runner,
        );
        assert!(!is_err(&res), "task-scoped sudo_revoke failed: {}", result_text(&res));
        assert_eq!(
            runner.take_calls(),
            vec![
                RecordedCall::CallSecret {
                    profile: "automation-personal".to_string(),
                    op: "agents".to_string(),
                    payload: json!({ "reauth_password": "remote-reauth-pw" }),
                },
                RecordedCall::CallSecret {
                    profile: "automation-personal".to_string(),
                    op: "sudo_revoke".to_string(),
                    payload: json!({
                        "task": "t1",
                        "reauth_password": "remote-reauth-pw"
                    }),
                },
            ]
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn revoke_and_sudo_revoke_return_direct_error_when_reauth_agents_call_fails() {
        let dir = make_temp_dir("reauth-agents-fail");
        let pw_path = write_secret_file(&dir, "reauth", b"wrong-pw\n");
        let runner = MockVaultCtlRunner::new().with_call_secret_response(
            "agents",
            VaultCallResult {
                ok: false,
                data: Value::Null,
                error: Some("invalid reauth password".to_string()),
            },
        );

        for (action, defaults) in [
            ("revoke", json!({ "id": "g-allow" })),
            ("sudo_revoke", json!({ "grant_id": "sudo-allow" })),
        ] {
            let res = handle_vault_action_with_env(
                &json!({
                    "action": action,
                    "profile": "personal",
                    "defaults": defaults,
                    "passwordFile": pw_path
                }),
                "codex",
                None,
                true,
                &runner,
            );
            assert!(is_err(&res), "{action} must return isError=true");
            let txt = result_text(&res);
            assert_eq!(txt, "invalid reauth password");
            assert!(!txt.contains("prompt") && !txt.contains("Tern drawer"));
            assert_eq!(
                runner.take_calls(),
                vec![RecordedCall::CallSecret {
                    profile: "automation-personal".to_string(),
                    op: "agents".to_string(),
                    payload: json!({ "reauth_password": "wrong-pw" }),
                }]
            );
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn gui_prompt_fallback_marks_non_completed_statuses_as_error() {
        for status in ["tty_required", "cancelled", "screen_locked"] {
            let runner = MockVaultCtlRunner::new().with_prompt_response(
                "grant",
                VaultCallResult {
                    ok: true,
                    data: json!({ "status": status }),
                    error: None,
                },
            );
            let res = handle_vault_action_with_env(
                &json!({
                    "action": "grant",
                    "profile": "personal",
                    "defaults": { "agent": "codex" }
                }),
                "codex",
                None,
                true,
                &runner,
            );
            assert!(is_err(&res), "status={status} must return isError=true");
            assert!(
                result_text(&res).contains(status),
                "got: {}",
                result_text(&res)
            );
            assert_eq!(
                runner.take_calls(),
                vec![RecordedCall::Prompt {
                    profile: "automation-personal".to_string(),
                    action: "grant".to_string(),
                    defaults: json!({ "agent": "codex" }),
                }]
            );
        }
    }

    #[test]
    fn sudo_leases_and_read_ops_bypass_tern_drawer_and_hint_on_unattended_locked() {
        let locked_runner = MockVaultCtlRunner::new()
            .with_call_response(
                "sudo_leases",
                VaultCallResult {
                    ok: false,
                    data: Value::Null,
                    error: Some("vault is locked; reauth required".to_string()),
                },
            )
            .with_read_response(
                "status",
                VaultCallResult {
                    ok: true,
                    data: json!({
                        "screen_locked": true,
                        "unattended_unlocked": true,
                        "mode": "unattended"
                    }),
                    error: None,
                },
            );

        // sudo_leases inside Tern bypasses TSP drawer and returns passwordFile hint without `--tty sudo_leases`
        let res = handle_vault_action_with_env(
            &json!({ "action": "sudo_leases", "profile": "personal" }),
            "codex",
            Some("tern-pane-1".to_string()),
            false,
            &locked_runner,
        );
        assert!(is_err(&res));
        let txt = result_text(&res);
        assert!(
            txt.contains("request_secret")
                && txt.contains("passwordFile")
                && txt.contains("secretFiles.reauth_password")
                && !txt.contains("--tty sudo_leases"),
            "got: {txt}"
        );
        assert_eq!(
            locked_runner.take_calls(),
            vec![
                RecordedCall::Call {
                    profile: "automation-personal".to_string(),
                    op: "sudo_leases".to_string(),
                    params: json!({}),
                },
                RecordedCall::Read {
                    profile: "automation-personal".to_string(),
                    op: "status".to_string(),
                },
            ]
        );

        // READ_OPS bypass TSP drawer inside Tern
        let ok_runner = MockVaultCtlRunner::new();
        for op in READ_OPS {
            let res = handle_vault_action_with_env(
                &json!({ "action": op, "profile": "personal" }),
                "codex",
                Some("tern-pane-1".to_string()),
                false,
                &ok_runner,
            );
            assert!(!is_err(&res), "{op} failed inside Tern: {}", result_text(&res));
            assert_eq!(
                ok_runner.take_calls(),
                vec![RecordedCall::Read {
                    profile: "automation-personal".to_string(),
                    op: (*op).to_string(),
                }]
            );
        }

        // Disallowed actions still reject passwordFile upfront even inside Tern
        let res = handle_vault_action_with_env(
            &json!({
                "action": "grant",
                "profile": "personal",
                "passwordFile": "/run/user/1000/pw"
            }),
            "codex",
            Some("tern-pane-1".to_string()),
            true,
            &ok_runner,
        );
        assert!(is_err(&res));
        assert!(result_text(&res).contains("not accepted"));
        assert!(ok_runner.take_calls().is_empty());
    }

    #[test]
    fn import_and_save_reject_multiline_reauth_password() {
        let dir = make_temp_dir("reauth-multiline");
        let multi_path = write_secret_file(&dir, "multi", b"line1\nline2\n");
        let pw_path = write_secret_file(&dir, "pw", b"single-line\n");
        let runner = MockVaultCtlRunner::new();

        // import commit
        let res = handle_vault_action_with_env(
            &json!({
                "action": "import",
                "profile": "personal",
                "defaults": { "preview": "p1", "selected": [{ "row": 0 }] },
                "secretFiles": { "reauth_password": multi_path }
            }),
            "codex",
            None,
            false,
            &runner,
        );
        assert!(is_err(&res));
        assert!(result_text(&res).contains("single line"));

        // import preview
        let res = handle_vault_action_with_env(
            &json!({
                "action": "import",
                "profile": "personal",
                "defaults": { "query": "github" },
                "secretFiles": {
                    "everyday_password": pw_path,
                    "reauth_password": multi_path
                }
            }),
            "codex",
            None,
            false,
            &runner,
        );
        assert!(is_err(&res));
        assert!(result_text(&res).contains("single line"));

        // save_item
        let res = handle_vault_action_with_env(
            &json!({
                "action": "save_item",
                "profile": "personal",
                "defaults": { "origin": "https://example.com" },
                "secretFiles": {
                    "password": pw_path,
                    "reauth_password": multi_path
                }
            }),
            "codex",
            None,
            false,
            &runner,
        );
        assert!(is_err(&res));
        assert!(result_text(&res).contains("single line"));
        assert!(runner.take_calls().is_empty());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn decide_action_refuses_secret_files_and_returns_tty_prompt_fallback() {
        let dir = make_temp_dir("decide-action");
        let pw_path = write_secret_file(&dir, "reauth", b"remote-reauth-pw\n");
        let runner = MockVaultCtlRunner::new();

        // 1. Agents must never be able to pass passwordFile or secretFiles to decide_action.
        let res_pw = handle_vault_action_with_env(
            &json!({
                "action": "decide_action",
                "profile": "personal",
                "defaults": { "request_id": 7 },
                "passwordFile": pw_path
            }),
            "codex",
            None,
            false,
            &runner,
        );
        assert!(is_err(&res_pw));
        assert!(result_text(&res_pw).contains("not accepted"), "got: {}", result_text(&res_pw));
        assert!(runner.take_calls().is_empty());

        let res_sf = handle_vault_action_with_env(
            &json!({
                "action": "decide_action",
                "profile": "personal",
                "defaults": { "request_id": 7 },
                "secretFiles": { "reauth_password": pw_path }
            }),
            "codex",
            None,
            false,
            &runner,
        );
        assert!(is_err(&res_sf));
        assert!(result_text(&res_sf).contains("not accepted"), "got: {}", result_text(&res_sf));
        assert!(runner.take_calls().is_empty());

        // 2. Reject defaults.decision, defaults.scope, and invalid request_id upfront.
        let res_decision = handle_vault_action_with_env(
            &json!({
                "action": "decide_action",
                "profile": "personal",
                "defaults": { "request_id": 7, "decision": "approve" }
            }),
            "codex",
            None,
            false,
            &runner,
        );
        assert!(is_err(&res_decision));
        assert!(
            result_text(&res_decision).contains("defaults.decision"),
            "got: {}",
            result_text(&res_decision)
        );

        let res_scope = handle_vault_action_with_env(
            &json!({
                "action": "decide_action",
                "profile": "personal",
                "defaults": { "request_id": 7, "scope": "task" }
            }),
            "codex",
            None,
            false,
            &runner,
        );
        assert!(is_err(&res_scope));
        assert!(
            result_text(&res_scope).contains("defaults.scope"),
            "got: {}",
            result_text(&res_scope)
        );

        let res_zero = handle_vault_action_with_env(
            &json!({
                "action": "decide_action",
                "profile": "personal",
                "defaults": { "request_id": 0 }
            }),
            "codex",
            None,
            false,
            &runner,
        );
        assert!(is_err(&res_zero));
        assert!(
            result_text(&res_zero).contains("positive integer"),
            "got: {}",
            result_text(&res_zero)
        );

        // 3. Extra unvalidated keys are stripped and prompt fallback canonicalizes --defaults-json.
        let res = handle_vault_action_with_env(
            &json!({
                "action": "decide_action",
                "profile": "personal",
                "defaults": {
                    "request_id": 7,
                    "origin": "https://spoof.example",
                    "summary": "forged summary",
                    "effect": "removal"
                }
            }),
            "codex",
            None,
            false,
            &runner,
        );
        assert!(is_err(&res));
        let txt = result_text(&res);
        assert!(
            txt.contains(
                "tyler-vault-ctl --profile automation-personal --auto-spawn --tty prompt decide_action --defaults-json '{\"request_id\":7}'"
            ),
            "got: {txt}"
        );
        if let Some(url) = mobile_approve_url() {
            assert!(
                txt.contains(url),
                "decide_action fallback must surface mobile_url, got: {txt}"
            );
        } else {
            assert!(
                !txt.contains("approve on https://"),
                "decide_action fallback must omit mobile_url when unconfigured, got: {txt}"
            );
        }
        assert!(!txt.contains("spoof.example"), "unvalidated keys leaked into --defaults-json: {txt}");
        assert!(!txt.contains("forged summary"), "unvalidated keys leaked into --defaults-json: {txt}");
        assert!(runner.take_calls().is_empty());

        // 4. Without request_id, canonicalizes to {} (no --defaults-json flag).
        let res_empty = handle_vault_action_with_env(
            &json!({
                "action": "decide_action",
                "profile": "personal",
                "defaults": { "summary": "forged" }
            }),
            "codex",
            None,
            false,
            &runner,
        );
        assert!(is_err(&res_empty));
        let txt_empty = result_text(&res_empty);
        assert!(
            txt_empty.contains(
                "tyler-vault-ctl --profile automation-personal --auto-spawn --tty prompt decide_action"
            ),
            "got: {txt_empty}"
        );
        if let Some(url) = mobile_approve_url() {
            assert!(
                txt_empty.contains(url),
                "decide_action fallback without request_id must surface mobile_url, got: {txt_empty}"
            );
        } else {
            assert!(
                !txt_empty.contains("approve on https://"),
                "decide_action fallback without request_id must omit mobile_url when unconfigured, got: {txt_empty}"
            );
        }
        assert!(!txt_empty.contains("--defaults-json"), "got: {txt_empty}");
        assert!(!txt_empty.contains("forged"), "got: {txt_empty}");
        assert!(runner.take_calls().is_empty());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn decide_action_and_decide_request_surface_mobile_url_when_configured_and_omit_when_none() {
        let test_url = "https://tyler-approve.faragao.net";
        for action in ["decide_action", "decide_request"] {
            let defaults = if action == "decide_action" {
                json!({ "request_id": 12 })
            } else {
                json!({ "id": "req-12" })
            };

            // 1. Configured mobile URL: headless fallback includes both mobile URL and --tty command.
            let runner = MockVaultCtlRunner::new();
            let res_headless = handle_vault_action_with_env_and_mobile_url(
                &json!({
                    "action": action,
                    "profile": "work",
                    "defaults": defaults,
                }),
                "codex",
                None,
                false,
                &runner,
                Some(test_url),
            );
            assert!(is_err(&res_headless));
            let txt = result_text(&res_headless);
            assert!(
                txt.contains(test_url),
                "{action} headless fallback missing mobile URL: {txt}"
            );
            assert!(
                txt.contains(&format!(
                    "tyler-vault-ctl --profile automation-work --auto-spawn --tty prompt {action}"
                )),
                "{action} headless fallback missing --tty command: {txt}"
            );

            // 2. Configured mobile URL: GUI non-completed JSON fallback injects "mobile_url".
            let gui_runner = MockVaultCtlRunner::new().with_prompt_response(
                action,
                VaultCallResult {
                    ok: true,
                    data: json!({
                        "status": "screen_locked",
                        "command": format!("tyler-vault-ctl --profile automation-work --auto-spawn --tty prompt {action}")
                    }),
                    error: None,
                },
            );
            let res_gui = handle_vault_action_with_env_and_mobile_url(
                &json!({
                    "action": action,
                    "profile": "work",
                    "defaults": defaults,
                }),
                "codex",
                None,
                true,
                &gui_runner,
                Some(test_url),
            );
            assert!(is_err(&res_gui));
            let parsed: Value = serde_json::from_str(&result_text(&res_gui)).unwrap();
            assert_eq!(parsed["status"], json!("screen_locked"));
            assert_eq!(parsed["mobile_url"], json!(test_url));

            // 3. Unconfigured (None): headless fallback omits mobile URL & mobile guidance.
            let runner_none = MockVaultCtlRunner::new();
            let res_headless_none = handle_vault_action_with_env_and_mobile_url(
                &json!({
                    "action": action,
                    "profile": "work",
                    "defaults": defaults,
                }),
                "codex",
                None,
                false,
                &runner_none,
                None,
            );
            assert!(is_err(&res_headless_none));
            let txt_none = result_text(&res_headless_none);
            assert!(
                !txt_none.contains(test_url) && !txt_none.contains("approve on "),
                "{action} headless fallback must omit mobile guidance when None: {txt_none}"
            );
            assert!(
                txt_none.contains(&format!(
                    "tyler-vault-ctl --profile automation-work --auto-spawn --tty prompt {action}"
                )),
                "{action} headless fallback missing --tty command when None: {txt_none}"
            );

            // 4. Unconfigured (None): GUI non-completed JSON fallback omits "mobile_url".
            let gui_runner_none = MockVaultCtlRunner::new().with_prompt_response(
                action,
                VaultCallResult {
                    ok: true,
                    data: json!({
                        "status": "screen_locked",
                        "command": format!("tyler-vault-ctl --profile automation-work --auto-spawn --tty prompt {action}")
                    }),
                    error: None,
                },
            );
            let res_gui_none = handle_vault_action_with_env_and_mobile_url(
                &json!({
                    "action": action,
                    "profile": "work",
                    "defaults": defaults,
                }),
                "codex",
                None,
                true,
                &gui_runner_none,
                None,
            );
            assert!(is_err(&res_gui_none));
            let parsed_none: Value = serde_json::from_str(&result_text(&res_gui_none)).unwrap();
            assert_eq!(parsed_none["status"], json!("screen_locked"));
            assert!(
                parsed_none.get("mobile_url").is_none(),
                "{action} GUI fallback must omit mobile_url when None: {parsed_none}"
            );
        }

        // Non-approval actions (e.g. grant) do not surface mobile_url even when configured.
        let grant_runner = MockVaultCtlRunner::new().with_prompt_response(
            "grant",
            VaultCallResult {
                ok: true,
                data: json!({ "status": "screen_locked" }),
                error: None,
            },
        );
        let grant_gui = handle_vault_action_with_env_and_mobile_url(
            &json!({
                "action": "grant",
                "profile": "personal",
                "defaults": { "agent": "codex" }
            }),
            "codex",
            None,
            true,
            &grant_runner,
            Some(test_url),
        );
        let parsed_grant: Value = serde_json::from_str(&result_text(&grant_gui)).unwrap();
        assert!(parsed_grant.get("mobile_url").is_none());
    }

    #[test]
    fn pending_approval_status_supports_reauth_password_file() {
        let dir = make_temp_dir("pending-approval");
        let pw_path = write_secret_file(&dir, "reauth", b"remote-reauth-pw\n");
        let runner = MockVaultCtlRunner::new().with_call_secret_response(
            "pending_approval",
            VaultCallResult {
                ok: true,
                data: json!({ "pending": [{ "request_id": 7 }] }),
                error: None,
            },
        );

        let defs = tool_definitions();
        let status_tool = defs
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["name"] == "tyler_vault_status")
            .unwrap();
        let kinds = status_tool["inputSchema"]["properties"]["kind"]["enum"]
            .as_array()
            .unwrap();
        assert!(kinds.iter().any(|k| k == "pending_approval"));

        let res = handle_vault_status_with_runner(
            &json!({
                "profile": "personal",
                "kind": "pending_approval",
                "passwordFile": pw_path
            }),
            &runner,
        );
        assert!(!is_err(&res), "pending_approval failed: {}", result_text(&res));
        assert_eq!(
            runner.take_calls(),
            vec![RecordedCall::CallSecret {
                profile: "automation-personal".to_string(),
                op: "pending_approval".to_string(),
                payload: json!({ "reauth_password": "remote-reauth-pw" }),
            }]
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn action_grants_read_and_clear_action_grants_defensive_action_work() {
        let dir = make_temp_dir("action-grants");
        let pw_path = write_secret_file(&dir, "reauth", b"remote-reauth-pw\n");
        let runner = MockVaultCtlRunner::new()
            .with_read_response(
                "action_grants",
                VaultCallResult {
                    ok: true,
                    data: json!({ "grants": [{ "origin": "https://app.example.com", "effect": "submit form" }] }),
                    error: None,
                },
            )
            .with_call_secret_response(
                "action_grants",
                VaultCallResult {
                    ok: true,
                    data: json!({ "grants": [] }),
                    error: None,
                },
            )
            .with_call_response(
                "clear_action_grants",
                VaultCallResult {
                    ok: true,
                    data: json!({ "cleared": 2 }),
                    error: None,
                },
            );

        // 1. tyler_vault_status schema exposes action_grants
        let defs = tool_definitions();
        let status_tool = defs
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["name"] == "tyler_vault_status")
            .unwrap();
        let kinds = status_tool["inputSchema"]["properties"]["kind"]["enum"]
            .as_array()
            .unwrap();
        assert!(kinds.iter().any(|k| k == "action_grants"));
        assert!(status_tool["description"]
            .as_str()
            .unwrap()
            .contains("action_grants"));

        // 2. tyler_vault_status(kind: "action_grants") works directly and with passwordFile
        let res = handle_vault_status_with_runner(
            &json!({ "profile": "personal", "kind": "action_grants" }),
            &runner,
        );
        assert!(!is_err(&res), "action_grants read failed: {}", result_text(&res));
        assert_eq!(
            runner.take_calls(),
            vec![RecordedCall::Read {
                profile: "automation-personal".to_string(),
                op: "action_grants".to_string(),
            }]
        );

        let res_reauth = handle_vault_status_with_runner(
            &json!({
                "profile": "personal",
                "kind": "action_grants",
                "passwordFile": pw_path
            }),
            &runner,
        );
        assert!(!is_err(&res_reauth), "action_grants reauth failed: {}", result_text(&res_reauth));
        assert_eq!(
            runner.take_calls(),
            vec![RecordedCall::CallSecret {
                profile: "automation-personal".to_string(),
                op: "action_grants".to_string(),
                payload: json!({ "reauth_password": "remote-reauth-pw" }),
            }]
        );

        // 3. tyler_vault_action(action: "clear_action_grants") executes directly as a safe defensive action without passwordFile
        let res_clear = handle_vault_action_with_env(
            &json!({
                "action": "clear_action_grants",
                "profile": "work"
            }),
            "codex",
            None,
            false,
            &runner,
        );
        assert!(!is_err(&res_clear), "clear_action_grants failed: {}", result_text(&res_clear));
        assert_eq!(
            runner.take_calls(),
            vec![RecordedCall::Call {
                profile: "automation-work".to_string(),
                op: "clear_action_grants".to_string(),
                params: json!({}),
            }]
        );

        // 4. clear_action_grants rejects passwordFile/secretFiles (no-secret defensive action like lock)
        let res_clear_pw = handle_vault_action_with_env(
            &json!({
                "action": "clear_action_grants",
                "profile": "work",
                "passwordFile": pw_path
            }),
            "codex",
            None,
            false,
            &runner,
        );
        assert!(is_err(&res_clear_pw));
        assert!(result_text(&res_clear_pw).contains("not accepted"));
        assert!(runner.take_calls().is_empty());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn lock_and_clear_action_grants_bypass_tern_drawer_and_ignore_raw_defaults() {
        let runner = MockVaultCtlRunner::new()
            .with_call_response(
                "lock",
                VaultCallResult {
                    ok: true,
                    data: json!({ "locked": true }),
                    error: None,
                },
            )
            .with_call_response(
                "clear_action_grants",
                VaultCallResult {
                    ok: true,
                    data: json!({ "cleared": 3 }),
                    error: None,
                },
            );

        // Even with an active Tern pane and arbitrary defaults, lock and clear_action_grants
        // execute directly via runner.call with empty `{}` params instead of enqueuing a drawer.
        let res_lock = handle_vault_action_with_env(
            &json!({
                "action": "lock",
                "profile": "personal",
                "defaults": { "unexpected": "ignored" }
            }),
            "codex",
            Some("tern-pane-99".to_string()),
            true,
            &runner,
        );
        assert!(!is_err(&res_lock), "lock failed: {}", result_text(&res_lock));

        let res_clear = handle_vault_action_with_env(
            &json!({
                "action": "clear_action_grants",
                "profile": "work",
                "defaults": { "scope": "all", "extra": 123 }
            }),
            "codex",
            Some("tern-pane-99".to_string()),
            true,
            &runner,
        );
        assert!(
            !is_err(&res_clear),
            "clear_action_grants failed: {}",
            result_text(&res_clear)
        );

        assert_eq!(
            runner.take_calls(),
            vec![
                RecordedCall::Call {
                    profile: "automation-personal".to_string(),
                    op: "lock".to_string(),
                    params: json!({}),
                },
                RecordedCall::Call {
                    profile: "automation-work".to_string(),
                    op: "clear_action_grants".to_string(),
                    params: json!({}),
                },
            ]
        );
    }
}

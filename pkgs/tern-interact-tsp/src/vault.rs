use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::fs::{FileTypeExt, MetadataExt, PermissionsExt};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

use serde_json::{json, Value};

use crate::secret::{redact_secrets, SecretBuf};

pub const READ_OPS: &[&str] = &[
    "status",
    "list",
    "agents",
    "requests",
    "pending_approval",
    "action_grants",
    "activity",
    "accounts",
    "invitations",
    "generation",
];

pub const VAULT_ACTIONS: &[&str] = &[
    "status",
    "list",
    "agents",
    "requests",
    "pending_approval",
    "action_grants",
    "activity",
    "accounts",
    "invitations",
    "generation",
    "unlock",
    "create",
    "lock",
    "mode",
    "prepare_login",
    "choose_login",
    "save_item",
    "create_login",
    "update_login",
    "save_oauth",
    "delete_item",
    "enroll_agent",
    "enroll_builtin",
    "configure_agent",
    "remove_agent",
    "grant",
    "revoke",
    "decide_request",
    "decide_action",
    "clear_action_grants",
    "submit_challenge",
    "submit_card",
    "list_identities",
    "list_cards",
    "takeover",
    "resume",
    "share",
    "unshare",
    "accept_share",
    "import",
    "backup",
    "restore",
    "replace_recovery",
    "lockdown",
    "pair",
    "sudo_leases",
    "sudo_revoke",
];

pub const ALLOWED_PROMPT_ACTIONS: &[&str] = &[
    "create",
    "unlock",
    "lock",
    "mode",
    "prepare_login",
    "save_item",
    "delete_item",
    "enroll_agent",
    "enroll_builtin",
    "configure_agent",
    "remove_agent",
    "grant",
    "revoke",
    "decide_request",
    "decide_action",
    "submit_challenge",
    "takeover",
    "resume",
    "share",
    "unshare",
    "accept_share",
    "import",
    "backup",
    "restore",
    "replace_recovery",
    "lockdown",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PromptFallbackTarget<'a> {
    VaultCtlPrompt(&'a str),
    VaultPair,
    UnsupportedInVaultCtl,
}

pub fn normalize_prompt_action(action: &str) -> PromptFallbackTarget<'_> {
    let mapped = match action {
        "create_login" => "save_item",
        "pair" => return PromptFallbackTarget::VaultPair,
        other => other,
    };
    if ALLOWED_PROMPT_ACTIONS.contains(&mapped) {
        PromptFallbackTarget::VaultCtlPrompt(mapped)
    } else {
        PromptFallbackTarget::UnsupportedInVaultCtl
    }
}

pub fn format_vault_pair_command(profile: &str, defaults: &Value) -> String {
    let client = defaults
        .get("client")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("<client>");
    let registration = defaults
        .get("registration")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("<registration-id>");
    crate::secret::format_shell_argv(&[
        "tyler-vault-pair".to_string(),
        "--client".to_string(),
        client.to_string(),
        "--profile".to_string(),
        profile.to_string(),
        "--registration".to_string(),
        registration.to_string(),
    ])
}

pub fn resolve_vault_ctl_bin() -> String {
    if let Ok(explicit) = std::env::var("TYLER_VAULT_CTL_BIN") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() && Path::new(trimmed).exists() {
            return trimmed.to_string();
        }
    }
    "tyler-vault-ctl".to_string()
}

pub fn resolve_vault_pair_bin() -> String {
    if let Ok(explicit) = std::env::var("TYLER_VAULT_PAIR_BIN") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    "tyler-vault-pair".to_string()
}

pub fn normalize_profile(explicit: Option<&str>, cwd: &str) -> String {
    if let Some(raw) = explicit {
        match raw.trim() {
            "work" | "automation-work" => return "automation-work".to_string(),
            "personal" | "automation-personal" => return "automation-personal".to_string(),
            _ => {}
        }
    }
    let home = std::env::var("HOME").unwrap_or_default();
    let work_prefix = format!("{home}/projects/work");
    if !home.is_empty() && (cwd == work_prefix || cwd.starts_with(&format!("{work_prefix}/"))) {
        "automation-work".to_string()
    } else {
        "automation-personal".to_string()
    }
}

pub fn profile_label(profile: &str) -> &'static str {
    match profile {
        "automation-work" => "Work",
        "automation-personal" => "Personal",
        _ => "Vault",
    }
}

pub fn exact_https_origin(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if !trimmed.starts_with("https://") {
        return None;
    }
    let rest = &trimmed["https://".len()..];
    if rest.is_empty()
        || rest.contains('/')
        || rest.contains('?')
        || rest.contains('#')
        || rest.contains('@')
        || rest.bytes().any(|b| b.is_ascii_whitespace())
    {
        return None;
    }
    Some(trimmed.to_string())
}

#[derive(Debug, Clone)]
pub struct VaultCallResult {
    pub ok: bool,
    pub data: Value,
    pub error: Option<String>,
}

pub fn format_vault_ctl_prompt_command(profile: &str, action: &str, defaults: &Value) -> String {
    let mut parts = vec![
        "tyler-vault-ctl".to_string(),
        "--profile".to_string(),
        profile.to_string(),
        "--auto-spawn".to_string(),
        "--tty".to_string(),
        "prompt".to_string(),
        action.to_string(),
    ];
    if let Some(obj) = defaults.as_object() {
        if !obj.is_empty() {
            if let Ok(json_str) = serde_json::to_string(defaults) {
                parts.push("--defaults-json".to_string());
                parts.push(json_str);
            }
        }
    }
    crate::secret::format_shell_argv(&parts)
}

pub fn run_vault_ctl_prompt(profile: &str, action: &str, defaults: &Value) -> VaultCallResult {
    let bin = resolve_vault_ctl_bin();
    let mut cmd = Command::new(&bin);
    cmd.args(["--profile", profile, "--auto-spawn", "prompt", action]);
    if let Some(obj) = defaults.as_object() {
        if !obj.is_empty() {
            match serde_json::to_string(defaults) {
                Ok(json_str) => {
                    cmd.args(["--defaults-json", &json_str]);
                }
                Err(e) => {
                    return VaultCallResult {
                        ok: false,
                        data: Value::Null,
                        error: Some(format!("encode defaults for prompt {action}: {e}")),
                    };
                }
            }
        }
    }
    let output = cmd.stdin(Stdio::null()).output();
    parse_ctl_output(output, &format!("prompt {action}"))
}

pub fn run_vault_ctl_read(profile: &str, op: &str) -> VaultCallResult {
    let bin = resolve_vault_ctl_bin();
    let output = Command::new(&bin)
        .args(["--profile", profile, "--auto-spawn", op])
        .stdin(Stdio::null())
        .output();
    parse_ctl_output(output, op)
}

pub fn run_vault_ctl_call(profile: &str, op: &str, params: &Value) -> VaultCallResult {
    let mut payload = match serde_json::to_vec(params) {
        Ok(b) => SecretBuf::from_bytes(b),
        Err(e) => {
            return VaultCallResult {
                ok: false,
                data: Value::Null,
                error: Some(format!("encode params for {op}: {e}")),
            };
        }
    };
    let res = run_vault_ctl_call_secret(profile, op, &mut payload);
    payload.clear();
    res
}

pub fn run_vault_ctl_call_secret(
    profile: &str,
    op: &str,
    stdin_json: &mut SecretBuf,
) -> VaultCallResult {
    let bin = resolve_vault_ctl_bin();
    let mut child = match Command::new(&bin)
        .args(["--profile", profile, "--auto-spawn", "call", op])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
    {
        Ok(c) => c,
        Err(e) => {
            stdin_json.clear();
            return VaultCallResult {
                ok: false,
                data: Value::Null,
                error: Some(format!("spawn {bin}: {e}")),
            };
        }
    };

    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(stdin_json.as_bytes());
        let _ = stdin.write_all(b"\n");
    }
    stdin_json.clear();

    let output = child.wait_with_output();
    parse_ctl_output(output, op)
}

fn parse_ctl_output(
    output: std::io::Result<std::process::Output>,
    op: &str,
) -> VaultCallResult {
    let output = match output {
        Ok(o) => o,
        Err(e) => {
            return VaultCallResult {
                ok: false,
                data: Value::Null,
                error: Some(format!("tyler-vault-ctl {op}: {e}")),
            };
        }
    };
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    if output.status.success() {
        if stdout.is_empty() {
            return VaultCallResult {
                ok: true,
                data: json!({}),
                error: None,
            };
        }
        match serde_json::from_str::<Value>(&stdout) {
            Ok(v) => VaultCallResult {
                ok: true,
                data: redact_secrets(&v),
                error: None,
            },
            Err(_) => VaultCallResult {
                ok: true,
                data: json!({ "raw": stdout }),
                error: None,
            },
        }
    } else {
        let err_msg = if !stderr.is_empty() {
            stderr
        } else if !stdout.is_empty() {
            stdout
        } else {
            format!("tyler-vault-ctl {op} exited with {}", output.status)
        };
        VaultCallResult {
            ok: false,
            data: Value::Null,
            error: Some(err_msg),
        }
    }
}

pub fn resolve_vault_admin_sockets() -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(explicit) = std::env::var("TYLER_VAULT_ADMIN_SOCK") {
        if !explicit.trim().is_empty() {
            candidates.push(PathBuf::from(explicit));
        }
    }
    let runtime = std::env::var("XDG_RUNTIME_DIR").ok().filter(|s| !s.is_empty());
    let home = std::env::var("HOME").unwrap_or_default();
    for profile in ["automation-personal", "automation-work"] {
        let p = if let Some(xdg) = &runtime {
            PathBuf::from(xdg)
                .join("tyler")
                .join(profile)
                .join("vault-admin.sock")
        } else {
            PathBuf::from(&home)
                .join(".cache")
                .join("tyler")
                .join(profile)
                .join("vault-admin.sock")
        };
        candidates.push(p);
    }

    let uid = unsafe { libc::getuid() };
    candidates
        .into_iter()
        .filter(|sock| is_trusted_vault_socket(sock, uid))
        .collect()
}

fn is_trusted_vault_socket(sock: &Path, uid: u32) -> bool {
    if !sock.is_absolute() {
        return false;
    }
    let Some(parent) = sock.parent() else {
        return false;
    };
    let Ok(dir_meta) = fs::symlink_metadata(parent) else {
        return false;
    };
    if !dir_meta.is_dir()
        || (dir_meta.permissions().mode() & 0o777) != 0o700
        || dir_meta.uid() != uid
    {
        return false;
    }
    let Ok(sock_meta) = fs::symlink_metadata(sock) else {
        return false;
    };
    sock_meta.file_type().is_socket()
        && (sock_meta.permissions().mode() & 0o777) == 0o600
        && sock_meta.uid() == uid
}

pub fn call_vault_admin_socket(
    socket_path: &Path,
    op: &str,
    params: &Value,
    timeout_ms: u64,
) -> VaultCallResult {
    if op == "sudo_claim" {
        return VaultCallResult {
            ok: false,
            data: Value::Null,
            error: Some("sudo_claim is restricted to pi-elevate-askpass".to_string()),
        };
    }
    let mut stream = match UnixStream::connect(socket_path) {
        Ok(s) => s,
        Err(e) => {
            return VaultCallResult {
                ok: false,
                data: Value::Null,
                error: Some(format!("connect {}: {e}", socket_path.display())),
            };
        }
    };
    let timeout = Duration::from_millis(timeout_ms.max(500));
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));

    let req = json!({ "op": op, "params": params });
    let mut line = match serde_json::to_vec(&req) {
        Ok(b) => SecretBuf::from_bytes(b),
        Err(e) => {
            return VaultCallResult {
                ok: false,
                data: Value::Null,
                error: Some(format!("encode socket request: {e}")),
            };
        }
    };
    let write_res = stream
        .write_all(line.as_bytes())
        .and_then(|_| stream.write_all(b"\n"));
    line.clear();
    if let Err(e) = write_res {
        return VaultCallResult {
            ok: false,
            data: Value::Null,
            error: Some(format!("write socket: {e}")),
        };
    }

    let mut reader = BufReader::new(stream);
    let mut resp_line = String::new();
    if let Err(e) = reader.read_line(&mut resp_line) {
        return VaultCallResult {
            ok: false,
            data: Value::Null,
            error: Some(format!("read socket: {e}")),
        };
    }
    match serde_json::from_str::<Value>(resp_line.trim()) {
        Ok(parsed) => {
            if parsed.get("ok").and_then(|v| v.as_bool()) == Some(true) {
                VaultCallResult {
                    ok: true,
                    data: parsed.get("data").cloned().unwrap_or_else(|| json!({})),
                    error: None,
                }
            } else {
                VaultCallResult {
                    ok: false,
                    data: Value::Null,
                    error: Some(
                        parsed
                            .get("error")
                            .and_then(|v| v.as_str())
                            .unwrap_or("vault error")
                            .to_string(),
                    ),
                }
            }
        }
        Err(e) => VaultCallResult {
            ok: false,
            data: Value::Null,
            error: Some(format!("invalid json from vault-admin.sock: {e}")),
        },
    }
}

pub fn unlock_vault_admin_socket(socket_path: &Path, password: &mut SecretBuf) -> VaultCallResult {
    let params = json!({ "password": password.as_str() });
    let res = call_vault_admin_socket(socket_path, "unlock", &params, 5000);
    password.clear();
    res
}

pub fn format_vault_summary(status: &Value, profile: &str) -> String {
    let exists = status.get("exists").and_then(|v| v.as_bool()).unwrap_or(false);
    let locked = status.get("locked").and_then(|v| v.as_bool()).unwrap_or(true);
    let screen_locked = status
        .get("screen_locked")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let mode = status
        .get("mode")
        .and_then(|v| v.as_str())
        .unwrap_or("unknown");
    let state = if !exists {
        "not_created"
    } else if screen_locked {
        "screen_locked"
    } else if locked {
        "locked"
    } else {
        "unlocked"
    };
    format!("Tyler Agent Vault ({profile}): {state} (mode: {mode})")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_profile_honors_explicit_and_cwd() {
        assert_eq!(normalize_profile(Some("work"), "/tmp"), "automation-work");
        assert_eq!(
            normalize_profile(Some("personal"), "/tmp"),
            "automation-personal"
        );
        assert_eq!(
            normalize_profile(Some("automation-work"), "/tmp"),
            "automation-work"
        );
    }

    #[test]
    fn exact_https_origin_rejects_paths_and_http() {
        assert_eq!(
            exact_https_origin("https://example.com"),
            Some("https://example.com".to_string())
        );
        assert_eq!(
            exact_https_origin("https://example.com:8443"),
            Some("https://example.com:8443".to_string())
        );
        assert_eq!(exact_https_origin("http://example.com"), None);
        assert_eq!(exact_https_origin("https://example.com/login"), None);
        assert_eq!(exact_https_origin("https://user@example.com"), None);
    }

    #[test]
    fn format_vault_ctl_prompt_command_omits_empty_defaults_and_quotes_non_empty() {
        assert_eq!(
            format_vault_ctl_prompt_command("automation-personal", "unlock", &json!({})),
            "tyler-vault-ctl --profile automation-personal --auto-spawn --tty prompt unlock"
        );
        let cmd = format_vault_ctl_prompt_command(
            "automation-personal",
            "decide_request",
            &json!({"id": "req-1"}),
        );
        assert!(cmd.starts_with(
            "tyler-vault-ctl --profile automation-personal --auto-spawn --tty prompt decide_request --defaults-json "
        ));
        assert!(cmd.contains("req-1"));
    }

    #[test]
    fn normalize_prompt_action_maps_create_login_pair_and_unsupported() {
        assert_eq!(
            normalize_prompt_action("create_login"),
            PromptFallbackTarget::VaultCtlPrompt("save_item")
        );
        assert_eq!(
            normalize_prompt_action("save_item"),
            PromptFallbackTarget::VaultCtlPrompt("save_item")
        );
        assert_eq!(
            normalize_prompt_action("pair"),
            PromptFallbackTarget::VaultPair
        );
        for unsupported in [
            "update_login",
            "save_oauth",
            "choose_login",
            "submit_card",
            "list_identities",
            "list_cards",
            "sudo_revoke",
        ] {
            assert_eq!(
                normalize_prompt_action(unsupported),
                PromptFallbackTarget::UnsupportedInVaultCtl,
                "{unsupported} must not map to tyler-vault-ctl prompt"
            );
        }
    }

    #[test]
    fn action_grants_and_clear_action_grants_are_registered_properly() {
        assert!(READ_OPS.contains(&"action_grants"));
        assert!(VAULT_ACTIONS.contains(&"action_grants"));
        assert!(!READ_OPS.contains(&"clear_action_grants"));
        assert!(VAULT_ACTIONS.contains(&"clear_action_grants"));
    }
}

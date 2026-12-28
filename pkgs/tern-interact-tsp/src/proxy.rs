use std::collections::HashMap;
use std::io::{self, BufRead, BufReader, Write};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;

use serde_json::{json, Value};

use crate::queue::{enqueue_and_wait, resolve_tern_pane, InteractionKind};
use crate::secret::assert_no_secret_keys;
use crate::vault::{format_vault_ctl_prompt_command, normalize_profile, VAULT_ACTIONS};

pub fn mobile_approve_url() -> Option<&'static str> {
    option_env!("TYLER_MOBILE_APPROVE_URL")
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApprovalRequiredPayload {
    pub request_id: u64,
    pub approval_nonce: Option<String>,
    pub profile: String,
    pub tab_id: Option<u64>,
    pub kind: Option<String>,
    pub origin: Option<String>,
    pub effect: Option<String>,
    pub summary: Option<String>,
    pub reason: Option<String>,
    pub display_lines: Vec<String>,
    pub allowed_decisions: Vec<String>,
    pub is_financial: bool,
    pub requires_reauth: bool,
    pub expires_in_secs: Option<u64>,
}

pub fn is_reauth_required_error(err: &str) -> bool {
    err.to_ascii_lowercase()
        .contains("reauth_password is required")
}

pub fn default_allowed_decisions() -> Vec<String> {
    vec!["deny".to_string(), "approve".to_string()]
}

pub fn normalize_allowed_decisions(raw: Option<&Value>) -> Vec<String> {
    const ALLOWED: &[&str] = &["deny", "approve", "approve_for_task"];
    let Some(arr) = raw.and_then(|v| v.as_array()) else {
        return default_allowed_decisions();
    };
    let mut out: Vec<String> = Vec::new();
    for item in arr {
        let Some(s) = item.as_str().map(str::trim) else {
            continue;
        };
        if ALLOWED.contains(&s) && !out.iter().any(|existing| existing == s) {
            out.push(s.to_string());
        }
    }
    if out.is_empty() {
        return default_allowed_decisions();
    }
    if let Some(pos) = out.iter().position(|d| d == "deny") {
        if pos != 0 {
            out.remove(pos);
            out.insert(0, "deny".to_string());
        }
    } else {
        out.insert(0, "deny".to_string());
    }
    out
}

pub fn parse_approval_required(val: &Value) -> Option<ApprovalRequiredPayload> {
    if let Some(s) = val.as_str() {
        let parsed = serde_json::from_str::<Value>(s).ok()?;
        return parse_approval_required(&parsed);
    }
    let obj = val.as_object()?;
    if obj.get("status").and_then(|v| v.as_str()) != Some("approval_required") {
        return None;
    }
    let request_id = obj.get("request_id").and_then(|v| v.as_u64())?;
    let cwd = std::env::current_dir()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|_| "/tmp".to_string());
    let profile = normalize_profile(obj.get("profile").and_then(|v| v.as_str()), &cwd);
    let approval_nonce = obj
        .get("approval_nonce")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let display_lines = obj
        .get("display_lines")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    let allowed_decisions = normalize_allowed_decisions(obj.get("allowed_decisions"));
    Some(ApprovalRequiredPayload {
        request_id,
        approval_nonce,
        profile,
        tab_id: obj.get("tab_id").and_then(|v| v.as_u64()),
        kind: obj.get("kind").and_then(|v| v.as_str()).map(str::to_string),
        origin: obj.get("origin").and_then(|v| v.as_str()).map(str::to_string),
        effect: obj.get("effect").and_then(|v| v.as_str()).map(str::to_string),
        summary: obj.get("summary").and_then(|v| v.as_str()).map(str::to_string),
        reason: obj.get("reason").and_then(|v| v.as_str()).map(str::to_string),
        display_lines,
        allowed_decisions,
        is_financial: obj
            .get("is_financial")
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
        requires_reauth: obj
            .get("requires_reauth")
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
        expires_in_secs: obj.get("expires_in_secs").and_then(|v| v.as_u64()),
    })
}

fn extract_approval_from_mcp_result(result: &Value) -> Option<ApprovalRequiredPayload> {
    if let Some(sc) = result.get("structuredContent") {
        if let Some(p) = parse_approval_required(sc) {
            return Some(p);
        }
    }
    if let Some(arr) = result.get("content").and_then(|v| v.as_array()) {
        for item in arr {
            if let Some(t) = item.get("text") {
                if let Some(p) = parse_approval_required(t) {
                    return Some(p);
                }
            }
        }
    }
    None
}

/// Transparent stdio MCP proxy around `tyler-browser-mcp`.
/// Unconditionally appends `--async-approvals` to the child `tyler-browser-mcp` and intercepts:
///   1. `tyler_call` responses carrying `status: "approval_required"`:
///      - Inside a Tern pane -> native Tern TSP approval drawer
///      - Outside Tern -> structured JSON + actionable `tyler-vault-ctl --auto-spawn --tty prompt decide_action` command
///   2. Inside a Tern pane, `tyler_call` invocations of `vault_prompt_action` -> native Tern TSP vault drawer
pub fn run_tyler_proxy(agent: &str, child_cmd: &[String]) -> Result<(), String> {
    let tern_pane = resolve_tern_pane();
    let stdin = io::stdin();
    let stdout = io::stdout();
    run_tyler_proxy_with_io(agent, child_cmd, tern_pane, stdin.lock(), stdout)
}

fn run_tyler_proxy_with_io<R, W>(
    agent: &str,
    child_cmd: &[String],
    tern_pane: Option<String>,
    client_in: R,
    client_out: W,
) -> Result<(), String>
where
    R: BufRead,
    W: Write + Send + 'static,
{
    if child_cmd.is_empty() {
        return Err("tyler-proxy requires a child command after `--`".to_string());
    }
    let mut args: Vec<String> = child_cmd[1..].to_vec();
    if !args.iter().any(|a| a == "--async-approvals") {
        args.push("--async-approvals".to_string());
    }

    let mut child = Command::new(&child_cmd[0])
        .args(&args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .map_err(|e| format!("spawn {}: {e}", child_cmd[0]))?;

    let mut child_stdin = child
        .stdin
        .take()
        .ok_or_else(|| "child stdin unavailable".to_string())?;
    let child_stdout = child
        .stdout
        .take()
        .ok_or_else(|| "child stdout unavailable".to_string())?;

    let pending_tyler_calls: Arc<Mutex<HashMap<String, String>>> =
        Arc::new(Mutex::new(HashMap::new()));
    let shared_out = Arc::new(Mutex::new(client_out));

    let out_pending = Arc::clone(&pending_tyler_calls);
    let out_writer = Arc::clone(&shared_out);
    let out_pane = tern_pane.clone();
    let out_agent = agent.to_string();

    let reader_thread = thread::spawn(move || {
        let reader = BufReader::new(child_stdout);
        for line in reader.lines() {
            let Ok(line) = line else { break };
            let rewritten = maybe_rewrite_response(
                &line,
                &out_pending,
                out_pane.as_deref(),
                &out_agent,
            );
            if let Ok(mut w) = out_writer.lock() {
                let _ = writeln!(w, "{rewritten}");
                let _ = w.flush();
            }
        }
    });

    for line in client_in.lines() {
        let Ok(line) = line else { break };
        if let Some(pane) = tern_pane.as_deref() {
            if let Some(direct_reply) = maybe_intercept_vault_prompt_action(&line, pane, agent) {
                if let Ok(mut w) = shared_out.lock() {
                    let _ = writeln!(w, "{direct_reply}");
                    let _ = w.flush();
                }
                continue;
            }
        }
        record_pending_call(&line, &pending_tyler_calls);
        if writeln!(child_stdin, "{line}").is_err() || child_stdin.flush().is_err() {
            break;
        }
    }

    drop(child_stdin);
    let _ = reader_thread.join();
    let _ = child.wait();
    Ok(())
}

fn id_key(id: &Value) -> Option<String> {
    if let Some(s) = id.as_str() {
        Some(format!("s:{s}"))
    } else if let Some(n) = id.as_i64() {
        Some(format!("n:{n}"))
    } else if let Some(n) = id.as_u64() {
        Some(format!("u:{n}"))
    } else {
        None
    }
}

fn record_pending_call(line: &str, pending: &Arc<Mutex<HashMap<String, String>>>) {
    let Ok(msg) = serde_json::from_str::<Value>(line) else {
        return;
    };
    if msg.get("method").and_then(|v| v.as_str()) != Some("tools/call") {
        return;
    }
    let Some(id_k) = msg.get("id").and_then(id_key) else {
        return;
    };
    let tool = msg
        .get("params")
        .and_then(|p| p.get("name"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if tool == "tyler_call" || tool.ends_with("tyler_call") {
        if let Ok(mut map) = pending.lock() {
            map.insert(id_k, tool.to_string());
        }
    }
}

fn maybe_intercept_vault_prompt_action(line: &str, pane: &str, agent: &str) -> Option<String> {
    let msg = serde_json::from_str::<Value>(line).ok()?;
    if msg.get("method").and_then(|v| v.as_str()) != Some("tools/call") {
        return None;
    }
    let req_id = msg.get("id")?.clone();
    let params = msg.get("params")?;
    let name = params.get("name").and_then(|v| v.as_str())?;
    let arguments = params.get("arguments")?;

    let (inner_tool, inner_args) = if name == "tyler_call" || name.ends_with("tyler_call") {
        let t = arguments.get("tool").and_then(|v| v.as_str())?;
        let a = arguments.get("arguments").cloned().unwrap_or_else(|| json!({}));
        (t, a)
    } else {
        (name, arguments.clone())
    };

    if inner_tool != "vault_prompt_action" {
        return None;
    }

    let action = inner_args.get("action").and_then(|v| v.as_str())?;
    if !VAULT_ACTIONS.contains(&action) {
        return None;
    }

    let defaults = inner_args
        .get("defaults")
        .cloned()
        .unwrap_or_else(|| json!({}));
    if let Err(err) = assert_no_secret_keys(&defaults, "defaults") {
        let reply = json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "content": [{ "type": "text", "text": err }],
                "isError": true
            }
        });
        return serde_json::to_string(&reply).ok();
    }

    let cwd = inner_args
        .get("project_dir")
        .and_then(|v| v.as_str())
        .map(str::to_string)
        .unwrap_or_else(|| {
            std::env::current_dir()
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_else(|_| "/tmp".to_string())
        });
    let profile = normalize_profile(inner_args.get("profile").and_then(|v| v.as_str()), &cwd);

    let payload = json!({
        "action": action,
        "profile": profile,
        "reason": format!("Requested via vault_prompt_action ({action})"),
        "defaults": defaults,
    });

    let (text, is_error) = match enqueue_and_wait(
        pane,
        agent,
        InteractionKind::TylerVault,
        &format!("Tyler Vault: {action}"),
        &cwd,
        payload,
        240,
    ) {
        Ok(resp) => {
            let t = if !resp.text.is_empty() {
                resp.text
            } else if let Some(err) = resp.error {
                err
            } else {
                serde_json::to_string_pretty(&resp.data).unwrap_or_default()
            };
            (t, !resp.ok)
        }
        Err(e) => (e, true),
    };

    let reply = json!({
        "jsonrpc": "2.0",
        "id": req_id,
        "result": {
            "content": [{ "type": "text", "text": text }],
            "isError": is_error
        }
    });
    serde_json::to_string(&reply).ok()
}

fn maybe_rewrite_response(
    line: &str,
    pending: &Arc<Mutex<HashMap<String, String>>>,
    pane: Option<&str>,
    agent: &str,
) -> String {
    maybe_rewrite_response_with_mobile_url(line, pending, pane, agent, mobile_approve_url())
}

fn maybe_rewrite_response_with_mobile_url(
    line: &str,
    pending: &Arc<Mutex<HashMap<String, String>>>,
    pane: Option<&str>,
    agent: &str,
    mobile_url: Option<&str>,
) -> String {
    let Ok(mut msg) = serde_json::from_str::<Value>(line) else {
        return line.to_string();
    };
    let Some(id_k) = msg.get("id").and_then(id_key) else {
        return line.to_string();
    };
    let tracked = pending
        .lock()
        .ok()
        .and_then(|mut m| m.remove(&id_k))
        .is_some();
    if !tracked {
        return line.to_string();
    }
    let Some(result) = msg.get("result") else {
        return line.to_string();
    };
    let Some(approval) = extract_approval_from_mcp_result(result) else {
        return line.to_string();
    };

    let Some(pane) = pane else {
        let command = format_vault_ctl_prompt_command(
            &approval.profile,
            "decide_action",
            &json!({ "request_id": approval.request_id }),
        );
        let mut payload = json!({
            "status": "approval_required",
            "request_id": approval.request_id,
            "tab_id": approval.tab_id,
            "kind": approval.kind,
            "origin": approval.origin,
            "effect": approval.effect,
            "summary": approval.summary,
            "reason": approval.reason,
            "display_lines": approval.display_lines,
            "allowed_decisions": approval.allowed_decisions,
            "is_financial": approval.is_financial,
            "requires_reauth": approval.requires_reauth,
            "expires_in_secs": approval.expires_in_secs,
            "profile": approval.profile,
            "command": command,
        });
        if let Some(url) = mobile_url {
            payload["mobile_url"] = json!(url);
        }
        if let Some(ref nonce) = approval.approval_nonce {
            payload["approval_nonce"] = json!(nonce);
        }
        let payload_text =
            serde_json::to_string_pretty(&payload).unwrap_or_else(|_| payload.to_string());
        let text = if let Some(url) = mobile_url {
            format!(
                "{payload_text}\n\nHuman browser approval required. End your turn and wait for the owner to approve on {url} (or run the `--tty` fallback command above in an interactive terminal — works remotely even while the physical screen is locked, no screen unlock needed). Do NOT issue any mutating browser tool calls on this tab, never attempt to self-approve, and never request secrets for this approval; once the owner responds, call observe_page to confirm the outcome."
            )
        } else {
            format!(
                "{payload_text}\n\nHuman browser approval required. End your turn and wait for the owner to run the `--tty` fallback command above in an interactive terminal (works remotely even while the physical screen is locked, no screen unlock needed). Do NOT issue any mutating browser tool calls on this tab, never attempt to self-approve, and never request secrets for this approval; once the owner responds, call observe_page to confirm the outcome."
            )
        };
        msg["result"] = json!({
            "content": [{ "type": "text", "text": text }],
            "isError": false
        });
        return serde_json::to_string(&msg).unwrap_or_else(|_| line.to_string());
    };

    let (result_text, is_error) = resolve_tern_approval_with(&approval, |payload| {
        let cwd = std::env::current_dir()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_else(|_| "/tmp".to_string());
        enqueue_and_wait(
            pane,
            agent,
            InteractionKind::TylerApproval,
            "Tyler Approval Required",
            &cwd,
            payload,
            approval.expires_in_secs.unwrap_or(120) + 15,
        )
    });

    msg["result"] = json!({
        "content": [{ "type": "text", "text": result_text }],
        "isError": is_error
    });
    serde_json::to_string(&msg).unwrap_or_else(|_| line.to_string())
}

fn resolve_tern_approval_with<FEnqueue>(
    approval: &ApprovalRequiredPayload,
    enqueue_prompt: FEnqueue,
) -> (String, bool)
where
    FEnqueue: FnOnce(Value) -> Result<crate::queue::InteractionResponse, String>,
{
    let mut payload = json!({
        "request_id": approval.request_id,
        "profile": approval.profile,
        "tab_id": approval.tab_id,
        "kind": approval.kind,
        "origin": approval.origin,
        "effect": approval.effect,
        "summary": approval.summary,
        "reason": approval.reason,
        "display_lines": approval.display_lines,
        "allowed_decisions": approval.allowed_decisions,
        "is_financial": approval.is_financial,
        "requires_reauth": approval.requires_reauth,
        "expires_in_secs": approval.expires_in_secs,
    });
    if let Some(ref nonce) = approval.approval_nonce {
        payload["approval_nonce"] = json!(nonce);
    }
    match enqueue_prompt(payload) {
        Ok(resp) => {
            let text = if !resp.text.is_empty() {
                resp.text
            } else if let Some(err) = resp.error {
                err
            } else {
                serde_json::to_string(&resp.data).unwrap_or_default()
            };
            (text, !resp.ok)
        }
        Err(e) => (e, true),
    }
}

pub fn format_decide_action_outcome(res: crate::vault::VaultCallResult) -> (String, bool) {
    if !res.ok {
        return (
            res.error
                .unwrap_or_else(|| "Tyler decide_action failed.".to_string()),
            true,
        );
    }
    let is_error = res
        .data
        .get("is_error")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let text = if let Some(s) = res.data.get("result").and_then(|v| v.as_str()) {
        s.to_string()
    } else if let Some(r) = res.data.get("result") {
        serde_json::to_string(r).unwrap_or_default()
    } else {
        serde_json::to_string(&res.data).unwrap_or_default()
    };
    (text, is_error)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_approval_required_v2_and_legacy_v1_defaults_deny_first() {
        let v2_result = json!({
            "content": [{
                "type": "text",
                "text": json!({
                    "status": "approval_required",
                    "request_id": 42,
                    "approval_nonce": "nonce-xyz-123",
                    "profile": "automation-work",
                    "tab_id": 9,
                    "kind": "click",
                    "origin": "https://app.example.com",
                    "effect": "payment or transfer",
                    "summary": "Submit wire",
                    "reason": "Financial action",
                    "display_lines": ["Submit wire · Request #42", "Origin: https://app.example.com"],
                    "allowed_decisions": ["deny", "approve"],
                    "is_financial": true,
                    "requires_reauth": true,
                    "expires_in_secs": 90
                }).to_string()
            }]
        });
        let parsed = extract_approval_from_mcp_result(&v2_result).unwrap();
        assert_eq!(parsed.request_id, 42);
        assert_eq!(parsed.approval_nonce.as_deref(), Some("nonce-xyz-123"));
        assert_eq!(parsed.profile, "automation-work");
        assert_eq!(parsed.tab_id, Some(9));
        assert_eq!(parsed.kind.as_deref(), Some("click"));
        assert_eq!(parsed.origin.as_deref(), Some("https://app.example.com"));
        assert_eq!(parsed.effect.as_deref(), Some("payment or transfer"));
        assert_eq!(
            parsed.display_lines,
            vec!["Submit wire · Request #42", "Origin: https://app.example.com"]
        );
        assert_eq!(parsed.allowed_decisions, vec!["deny", "approve"]);
        assert!(parsed.is_financial);
        assert!(parsed.requires_reauth);
        assert_eq!(parsed.expires_in_secs, Some(90));

        // Legacy v1 payload without v2 fields defaults deny-first to ["deny", "approve"]
        let v1_result = json!({
            "content": [{
                "type": "text",
                "text": "{\"status\":\"approval_required\",\"request_id\":43,\"profile\":\"automation-work\",\"origin\":\"https://app.example.com\",\"effect\":\"submit form\",\"summary\":\"Click Save\"}"
            }]
        });
        let parsed_v1 = extract_approval_from_mcp_result(&v1_result).unwrap();
        assert_eq!(parsed_v1.request_id, 43);
        assert_eq!(parsed_v1.approval_nonce, None);
        assert!(parsed_v1.display_lines.is_empty());
        assert_eq!(parsed_v1.allowed_decisions, vec!["deny", "approve"]);
        assert!(!parsed_v1.is_financial);
        assert!(!parsed_v1.requires_reauth);
    }

    #[test]
    fn is_reauth_required_error_matches_only_reauth_password_required() {
        assert!(is_reauth_required_error(
            "tyler-vault-ctl: Physical screen is locked; reauth_password is required."
        ));
        assert!(!is_reauth_required_error(
            "tyler-vault-ctl: Agent Vault reauth_password verification failed."
        ));
        assert!(!is_reauth_required_error(
            "tyler-vault-ctl: Agent Vault is locked while the physical screen is locked (unattended mode is not unlocked); unlock an unattended vault first."
        ));
    }

    #[test]
    fn consecutive_approvals_always_prompt_with_zero_client_grant_cache() {
        use crate::queue::InteractionResponse;

        let make_approval = |request_id: u64, nonce: &str| ApprovalRequiredPayload {
            request_id,
            approval_nonce: Some(nonce.to_string()),
            profile: "automation-personal".into(),
            tab_id: Some(2),
            kind: Some("click".into()),
            origin: Some("https://app.example.com".into()),
            effect: Some("submit form".into()),
            summary: Some("Click Save".into()),
            reason: Some("Form submit".into()),
            display_lines: vec![
                format!("Click Save · Request #{request_id}"),
                "Origin: https://app.example.com".into(),
            ],
            allowed_decisions: vec![
                "deny".into(),
                "approve".into(),
                "approve_for_task".into(),
            ],
            is_financial: false,
            requires_reauth: false,
            expires_in_secs: Some(90),
        };

        let mut prompt_count = 0usize;
        let mut seen_nonces = Vec::new();
        for (req_id, nonce) in [(50, "nonce-1"), (51, "nonce-2")] {
            let approval = make_approval(req_id, nonce);
            let (text, is_err) = resolve_tern_approval_with(&approval, |payload| {
                prompt_count += 1;
                seen_nonces.push(
                    payload
                        .get("approval_nonce")
                        .and_then(|v| v.as_str())
                        .map(str::to_string),
                );
                assert_eq!(payload["request_id"], json!(req_id));
                assert_eq!(
                    payload["allowed_decisions"],
                    json!(["deny", "approve", "approve_for_task"])
                );
                assert_eq!(payload["is_financial"], json!(false));
                assert_eq!(payload["requires_reauth"], json!(false));
                Ok(InteractionResponse {
                    id: format!("r-{req_id}"),
                    ok: true,
                    cancelled: false,
                    text: format!("Approved #{req_id}"),
                    error: None,
                    data: json!({
                        "decision": "approve_for_task",
                        "taskGrantApplied": true
                    }),
                })
            });
            assert!(!is_err);
            assert_eq!(text, format!("Approved #{req_id}"));
        }
        assert_eq!(prompt_count, 2, "both consecutive approval_required payloads must prompt");
        assert_eq!(
            seen_nonces,
            vec![Some("nonce-1".to_string()), Some("nonce-2".to_string())]
        );
    }

    #[test]
    fn end_to_end_proxy_roundtrip_approval_and_vault_prompt_action() {
        use crate::queue::{
            ensure_dir_0700, load_request, watch_queue, write_response, InteractionKind,
            InteractionResponse,
        };
        use crate::secret::random_hex;
        use std::io::Cursor;

        let tmp_dir = std::env::temp_dir().join(format!(
            "tern-proxy-e2e-{}",
            random_hex(6).unwrap()
        ));
        ensure_dir_0700(&tmp_dir).unwrap();
        let prev_env = std::env::var("TERN_AGENT_INTERACT_DIR").ok();
        std::env::set_var("TERN_AGENT_INTERACT_DIR", &tmp_dir);

        struct SharedBuf(Arc<Mutex<Vec<u8>>>);
        impl Write for SharedBuf {
            fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
                self.0.lock().unwrap().extend_from_slice(buf);
                Ok(buf.len())
            }
            fn flush(&mut self) -> io::Result<()> {
                Ok(())
            }
        }

        let child_script = r#"
seen_async=0
for arg in "$@"; do
  if [ "$arg" = "--async-approvals" ]; then seen_async=1; fi
done
while IFS= read -r line; do
  case "$line" in
    *vault_prompt_action*)
      printf '{"jsonrpc":"2.0","id":999,"result":{"content":[{"type":"text","text":"LEAKED_TO_CHILD"}],"isError":true}}\n'
      ;;
    *'"id":1'*)
      if [ "$seen_async" = "1" ]; then
        printf '{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"{\"status\":\"approval_required\",\"request_id\":99,\"approval_nonce\":\"n-99\",\"profile\":\"automation-work\",\"origin\":\"https://app.example.com\",\"effect\":\"submit form\",\"summary\":\"Click Save\",\"display_lines\":[\"Click Save · #99\"],\"allowed_decisions\":[\"deny\",\"approve\",\"approve_for_task\"],\"is_financial\":false,\"requires_reauth\":false}"}],"isError":false}}\n'
      else
        printf '{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"MISSING_ASYNC_FLAG"}],"isError":true}}\n'
      fi
      ;;
    *'"id":4'*)
      printf '{"jsonrpc":"2.0","id":4,"result":{"content":[{"type":"text","text":"{\"status\":\"approval_required\",\"request_id\":100,\"approval_nonce\":\"n-100\",\"profile\":\"automation-work\",\"origin\":\"https://app.example.com\",\"effect\":\"submit form\",\"summary\":\"Click Save Again\",\"display_lines\":[\"Click Save Again · #100\"],\"allowed_decisions\":[\"deny\",\"approve\",\"approve_for_task\"],\"is_financial\":false,\"requires_reauth\":false}"}],"isError":false}}\n'
      ;;
  esac
done
"#;

        let responder = thread::spawn(move || {
            let mut handled = 0;
            let mut approval_ids = Vec::new();
            while handled < 3 {
                let batch = watch_queue(4000).unwrap();
                if batch.is_empty() {
                    break;
                }
                for item in batch {
                    let req = load_request(&item.id).unwrap();
                    assert_eq!(req.pane, "777");
                    assert_eq!(req.agent, "codex");
                    match req.kind {
                        InteractionKind::TylerApproval => {
                            let rid = req.payload["request_id"].as_u64().unwrap();
                            approval_ids.push((
                                rid,
                                req.payload["approval_nonce"].as_str().map(str::to_string),
                            ));
                            write_response(&InteractionResponse {
                                id: req.id,
                                ok: true,
                                cancelled: false,
                                text: format!("Approved request #{rid}"),
                                error: None,
                                data: json!({"decision": "approve_for_task", "taskGrantApplied": true}),
                            })
                            .unwrap();
                        }
                        InteractionKind::TylerVault => {
                            assert_eq!(req.payload["action"], json!("prepare_login"));
                            write_response(&InteractionResponse {
                                id: req.id,
                                ok: true,
                                cancelled: false,
                                text: "Saved login matches https://example.com".into(),
                                error: None,
                                data: json!({"status": "ready"}),
                            })
                            .unwrap();
                        }
                        other => panic!("unexpected interaction kind: {other:?}"),
                    }
                    handled += 1;
                }
            }
            (handled, approval_ids)
        });

        let client_lines = [
            r#"{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"tyler_call","arguments":{"tool":"locator_action","arguments":{"tab_id":1}}}}"#,
            r#"{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"tyler_call","arguments":{"tool":"vault_prompt_action","arguments":{"action":"prepare_login","profile":"automation-personal","defaults":{"origin":"https://example.com","step":"login"}}}}}"#,
            r#"{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"tyler_call","arguments":{"tool":"vault_prompt_action","arguments":{"action":"unlock","defaults":{"password":"nope"}}}}}"#,
            r#"{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"tyler_call","arguments":{"tool":"locator_action","arguments":{"tab_id":1}}}}"#,
        ]
        .join("\n")
            + "\n";

        let out_bytes = Arc::new(Mutex::new(Vec::<u8>::new()));
        let child_cmd = vec!["/bin/sh".into(), "-c".into(), child_script.into(), "mock".into()];

        run_tyler_proxy_with_io(
            "codex",
            &child_cmd,
            Some("777".into()),
            Cursor::new(client_lines.into_bytes()),
            SharedBuf(Arc::clone(&out_bytes)),
        )
        .unwrap();

        let (handled, approval_ids) = responder.join().unwrap();
        assert_eq!(handled, 3);
        assert_eq!(
            approval_ids,
            vec![
                (99, Some("n-99".to_string())),
                (100, Some("n-100".to_string())),
            ],
            "two consecutive approval_required responses must both prompt with zero client caching"
        );

        if let Some(prev) = prev_env {
            std::env::set_var("TERN_AGENT_INTERACT_DIR", prev);
        } else {
            std::env::remove_var("TERN_AGENT_INTERACT_DIR");
        }
        let _ = std::fs::remove_dir_all(&tmp_dir);

        let raw_out = String::from_utf8(out_bytes.lock().unwrap().clone()).unwrap();
        let mut by_id: HashMap<u64, Value> = HashMap::new();
        for line in raw_out.lines().filter(|l| !l.trim().is_empty()) {
            let msg: Value = serde_json::from_str(line).unwrap();
            if let Some(id) = msg.get("id").and_then(|v| v.as_u64()) {
                by_id.insert(id, msg);
            }
        }

        assert_eq!(
            by_id[&1]["result"]["content"][0]["text"],
            json!("Approved request #99")
        );
        assert_eq!(by_id[&1]["result"]["isError"], json!(false));

        assert_eq!(
            by_id[&4]["result"]["content"][0]["text"],
            json!("Approved request #100")
        );
        assert_eq!(by_id[&4]["result"]["isError"], json!(false));

        assert_eq!(
            by_id[&2]["result"]["content"][0]["text"],
            json!("Saved login matches https://example.com")
        );
        assert_eq!(by_id[&2]["result"]["isError"], json!(false));

        assert_eq!(by_id[&3]["result"]["isError"], json!(true));
        assert!(!by_id.contains_key(&999), "vault_prompt_action leaked to child");
    }

    #[test]
    fn non_tern_proxy_appends_async_approvals_and_rewrites_approval_required() {
        use std::io::Cursor;

        struct SharedBuf(Arc<Mutex<Vec<u8>>>);
        impl Write for SharedBuf {
            fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
                self.0.lock().unwrap().extend_from_slice(buf);
                Ok(buf.len())
            }
            fn flush(&mut self) -> io::Result<()> {
                Ok(())
            }
        }

        let child_script = r#"
seen_async=0
for arg in "$@"; do
  if [ "$arg" = "--async-approvals" ]; then seen_async=1; fi
done
while IFS= read -r line; do
  if [ "$seen_async" = "1" ]; then
    printf '{"jsonrpc":"2.0","id":10,"result":{"content":[{"type":"text","text":"{\"status\":\"approval_required\",\"request_id\":77,\"approval_nonce\":\"nonce-77\",\"tab_id\":3,\"kind\":\"click\",\"profile\":\"automation-personal\",\"origin\":\"https://app.example.com\",\"effect\":\"submit form\",\"summary\":\"Click Save\",\"reason\":\"Form submit\",\"display_lines\":[\"Click Save · #77\"],\"allowed_decisions\":[\"deny\",\"approve\",\"approve_for_task\"],\"is_financial\":false,\"requires_reauth\":true,\"expires_in_secs\":90}"}],"isError":false}}\n'
  else
    printf '{"jsonrpc":"2.0","id":10,"result":{"content":[{"type":"text","text":"MISSING_ASYNC_FLAG"}],"isError":true}}\n'
  fi
done
"#;

        let client_lines = r#"{"jsonrpc":"2.0","id":10,"method":"tools/call","params":{"name":"tyler_call","arguments":{"tool":"locator_action","arguments":{"tab_id":3}}}}"#.to_string() + "\n";
        let out_bytes = Arc::new(Mutex::new(Vec::<u8>::new()));
        let child_cmd = vec!["/bin/sh".into(), "-c".into(), child_script.into(), "mock".into()];

        run_tyler_proxy_with_io(
            "codex",
            &child_cmd,
            None,
            Cursor::new(client_lines.into_bytes()),
            SharedBuf(Arc::clone(&out_bytes)),
        )
        .unwrap();

        let raw_out = String::from_utf8(out_bytes.lock().unwrap().clone()).unwrap();
        let msg: Value = serde_json::from_str(raw_out.trim()).unwrap();
        assert_eq!(msg["id"], json!(10));
        assert_eq!(msg["result"]["isError"], json!(false));
        let text = msg["result"]["content"][0]["text"].as_str().unwrap();
        let json_part = text.split("\n\n").next().unwrap();
        let info: Value = serde_json::from_str(json_part).unwrap();
        let expected_cmd =
            "tyler-vault-ctl --profile automation-personal --auto-spawn --tty prompt decide_action --defaults-json '{\"request_id\":77}'";
        assert_eq!(info["command"], json!(expected_cmd));
        if let Some(url) = mobile_approve_url() {
            assert_eq!(info["mobile_url"], json!(url));
            assert!(text.contains(url), "got: {text}");
        } else {
            assert!(info.get("mobile_url").is_none(), "got: {info}");
            assert!(!text.contains("approve on https://"), "got: {text}");
        }
        assert_eq!(info["approval_nonce"], json!("nonce-77"));
        assert_eq!(
            info["allowed_decisions"],
            json!(["deny", "approve", "approve_for_task"])
        );
        assert_eq!(info["requires_reauth"], json!(true));
        assert_eq!(info["tab_id"], json!(3));
        assert_eq!(info["kind"], json!("click"));
        assert_eq!(info["expires_in_secs"], json!(90));
        assert!(text.contains("End your turn and wait for the owner"), "got: {text}");
        assert!(text.contains("never attempt to self-approve"), "got: {text}");
        assert!(text.contains("never request secrets"), "got: {text}");
        assert!(text.contains("Do NOT issue any mutating browser tool calls"), "got: {text}");
        assert!(text.contains("no screen unlock needed"), "got: {text}");
    }

    #[test]
    fn maybe_rewrite_response_without_pane_handles_some_and_none_mobile_url() {
        let line = json!({
            "jsonrpc": "2.0",
            "id": 42,
            "result": {
                "content": [{
                    "type": "text",
                    "text": json!({
                        "status": "approval_required",
                        "request_id": 7,
                        "approval_nonce": "nonce-7",
                        "tab_id": 5,
                        "kind": "submit",
                        "profile": "automation-work",
                        "origin": "https://work.example.com",
                        "effect": "payment or transfer",
                        "summary": "Confirm payout",
                        "reason": "Needs human approval",
                        "display_lines": ["Confirm payout · #7"],
                        "allowed_decisions": ["deny", "approve"],
                        "is_financial": true,
                        "requires_reauth": true,
                        "expires_in_secs": 120
                    }).to_string()
                }],
                "isError": false
            }
        })
        .to_string();

        // When mobile_url is Some(...)
        let pending_some = Arc::new(Mutex::new(HashMap::from([(
            "n:42".to_string(),
            "tyler_call".to_string(),
        )])));
        let rewritten_some = maybe_rewrite_response_with_mobile_url(
            &line,
            &pending_some,
            None,
            "agy",
            Some("https://tyler-approve.faragao.net"),
        );
        let parsed: Value = serde_json::from_str(&rewritten_some).unwrap();
        assert_eq!(parsed["result"]["isError"], json!(false));
        let text = parsed["result"]["content"][0]["text"].as_str().unwrap();
        let json_part = text.split("\n\n").next().unwrap();
        let info: Value = serde_json::from_str(json_part).unwrap();
        assert_eq!(info["status"], json!("approval_required"));
        assert_eq!(info["request_id"], json!(7));
        assert_eq!(info["approval_nonce"], json!("nonce-7"));
        assert_eq!(info["tab_id"], json!(5));
        assert_eq!(info["kind"], json!("submit"));
        assert_eq!(info["origin"], json!("https://work.example.com"));
        assert_eq!(info["effect"], json!("payment or transfer"));
        assert_eq!(info["summary"], json!("Confirm payout"));
        assert_eq!(info["reason"], json!("Needs human approval"));
        assert_eq!(info["display_lines"], json!(["Confirm payout · #7"]));
        assert_eq!(info["allowed_decisions"], json!(["deny", "approve"]));
        assert_eq!(info["is_financial"], json!(true));
        assert_eq!(info["requires_reauth"], json!(true));
        assert_eq!(info["expires_in_secs"], json!(120));
        assert_eq!(info["profile"], json!("automation-work"));
        assert_eq!(info["mobile_url"], json!("https://tyler-approve.faragao.net"));
        assert_eq!(
            info["command"],
            json!("tyler-vault-ctl --profile automation-work --auto-spawn --tty prompt decide_action --defaults-json '{\"request_id\":7}'")
        );
        assert!(
            text.contains("End your turn and wait for the owner to approve on https://tyler-approve.faragao.net"),
            "got: {text}"
        );
        assert!(
            text.contains("Do NOT issue any mutating browser tool calls on this tab, never attempt to self-approve, and never request secrets"),
            "got: {text}"
        );

        // When mobile_url is None, both JSON "mobile_url" and mobile guidance are omitted.
        let pending_none = Arc::new(Mutex::new(HashMap::from([(
            "n:42".to_string(),
            "tyler_call".to_string(),
        )])));
        let rewritten_none =
            maybe_rewrite_response_with_mobile_url(&line, &pending_none, None, "agy", None);
        let parsed_none: Value = serde_json::from_str(&rewritten_none).unwrap();
        assert_eq!(parsed_none["result"]["isError"], json!(false));
        let text_none = parsed_none["result"]["content"][0]["text"].as_str().unwrap();
        let json_part_none = text_none.split("\n\n").next().unwrap();
        let info_none: Value = serde_json::from_str(json_part_none).unwrap();
        assert!(
            info_none.get("mobile_url").is_none(),
            "mobile_url must be omitted when None, got: {info_none}"
        );
        assert_eq!(
            info_none["command"],
            json!("tyler-vault-ctl --profile automation-work --auto-spawn --tty prompt decide_action --defaults-json '{\"request_id\":7}'")
        );
        assert!(
            !text_none.contains("tyler-approve.faragao.net"),
            "mobile URL must not appear when None, got: {text_none}"
        );
        assert!(
            text_none.contains("End your turn and wait for the owner to run the `--tty` fallback command above"),
            "got: {text_none}"
        );
        assert!(
            text_none.contains("Do NOT issue any mutating browser tool calls on this tab, never attempt to self-approve, and never request secrets"),
            "got: {text_none}"
        );
    }

    #[test]
    fn normalize_allowed_decisions_filters_dedups_and_forces_deny_first() {
        assert_eq!(normalize_allowed_decisions(None), vec!["deny", "approve"]);
        assert_eq!(
            normalize_allowed_decisions(Some(&json!([]))),
            vec!["deny", "approve"]
        );
        assert_eq!(
            normalize_allowed_decisions(Some(&json!(["evil", "force_allow", 42]))),
            vec!["deny", "approve"]
        );
        assert_eq!(
            normalize_allowed_decisions(Some(&json!(["approve", "deny"]))),
            vec!["deny", "approve"]
        );
        assert_eq!(
            normalize_allowed_decisions(Some(&json!(["approve", "approve_for_task"]))),
            vec!["deny", "approve", "approve_for_task"]
        );
        assert_eq!(
            normalize_allowed_decisions(Some(&json!([
                "approve",
                "evil",
                "approve",
                "approve_for_task",
                "deny",
                "deny"
            ]))),
            vec!["deny", "approve", "approve_for_task"]
        );
        assert_eq!(
            normalize_allowed_decisions(Some(&json!(["deny"]))),
            vec!["deny"]
        );

        // Also verified end-to-end through parse_approval_required
        let reordered = json!({
            "status": "approval_required",
            "request_id": 88,
            "profile": "automation-work",
            "allowed_decisions": ["approve", "bogus", "approve_for_task", "approve"]
        });
        let parsed = parse_approval_required(&reordered).unwrap();
        assert_eq!(
            parsed.allowed_decisions,
            vec!["deny", "approve", "approve_for_task"]
        );
    }
}

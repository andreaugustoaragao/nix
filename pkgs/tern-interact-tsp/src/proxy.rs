use std::collections::{HashMap, HashSet};
use std::io::{self, BufRead, BufReader, Write};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;

use serde_json::{json, Value};

use crate::queue::{enqueue_and_wait, resolve_tern_pane, InteractionKind};
use crate::secret::assert_no_secret_keys;
use crate::vault::{
    format_vault_ctl_prompt_command, normalize_profile, run_vault_ctl_call, VAULT_ACTIONS,
};

#[derive(Debug, Clone)]
pub struct ApprovalRequiredPayload {
    pub request_id: u64,
    pub tab_id: Option<u64>,
    pub kind: Option<String>,
    pub profile: String,
    pub origin: Option<String>,
    pub effect: Option<String>,
    pub summary: Option<String>,
    pub reason: Option<String>,
    pub expires_in_secs: Option<u64>,
    pub can_approve_for_task: Option<bool>,
}

pub fn is_reauth_required_error(err: &str) -> bool {
    err.to_ascii_lowercase()
        .contains("reauth_password is required")
}

pub fn is_financial_effect(effect: Option<&str>) -> bool {
    let Some(e) = effect else { return false };
    let lower = e.trim().to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "payment or transfer" | "payment" | "transfer"
    ) || lower.contains("payment")
        || lower.contains("transfer")
}

pub fn is_task_grantable_effect(effect: Option<&str>) -> bool {
    let Some(e) = effect else { return false };
    let lower = e.trim().to_ascii_lowercase();
    if lower.is_empty() || is_financial_effect(Some(&lower)) {
        return false;
    }
    !matches!(
        lower.as_str(),
        "an access change" | "several possible effects"
    )
}

pub fn grant_key(effect: Option<&str>, origin: Option<&str>) -> Option<String> {
    let e = effect?.trim();
    let o = origin?.trim();
    if e.is_empty() || o.is_empty() {
        return None;
    }
    Some(format!("{e}@{o}"))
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
    Some(ApprovalRequiredPayload {
        request_id,
        tab_id: obj.get("tab_id").and_then(|v| v.as_u64()),
        kind: obj.get("kind").and_then(|v| v.as_str()).map(str::to_string),
        profile,
        origin: obj.get("origin").and_then(|v| v.as_str()).map(str::to_string),
        effect: obj.get("effect").and_then(|v| v.as_str()).map(str::to_string),
        summary: obj.get("summary").and_then(|v| v.as_str()).map(str::to_string),
        reason: obj.get("reason").and_then(|v| v.as_str()).map(str::to_string),
        expires_in_secs: obj.get("expires_in_secs").and_then(|v| v.as_u64()),
        can_approve_for_task: obj.get("can_approve_for_task").and_then(|v| v.as_bool()),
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
    run_tyler_proxy_with_io(
        agent,
        child_cmd,
        tern_pane,
        stdin.lock(),
        stdout,
        Arc::new(Mutex::new(HashSet::new())),
    )
}

fn run_tyler_proxy_with_io<R, W>(
    agent: &str,
    child_cmd: &[String],
    tern_pane: Option<String>,
    client_in: R,
    client_out: W,
    session_grants: Arc<Mutex<HashSet<String>>>,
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
    let out_grants = Arc::clone(&session_grants);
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
                &out_grants,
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
    session_grants: &Arc<Mutex<HashSet<String>>>,
    pane: Option<&str>,
    agent: &str,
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
        let payload = json!({
            "status": "approval_required",
            "request_id": approval.request_id,
            "tab_id": approval.tab_id,
            "kind": approval.kind,
            "origin": approval.origin,
            "effect": approval.effect,
            "summary": approval.summary,
            "reason": approval.reason,
            "expires_in_secs": approval.expires_in_secs,
            "profile": approval.profile,
            "command": command,
        });
        let payload_text =
            serde_json::to_string_pretty(&payload).unwrap_or_else(|_| payload.to_string());
        let text = format!(
            "{payload_text}\n\nHuman browser approval required. Do NOT issue any mutating browser tool calls on this tab until the human runs the command above in an interactive terminal (works remotely even while the physical screen is locked — no screen unlock needed) to approve or deny, then observe_page to confirm the outcome."
        );
        msg["result"] = json!({
            "content": [{ "type": "text", "text": text }],
            "isError": false
        });
        return serde_json::to_string(&msg).unwrap_or_else(|_| line.to_string());
    };

    let (result_text, is_error) = resolve_tern_approval_with(
        &approval,
        session_grants,
        |profile, request_id| {
            run_vault_ctl_call(
                profile,
                "decide_action",
                &json!({ "request_id": request_id, "decision": "approve" }),
            )
        },
        |payload| {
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
        },
    );

    msg["result"] = json!({
        "content": [{ "type": "text", "text": result_text }],
        "isError": is_error
    });
    serde_json::to_string(&msg).unwrap_or_else(|_| line.to_string())
}

fn resolve_tern_approval_with<FAuto, FEnqueue>(
    approval: &ApprovalRequiredPayload,
    session_grants: &Arc<Mutex<HashSet<String>>>,
    auto_decide: FAuto,
    enqueue_prompt: FEnqueue,
) -> (String, bool)
where
    FAuto: FnOnce(&str, u64) -> crate::vault::VaultCallResult,
    FEnqueue: FnOnce(Value) -> Result<crate::queue::InteractionResponse, String>,
{
    let can_grant = approval.can_approve_for_task != Some(false)
        && is_task_grantable_effect(approval.effect.as_deref());
    let gkey = grant_key(approval.effect.as_deref(), approval.origin.as_deref());
    let auto_granted = can_grant
        && gkey
            .as_ref()
            .and_then(|k| session_grants.lock().ok().map(|s| s.contains(k)))
            .unwrap_or(false);

    let auto_outcome = if auto_granted {
        let res = auto_decide(&approval.profile, approval.request_id);
        if !res.ok
            && res
                .error
                .as_deref()
                .map(is_reauth_required_error)
                .unwrap_or(false)
        {
            None
        } else {
            Some(format_decide_action_outcome(res))
        }
    } else {
        None
    };

    match auto_outcome {
        Some(outcome) => outcome,
        None => {
            let payload = json!({
                "request_id": approval.request_id,
                "profile": approval.profile,
                "origin": approval.origin,
                "effect": approval.effect,
                "summary": approval.summary,
                "reason": approval.reason,
                "expires_in_secs": approval.expires_in_secs,
                "can_approve_for_task": approval.can_approve_for_task,
            });
            match enqueue_prompt(payload) {
                Ok(resp) => {
                    if resp.ok
                        && resp.data.get("decision").and_then(|v| v.as_str())
                            == Some("approve_session")
                        && resp.data.get("taskGrantApplied") != Some(&Value::Bool(false))
                        && can_grant
                    {
                        if let (Some(k), Ok(mut set)) = (gkey, session_grants.lock()) {
                            set.insert(k);
                        }
                    }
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
    fn parses_approval_required_from_text_content() {
        let mcp_result = json!({
            "content": [{
                "type": "text",
                "text": "{\"status\":\"approval_required\",\"request_id\":42,\"profile\":\"automation-work\",\"origin\":\"https://app.example.com\",\"effect\":\"submit form\",\"summary\":\"Click Save\"}"
            }]
        });
        let parsed = extract_approval_from_mcp_result(&mcp_result).unwrap();
        assert_eq!(parsed.request_id, 42);
        assert_eq!(parsed.profile, "automation-work");
        assert_eq!(parsed.origin.as_deref(), Some("https://app.example.com"));
        assert_eq!(parsed.effect.as_deref(), Some("submit form"));
        assert!(!is_financial_effect(parsed.effect.as_deref()));
    }

    #[test]
    fn financial_effects_never_allow_session_grants() {
        assert!(is_financial_effect(Some("payment")));
        assert!(is_financial_effect(Some("payment or transfer")));
        assert!(is_financial_effect(Some("Transfer")));
        assert!(!is_financial_effect(Some("submit form")));
        assert!(!is_task_grantable_effect(Some("payment or transfer")));
        assert!(!is_task_grantable_effect(Some("an access change")));
        assert!(!is_task_grantable_effect(Some("several possible effects")));
        assert!(!is_task_grantable_effect(Some("")));
        assert!(!is_task_grantable_effect(None));
        assert!(is_task_grantable_effect(Some("removal")));
        assert!(is_task_grantable_effect(Some("submit form")));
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
    fn auto_granted_falls_through_on_reauth_password_required_and_never_poisons_grants() {
        use crate::queue::InteractionResponse;
        use crate::vault::VaultCallResult;

        let grants = Arc::new(Mutex::new(HashSet::from([
            "removal@https://app.example.com".to_string(),
        ])));
        let approval = ApprovalRequiredPayload {
            request_id: 50,
            tab_id: Some(2),
            kind: Some("click".into()),
            profile: "automation-personal".into(),
            origin: Some("https://app.example.com".into()),
            effect: Some("removal".into()),
            summary: Some("Delete item".into()),
            reason: None,
            expires_in_secs: Some(90),
            can_approve_for_task: Some(true),
        };

        let mut prompted = false;
        let (text, is_err) = resolve_tern_approval_with(
            &approval,
            &grants,
            |_, _| VaultCallResult {
                ok: false,
                data: Value::Null,
                error: Some(
                    "tyler-vault-ctl: Physical screen is locked; reauth_password is required."
                        .into(),
                ),
            },
            |payload| {
                prompted = true;
                assert_eq!(payload["request_id"], json!(50));
                Ok(InteractionResponse {
                    id: "r1".into(),
                    ok: true,
                    cancelled: false,
                    text: "Approved with reauth".into(),
                    error: None,
                    data: json!({ "decision": "approve" }),
                })
            },
        );
        assert!(prompted, "auto_granted must fall through to TSP prompt on reauth_password is required");
        assert!(!is_err);
        assert_eq!(text, "Approved with reauth");

        // Non-reauth screen-locked error must NOT fall through to a doomed prompt.
        let mut prompted_unattended = false;
        let (unattended_text, unattended_err) = resolve_tern_approval_with(
            &approval,
            &grants,
            |_, _| VaultCallResult {
                ok: false,
                data: Value::Null,
                error: Some(
                    "Agent Vault is locked while the physical screen is locked (unattended mode is not unlocked); unlock an unattended vault first."
                        .into(),
                ),
            },
            |_| {
                prompted_unattended = true;
                unreachable!("must not prompt when unattended vault is not unlocked");
            },
        );
        assert!(!prompted_unattended);
        assert!(unattended_err);
        assert!(unattended_text.contains("unlock an unattended vault first"));
    }

    #[test]
    fn failed_or_unapplied_or_ineligible_response_never_inserts_into_session_grants() {
        use crate::queue::InteractionResponse;
        use crate::vault::VaultCallResult;

        let make_approval = |effect: &str, can_approve_for_task: Option<bool>| ApprovalRequiredPayload {
            request_id: 60,
            tab_id: Some(1),
            kind: Some("click".into()),
            profile: "automation-personal".into(),
            origin: Some("https://app.example.com".into()),
            effect: Some(effect.into()),
            summary: Some("Action".into()),
            reason: None,
            expires_in_secs: Some(90),
            can_approve_for_task,
        };

        // 1. resp.ok == false (e.g., failed reauth) MUST NOT insert into session_grants.
        let grants = Arc::new(Mutex::new(HashSet::new()));
        let (_, is_err) = resolve_tern_approval_with(
            &make_approval("removal", Some(true)),
            &grants,
            |_, _| unreachable!(),
            |_| {
                Ok(InteractionResponse {
                    id: "r1".into(),
                    ok: false,
                    cancelled: false,
                    text: "Agent Vault reauth_password verification failed.".into(),
                    error: Some("Agent Vault reauth_password verification failed.".into()),
                    data: json!({ "decision": "approve_session" }),
                })
            },
        );
        assert!(is_err);
        assert!(grants.lock().unwrap().is_empty());

        // 2. resp.data["taskGrantApplied"] == false MUST NOT insert into session_grants.
        let (_, is_err) = resolve_tern_approval_with(
            &make_approval("removal", Some(true)),
            &grants,
            |_, _| unreachable!(),
            |_| {
                Ok(InteractionResponse {
                    id: "r2".into(),
                    ok: true,
                    cancelled: false,
                    text: "Approved once".into(),
                    error: None,
                    data: json!({ "decision": "approve_session", "taskGrantApplied": false }),
                })
            },
        );
        assert!(!is_err);
        assert!(grants.lock().unwrap().is_empty());

        // 3. Ineligible effects ("an access change", "several possible effects") or can_approve_for_task: false MUST NOT insert.
        for (effect, flag) in [
            ("an access change", Some(true)),
            ("several possible effects", Some(true)),
            ("removal", Some(false)),
        ] {
            let (_, is_err) = resolve_tern_approval_with(
                &make_approval(effect, flag),
                &grants,
                |_, _| VaultCallResult {
                    ok: true,
                    data: json!({}),
                    error: None,
                },
                |_| {
                    Ok(InteractionResponse {
                        id: "r3".into(),
                        ok: true,
                        cancelled: false,
                        text: "Approved".into(),
                        error: None,
                        data: json!({ "decision": "approve_session", "taskGrantApplied": true }),
                    })
                },
            );
            assert!(!is_err);
            assert!(
                grants.lock().unwrap().is_empty(),
                "must not insert grant for effect={effect}, flag={flag:?}"
            );
        }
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
        printf '{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"{\"status\":\"approval_required\",\"request_id\":99,\"profile\":\"automation-work\",\"origin\":\"https://app.example.com\",\"effect\":\"submit form\",\"summary\":\"Click Save\"}"}],"isError":false}}\n'
      else
        printf '{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"MISSING_ASYNC_FLAG"}],"isError":true}}\n'
      fi
      ;;
  esac
done
"#;

        let responder = thread::spawn(move || {
            let mut handled = 0;
            while handled < 2 {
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
                            assert_eq!(req.payload["request_id"], json!(99));
                            write_response(&InteractionResponse {
                                id: req.id,
                                ok: true,
                                cancelled: false,
                                text: "Approved and clicked Save".into(),
                                error: None,
                                data: json!({"decision": "approve_session"}),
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
            handled
        });

        let client_lines = [
            r#"{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"tyler_call","arguments":{"tool":"locator_action","arguments":{"tab_id":1}}}}"#,
            r#"{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"tyler_call","arguments":{"tool":"vault_prompt_action","arguments":{"action":"prepare_login","profile":"automation-personal","defaults":{"origin":"https://example.com","step":"login"}}}}}"#,
            r#"{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"tyler_call","arguments":{"tool":"vault_prompt_action","arguments":{"action":"unlock","defaults":{"password":"nope"}}}}}"#,
        ]
        .join("\n")
            + "\n";

        let out_bytes = Arc::new(Mutex::new(Vec::<u8>::new()));
        let grants = Arc::new(Mutex::new(HashSet::<String>::new()));
        let child_cmd = vec!["/bin/sh".into(), "-c".into(), child_script.into(), "mock".into()];

        run_tyler_proxy_with_io(
            "codex",
            &child_cmd,
            Some("777".into()),
            Cursor::new(client_lines.into_bytes()),
            SharedBuf(Arc::clone(&out_bytes)),
            Arc::clone(&grants),
        )
        .unwrap();

        let handled = responder.join().unwrap();
        assert_eq!(handled, 2);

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
            json!("Approved and clicked Save")
        );
        assert_eq!(by_id[&1]["result"]["isError"], json!(false));
        assert!(grants
            .lock()
            .unwrap()
            .contains("submit form@https://app.example.com"));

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
    printf '{"jsonrpc":"2.0","id":10,"result":{"content":[{"type":"text","text":"{\"status\":\"approval_required\",\"request_id\":77,\"tab_id\":3,\"kind\":\"click\",\"profile\":\"automation-personal\",\"origin\":\"https://app.example.com\",\"effect\":\"submit form\",\"summary\":\"Click Save\",\"reason\":\"Form submit\",\"expires_in_secs\":90}"}],"isError":false}}\n'
  else
    printf '{"jsonrpc":"2.0","id":10,"result":{"content":[{"type":"text","text":"MISSING_ASYNC_FLAG"}],"isError":true}}\n'
  fi
done
"#;

        let client_lines = r#"{"jsonrpc":"2.0","id":10,"method":"tools/call","params":{"name":"tyler_call","arguments":{"tool":"locator_action","arguments":{"tab_id":3}}}}"#.to_string() + "\n";
        let out_bytes = Arc::new(Mutex::new(Vec::<u8>::new()));
        let grants = Arc::new(Mutex::new(HashSet::<String>::new()));
        let child_cmd = vec!["/bin/sh".into(), "-c".into(), child_script.into(), "mock".into()];

        run_tyler_proxy_with_io(
            "codex",
            &child_cmd,
            None,
            Cursor::new(client_lines.into_bytes()),
            SharedBuf(Arc::clone(&out_bytes)),
            grants,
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
        assert_eq!(info["tab_id"], json!(3));
        assert_eq!(info["kind"], json!("click"));
        assert_eq!(info["expires_in_secs"], json!(90));
        assert!(text.contains("Do NOT issue any mutating browser tool calls"), "got: {text}");
        assert!(text.contains("no screen unlock needed"), "got: {text}");
    }

    #[test]
    fn maybe_rewrite_response_without_pane_includes_actionable_command() {
        let pending = Arc::new(Mutex::new(HashMap::from([(
            "n:42".to_string(),
            "tyler_call".to_string(),
        )])));
        let grants = Arc::new(Mutex::new(HashSet::new()));
        let line = json!({
            "jsonrpc": "2.0",
            "id": 42,
            "result": {
                "content": [{
                    "type": "text",
                    "text": json!({
                        "status": "approval_required",
                        "request_id": 7,
                        "tab_id": 5,
                        "kind": "submit",
                        "profile": "automation-work",
                        "origin": "https://work.example.com",
                        "effect": "payment or transfer",
                        "summary": "Confirm payout",
                        "reason": "Needs human approval",
                        "expires_in_secs": 120
                    }).to_string()
                }],
                "isError": false
            }
        })
        .to_string();

        let rewritten = maybe_rewrite_response(&line, &pending, &grants, None, "agy");
        let parsed: Value = serde_json::from_str(&rewritten).unwrap();
        assert_eq!(parsed["result"]["isError"], json!(false));
        let text = parsed["result"]["content"][0]["text"].as_str().unwrap();
        let json_part = text.split("\n\n").next().unwrap();
        let info: Value = serde_json::from_str(json_part).unwrap();
        assert_eq!(info["status"], json!("approval_required"));
        assert_eq!(info["request_id"], json!(7));
        assert_eq!(info["tab_id"], json!(5));
        assert_eq!(info["kind"], json!("submit"));
        assert_eq!(info["origin"], json!("https://work.example.com"));
        assert_eq!(info["effect"], json!("payment or transfer"));
        assert_eq!(info["summary"], json!("Confirm payout"));
        assert_eq!(info["reason"], json!("Needs human approval"));
        assert_eq!(info["expires_in_secs"], json!(120));
        assert_eq!(info["profile"], json!("automation-work"));
        assert_eq!(
            info["command"],
            json!("tyler-vault-ctl --profile automation-work --auto-spawn --tty prompt decide_action --defaults-json '{\"request_id\":7}'")
        );
        assert!(
            text.contains("Do NOT issue any mutating browser tool calls on this tab until the human runs the command above"),
            "got: {text}"
        );
    }
}

mod actions;
mod assistance;
mod cdp;
mod registry;

use std::collections::{BTreeMap, HashMap};
use std::env;
use std::fs;
use std::fs::File;
use std::io::{self, BufRead, Read, Write};
use std::os::fd::FromRawFd;
use std::os::unix::process::CommandExt;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use actions::Action;
use registry::{parse_viewport, valid_locale, valid_timezone, validate_url, Profile, Registry, StartOptions};

pub static INTERRUPTED: AtomicBool = AtomicBool::new(false);

extern "C" fn interrupt(_signal: libc::c_int) {
    INTERRUPTED.store(true, Ordering::SeqCst);
}

#[derive(Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct ActionRequest {
    task: String,
    action: Action,
    #[serde(default = "default_page")]
    #[schemars(default = "default_page")]
    page: String,
    #[serde(default = "default_timeout")]
    #[schemars(default = "default_timeout")]
    #[schemars(range(min = 1, max = 300))]
    timeout: u16,
}

fn default_page() -> String {
    "main".to_owned()
}
fn default_timeout() -> u16 {
    30
}

#[derive(Default)]
struct Options {
    config: Option<PathBuf>,
    runtime_mode: bool,
    state_dir: Option<PathBuf>,
    niri: Option<String>,
    hyprctl: Option<String>,
    swaymsg: Option<String>,
    fuzzel: Option<String>,
    notify_send: Option<String>,
    mode_helper: Option<String>,
    positional: Vec<String>,
}

fn schema() -> Value {
    serde_json::to_value(schemars::schema_for!(ActionRequest)).unwrap_or_else(|_| json!({}))
}

fn parse_args() -> Result<Options, String> {
    parse_args_from(env::args().skip(1))
}

fn parse_args_from<I: IntoIterator<Item = String>>(iter: I) -> Result<Options, String> {
    let mut options = Options::default();
    let mut args = iter.into_iter();
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--config" => {
                options.config = Some(PathBuf::from(args.next().ok_or("--config needs a path")?));
                options.runtime_mode = false;
            }
            "--runtime-mode" => options.runtime_mode = true,
            "--state-dir" => {
                options.state_dir = Some(PathBuf::from(
                    args.next().ok_or("--state-dir needs a path")?,
                ))
            }
            "--niri" => options.niri = Some(args.next().ok_or("--niri needs a command")?),
            "--hyprctl" => options.hyprctl = Some(args.next().ok_or("--hyprctl needs a command")?),
            "--swaymsg" => options.swaymsg = Some(args.next().ok_or("--swaymsg needs a command")?),
            "--fuzzel" => options.fuzzel = Some(args.next().ok_or("--fuzzel needs a command")?),
            "--notify-send" => {
                options.notify_send = Some(args.next().ok_or("--notify-send needs a command")?)
            }
            "--mode-helper" => {
                options.mode_helper = Some(args.next().ok_or("--mode-helper needs a command")?)
            }
            "--dev-browser" => {
                return Err(
                    "--dev-browser is no longer supported; use browser-task action".to_owned(),
                )
            }
            _ => options.positional.push(arg),
        }
    }
    Ok(options)
}

fn option<'a>(args: &'a [String], name: &str) -> Option<&'a str> {
    args.windows(2)
        .find(|pair| pair[0] == name)
        .map(|pair| pair[1].as_str())
}

fn option_strict<'a>(args: &'a [String], name: &str) -> Result<Option<&'a str>, String> {
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        if arg == name {
            return iter
                .next()
                .map(|value| Some(value.as_str()))
                .ok_or_else(|| format!("{name} requires a value"));
        }
    }
    Ok(None)
}

fn has_flag(args: &[String], name: &str) -> bool {
    args.iter().any(|arg| arg == name)
}

fn apply_runtime_modes(profiles: &mut BTreeMap<String, Profile>) {
    let Some(runtime_dir) = env::var_os("XDG_RUNTIME_DIR") else {
        return;
    };
    apply_runtime_modes_from(&PathBuf::from(runtime_dir), profiles);
}

fn apply_runtime_modes_from(runtime_dir: &std::path::Path, profiles: &mut BTreeMap<String, Profile>) {
    let mode_root = runtime_dir.join("agent-browser-mode");
    for (role, profile) in profiles.iter_mut() {
        let path = mode_root.join(role).join("profiles.json");
        let Ok(bytes) = fs::read(&path) else {
            continue;
        };
        if bytes.len() > 65536 {
            continue;
        }
        let Ok(overlay) = serde_json::from_slice::<BTreeMap<String, Profile>>(&bytes) else {
            continue;
        };
        if let Some(live) = overlay.get(role) {
            if live.port == profile.port && live.app_id == profile.app_id {
                profile.headless = live.headless;
            }
        }
    }
}

fn switch_profile_mode(options: &Options, profile: &str, mode: &str) -> Result<Value, String> {
    if !matches!(mode, "visible" | "headless") {
        return Err("Mode must be visible or headless".to_owned());
    }
    let command = options
        .mode_helper
        .as_deref()
        .unwrap_or("agent-browser-mode");
    let mut child = Command::new(command)
        .args([profile, mode])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| {
            format!("Cannot run {command} to switch {profile} to {mode}: {error}")
        })?;
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        if let Some(status) = child.try_wait().map_err(|error| error.to_string())? {
            let mut stdout = String::new();
            let mut stderr = String::new();
            if let Some(out) = child.stdout.take() {
                let _ = out.take(65536).read_to_string(&mut stdout);
            }
            if let Some(err) = child.stderr.take() {
                let _ = err.take(4096).read_to_string(&mut stderr);
            }
            if !status.success() {
                let detail = stderr.trim();
                return Err(if detail.is_empty() {
                    format!("Browser mode switch failed ({profile} -> {mode})")
                } else {
                    format!("Browser mode switch failed ({profile} -> {mode}): {detail}")
                });
            }
            return serde_json::from_str::<Value>(stdout.trim())
                .map_err(|error| format!("Invalid mode helper response: {error}"));
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("Browser mode switch timed out ({profile} -> {mode})"));
        }
        thread::sleep(Duration::from_millis(20));
    }
}

fn state_dir() -> PathBuf {
    if let Some(state) = env::var_os("XDG_STATE_HOME") {
        PathBuf::from(state).join("browser-tasks")
    } else {
        PathBuf::from(env::var_os("HOME").unwrap_or_default()).join(".local/state/browser-tasks")
    }
}

fn registry(options: &Options) -> Result<Registry, String> {
    let path = options.config.as_ref().ok_or("--config is required")?;
    let bytes =
        fs::read(path).map_err(|error| format!("Cannot read managed browser config: {error}"))?;
    if bytes.len() > 65536 {
        return Err("Managed browser config is too large".to_owned());
    }
    let mut profiles: BTreeMap<String, Profile> = serde_json::from_slice(&bytes)
        .map_err(|error| format!("Invalid managed browser config: {error}"))?;
    if options.runtime_mode {
        apply_runtime_modes(&mut profiles);
    }
    Registry::new(
        options.state_dir.clone().unwrap_or_else(state_dir),
        profiles,
    )
}

fn action_from_stdin(id: &str, args: &[String]) -> Result<ActionRequest, String> {
    let mut bytes = Vec::new();
    io::stdin()
        .take(256 * 1024 + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| error.to_string())?;
    if bytes.len() > 256 * 1024 {
        return Err("Action input exceeds 256 KiB".to_owned());
    }
    let action: Action =
        serde_json::from_slice(&bytes).map_err(|error| format!("Invalid action: {error}"))?;
    let timeout = option(args, "--timeout")
        .unwrap_or("30")
        .parse::<u16>()
        .map_err(|_| "Timeout must be 1–300 seconds")?;
    let request = ActionRequest {
        task: id.to_owned(),
        action,
        page: option(args, "--page").unwrap_or("main").to_owned(),
        timeout,
    };
    validate_request(&request)?;
    Ok(request)
}

fn validate_request(request: &ActionRequest) -> Result<(), String> {
    if !(1..=300).contains(&request.timeout) {
        return Err("Timeout must be 1–300 seconds".to_owned());
    }
    if !cdp::valid_token(&request.page) {
        return Err("Invalid task page name".to_owned());
    }
    Ok(())
}

fn execute(
    registry: &Registry,
    request: &ActionRequest,
    cancel: &AtomicBool,
) -> Result<Value, String> {
    validate_request(request)?;
    registry.action(
        &request.task,
        &request.page,
        &request.action,
        Instant::now() + Duration::from_secs(request.timeout.into()),
        cancel,
    )
}

fn cli(options: &Options, registry: &mut Registry) -> Result<Option<Value>, String> {
    let args = &options.positional;
    let command = args
        .first()
        .map(String::as_str)
        .ok_or("Expected a browser-task command")?;
    let deadline = Instant::now() + Duration::from_secs(30);
    let id = || {
        args.get(1)
            .map(String::as_str)
            .ok_or("Expected a task UUID")
    };
    let result = match command {
        "start" => {
            let profile = id()?;
            if !registry.profiles.contains_key(profile) {
                return Err("Choose accounts or development".to_owned());
            }
            let label = option(args, "--label").ok_or("--label is required")?;
            if label.len() > 512 {
                return Err("Task label is too long".to_owned());
            }
            let url = option(args, "--url");
            if let Some(url) = url {
                validate_url(url)?;
            }
            let viewport = option_strict(args, "--viewport")?
                .map(parse_viewport)
                .transpose()?;
            let locale = option_strict(args, "--locale")?;
            if let Some(value) = locale {
                if !valid_locale(value) {
                    return Err("Invalid locale tag (for example: en-US)".to_owned());
                }
            }
            let timezone = option_strict(args, "--timezone")?;
            if let Some(value) = timezone {
                if !valid_timezone(value) {
                    return Err(
                        "Invalid IANA timezone identifier (for example: America/Denver)".to_owned(),
                    );
                }
            }
            let visible = has_flag(args, "--visible");
            let headless = has_flag(args, "--headless");
            if visible && headless {
                return Err("Choose either --visible or --headless, not both".to_owned());
            }
            let wait_for_browser = if visible || headless {
                let target_mode = if visible { "visible" } else { "headless" };
                let reply = switch_profile_mode(options, profile, target_mode)?;
                if let Some(entry) = registry.profiles.get_mut(profile) {
                    entry.headless = !visible;
                }
                reply["restarted"].as_bool().unwrap_or(true)
            } else {
                false
            };
            registry.start(
                profile,
                label,
                StartOptions {
                    url,
                    viewport,
                    locale,
                    timezone,
                    wait_for_browser,
                },
                deadline,
                &INTERRUPTED,
            )?
        }
        "mode" => {
            let profile = id()?;
            if !registry.profiles.contains_key(profile) {
                return Err("Choose accounts or development".to_owned());
            }
            let target_mode = args
                .get(2)
                .map(String::as_str)
                .ok_or("Expected visible or headless")?;
            switch_profile_mode(options, profile, target_mode)?
        }
        "open" => {
            let viewport = option_strict(args, "--viewport")?
                .map(parse_viewport)
                .transpose()?;
            registry.open(
                id()?,
                option(args, "--page").unwrap_or("main"),
                option(args, "--url"),
                viewport,
                deadline,
                &INTERRUPTED,
            )?
        }
        "info" => registry.info(id()?, deadline)?,
        "list" => registry.list(),
        "keep" | "resume" | "finish" => {
            registry.transition(id()?, command, deadline, &INTERRUPTED)?
        }
        "cleanup" => registry.cleanup(deadline, &INTERRUPTED),
        "action" => {
            let request = action_from_stdin(id()?, args)?;
            execute(registry, &request, &INTERRUPTED)?
        }
        "assist" => {
            let handoff = registry.assist_begin(
                id()?,
                option(args, "--page").unwrap_or("main"),
                option(args, "--prompt")
                    .unwrap_or("Complete the sign-in, then return control to the agent."),
                deadline,
            )?;
            let launched = (|| -> Result<(), String> {
                let mut command = Command::new("browser-assist");
                command.process_group(0).arg("--request");
                if !options.runtime_mode {
                    command.args([
                        "--config",
                        options
                            .config
                            .as_ref()
                            .unwrap()
                            .to_str()
                            .ok_or("Invalid config path")?,
                    ]);
                }
                let mut child = command
                    .arg("--state-dir").arg(&registry.root)
                    .stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null())
                    .spawn().map_err(|_| "Cannot launch browser-assist; install the desktop package or run browser-task assist-cancel TASK".to_owned())?;
                let input = json!({"task": id()?, "token": handoff.token, "page": handoff.page, "prompt": handoff.prompt});
                child
                    .stdin
                    .take()
                    .ok_or("Assistance input unavailable")?
                    .write_all(input.to_string().as_bytes())
                    .map_err(|_| "Cannot initialize browser assistance".to_owned())?;
                Ok(())
            })();
            if let Err(error) = launched {
                registry.assist_end(id()?, None, false, deadline)?;
                return Err(error);
            }
            let notify_cmd = options.notify_send.as_deref().unwrap_or("notify-send");
            let _ = Command::new(notify_cmd)
                .args(["-a", "Browser assistance", "Browser assistance needed", &handoff.prompt])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn();
            json!({"task":id()?,"assistance":"requested","page":handoff.page})
        }
        "assist-begin" => serde_json::to_value(
            registry.assist_begin(
                id()?,
                option(args, "--page").unwrap_or("main"),
                option(args, "--prompt")
                    .unwrap_or("Complete the sign-in, then return control to the agent."),
                deadline,
            )?,
        )
        .map_err(|_| "Cannot start assistance")?,
        "assist-action" => {
            let request: assistance::UserRequest =
                serde_json::from_reader(io::stdin().take(256 * 1024))
                    .map_err(|_| "Invalid assistance request".to_owned())?;
            registry.assist_action(id()?, &request, deadline, &INTERRUPTED)?
        }
        "assist-end" => {
            let token: String = serde_json::from_reader(io::stdin().take(1024))
                .map_err(|_| "Invalid assistance session".to_owned())?;
            registry.assist_end(
                id()?,
                Some(&token),
                option(args, "--result") == Some("continue"),
                deadline,
            )?
        }
        "assist-cancel" => registry.assist_end(id()?, None, false, deadline)?,
        "show" => {
            show(options, registry, args)?;
            return Ok(None);
        }
        _ => return Err(format!("Unknown browser-task command: {command}")),
    };
    Ok(Some(result))
}

fn process(command: &str, args: &[&str], input: Option<&str>) -> Result<String, String> {
    let mut child = Command::new(command)
        .args(args)
        .stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|error| format!("Browser display command failed: {error}"))?;
    if let Some(input) = input {
        child
            .stdin
            .take()
            .ok_or("Browser display command input unavailable")?
            .write_all(input.as_bytes())
            .map_err(|error| error.to_string())?;
    }
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        if let Some(status) = child.try_wait().map_err(|error| error.to_string())? {
            if !status.success() {
                return Err("Browser display command failed".to_owned());
            }
            let mut output = String::new();
            child
                .stdout
                .take()
                .ok_or("Browser display output unavailable")?
                .take(256 * 1024)
                .read_to_string(&mut output)
                .map_err(|error| error.to_string())?;
            return Ok(output);
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err("Browser display command timed out".to_owned());
        }
        thread::sleep(Duration::from_millis(20));
    }
}

fn vnc_socket_path(profile: &str) -> Option<PathBuf> {
    let runtime = env::var_os("XDG_RUNTIME_DIR")?;
    let path = PathBuf::from(runtime)
        .join("agent-browsers")
        .join(profile)
        .join("vnc.sock");
    path.exists().then_some(path)
}

fn find_viewer_windows<'a>(
    windows: impl Iterator<Item = &'a Value>,
    profile: Option<&str>,
    class_key: &str,
    title_key: &str,
) -> Vec<&'a Value> {
    let Some(role) = profile else {
        return Vec::new();
    };
    let prefix = format!("agent-browser-{role} - TigerVNC");
    windows
        .filter(|w| {
            let is_viewer = w[class_key]
                .as_str()
                .is_some_and(|cls| cls.eq_ignore_ascii_case("vncviewer"));
            let has_caption = w[title_key]
                .as_str()
                .is_some_and(|text| text.starts_with(&prefix))
                || w["name"]
                    .as_str()
                    .is_some_and(|text| text.starts_with(&prefix));
            is_viewer && has_caption
        })
        .collect()
}

fn focus_niri_window(
    command: &str,
    profile: Option<&str>,
    app_id: &str,
    title: &str,
) -> Result<(), String> {
    let value: Value =
        serde_json::from_str(&process(command, &["msg", "--json", "windows"], None)?)
            .map_err(|error| error.to_string())?;
    let mut matches = matching_windows(&value, "app_id", app_id, title);
    if matches.is_empty() {
        matches = find_viewer_windows(
            value.as_array().into_iter().flatten(),
            profile,
            "app_id",
            "title",
        );
    }
    if matches.is_empty() {
        if let Some(role) = profile {
            if vnc_socket_path(role).is_some() {
                let mut cmd = Command::new("agent-browser-viewer");
                cmd.arg(role)
                    .process_group(0)
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null());
                cmd.spawn().map_err(|error| {
                    format!("Cannot start agent-browser-viewer for {role}: {error}")
                })?;
                return Ok(());
            }
        }
    }
    if matches.len() != 1 {
        return Err("Cannot identify a unique browser window; task is kept. Select it in your window switcher".to_owned());
    }
    let target = matches[0];
    let id = target["id"].to_string();
    if let Ok(ws_raw) = process(command, &["msg", "--json", "workspaces"], None) {
        if let Ok(workspaces) = serde_json::from_str::<Vec<Value>>(&ws_raw) {
            let focused_ws = workspaces
                .iter()
                .find(|ws| ws["is_focused"] == true)
                .or_else(|| workspaces.iter().find(|ws| ws["is_active"] == true));
            if let Some(ws) = focused_ws {
                let same_ws = ws["id"].as_u64().is_some()
                    && target["workspace_id"].as_u64() == ws["id"].as_u64();
                if !same_ws && ws["name"].as_str() != Some("scratch") {
                    let reference = ws["name"]
                        .as_str()
                        .filter(|name| !name.is_empty())
                        .map(str::to_owned)
                        .or_else(|| ws["idx"].as_u64().map(|idx| idx.to_string()));
                    if let Some(reference) = reference {
                        let _ = process(
                            command,
                            &[
                                "msg",
                                "action",
                                "move-window-to-workspace",
                                "--window-id",
                                &id,
                                "--focus",
                                "false",
                                &reference,
                            ],
                            None,
                        );
                    }
                }
            }
        }
    }
    if target["is_floating"] != true {
        let _ = process(
            command,
            &["msg", "action", "move-window-to-floating", "--id", &id],
            None,
        );
    }
    let _ = process(
        command,
        &["msg", "action", "set-window-width", "--id", &id, "72%"],
        None,
    );
    let _ = process(
        command,
        &["msg", "action", "set-window-height", "--id", &id, "78%"],
        None,
    );
    let _ = process(
        command,
        &["msg", "action", "center-window", "--id", &id],
        None,
    );
    process(
        command,
        &["msg", "action", "focus-window", "--id", &id],
        None,
    )?;
    Ok(())
}

fn focus_window(
    options: &Options,
    profile: Option<&str>,
    app_id: &str,
    title: &str,
) -> Result<(), String> {
    let desktop = env::var("XDG_CURRENT_DESKTOP")
        .unwrap_or_default()
        .to_lowercase();
    let niri = desktop.contains("niri")
        || (!desktop.contains("hyprland")
            && !desktop.contains("sway")
            && env::var_os("NIRI_SOCKET").is_some());
    let hyprland =
        desktop.contains("hyprland") || env::var_os("HYPRLAND_INSTANCE_SIGNATURE").is_some();
    let sway =
        desktop.contains("sway") || (desktop.is_empty() && env::var_os("SWAYSOCK").is_some());
    if !niri && !hyprland && !sway {
        return Err(
            "Showing a browser requires a Niri, Hyprland or Sway desktop session".to_owned(),
        );
    }
    if niri {
        focus_niri_window(
            options.niri.as_deref().unwrap_or("niri"),
            profile,
            app_id,
            title,
        )?;
    } else if hyprland {
        let command = options.hyprctl.as_deref().unwrap_or("hyprctl");
        let value: Value = serde_json::from_str(&process(command, &["-j", "clients"], None)?)
            .map_err(|error| error.to_string())?;
        let mut matches = matching_windows(&value, "class", app_id, title);
        if matches.is_empty() {
            matches = find_viewer_windows(
                value.as_array().into_iter().flatten(),
                profile,
                "class",
                "title",
            );
        }
        if matches.is_empty() {
            if let Some(role) = profile {
                if vnc_socket_path(role).is_some() {
                    let mut cmd = Command::new("agent-browser-viewer");
                    cmd.arg(role)
                        .process_group(0)
                        .stdin(Stdio::null())
                        .stdout(Stdio::null())
                        .stderr(Stdio::null());
                    cmd.spawn().map_err(|error| {
                        format!("Cannot start agent-browser-viewer for {role}: {error}")
                    })?;
                    return Ok(());
                }
            }
        }
        if matches.len() != 1 {
            return Err("Cannot identify a unique browser window; task is kept. Select it in your window switcher".to_owned());
        }
        let address = matches[0]["address"]
            .as_str()
            .ok_or("Browser window lacks an address")?;
        process(
            command,
            &["dispatch", "focuswindow", &format!("address:{address}")],
            None,
        )?;
    } else {
        let command = options.swaymsg.as_deref().unwrap_or("swaymsg");
        let value: Value =
            serde_json::from_str(&process(command, &["-r", "-t", "get_tree"], None)?)
                .map_err(|error| error.to_string())?;
        let matches = select_windows(sway_nodes(&value).into_iter(), "app_id", app_id, title);
        if matches.len() != 1 {
            return Err("Cannot identify a unique browser window; task is kept. Select it in your window switcher".to_owned());
        }
        let id = matches[0]["id"]
            .as_u64()
            .ok_or("Browser window lacks a numeric ID")?;
        process(command, &[&format!("[con_id={id}] focus")], None)?;
    }
    Ok(())
}

fn sway_nodes(value: &Value) -> Vec<&Value> {
    let mut nodes = vec![value];
    for key in ["nodes", "floating_nodes"] {
        for child in value[key].as_array().into_iter().flatten() {
            nodes.extend(sway_nodes(child));
        }
    }
    nodes
}

fn matching_windows<'a>(value: &'a Value, key: &str, app_id: &str, title: &str) -> Vec<&'a Value> {
    select_windows(value.as_array().into_iter().flatten(), key, app_id, title)
}

fn select_windows<'a>(
    windows: impl Iterator<Item = &'a Value>,
    key: &str,
    app_id: &str,
    title: &str,
) -> Vec<&'a Value> {
    let mut matches = windows
        .filter(|window| window[key] == app_id)
        .collect::<Vec<_>>();
    if matches.len() > 1 {
        matches.retain(|window| {
            window["title"] == title
                || window["title"] == format!("{title} - Chromium")
                || window["name"] == title
                || window["name"] == format!("{title} - Chromium")
        });
    }
    matches
}

fn show(options: &Options, registry: &Registry, args: &[String]) -> Result<(), String> {
    let deadline = Instant::now() + Duration::from_secs(30);
    if let Some(id) = args.get(1).filter(|value| !value.starts_with("--")) {
        let (profile, title, _) = registry.show_owned(
            id,
            option(args, "--page").unwrap_or("main"),
            deadline,
            &INTERRUPTED,
        )?;
        focus_window(options, Some(&profile), &registry.profiles[&profile].app_id, &title)?;
    } else {
        let profile_filter = option(args, "--profile");
        if let Some(profile) = profile_filter {
            registry
                .profiles
                .get(profile)
                .ok_or("Unknown managed browser profile")?
                .require_window()?;
        } else if registry.profiles.values().all(|profile| profile.headless) {
            return Err(
                "All browser profiles are headless; inspect them with screenshot actions"
                    .to_owned(),
            );
        }
        let mut choices = BTreeMap::new();
        for (profile, settings) in &registry.profiles {
            if settings.headless || profile_filter.is_some_and(|filter| filter != profile) {
                continue;
            }
            let Ok(mut browser) = cdp::Cdp::connect(settings.port, deadline) else {
                continue;
            };
            let Ok(reply) = browser.pages(deadline, &INTERRUPTED) else {
                continue;
            };
            for item in reply["targetInfos"].as_array().into_iter().flatten() {
                if item["type"] != "page" {
                    continue;
                }
                let Some(target) = item["targetId"].as_str() else {
                    continue;
                };
                let title = item["title"]
                    .as_str()
                    .unwrap_or("Blank tab")
                    .replace(['\n', '\t'], " ");
                choices.insert(
                    format!("{profile}:{target}"),
                    (
                        profile.clone(),
                        target.to_owned(),
                        browser.instance.clone(),
                        title,
                    ),
                );
            }
        }
        if choices.is_empty() {
            return Err(
                "No managed browser tabs are available; check agent-browser services".to_owned(),
            );
        }
        let menu = choices
            .iter()
            .map(|(key, (profile, _, _, title))| format!("{key}\t{profile}: {title}\n"))
            .collect::<String>();
        let selection = process(
            options.fuzzel.as_deref().unwrap_or("fuzzel"),
            &[
                "--dmenu",
                "--prompt=Agent browser: ",
                "--with-nth=2",
                "--accept-nth=1",
            ],
            Some(&menu),
        )?;
        let Some((profile, target, instance, title)) = choices.get(selection.trim()) else {
            return Ok(());
        };
        registry.keep_matching_target(profile, instance, target, deadline)?;
        let mut browser = cdp::Cdp::connect(registry.profiles[profile].port, deadline)?;
        if browser.instance != *instance {
            return Err(
                "Browser restarted while selecting a tab; open the viewer again".to_owned(),
            );
        }
        browser.call(
            "Target.activateTarget",
            json!({"targetId":target}),
            None,
            deadline,
            &INTERRUPTED,
        )?;
        focus_window(options, Some(profile), &registry.profiles[profile].app_id, title)?;
    }
    println!("Browser shown. Managed tasks are kept until you explicitly resume and finish them.");
    Ok(())
}

fn read_line_limited<R: BufRead>(
    reader: &mut R,
    limit: usize,
    fd: libc::c_int,
) -> io::Result<Option<Vec<u8>>> {
    let mut line = Vec::new();
    let mut overflow = false;
    loop {
        if INTERRUPTED.load(Ordering::SeqCst) {
            return Err(io::Error::new(
                io::ErrorKind::Interrupted,
                "MCP interrupted",
            ));
        }
        let buffer = match reader.fill_buf() {
            Ok(buffer) => buffer,
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                let mut descriptor = libc::pollfd {
                    fd,
                    events: libc::POLLIN,
                    revents: 0,
                };
                unsafe {
                    libc::poll(&mut descriptor, 1, 100);
                }
                continue;
            }
            Err(error) => return Err(error),
        };
        if buffer.is_empty() {
            return if overflow {
                Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "MCP input exceeds 256 KiB",
                ))
            } else if line.is_empty() {
                Ok(None)
            } else {
                Ok(Some(line))
            };
        }
        let end = buffer
            .iter()
            .position(|byte| *byte == b'\n')
            .map(|index| index + 1);
        let count = end.unwrap_or(buffer.len());
        if !overflow && line.len() + count <= limit {
            line.extend_from_slice(&buffer[..count]);
        } else {
            overflow = true;
            line.clear();
        }
        reader.consume(count);
        if end.is_some() {
            return if overflow {
                Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "MCP input exceeds 256 KiB",
                ))
            } else {
                Ok(Some(line))
            };
        }
    }
}

fn write_rpc(output: &Arc<Mutex<io::Stdout>>, value: &Value) {
    if let Ok(mut out) = output.lock() {
        let _ = serde_json::to_writer(&mut *out, value);
        let _ = out.write_all(b"\n");
        let _ = out.flush();
    }
}

fn rpc_result(id: Value, result: Value) -> Value {
    json!({"jsonrpc":"2.0","id":id,"result":result})
}
fn rpc_error(id: Value, code: i32, message: &str) -> Value {
    json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}})
}

fn reap_finished(workers: &mut Vec<thread::JoinHandle<()>>) {
    let mut index = 0;
    while index < workers.len() {
        if workers[index].is_finished() {
            let _ = workers.swap_remove(index).join();
        } else {
            index += 1;
        }
    }
}

fn mcp(registry: Registry) -> Result<(), String> {
    let output = Arc::new(Mutex::new(io::stdout()));
    let active: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>> = Arc::new(Mutex::new(HashMap::new()));
    let count = Arc::new(AtomicUsize::new(0));
    let input_fd = unsafe { libc::dup(0) };
    if input_fd < 0 {
        return Err("Cannot open MCP stdin".to_owned());
    }
    let flags = unsafe { libc::fcntl(input_fd, libc::F_GETFL) };
    if flags < 0 || unsafe { libc::fcntl(input_fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
        unsafe {
            libc::close(input_fd);
        }
        return Err("Cannot configure MCP stdin".to_owned());
    }
    let input = unsafe { File::from_raw_fd(input_fd) };
    let mut reader = io::BufReader::new(input);
    let mut workers = Vec::new();
    loop {
        reap_finished(&mut workers);
        if INTERRUPTED.load(Ordering::SeqCst) {
            break;
        }
        if reader.buffer().is_empty() {
            let mut descriptor = libc::pollfd {
                fd: input_fd,
                events: libc::POLLIN,
                revents: 0,
            };
            unsafe {
                libc::poll(&mut descriptor, 1, 100);
            }
            if descriptor.revents == 0 {
                continue;
            }
        }
        let line = match read_line_limited(&mut reader, 256 * 1024, input_fd) {
            Ok(Some(line)) => line,
            Ok(None) => break,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => break,
            Err(error) => {
                write_rpc(&output, &rpc_error(Value::Null, -32700, &error.to_string()));
                continue;
            }
        };
        let message = match serde_json::from_slice::<Value>(&line) {
            Ok(message) => message,
            Err(error) => {
                write_rpc(
                    &output,
                    &rpc_error(Value::Null, -32700, &format!("Parse error: {error}")),
                );
                continue;
            }
        };
        if !message.is_object() || !message["method"].is_string() {
            write_rpc(
                &output,
                &rpc_error(
                    message.get("id").cloned().unwrap_or(Value::Null),
                    -32600,
                    "Invalid request",
                ),
            );
            continue;
        }
        let method = message["method"].as_str().unwrap_or("");
        if method == "notifications/cancelled" {
            let key = message["params"]["requestId"].to_string();
            if let Ok(map) = active.lock() {
                if let Some(cancel) = map.get(&key) {
                    cancel.store(true, Ordering::SeqCst);
                }
            }
            continue;
        }
        if message.get("id").is_none() {
            continue;
        }
        let id = message["id"].clone();
        let response = match method {
            "initialize" => Some(rpc_result(
                id,
                json!({"protocolVersion":"2025-03-26","capabilities":{"tools":{}},"serverInfo":{"name":"browser-task","version":env!("CARGO_PKG_VERSION")}}),
            )),
            "ping" => Some(rpc_result(id, json!({}))),
            "tools/list" => Some(rpc_result(
                id,
                json!({"tools":[{"name":"dev_browser","description":"Control a page owned by a managed browser task through typed actions","inputSchema":schema(),"annotations":{"readOnlyHint":false}}]}),
            )),
            "tools/call" => {
                if message["params"]["name"] != "dev_browser" {
                    Some(rpc_error(id, -32602, "Unknown tool"))
                } else if count.load(Ordering::SeqCst) >= 8 {
                    Some(rpc_error(id, -32000, "Browser task worker limit reached"))
                } else {
                    let request = serde_json::from_value::<ActionRequest>(
                        message["params"]["arguments"].clone(),
                    );
                    match request {
                        Err(error) => Some(rpc_error(
                            id,
                            -32602,
                            &format!("Invalid tool arguments: {error}"),
                        )),
                        Ok(request) => {
                            let key = id.to_string();
                            let cancel = Arc::new(AtomicBool::new(false));
                            let mut map =
                                active.lock().map_err(|_| "MCP worker registry poisoned")?;
                            if map.contains_key(&key) {
                                drop(map);
                                write_rpc(
                                    &output,
                                    &rpc_error(id, -32600, "Duplicate active request ID"),
                                );
                                continue;
                            }
                            count.fetch_add(1, Ordering::SeqCst);
                            map.insert(key.clone(), cancel.clone());
                            drop(map);
                            let registry = registry.clone();
                            let output = output.clone();
                            let active = active.clone();
                            let count = count.clone();
                            workers.push(thread::spawn(move||{
                                let result=execute(&registry,&request,&cancel);
                                let (text,is_error)=match result{Ok(value)=>(value.to_string(),false),Err(error)=>(error.chars().take(2048).collect(),true)};
                                write_rpc(&output,&rpc_result(id,json!({"content":[{"type":"text","text":text}],"isError":is_error})));
                                if let Ok(mut map)=active.lock(){map.remove(&key);}
                                count.fetch_sub(1,Ordering::SeqCst);
                            }));
                            None
                        }
                    }
                }
            }
            _ => Some(rpc_error(id, -32601, "Method not found")),
        };
        if let Some(response) = response {
            write_rpc(&output, &response);
        }
    }
    if let Ok(map) = active.lock() {
        for cancel in map.values() {
            cancel.store(true, Ordering::SeqCst);
        }
    }
    let shutdown = Instant::now() + Duration::from_secs(3);
    while workers.iter().any(|worker| !worker.is_finished()) && Instant::now() < shutdown {
        thread::sleep(Duration::from_millis(20));
    }
    for worker in workers {
        if worker.is_finished() {
            let _ = worker.join();
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn completed_mcp_workers_do_not_accumulate() {
        let mut workers = Vec::new();
        for _ in 0..64 {
            workers.push(thread::spawn(|| {}));
            workers.last().unwrap().thread().unpark();
            while !workers.last().unwrap().is_finished() {
                thread::yield_now();
            }
            reap_finished(&mut workers);
            assert!(workers.is_empty());
        }
    }
}

fn main() {
    unsafe {
        libc::umask(0o077);
        libc::signal(libc::SIGINT, interrupt as *const () as libc::sighandler_t);
        libc::signal(libc::SIGTERM, interrupt as *const () as libc::sighandler_t);
    }
    let outcome = (|| {
        let options = parse_args()?;
        if options
            .positional
            .iter()
            .any(|argument| argument == "--help" || argument == "-h")
        {
            println!("browser-task [--config FILE] [--state-dir DIR] COMMAND\n\nCommands: start PROFILE --label LABEL [--url URL] [--visible|--headless] [--viewport WIDTHxHEIGHT] [--locale TAG] [--timezone ID], open TASK [--page NAME] [--url URL] [--viewport WIDTHxHEIGHT], mode PROFILE visible|headless, info TASK, list, keep TASK, resume TASK, finish TASK, cleanup, assist TASK [--page NAME] [--prompt TEXT], assist-cancel TASK, show [TASK] [--page NAME] [--profile PROFILE], action TASK [--page NAME] [--timeout SECONDS], schema, mcp\n\nThe action command reads one typed JSON action from stdin. Use schema to inspect accepted action types and fields. Timeout is 1..300 seconds.");
            return Ok::<(), String>(());
        }
        if options
            .positional
            .first()
            .is_some_and(|command| command == "schema")
        {
            println!("{}", schema());
            return Ok::<(), String>(());
        }
        let mut registry = registry(&options)?;
        if options
            .positional
            .first()
            .is_some_and(|command| command == "mcp")
        {
            mcp(registry)?;
        } else if let Some(result) = cli(&options, &mut registry)? {
            println!("{result}");
        }
        Ok(())
    })();
    if let Err(error) = outcome {
        eprintln!(
            "browser-task: {}",
            error.chars().take(2048).collect::<String>()
        );
        std::process::exit(1);
    }
}

#[cfg(test)]
mod desktop_tests {
    use super::*;

    #[test]
    fn sway_finds_a_browser_in_nested_and_floating_containers() {
        let tree = json!({"nodes":[{"nodes":[],"floating_nodes":[{
            "id":42,"app_id":"agent-browser-development","name":"Proof"
        }]}]});
        let windows = select_windows(
            sway_nodes(&tree).into_iter(),
            "app_id",
            "agent-browser-development",
            "Proof",
        );
        assert_eq!(windows.len(), 1);
        assert_eq!(windows[0]["id"], 42);
    }

    #[test]
    fn sway_requires_a_unique_window_when_browser_classes_repeat() {
        let tree = json!({"nodes":[
            {"id":1,"app_id":"agent-browser-development","name":"Same"},
            {"id":2,"app_id":"agent-browser-development","name":"Same"}
        ]});
        let windows = select_windows(
            sway_nodes(&tree).into_iter(),
            "app_id",
            "agent-browser-development",
            "Same",
        );
        assert_eq!(windows.len(), 2);
    }

    #[test]
    fn explicit_config_disables_runtime_mode_overlay() {
        let default_opts = parse_args_from(
            ["--config", "/nix/store/default.json", "--runtime-mode", "list"]
                .into_iter()
                .map(str::to_owned),
        )
        .unwrap();
        assert!(default_opts.runtime_mode);

        let override_opts = parse_args_from(
            [
                "--config",
                "/nix/store/default.json",
                "--runtime-mode",
                "--config",
                "/tmp/custom.json",
                "list",
            ]
            .into_iter()
            .map(str::to_owned),
        )
        .unwrap();
        assert!(!override_opts.runtime_mode);
        assert_eq!(
            override_opts.config,
            Some(PathBuf::from("/tmp/custom.json"))
        );
    }

    #[test]
    fn runtime_mode_overlay_tracks_profiles_independently_and_checks_identity() {
        let root = std::env::temp_dir().join(format!(
            "browser-task-runtime-mode-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("agent-browser-mode/accounts")).unwrap();
        fs::create_dir_all(root.join("agent-browser-mode/development")).unwrap();
        fs::write(
            root.join("agent-browser-mode/accounts/profiles.json"),
            r#"{"accounts":{"port":9331,"appId":"agent-browser-accounts","headless":false},"development":{"port":9332,"appId":"agent-browser-development","headless":true}}"#,
        )
        .unwrap();
        // Mismatched port on development overlay must be ignored.
        fs::write(
            root.join("agent-browser-mode/development/profiles.json"),
            r#"{"accounts":{"port":9331,"appId":"agent-browser-accounts","headless":true},"development":{"port":9999,"appId":"agent-browser-development","headless":false}}"#,
        )
        .unwrap();

        let mut profiles = BTreeMap::from([
            (
                "accounts".to_owned(),
                Profile {
                    port: 9331,
                    app_id: "agent-browser-accounts".to_owned(),
                    headless: true,
                },
            ),
            (
                "development".to_owned(),
                Profile {
                    port: 9332,
                    app_id: "agent-browser-development".to_owned(),
                    headless: true,
                },
            ),
        ]);
        apply_runtime_modes_from(&root, &mut profiles);
        assert!(!profiles["accounts"].headless);
        assert!(profiles["development"].headless);

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn niri_focus_window_pulls_scratch_window_to_focused_workspace() {
        use std::os::unix::fs::PermissionsExt;
        let root = std::env::temp_dir().join(format!(
            "browser-task-niri-focus-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        let log_path = root.join("niri-calls.log");
        let script_path = root.join("mock-niri");
        let script = format!(
            r#"#!/bin/sh
echo "$*" >> {log}
if [ "$1" = "msg" ] && [ "$2" = "--json" ] && [ "$3" = "windows" ]; then
  echo '[{{"id":77,"app_id":"agent-browser-accounts","title":"Sign in","workspace_id":99,"is_floating":false}}]'
  exit 0
fi
if [ "$1" = "msg" ] && [ "$2" = "--json" ] && [ "$3" = "workspaces" ]; then
  echo '[{{"id":99,"idx":10,"name":"scratch","is_active":false,"is_focused":false}},{{"id":1,"idx":1,"name":"1","is_active":true,"is_focused":true}}]'
  exit 0
fi
exit 0
"#,
            log = log_path.display()
        );
        fs::write(&script_path, script).unwrap();
        let mut perms = fs::metadata(&script_path).unwrap().permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&script_path, perms).unwrap();

        focus_niri_window(
            &script_path.to_string_lossy(),
            Some("accounts"),
            "agent-browser-accounts",
            "Sign in",
        )
        .unwrap();
        let calls = fs::read_to_string(&log_path).unwrap();
        assert!(
            calls.contains("msg action move-window-to-workspace --window-id 77 --focus false 1"),
            "{calls}"
        );
        assert!(calls.contains("msg action move-window-to-floating --id 77"), "{calls}");
        assert!(calls.contains("msg action center-window --id 77"), "{calls}");
        assert!(calls.contains("msg action focus-window --id 77"), "{calls}");
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn niri_focus_window_matches_vnc_viewer_title_on_scratch() {
        use std::os::unix::fs::PermissionsExt;
        let root = std::env::temp_dir().join(format!(
            "browser-task-niri-viewer-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        let log_path = root.join("niri-calls.log");
        let script_path = root.join("mock-niri");
        let script = format!(
            r#"#!/bin/sh
echo "$*" >> {log}
if [ "$1" = "msg" ] && [ "$2" = "--json" ] && [ "$3" = "windows" ]; then
  echo '[{{"id":90,"app_id":"firefox","title":"agent-browser-accounts - TigerVNC","workspace_id":1,"is_floating":false}},{{"id":88,"app_id":"Vncviewer","title":"agent-browser-accounts - TigerVNC","workspace_id":99,"is_floating":true}}]'
  exit 0
fi
if [ "$1" = "msg" ] && [ "$2" = "--json" ] && [ "$3" = "workspaces" ]; then
  echo '[{{"id":99,"idx":10,"name":"scratch","is_active":false,"is_focused":false}},{{"id":1,"idx":1,"name":"1","is_active":true,"is_focused":true}}]'
  exit 0
fi
exit 0
"#,
            log = log_path.display()
        );
        fs::write(&script_path, script).unwrap();
        let mut perms = fs::metadata(&script_path).unwrap().permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&script_path, perms).unwrap();

        focus_niri_window(
            &script_path.to_string_lossy(),
            Some("accounts"),
            "agent-browser-accounts",
            "Sign in",
        )
        .unwrap();
        let calls = fs::read_to_string(&log_path).unwrap();
        assert!(
            calls.contains("msg action move-window-to-workspace --window-id 88 --focus false 1"),
            "{calls}"
        );
        assert!(calls.contains("msg action focus-window --id 88"), "{calls}");
        fs::remove_dir_all(&root).unwrap();
    }
}

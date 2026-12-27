mod model;
mod view;

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime};

use tern_sdk::{Event, Font, Input, Options, Session, SurfaceOptions, wire::RevealAt};

use model::{
    FilterTab, find_newest_snapshot, find_session_file_for_source, load_session_brief,
    load_session_turn_diffs, load_snapshot, pane_snapshot_path, panes_dir,
};
use view::{AppState, Msg, render_plain};

const POLL_INTERVAL: Duration = Duration::from_millis(500);

const CHROME_CSS: &str = r#"
[data-role="outline.header"] {
    position: absolute;
    top: 0;
    left: 0;
    right: 0;
    z-index: 2;
    padding: 8px 12px 10px 12px;
    background: var(--topbar-bg, var(--bg-1, #181818));
    border-bottom: 1px solid var(--l2, rgba(255, 255, 255, 0.08));
    backdrop-filter: blur(12px);
}
[data-role="outline.body.minimal"] { padding-top: 56px; }
[data-role="outline.body.e0"] { padding-top: 88px; }
[data-role="outline.body.e1"] { padding-top: 110px; }
[data-role="outline.body.e2"] { padding-top: 132px; }
[data-role="outline.body.e3"] { padding-top: 154px; }
[data-role="outline.body.e4"] { padding-top: 176px; }
[data-role="outline.body.e5"] { padding-top: 198px; }
[data-role="outline.body.e6"] { padding-top: 220px; }
[data-role="outline.body.e7"] { padding-top: 242px; }
"#;

#[derive(Debug, Default)]
struct CliArgs {
    pane: Option<String>,
    file: Option<PathBuf>,
    plain: bool,
    help: bool,
}

fn parse_args() -> Result<CliArgs, String> {
    let mut args = std::env::args().skip(1);
    let mut out = CliArgs::default();
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--pane" | "-p" => {
                out.pane = Some(args.next().ok_or("--pane requires a value")?);
            }
            "--file" | "-f" => {
                out.file = Some(PathBuf::from(args.next().ok_or("--file requires a path")?));
            }
            "--plain" => out.plain = true,
            "--help" | "-h" => out.help = true,
            other => return Err(format!("unknown argument: {other}")),
        }
    }
    Ok(out)
}

fn print_help() {
    println!(
        "pi-outline-tsp — live Pi conversation outline over the Tern Surface Protocol

USAGE:
  pi-outline-tsp [--pane <id> | --file <path>] [--plain]

OPTIONS:
  -p, --pane <id>     Watch $XDG_STATE_HOME/pi-outline/panes/<id>.json
  -f, --file <path>   Watch an explicit snapshot JSON file
      --plain         Print a one-shot plain-text outline and exit
  -h, --help          Show this help"
    );
}

fn resolve_target(args: &CliArgs) -> Option<PathBuf> {
    if let Some(file) = &args.file {
        return Some(file.clone());
    }
    if let Some(pane) = &args.pane {
        return Some(pane_snapshot_path(pane));
    }
    find_newest_snapshot(&panes_dir())
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct FileStamp {
    path: PathBuf,
    len: u64,
    modified: Option<SystemTime>,
}

fn file_stamp(path: &Path) -> Option<FileStamp> {
    let meta = fs::metadata(path).ok()?;
    Some(FileStamp {
        path: path.to_path_buf(),
        len: meta.len(),
        modified: meta.modified().ok(),
    })
}

fn reload_if_changed(
    args: &CliArgs,
    state: &mut AppState,
    last_stamp: &mut Option<FileStamp>,
    last_brief_stamp: &mut Option<FileStamp>,
    force: bool,
) -> bool {
    let target = resolve_target(args);
    state.target_path = target.clone();
    let Some(path) = target else {
        if force {
            state.status_note = Some("No snapshot found".to_string());
            return true;
        }
        return false;
    };
    let mut changed = false;
    let stamp = file_stamp(&path);
    if force || stamp != *last_stamp {
        *last_stamp = stamp;
        match load_snapshot(&path) {
            Ok(snap) => {
                state.set_snapshot(snap);
                if force {
                    state.status_note = Some("Refreshed".to_string());
                }
            }
            Err(err) => {
                if path.exists() || force {
                    state.set_error(err);
                }
            }
        }
        changed = true;
    }
    if let Some(snap) = &state.snapshot {
        if let Some(session_path) =
            find_session_file_for_source(&snap.source, &snap.cwd, &snap.session_id)
        {
            let bstamp = file_stamp(&session_path);
            if force || bstamp != *last_brief_stamp {
                *last_brief_stamp = bstamp;
                state.brief = load_session_brief(&session_path);
                let known_ids: HashSet<String> = snap
                    .turns
                    .iter()
                    .filter(|t| !t.id.is_empty())
                    .map(|t| t.id.clone())
                    .collect();
                state.turn_diffs = load_session_turn_diffs(&session_path, &known_ids);
                changed = true;
            }
        }
    }
    changed
}

fn apply_msg(
    args: &CliArgs,
    state: &mut AppState,
    last_stamp: &mut Option<FileStamp>,
    last_brief_stamp: &mut Option<FileStamp>,
    msg: Msg,
) -> Option<RevealAt> {
    match msg {
        Msg::SelectTab(tab) => {
            state.tab = tab;
            state.selected_file = None;
            state.ensure_selection();
            if tab == FilterTab::Files {
                state.auto_select_first_file();
            }
            Some(RevealAt::Nearest)
        }
        Msg::SelectTurn(id) => {
            if state.selected_id.as_deref() != Some(id.as_str()) {
                state.selected_id = Some(id);
                state.selected_file = None;
                if state.tab == FilterTab::Files {
                    state.auto_select_first_file();
                }
            }
            None
        }
        Msg::SelectFile(turn_row_id, path) => {
            state.select_file(turn_row_id, path);
            None
        }
        Msg::CycleDiff => {
            state.cycle_diff();
            Some(RevealAt::Nearest)
        }
        Msg::OpenFile(path) => {
            state.open_file(&path);
            None
        }
        Msg::ToggleCompact => {
            state.compact = !state.compact;
            None
        }
        Msg::ToggleOrder => {
            state.newest_first = !state.newest_first;
            state.select_boundary(state.newest_first);
            state.status_note = Some(if state.newest_first {
                "Newest first".to_string()
            } else {
                "Auto-scroll to latest".to_string()
            });
            Some(if state.newest_first {
                RevealAt::Start
            } else {
                RevealAt::End
            })
        }
        Msg::TogglePrompt => {
            state.show_prompt = !state.show_prompt;
            Some(RevealAt::Nearest)
        }
        Msg::FocusPi => {
            state.focus_pi();
            None
        }
        Msg::Refresh => {
            reload_if_changed(args, state, last_stamp, last_brief_stamp, true);
            None
        }
    }
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args = parse_args().map_err(|e| {
        eprintln!("error: {e}");
        e
    })?;
    if args.help {
        print_help();
        return Ok(());
    }

    let mut state = AppState::new(resolve_target(&args));
    let mut last_stamp = None;
    let mut last_brief_stamp = None;
    reload_if_changed(&args, &mut state, &mut last_stamp, &mut last_brief_stamp, true);

    if args.plain {
        print!("{}", render_plain(&state, 100));
        return Ok(());
    }

    let Some(mut session) = Session::connect(Options::new().app("pi-outline-tsp"))? else {
        print!("{}", render_plain(&state, 100));
        return Ok(());
    };

    let cols = if session.caps().cols > 0 {
        session.caps().cols as usize
    } else {
        80
    };
    state.set_cols(cols);
    state.set_reduce_motion(session.caps().reduce_motion);

    let sf = session.open(
        SurfaceOptions::inline()
            .title("Outline")
            .font(Font::Sans)
            .closable(true)
            .keep(false),
    )?;
    session.stylesheet(sf, "chrome", Some(CHROME_CSS))?;
    session.render(sf, state.view())?;

    let mut next_poll = Instant::now() + POLL_INTERVAL;
    loop {
        let wait = next_poll.saturating_duration_since(Instant::now());
        let mut reveal: Option<RevealAt> = None;
        let changed = match session.next(Some(wait))? {
            None => {
                next_poll = Instant::now() + POLL_INTERVAL;
                reload_if_changed(&args, &mut state, &mut last_stamp, &mut last_brief_stamp, false)
            }
            Some(Input::Msg(msg, _)) => {
                reveal = apply_msg(&args, &mut state, &mut last_stamp, &mut last_brief_stamp, msg);
                true
            }
            Some(Input::Key(key)) => {
                if key.is("escape") || key.is("q") || key.is("ctrl+c") {
                    break;
                } else if key.is("tab") || key.is("]") {
                    let next_tab = state.tab.turn(false);
                    reveal = apply_msg(
                        &args,
                        &mut state,
                        &mut last_stamp,
                        &mut last_brief_stamp,
                        Msg::SelectTab(next_tab),
                    );
                    true
                } else if key.is("shift+tab") || key.is("[") {
                    let prev_tab = state.tab.turn(true);
                    reveal = apply_msg(
                        &args,
                        &mut state,
                        &mut last_stamp,
                        &mut last_brief_stamp,
                        Msg::SelectTab(prev_tab),
                    );
                    true
                } else if key.is("up") || key.is("k") {
                    state.move_selection(-1);
                    reveal = Some(RevealAt::Nearest);
                    true
                } else if key.is("down") || key.is("j") {
                    state.move_selection(1);
                    reveal = Some(RevealAt::Nearest);
                    true
                } else if key.is("home") || key.is("g") {
                    state.select_boundary(true);
                    reveal = Some(RevealAt::Start);
                    true
                } else if key.is("end") || key.is("shift+g") {
                    state.select_boundary(false);
                    reveal = Some(RevealAt::End);
                    true
                } else if key.is("c") {
                    reveal = apply_msg(
                        &args,
                        &mut state,
                        &mut last_stamp,
                        &mut last_brief_stamp,
                        Msg::ToggleCompact,
                    );
                    true
                } else if key.is("s") {
                    reveal = apply_msg(
                        &args,
                        &mut state,
                        &mut last_stamp,
                        &mut last_brief_stamp,
                        Msg::ToggleOrder,
                    );
                    true
                } else if key.is("d") {
                    reveal = apply_msg(
                        &args,
                        &mut state,
                        &mut last_stamp,
                        &mut last_brief_stamp,
                        Msg::CycleDiff,
                    );
                    true
                } else if key.is("o") {
                    if let Some(path) = state.selected_file.clone() {
                        reveal = apply_msg(
                            &args,
                            &mut state,
                            &mut last_stamp,
                            &mut last_brief_stamp,
                            Msg::OpenFile(path),
                        );
                        true
                    } else {
                        false
                    }
                } else if key.is("p") {
                    reveal = apply_msg(
                        &args,
                        &mut state,
                        &mut last_stamp,
                        &mut last_brief_stamp,
                        Msg::TogglePrompt,
                    );
                    true
                } else if key.is("f") {
                    reveal = apply_msg(
                        &args,
                        &mut state,
                        &mut last_stamp,
                        &mut last_brief_stamp,
                        Msg::FocusPi,
                    );
                    true
                } else if key.is("r") {
                    reveal = apply_msg(
                        &args,
                        &mut state,
                        &mut last_stamp,
                        &mut last_brief_stamp,
                        Msg::Refresh,
                    );
                    true
                } else {
                    false
                }
            }
            Some(Input::Event(Event::Resize(r))) => {
                state.set_cols(r.cols as usize);
                true
            }
            Some(Input::Event(Event::Motion(m))) => {
                state.set_reduce_motion(m.reduce);
                true
            }
            Some(Input::Event(_) | Input::Clipboard(_)) => false,
        };
        if changed {
            session.render(sf, state.view())?;
            if let Some(at) = reveal {
                if let Some(id) = state.selected_card_node_id() {
                    let _ = session.reveal(sf, &id, at);
                }
            }
        }
    }

    session.close()?;
    Ok(())
}

use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Command;

use tern_sdk::{
    spans,
    ui::{self, ButtonSize, DiffMode, Node, Size, TabsVariant, Text, Tone, Transition, View},
};

use crate::model::{FileChange, FilterTab, OutlineTurn, SessionBrief, TernOutlineSnapshot};

#[derive(Clone, Debug)]
pub enum Msg {
    SelectTab(FilterTab),
    SelectTurn(String),
    SelectFile(String, String),
    CycleDiff,
    OpenFile(String),
    ToggleCompact,
    ToggleOrder,
    TogglePrompt,
    FocusPi,
    Refresh,
}

#[derive(Debug)]
pub struct AppState {
    pub target_path: Option<PathBuf>,
    pub snapshot: Option<TernOutlineSnapshot>,
    pub brief: Option<SessionBrief>,
    pub turn_diffs: HashMap<String, Vec<FileChange>>,
    pub selected_file: Option<String>,
    pub error: Option<String>,
    pub tab: FilterTab,
    pub selected_id: Option<String>,
    pub compact: bool,
    pub newest_first: bool,
    pub show_prompt: bool,
    pub status_note: Option<String>,
    pub cols: usize,
    pub reduce_motion: bool,
}

impl AppState {
    pub fn new(target_path: Option<PathBuf>) -> Self {
        Self {
            target_path,
            snapshot: None,
            brief: None,
            turn_diffs: HashMap::new(),
            selected_file: None,
            error: None,
            tab: FilterTab::All,
            selected_id: None,
            compact: false,
            newest_first: false,
            show_prompt: false,
            status_note: None,
            cols: 80,
            reduce_motion: false,
        }
    }

    pub fn set_cols(&mut self, cols: usize) {
        if cols > 0 {
            self.cols = cols;
        }
    }

    pub fn set_reduce_motion(&mut self, reduce: bool) {
        self.reduce_motion = reduce;
    }

    pub fn set_snapshot(&mut self, snap: TernOutlineSnapshot) {
        self.error = None;
        self.snapshot = Some(snap);
        self.ensure_selection();
    }

    pub fn set_error(&mut self, err: String) {
        self.error = Some(err);
    }

    pub fn visible_turns(&self) -> Vec<&OutlineTurn> {
        let mut turns = self
            .snapshot
            .as_ref()
            .map(|s| s.filtered_turns(self.tab))
            .unwrap_or_default();
        if self.newest_first {
            turns.reverse();
        }
        turns
    }

    pub fn ensure_selection(&mut self) {
        let ids: Vec<String> = self.visible_turns().iter().map(|t| t.row_id()).collect();
        if let Some(cur) = &self.selected_id {
            if ids.iter().any(|id| id == cur) {
                return;
            }
        }
        self.selected_id = if self.newest_first {
            ids.first().cloned()
        } else {
            ids.last().cloned()
        };
    }

    pub fn selected_turn(&self) -> Option<&OutlineTurn> {
        let turns = self.visible_turns();
        if let Some(id) = &self.selected_id {
            if let Some(found) = turns.iter().find(|t| &t.row_id() == id) {
                return Some(*found);
            }
        }
        if self.newest_first {
            turns.first().copied()
        } else {
            turns.last().copied()
        }
    }

    pub fn selected_card_node_id(&self) -> Option<String> {
        self.selected_turn()
            .map(|t| format!("main.body.stream.card_{}", t.row_id()))
    }

    pub fn select_boundary(&mut self, first: bool) {
        let ids: Vec<String> = self.visible_turns().iter().map(|t| t.row_id()).collect();
        let target = if first { ids.first() } else { ids.last() };
        if let Some(id) = target {
            if self.selected_id.as_deref() != Some(id.as_str()) {
                self.selected_id = Some(id.clone());
                self.selected_file = None;
                if self.tab == FilterTab::Files {
                    self.auto_select_first_file();
                }
            }
        }
    }

    pub fn move_selection(&mut self, delta: isize) {
        let ids: Vec<String> = self.visible_turns().iter().map(|t| t.row_id()).collect();
        if ids.is_empty() {
            self.selected_id = None;
            self.selected_file = None;
            return;
        }
        let cur = self
            .selected_id
            .as_ref()
            .and_then(|id| ids.iter().position(|x| x == id))
            .unwrap_or(ids.len() - 1);
        let next = (cur as isize + delta).clamp(0, ids.len() as isize - 1) as usize;
        if self.selected_id.as_deref() != Some(ids[next].as_str()) {
            self.selected_id = Some(ids[next].clone());
            self.selected_file = None;
            if self.tab == FilterTab::Files {
                self.auto_select_first_file();
            }
        }
    }

    pub fn current_turn_changes(&self) -> &[FileChange] {
        let Some(turn) = self.selected_turn() else {
            return &[];
        };
        if turn.id.is_empty() {
            return &[];
        }
        self.turn_diffs
            .get(&turn.id)
            .map(Vec::as_slice)
            .unwrap_or(&[])
    }

    pub fn auto_select_first_file(&mut self) {
        self.selected_file = self.current_turn_changes().first().map(|c| c.path.clone());
    }

    pub fn select_file(&mut self, turn_row_id: String, path: String) {
        if self.selected_id.as_deref() == Some(turn_row_id.as_str())
            && self.selected_file.as_deref() == Some(path.as_str())
        {
            self.selected_file = None;
        } else {
            self.selected_id = Some(turn_row_id);
            self.selected_file = Some(path);
        }
    }

    pub fn cycle_diff(&mut self) {
        let paths: Vec<String> = self
            .current_turn_changes()
            .iter()
            .map(|c| c.path.clone())
            .collect();
        if paths.is_empty() {
            self.status_note = Some("No captured diffs on this turn".to_string());
            return;
        }
        let next = match &self.selected_file {
            None => paths[0].clone(),
            Some(cur) => {
                let idx = paths.iter().position(|p| p == cur).unwrap_or(0);
                paths[(idx + 1) % paths.len()].clone()
            }
        };
        self.selected_file = Some(next);
    }

    pub fn open_file(&mut self, path: &str) {
        match Command::new("tern")
            .args(["open", "--preview", path])
            .status()
        {
            Ok(status) if status.success() => {
                self.status_note = Some(format!("Opened {path}"));
            }
            Ok(status) => {
                self.status_note = Some(format!("tern open exited {status}"));
            }
            Err(e) => {
                self.status_note = Some(format!("tern open failed: {e}"));
            }
        }
    }

    pub fn focus_pi(&mut self) {
        let Some(pane) = self
            .snapshot
            .as_ref()
            .map(|s| s.pane.trim().to_string())
            .filter(|s| !s.is_empty())
        else {
            self.status_note = Some("No Pi pane id in snapshot".to_string());
            return;
        };
        match Command::new("tern").args(["focus", &pane]).status() {
            Ok(status) if status.success() => {
                self.status_note = Some(format!("Focused pane {pane}"));
            }
            Ok(status) => {
                self.status_note = Some(format!("tern focus exited {status}"));
            }
            Err(e) => {
                self.status_note = Some(format!("tern focus failed: {e}"));
            }
        }
    }

    pub fn view(&self) -> View<Msg> {
        let mut header = ui::col()
            .key("header")
            .role("outline.header")
            .gap("xs")
            .child(self.head_row());

        let mut body_children: Vec<Node<Msg>> = Vec::new();
        let body_role: String;

        if let Some(snap) = &self.snapshot {
            let mut extra_lines: usize = 0;
            let has_timing = !snap.timing.is_empty();
            if has_timing {
                header = header.child(
                    ui::text(ui::span(snap.timing.clone()).style("muted")).key("timing_line"),
                );
                extra_lines += wrapped_lines(snap.timing.chars().count(), self.cols);
            }
            if let Some((goal, goal_lines)) = self.goal_strip(snap) {
                header = header.child(goal);
                extra_lines += goal_lines;
            }
            header = header.child(self.filter_tabs(snap));
            body_role = format!("outline.body.e{}", extra_lines.min(7));

            if let Some(err) = &self.error {
                body_children.push(
                    ui::card()
                        .key("err")
                        .tone(Tone::Error)
                        .head("Snapshot error")
                        .child(ui::text(err.clone()).key("m"))
                        .into(),
                );
            }
            body_children.push(self.card_stream(snap));
        } else if let Some(err) = &self.error {
            body_role = "outline.body.minimal".to_string();
            body_children.push(
                ui::card()
                    .key("err")
                    .tone(Tone::Error)
                    .head("Waiting for snapshot")
                    .child(ui::text(err.clone()).key("m"))
                    .into(),
            );
        } else {
            body_role = "outline.body.minimal".to_string();
            let waiting_msg = self
                .target_path
                .as_ref()
                .map(|p| format!("Watching {}", p.display()))
                .unwrap_or_else(|| "Looking for an active Pi outline snapshot…".to_string());
            body_children.push(
                ui::card()
                    .key("loading")
                    .head("Waiting for Pi session")
                    .child(ui::text(waiting_msg).key("m"))
                    .into(),
            );
        }

        let body = ui::col()
            .key("body")
            .role(body_role)
            .gap("sm")
            .children(body_children);

        View::new()
            .main([body])
            .dock([self.dock_bar()])
            .layer([header])
    }

    fn head_row(&self) -> ui::Row<Msg> {
        let title_text = match &self.snapshot {
            Some(s) => format!("Outline ({})", s.count),
            None => "Outline".to_string(),
        };
        let title = ui::text(ui::span(title_text).style("title")).key("title");

        let controls = ui::row()
            .key("controls")
            .gap("sm")
            .align("center")
            .child(
                ui::button(if self.newest_first { "↑" } else { "↓" })
                    .key("order")
                    .variant("quiet")
                    .size(ButtonSize::Sm)
                    .keys(["s"])
                    .on_click(Msg::ToggleOrder),
            )
            .child(
                ui::button(if self.compact { "Expand" } else { "Compact" })
                    .key("compact")
                    .variant("quiet")
                    .size(ButtonSize::Sm)
                    .keys(["c"])
                    .on_click(Msg::ToggleCompact),
            )
            .child(
                ui::button("Focus")
                    .key("focus")
                    .variant("primary")
                    .size(ButtonSize::Sm)
                    .keys(["f"])
                    .on_click(Msg::FocusPi),
            );

        ui::row()
            .key("head")
            .justify("between")
            .align("center")
            .child(title)
            .child(controls)
    }

    fn goal_strip(&self, snap: &TernOutlineSnapshot) -> Option<(Node<Msg>, usize)> {
        let (goal_text, now, waiting) = if let Some(b) = &self.brief {
            let goal = if !b.goal.trim().is_empty() {
                b.goal.trim().to_string()
            } else {
                b.topic.trim().to_string()
            };
            (
                goal,
                b.now.trim().to_string(),
                b.waiting_on
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string),
            )
        } else {
            let fallback = snap
                .turns
                .first()
                .map(|t| t.prompt.trim())
                .filter(|s| !s.is_empty())
                .map(|s| truncate_chars(s, 160))?;
            (fallback, String::new(), None)
        };

        let mut lines = wrapped_lines("Goal: ".len() + goal_text.chars().count(), self.cols);
        let mut col = ui::col().key("goal_strip").gap("xs").child(
            ui::text(spans![
                ui::span("Goal: ").style("strong"),
                ui::span(goal_text),
            ])
            .key("goal_text"),
        );
        if let Some(w) = waiting {
            lines += wrapped_lines("Waiting: ".len() + w.chars().count(), self.cols);
            col = col.child(
                ui::text(spans![
                    ui::span("Waiting: ").style("strong"),
                    ui::span(w).style("muted"),
                ])
                .key("goal_waiting"),
            );
        } else if !now.is_empty() && !self.compact {
            lines += wrapped_lines("Now: ".len() + now.chars().count(), self.cols);
            col = col.child(
                ui::text(ui::span(format!("Now: {now}")).style("muted")).key("goal_now"),
            );
        }
        Some((col.into(), lines))
    }

    fn filter_tabs(&self, snap: &TernOutlineSnapshot) -> ui::Tabs<Msg> {
        let all_n = snap.turns.len();
        let err_n = snap.filtered_turns(FilterTab::Errors).len();
        let file_n = snap.filtered_turns(FilterTab::Files).len();

        ui::tabs()
            .key("tabs")
            .variant(TabsVariant::Segmented)
            .active(self.tab.id())
            .tab(FilterTab::All.id(), format!("All {all_n}"))
            .tab(FilterTab::Errors.id(), format!("Errors {err_n}"))
            .tab(FilterTab::Files.id(), format!("Files {file_n}"))
            .on_select(|id| Msg::SelectTab(FilterTab::from_id(id).unwrap_or(FilterTab::All)))
    }

    fn card_stream(&self, snap: &TernOutlineSnapshot) -> Node<Msg> {
        let transition_ms = if self.reduce_motion { 0.0 } else { 200.0 };
        let mut stream = ui::col()
            .key("stream")
            .gap("sm")
            .transition(Transition::Layout)
            .transition_ms(transition_ms);

        let turns = self.visible_turns();
        if turns.is_empty() {
            let msg = match self.tab {
                FilterTab::All => "No turns recorded yet.",
                FilterTab::Errors => "No turns with errors.",
                FilterTab::Files => "No turns touched files.",
            };
            return stream
                .child(
                    ui::card()
                        .key("empty")
                        .motion_key("empty")
                        .head("Nothing here")
                        .child(ui::text(msg).key("m")),
                )
                .into();
        }

        let max_ms = snap
            .turns
            .iter()
            .map(|t| t.dur_ms)
            .max()
            .unwrap_or(0)
            .max(1000) as f64;
        let selected_id = self.selected_turn().map(|t| t.row_id());

        for turn in turns {
            let rid = turn.row_id();
            if !turn.gap.is_empty() {
                stream = stream.child(
                    ui::row()
                        .key(format!("gap_{rid}"))
                        .motion_key(format!("gap-{rid}"))
                        .justify("center")
                        .child(
                            ui::text(ui::span(format!("── {} later ──", turn.gap)).style("muted"))
                                .key("g"),
                        ),
                );
            }

            let is_sel = selected_id.as_deref() == Some(rid.as_str());
            let topic_max = if self.cols >= 80 { 52 } else { 32 };
            let topic = if turn.topic.is_empty() {
                "Turn".to_string()
            } else {
                truncate_chars(&turn.topic, topic_max)
            };

            let mut card = ui::card()
                .key(format!("card_{rid}"))
                .motion_key(format!("turn-{rid}"))
                .head(format!("{}  {topic}", turn.i))
                .end(
                    ui::button(if is_sel { "●" } else { "○" })
                        .key("sel")
                        .size(ButtonSize::Sm)
                        .variant("quiet")
                        .on_click(Msg::SelectTurn(rid.clone())),
                );

            if turn.has_any_error() {
                card = card.tone(Tone::Error);
            } else if is_sel {
                card = card.tone(Tone::Accent);
            }

            card = card
                .child(turn_meta_badges(turn, &rid))
                .child(
                    ui::meter()
                        .key(format!("m_{rid}"))
                        .value(dur_ratio(turn, max_ms))
                        .size(Size::Sm),
                );

            if !self.compact && !turn.bullets.is_empty() {
                let md = turn
                    .bullets
                    .iter()
                    .map(|b| format!("- {b}"))
                    .collect::<Vec<_>>()
                    .join("\n");
                card = card.child(ui::md(md).key(format!("b_{rid}")));
            }

            let changes = self
                .turn_diffs
                .get(&turn.id)
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            if !changes.is_empty() && (is_sel || !self.compact) {
                let mut chips = ui::row().key(format!("chips_{rid}")).gap("sm").wrap(true);
                for c in changes.iter().take(12) {
                    let is_file_sel = is_sel && self.selected_file.as_deref() == Some(c.path.as_str());
                    let label = format!("{} +{} -{}", c.name, c.added, c.removed);
                    let mut btn = ui::button(label)
                        .key(format!("fc_{rid}_{}", c.path))
                        .size(ButtonSize::Sm)
                        .variant(if is_file_sel { "primary" } else { "quiet" })
                        .on_click(Msg::SelectFile(rid.clone(), c.path.clone()));
                    if is_file_sel {
                        btn = btn.on(true);
                    }
                    chips = chips.child(btn);
                }
                card = card.child(chips);

                if is_sel {
                    if let Some(active) = self
                        .selected_file
                        .as_deref()
                        .and_then(|p| changes.iter().find(|c| c.path == p))
                    {
                        card = card
                            .child(
                                ui::row()
                                    .key(format!("dhead_{rid}"))
                                    .justify("between")
                                    .align("center")
                                    .child(
                                        ui::text(ui::span(active.path.clone()).style("muted"))
                                            .key("p"),
                                    )
                                    .child(
                                        ui::button("Open")
                                            .key(format!("open_{rid}"))
                                            .size(ButtonSize::Sm)
                                            .variant("quiet")
                                            .keys(["o"])
                                            .on_click(Msg::OpenFile(active.path.clone())),
                                    ),
                            )
                            .child(
                                ui::diff()
                                    .key(format!("diff_{rid}"))
                                    .path(active.path.clone())
                                    .mode(DiffMode::Unified)
                                    .text(active.patch.clone()),
                            );
                    }
                }
            } else if !self.compact && !turn.files.is_empty() {
                let files_md = turn
                    .files
                    .iter()
                    .take(10)
                    .map(|f| format!("- `{f}`"))
                    .collect::<Vec<_>>()
                    .join("\n");
                card = card.child(ui::md(files_md).key(format!("files_{rid}")));
            }

            if is_sel && !turn.tool_errors.is_empty() {
                let mut errs = String::new();
                for e in turn.tool_errors.iter().take(6) {
                    errs.push_str(&format!("- **{}**: {}\n", e.tool, e.snippet));
                }
                card = card
                    .child(ui::text(ui::span("Tool errors").style("strong")).key("eh"))
                    .child(ui::md(errs).key("errs"));
            }

            if is_sel && self.show_prompt {
                let prompt = if turn.prompt.is_empty() {
                    "(no prompt)".to_string()
                } else {
                    turn.prompt.clone()
                };
                card = card
                    .child(ui::text(ui::span("Prompt").style("strong")).key("ph"))
                    .child(ui::md(prompt).key("pr"));
                if !turn.response.is_empty() {
                    card = card
                        .child(ui::text(ui::span("Response").style("strong")).key("rh"))
                        .child(ui::md(truncate_chars(&turn.response, 1500)).key("rs"));
                }
            }

            stream = stream.child(card);
        }

        stream.into()
    }

    fn dock_bar(&self) -> Node<Msg> {
        let mut parts = vec![
            ui::span("↑/↓").style("key"),
            ui::span(" move  ").style("muted"),
            ui::span("Tab").style("key"),
            ui::span(" filter  ").style("muted"),
            ui::span("c").style("key"),
            ui::span(" compact  ").style("muted"),
            ui::span("s").style("key"),
            ui::span(" order  ").style("muted"),
            ui::span("d").style("key"),
            ui::span(" diff  ").style("muted"),
            ui::span("o").style("key"),
            ui::span(" open  ").style("muted"),
            ui::span("p").style("key"),
            ui::span(" prompt  ").style("muted"),
            ui::span("f").style("key"),
            ui::span(" focus  ").style("muted"),
            ui::span("q").style("key"),
            ui::span(" quit").style("muted"),
        ];
        if let Some(note) = &self.status_note {
            parts.push(ui::span("  ·  ").style("muted"));
            parts.push(ui::span(note.clone()).style("muted"));
        }
        ui::text(Text::Spans(parts)).key("legend").into()
    }
}

fn turn_meta_badges(turn: &OutlineTurn, key_prefix: &str) -> ui::Row<Msg> {
    let mut row = ui::row()
        .key(format!("meta_{key_prefix}"))
        .gap("sm")
        .wrap(true)
        .align("center");
    if turn.tools > 0 {
        row = row.child(
            ui::badge(format!("{}t", turn.tools))
                .key("t")
                .tone(if turn.has_any_error() {
                    Tone::Error
                } else {
                    Tone::Neutral
                }),
        );
    }
    if !turn.files.is_empty() {
        row = row.child(
            ui::badge(format!("{}f", turn.files.len()))
                .key("f")
                .tone(Tone::Accent),
        );
    }
    if !turn.dur.is_empty() {
        row = row.child(ui::badge(turn.dur.clone()).key("d").tone(Tone::Warning));
    }
    let cost_tok = [turn.tok.as_str(), turn.cache.as_str(), turn.cost.as_str()]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" · ");
    if !cost_tok.is_empty() {
        row = row.child(ui::badge(cost_tok).key("c").tone(Tone::Success));
    }
    if !turn.time.is_empty() {
        row = row.child(ui::text(ui::span(turn.time.clone()).style("muted")).key("tm"));
    }
    row
}

fn dur_ratio(turn: &OutlineTurn, max_ms: f64) -> f64 {
    if turn.dur_ms == 0 {
        0.0
    } else {
        (turn.dur_ms as f64 / max_ms).clamp(0.04, 1.0)
    }
}

fn wrapped_lines(chars: usize, cols: usize) -> usize {
    let width = cols.max(32);
    chars.max(1).div_ceil(width).clamp(1, 3)
}

fn truncate_chars(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        return s.to_string();
    }
    let mut out: String = s.chars().take(max).collect();
    out.push('…');
    out
}

pub fn render_plain(state: &AppState, width: usize) -> String {
    state.view().plain(width)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tern_sdk::reconcile::Doc;

    fn sample_snapshot() -> TernOutlineSnapshot {
        serde_json::from_str(
            r#"{
                "v": 1,
                "pane": "27",
                "sessionId": "s1",
                "cwd": "/tmp",
                "count": 2,
                "turns": [
                    { "i": 1, "id": "u1", "topic": "First", "bullets": [] },
                    { "i": 2, "id": "u2", "topic": "Second", "bullets": [] }
                ]
            }"#,
        )
        .unwrap()
    }

    #[test]
    fn card_stream_uses_layout_transition_motion_keys_and_respects_reduced_motion() {
        let mut state = AppState::new(None);
        state.set_snapshot(sample_snapshot());

        let doc = Doc::from_view(state.view()).unwrap();
        let main = doc.regions()[0].as_ref().unwrap();
        let body = main
            .children()
            .iter()
            .find(|n| n.id() == "main.body")
            .expect("body container in main");
        let stream = body
            .children()
            .iter()
            .find(|n| n.id() == "main.body.stream")
            .expect("stream container in main.body");
        assert_eq!(stream.props()["transition"], serde_json::json!("layout"));
        assert_eq!(stream.props()["transitionMs"], serde_json::json!(200.0));

        let layer = doc.regions()[2].as_ref().unwrap();
        let header = layer
            .children()
            .iter()
            .find(|n| n.id() == "layer.header")
            .expect("fixed header in layer");
        assert_eq!(header.props()["role"], serde_json::json!("outline.header"));

        let card_ids: Vec<&str> = stream.children().iter().map(|n| n.id()).collect();
        assert_eq!(
            card_ids,
            vec!["main.body.stream.card_u1", "main.body.stream.card_u2"]
        );
        let motion_keys: Vec<&serde_json::Value> = stream
            .children()
            .iter()
            .map(|n| &n.props()["motionKey"])
            .collect();
        assert_eq!(
            motion_keys,
            vec![&serde_json::json!("turn-u1"), &serde_json::json!("turn-u2")]
        );
        assert_eq!(
            state.selected_card_node_id().as_deref(),
            Some("main.body.stream.card_u2")
        );

        state.set_reduce_motion(true);
        let reduced_doc = Doc::from_view(state.view()).unwrap();
        let reduced_stream = reduced_doc.regions()[0]
            .as_ref()
            .unwrap()
            .children()
            .iter()
            .find(|n| n.id() == "main.body")
            .unwrap()
            .children()
            .iter()
            .find(|n| n.id() == "main.body.stream")
            .unwrap();
        assert_eq!(
            reduced_stream.props()["transitionMs"],
            serde_json::json!(0.0)
        );
    }
}

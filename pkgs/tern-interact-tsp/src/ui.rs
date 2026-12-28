use std::io::Write;
use std::process::{Command, Stdio};
use std::time::Duration;

use serde_json::{json, Value};
use tern_sdk::{
    ui::{
        self, ButtonSize, ButtonVariant, InputVariant, Node, OtpMask, OtpState, OtpVariant, Text,
        Tone, View,
    },
    Event, Font, Input, Options, Session, Surface, SurfaceOptions,
};

use crate::elevate::{
    decide_vault_sudo, local_hostname, probe_vault_sudo, reauthorize_vault_sudo, run_elevated_pam,
    run_elevated_with_vault, ElevatedRunResult, VaultSudoAuth,
};
use crate::gpg::{is_key_unlocked, unlock_gpg_key, SigningKeyInfo};
use crate::proxy::{
    format_decide_action_outcome, is_reauth_required_error, normalize_allowed_decisions,
};
use crate::queue::{load_request, write_response, InteractionKind, InteractionRequest, InteractionResponse};
use crate::secret::{build_secret_json_payload, format_shell_argv, SecretBuf};
use crate::vault::{
    exact_https_origin, normalize_profile, profile_label, resolve_vault_ctl_bin,
    resolve_vault_pair_bin, run_vault_ctl_call, run_vault_ctl_call_secret, run_vault_ctl_read,
    unlock_vault_admin_socket,
};
const MAX_ATTEMPTS: usize = 3;
const MAX_DISPLAY_TEXT_CHARS: usize = 200;

fn is_bidi_or_format_char(c: char) -> bool {
    matches!(
        c,
        '\u{00AD}'
            | '\u{061C}'
            | '\u{180E}'
            | '\u{200B}'..='\u{200F}'
            | '\u{202A}'..='\u{202E}'
            | '\u{2060}'..='\u{206F}'
            | '\u{FEFF}'
            | '\u{FFF9}'..='\u{FFFB}'
    )
}

pub(crate) fn clean_display_text(s: &str, max_chars: usize) -> String {
    let mut out = String::new();
    let mut count = 0usize;
    let mut prev_space = false;
    for raw in s.chars() {
        let c = match raw {
            '\t' | '\r' | '\n' | '\u{2028}' | '\u{2029}' => ' ',
            c if c.is_control() || is_bidi_or_format_char(c) => continue,
            c => c,
        };
        if c == ' ' {
            if out.is_empty() || prev_space {
                continue;
            }
            prev_space = true;
        } else {
            prev_space = false;
        }
        if count >= max_chars {
            break;
        }
        out.push(c);
        count += 1;
    }
    while out.ends_with(' ') {
        out.pop();
    }
    out
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SummaryStyle {
    Plain,
    CommandCards,
}

const DRAWER_CSS: &str = r#"
:root {
  --sf-pad: 10px 12px;
}
.ti-head {
  padding-bottom: 6px;
  border-bottom: 1px solid var(--l1);
}
.ti-cmd {
  padding: 6px 8px;
  border-radius: 6px;
  background: var(--bg-4);
  border: 1px solid var(--l2);
}
.ti-opt {
  padding: 6px 8px;
  border-radius: 6px;
  border: 1px solid var(--l1);
}
.ti-opt.sel {
  border-color: var(--accent);
  background: color-mix(in srgb, var(--accent) 12%, transparent);
}
"#;

#[allow(dead_code)]
#[derive(Clone, Debug)]
enum Msg {
    SelectOption(usize),
    ActivateOption(usize),
    FocusField(usize),
    ToggleReveal(usize),
    ToggleOtpMode,
    Submit,
    Cancel,
    FallbackPam,
}

#[derive(Clone, Debug)]
struct SelectOption {
    value: String,
    label: String,
    detail: Option<String>,
    variant: Option<ButtonVariant>,
}

struct FormField {
    key: String,
    label: String,
    placeholder: String,
    hint: Option<String>,
    required: bool,
    secret: bool,
    reveal: bool,
    value: SecretBuf,
}

impl FormField {
    fn plain(key: &str, label: &str, default_val: &str, required: bool) -> Self {
        Self {
            key: key.to_string(),
            label: label.to_string(),
            placeholder: String::new(),
            hint: None,
            required,
            secret: false,
            reveal: false,
            value: SecretBuf::from_string(default_val.to_string()),
        }
    }

    fn secret_field(key: &str, label: &str, placeholder: &str, required: bool) -> Self {
        Self {
            key: key.to_string(),
            label: label.to_string(),
            placeholder: placeholder.to_string(),
            hint: None,
            required,
            secret: true,
            reveal: false,
            value: SecretBuf::new(),
        }
    }

    fn push_str(&mut self, s: &str) {
        let clean: String = s.chars().filter(|&c| c != '\n' && c != '\r').collect();
        self.value.push_str(&clean);
    }

    fn pop_char(&mut self) {
        let mut s = self.value.as_str().to_string();
        s.pop();
        self.value.clear();
        self.value.push_str(&s);
    }

    fn clear(&mut self) {
        self.value.clear();
    }

    fn utf16_len(&self) -> usize {
        self.value.as_str().encode_utf16().count()
    }
}

struct OscBlockedGuard {
    id: String,
    active: bool,
}

impl OscBlockedGuard {
    fn enter(id: &str, kind: &str, title: &str, msg: &str) -> Self {
        let t_b64 = base64_encode(title.as_bytes());
        let m_b64 = base64_encode(msg.as_bytes());
        let mut stdout = std::io::stdout();
        let _ = write!(
            stdout,
            "\x1b]7501;state=blocked:id=tern-interact-{id}:kind={kind}:title={t_b64}:msg={m_b64}\x1b\\"
        );
        let _ = stdout.flush();
        Self {
            id: id.to_string(),
            active: true,
        }
    }
}

impl Drop for OscBlockedGuard {
    fn drop(&mut self) {
        if self.active {
            let mut stdout = std::io::stdout();
            let _ = write!(stdout, "\x1b]7501;state=clear:id=tern-interact-{}\x1b\\", self.id);
            let _ = stdout.flush();
        }
    }
}

fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = chunk.get(1).copied().unwrap_or(0) as u32;
        let b2 = chunk.get(2).copied().unwrap_or(0) as u32;
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((n >> 6) & 63) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(n & 63) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

struct ResponseGuard {
    id: String,
    written: bool,
}

impl ResponseGuard {
    fn new(id: String) -> Self {
        Self { id, written: false }
    }

    fn finish(&mut self, resp: InteractionResponse) -> Result<(), String> {
        self.written = true;
        write_response(&resp)
    }
}

impl Drop for ResponseGuard {
    fn drop(&mut self) {
        if !self.written {
            let _ = write_response(&InteractionResponse {
                id: self.id.clone(),
                ok: false,
                cancelled: true,
                text: "Interaction cancelled.".to_string(),
                error: Some("Interaction cancelled.".to_string()),
                data: json!({ "status": "cancelled" }),
            });
        }
    }
}

struct TspHost {
    session: Session<Msg>,
    sf: Surface,
}

impl TspHost {
    fn open(title: &str) -> Result<Self, String> {
        let Some(mut session) = Session::connect(Options::new().app("tern-interact-tsp"))
            .map_err(|e| format!("TSP connect failed: {e}"))?
        else {
            return Err("Terminal does not support Tern Surface Protocol (TSP).".to_string());
        };
        let sf = session
            .open(
                SurfaceOptions::inline()
                    .title(title)
                    .font(Font::Sans)
                    .closable(true)
                    .keep(false),
            )
            .map_err(|e| format!("TSP open failed: {e}"))?;
        let _ = session.stylesheet(sf, "drawer", Some(DRAWER_CSS));
        Ok(Self { session, sf })
    }

    fn render(&mut self, view: View<Msg>) -> Result<(), String> {
        self.session
            .render(self.sf, view)
            .map_err(|e| format!("TSP render failed: {e}"))
    }

    fn focus(&mut self, id: Option<&str>) {
        let _ = self.session.focus(self.sf, id);
    }

    fn close(self) {
        let _ = self.session.close();
    }

    fn prompt_select(
        &mut self,
        badge: &str,
        title: &str,
        summary_lines: &[String],
        options: &[SelectOption],
        error: Option<&str>,
    ) -> Result<Option<String>, String> {
        self.prompt_select_with_style(
            badge,
            title,
            summary_lines,
            options,
            error,
            SummaryStyle::Plain,
            Tone::Warning,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn prompt_select_with_style(
        &mut self,
        badge: &str,
        title: &str,
        summary_lines: &[String],
        options: &[SelectOption],
        error: Option<&str>,
        summary_style: SummaryStyle,
        header_tone: Tone,
    ) -> Result<Option<String>, String> {
        let mut selected: usize = 0;
        self.focus(None);
        loop {
            let view = render_select_view_with_style(
                badge,
                title,
                summary_lines,
                options,
                selected,
                error,
                summary_style,
                header_tone.clone(),
            );
            self.render(view)?;
            match self
                .session
                .next(Some(Duration::from_millis(250)))
                .map_err(|e| format!("TSP input: {e}"))?
            {
                None => {}
                Some(Input::Msg(Msg::SelectOption(idx), _)) => {
                    if idx < options.len() {
                        selected = idx;
                    }
                }
                Some(Input::Msg(Msg::ActivateOption(idx), _)) => {
                    if let Some(opt) = options.get(idx) {
                        return Ok(Some(opt.value.clone()));
                    }
                }
                Some(Input::Msg(Msg::Submit, _)) => {
                    return Ok(options.get(selected).map(|o| o.value.clone()));
                }
                Some(Input::Msg(Msg::Cancel, _)) => return Ok(None),
                Some(Input::Msg(Msg::FallbackPam, _)) => return Ok(Some("__pam__".to_string())),
                Some(Input::Key(key)) => {
                    if key.is("escape") || key.is("ctrl+c") {
                        return Ok(None);
                    } else if key.is("enter") {
                        return Ok(options.get(selected).map(|o| o.value.clone()));
                    } else if key.is("up") || key.is("k") {
                        if !options.is_empty() {
                            selected = if selected == 0 {
                                options.len() - 1
                            } else {
                                selected - 1
                            };
                        }
                    } else if key.is("down") || key.is("j") {
                        if !options.is_empty() {
                            selected = (selected + 1) % options.len();
                        }
                    } else if let Some(ch) = key.typed().and_then(|t| t.chars().next()) {
                        if ('1'..='9').contains(&ch) {
                            let idx = (ch as usize) - ('1' as usize);
                            if let Some(opt) = options.get(idx) {
                                return Ok(Some(opt.value.clone()));
                            }
                        }
                    }
                }
                Some(Input::Event(Event::Resize(_)) | Input::Event(_) | Input::Clipboard(_)) => {}
                _ => {}
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn prompt_form(
        &mut self,
        badge: &str,
        title: &str,
        summary_lines: &[String],
        fields: &mut [FormField],
        submit_label: &str,
        secondary_action: Option<(&str, Msg)>,
        error: Option<&str>,
    ) -> Result<FormOutcome, String> {
        self.prompt_form_with_style(
            badge,
            title,
            summary_lines,
            fields,
            submit_label,
            secondary_action,
            error,
            SummaryStyle::Plain,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn prompt_form_with_style(
        &mut self,
        badge: &str,
        title: &str,
        summary_lines: &[String],
        fields: &mut [FormField],
        submit_label: &str,
        secondary_action: Option<(&str, Msg)>,
        error: Option<&str>,
        summary_style: SummaryStyle,
    ) -> Result<FormOutcome, String> {
        let mut focus_idx: usize = 0;
        let mut local_err: Option<String> = error.map(str::to_string);

        loop {
            let view = render_form_view_with_style(
                badge,
                title,
                summary_lines,
                fields,
                focus_idx,
                submit_label,
                secondary_action.as_ref().map(|(lbl, msg)| (*lbl, msg.clone())),
                local_err.as_deref(),
                summary_style,
            );
            self.render(view)?;
            if let Some(f) = fields.get(focus_idx) {
                let node_id = format!("main.form.f_{}.in_{}", f.key, f.key);
                self.focus(Some(&node_id));
            }
            match self
                .session
                .next(Some(Duration::from_millis(250)))
                .map_err(|e| format!("TSP input: {e}"))?
            {
                None => {}
                Some(Input::Msg(Msg::FocusField(idx), _)) => {
                    if idx < fields.len() {
                        focus_idx = idx;
                    }
                }
                Some(Input::Msg(Msg::ToggleReveal(idx), _)) => {
                    if let Some(f) = fields.get_mut(idx) {
                        if f.secret {
                            f.reveal = !f.reveal;
                        }
                    }
                }
                Some(Input::Msg(Msg::Cancel, _)) => return Ok(FormOutcome::Cancelled),
                Some(Input::Msg(Msg::FallbackPam, _)) => return Ok(FormOutcome::FallbackPam),
                Some(Input::Msg(Msg::Submit, _)) => {
                    if let Some(missing) = fields.iter().find(|f| f.required && f.value.is_empty())
                    {
                        local_err = Some(format!("{} is required.", missing.label));
                    } else {
                        return Ok(FormOutcome::Submitted);
                    }
                }
                Some(Input::Key(key)) => {
                    if key.is("escape") || key.is("ctrl+c") {
                        return Ok(FormOutcome::Cancelled);
                    } else if key.is("tab") || key.is("down") {
                        if !fields.is_empty() {
                            focus_idx = (focus_idx + 1) % fields.len();
                        }
                    } else if key.is("shift+tab") || key.is("up") {
                        if !fields.is_empty() {
                            focus_idx = if focus_idx == 0 {
                                fields.len() - 1
                            } else {
                                focus_idx - 1
                            };
                        }
                    } else if key.is("enter") {
                        if focus_idx + 1 < fields.len() {
                            focus_idx += 1;
                        } else if let Some(missing) =
                            fields.iter().find(|f| f.required && f.value.is_empty())
                        {
                            local_err = Some(format!("{} is required.", missing.label));
                        } else {
                            return Ok(FormOutcome::Submitted);
                        }
                    } else if key.is("backspace") {
                        if let Some(f) = fields.get_mut(focus_idx) {
                            f.pop_char();
                            local_err = None;
                        }
                    } else if key.is("ctrl+u") {
                        if let Some(f) = fields.get_mut(focus_idx) {
                            f.clear();
                            local_err = None;
                        }
                    } else if key.name == "paste" {
                        if let (Some(f), Some(txt)) = (fields.get_mut(focus_idx), key.text.as_deref()) {
                            f.push_str(txt);
                            local_err = None;
                        }
                    } else if let Some(txt) = key.typed() {
                        if let Some(f) = fields.get_mut(focus_idx) {
                            f.push_str(txt);
                            local_err = None;
                        }
                    }
                }
                Some(Input::Event(_) | Input::Clipboard(_)) => {}
                _ => {}
            }
        }
    }

    fn prompt_otp(
        &mut self,
        badge: &str,
        title: &str,
        summary_lines: &[String],
        error: Option<&str>,
    ) -> Result<Option<SecretBuf>, String> {
        let mut code = SecretBuf::new();
        let mut free_mode = false;
        let mut local_err = error.map(str::to_string);

        loop {
            let view = render_otp_view(
                badge,
                title,
                summary_lines,
                &code,
                free_mode,
                local_err.as_deref(),
            );
            self.render(view)?;
            if free_mode {
                self.focus(Some("main.otp_field.otp_free"));
            } else {
                self.focus(None);
            }
            match self
                .session
                .next(Some(Duration::from_millis(250)))
                .map_err(|e| format!("TSP input: {e}"))?
            {
                None => {}
                Some(Input::Msg(Msg::ToggleOtpMode, _)) => {
                    free_mode = !free_mode;
                }
                Some(Input::Msg(Msg::Cancel, _)) => {
                    code.clear();
                    return Ok(None);
                }
                Some(Input::Msg(Msg::Submit, _)) => {
                    if code.is_empty() {
                        local_err = Some("Enter the verification code first.".to_string());
                    } else {
                        return Ok(Some(code));
                    }
                }
                Some(Input::Key(key)) => {
                    if key.is("escape") || key.is("ctrl+c") {
                        code.clear();
                        return Ok(None);
                    } else if key.is("tab") {
                        free_mode = !free_mode;
                    } else if key.is("enter") {
                        if code.is_empty() {
                            local_err = Some("Enter the verification code first.".to_string());
                        } else {
                            return Ok(Some(code));
                        }
                    } else if key.is("backspace") {
                        let mut s = code.as_str().to_string();
                        s.pop();
                        code.clear();
                        code.push_str(&s);
                        local_err = None;
                    } else if key.is("ctrl+u") {
                        code.clear();
                        local_err = None;
                    } else if key.name == "paste" {
                        if let Some(txt) = key.text.as_deref() {
                            let clean: String = txt.chars().filter(|c| !c.is_whitespace()).collect();
                            if clean.chars().count() > 6 {
                                free_mode = true;
                            }
                            code.push_str(&clean);
                            local_err = None;
                        }
                    } else if let Some(txt) = key.typed() {
                        let clean: String = txt.chars().filter(|c| !c.is_whitespace()).collect();
                        if !clean.is_empty() {
                            if !free_mode && code.as_str().chars().count() + clean.chars().count() > 6
                            {
                                free_mode = true;
                            }
                            code.push_str(&clean);
                            local_err = None;
                        }
                    }
                }
                Some(Input::Event(_) | Input::Clipboard(_)) => {}
                _ => {}
            }
        }
    }

    fn show_busy(&mut self, badge: &str, title: &str, message: &str) {
        let header = render_header(badge, title);
        let body = ui::col()
            .key("root")
            .gap("sm")
            .child(header)
            .child(ui::text(ui::span(message).style("muted")));
        let _ = self.render(View::new().main(body));
    }
}

enum FormOutcome {
    Submitted,
    Cancelled,
    FallbackPam,
}

fn render_header(badge: &str, title: &str) -> Node<Msg> {
    render_header_with_tone(badge, title, Tone::Warning)
}

fn render_header_with_tone(badge: &str, title: &str, tone: Tone) -> Node<Msg> {
    ui::row()
        .key("head")
        .align("center")
        .gap("xs")
        .child(ui::badge(badge).tone(tone))
        .child(ui::text(ui::span(title).style("strong")))
        .into()
}

fn render_summary(lines: &[String], style: SummaryStyle) -> Vec<Node<Msg>> {
    lines
        .iter()
        .enumerate()
        .map(|(i, line)| {
            if style == SummaryStyle::CommandCards && line.starts_with("$ ") {
                ui::card()
                    .key(format!("cmd_{i}"))
                    .child(ui::text(ui::span(line.as_str()).style("mono strong")))
                    .into()
            } else {
                ui::text(ui::span(line.as_str()).style("muted"))
                    .key(format!("sum_{i}"))
                    .into()
            }
        })
        .collect()
}

fn render_select_view(
    badge: &str,
    title: &str,
    summary_lines: &[String],
    options: &[SelectOption],
    selected: usize,
    error: Option<&str>,
) -> View<Msg> {
    render_select_view_with_style(
        badge,
        title,
        summary_lines,
        options,
        selected,
        error,
        SummaryStyle::Plain,
        Tone::Warning,
    )
}

#[allow(clippy::too_many_arguments)]
fn render_select_view_with_style(
    badge: &str,
    title: &str,
    summary_lines: &[String],
    options: &[SelectOption],
    selected: usize,
    error: Option<&str>,
    summary_style: SummaryStyle,
    header_tone: Tone,
) -> View<Msg> {
    let mut root = ui::col()
        .key("root")
        .gap("sm")
        .child(render_header_with_tone(badge, title, header_tone));
    for node in render_summary(summary_lines, summary_style) {
        root = root.child(node);
    }
    if let Some(err) = error {
        root = root.child(ui::text(ui::span(err).style("error")).key("err"));
    }

    let mut list_col = ui::col().key("opts").gap("xs");
    for (idx, opt) in options.iter().enumerate() {
        let is_sel = idx == selected;
        let num = format!("{}", idx + 1);
        let mut row = ui::row()
            .key(format!("r_{idx}"))
            .align("center")
            .justify("between")
            .gap("sm")
            .on_click(Msg::ActivateOption(idx));

        let mut left = ui::col().key("l").gap("none").child(ui::text(Text::Spans(vec![
            ui::span(num).style(if is_sel { "accent strong num" } else { "dim num" }),
            ui::span("  "),
            ui::span(opt.label.clone()).style(if is_sel { "strong" } else { "" }),
        ])));
        if let Some(detail) = &opt.detail {
            left = left.child(ui::text(Text::Spans(vec![
                ui::span("    "),
                ui::span(detail.clone()).style("muted"),
            ])));
        }
        row = row.child(left);
        if let Some(variant) = &opt.variant {
            row = row.child(
                ui::button("Select")
                    .size(ButtonSize::Sm)
                    .variant(variant.clone())
                    .on_click(Msg::ActivateOption(idx)),
            );
        }
        let mut card = ui::card()
            .key(format!("opt_{idx}"))
            .on_click(Msg::ActivateOption(idx))
            .child(row);
        if is_sel {
            card = card.tone(Tone::Accent);
        }
        list_col = list_col.child(card);
    }
    root = root.child(list_col);

    let foot = ui::row()
        .key("foot")
        .justify("between")
        .align("center")
        .child(ui::text(ui::span("↑↓ move · 1–9 / Enter pick · Esc cancel").style("dim")))
        .child(
            ui::row()
                .key("acts")
                .gap("xs")
                .child(
                    ui::button("Cancel")
                        .size(ButtonSize::Sm)
                        .variant(ButtonVariant::Quiet)
                        .on_click(Msg::Cancel),
                )
                .child(
                    ui::button("Confirm")
                        .size(ButtonSize::Sm)
                        .variant(ButtonVariant::Primary)
                        .on_click(Msg::Submit),
                ),
        );

    View::new()
        .main(root)
        .dock(ui::col().key("dock").child(foot))
}

#[allow(clippy::too_many_arguments)]
fn render_form_view_with_style(
    badge: &str,
    title: &str,
    summary_lines: &[String],
    fields: &[FormField],
    focus_idx: usize,
    submit_label: &str,
    secondary_action: Option<(&str, Msg)>,
    error: Option<&str>,
    summary_style: SummaryStyle,
) -> View<Msg> {
    let mut root = ui::col().key("root").gap("sm").child(render_header(badge, title));
    for node in render_summary(summary_lines, summary_style) {
        root = root.child(node);
    }
    if let Some(err) = error {
        root = root.child(ui::text(ui::span(err).style("error")).key("err"));
    }

    let mut form_col = ui::col().key("form").gap("sm");
    for (idx, f) in fields.iter().enumerate() {
        let mut inp = ui::input()
            .key(format!("in_{}", f.key))
            .variant(InputVariant::Field)
            .text(f.value.as_str().to_string())
            .cursor(f.utf16_len())
            .on_click(Msg::FocusField(idx));
        if !f.placeholder.is_empty() {
            inp = inp.placeholder(f.placeholder.clone());
        }
        if f.secret {
            inp = inp.secret(true).reveal(f.reveal);
        }

        let mut field = ui::field(f.label.clone())
            .key(format!("f_{}", f.key))
            .required(f.required);
        if let Some(hint) = &f.hint {
            field = field.hint(hint.clone());
        }
        if idx == focus_idx && error.is_some() && fields.len() == 1 {
            field = field.error(true);
        }

        if f.secret {
            let eye_label = if f.reveal { "Hide" } else { "Show" };
            let row = ui::row()
                .key(format!("r_{}", f.key))
                .gap("xs")
                .align("center")
                .child(inp)
                .child(
                    ui::button(eye_label)
                        .key(format!("eye_{}", f.key))
                        .size(ButtonSize::Sm)
                        .variant(ButtonVariant::Quiet)
                        .on_click(Msg::ToggleReveal(idx)),
                );
            field = field.child(row);
        } else {
            field = field.child(inp);
        }
        form_col = form_col.child(field);
    }
    root = root.child(form_col);

    let mut btns = ui::row().key("acts").gap("xs");
    if let Some((label, msg)) = secondary_action {
        btns = btns.child(
            ui::button(label)
                .size(ButtonSize::Sm)
                .variant(ButtonVariant::Quiet)
                .on_click(msg),
        );
    }
    btns = btns
        .child(
            ui::button("Cancel")
                .size(ButtonSize::Sm)
                .variant(ButtonVariant::Quiet)
                .on_click(Msg::Cancel),
        )
        .child(
            ui::button(submit_label)
                .size(ButtonSize::Sm)
                .variant(ButtonVariant::Primary)
                .on_click(Msg::Submit),
        );

    let foot = ui::row()
        .key("foot")
        .justify("between")
        .align("center")
        .child(ui::text(
            ui::span("Tab next · Ctrl+U clear · Enter submit · Esc cancel").style("dim"),
        ))
        .child(btns);

    View::new()
        .main(root)
        .dock(ui::col().key("dock").child(foot))
}

fn render_otp_view(
    badge: &str,
    title: &str,
    summary_lines: &[String],
    code: &SecretBuf,
    free_mode: bool,
    error: Option<&str>,
) -> View<Msg> {
    let mut root = ui::col().key("root").gap("sm").child(render_header(badge, title));
    for node in render_summary(summary_lines, SummaryStyle::Plain) {
        root = root.child(node);
    }

    if free_mode {
        let inp = ui::input()
            .key("otp_free")
            .variant(InputVariant::Field)
            .text(code.as_str().to_string())
            .cursor(code.as_str().encode_utf16().count())
            .secret(true)
            .placeholder("Verification code");
        let mut fld = ui::field("Verification code").key("otp_field").required(true);
        if let Some(err) = error {
            fld = fld.error(err.to_string());
        }
        root = root.child(fld.child(inp));
    } else {
        let mut otp = ui::otp(6)
            .key("otp_cells")
            .variant(OtpVariant::Cells)
            .group(3u32)
            .text(code.as_str().to_string())
            .mask(OtpMask::Dots(true))
            .cursor(Some(code.as_str().chars().count().min(6) as u32));
        if let Some(err) = error {
            otp = otp.state(OtpState::Error).hint(err.to_string());
        } else {
            otp = otp.hint("Type or paste code · Tab for free-text mode".to_string());
        }
        root = root.child(otp);
    }

    let foot = ui::row()
        .key("foot")
        .justify("between")
        .align("center")
        .child(
            ui::button(if free_mode { "6-Digit Cells" } else { "Free-Text Mode" })
                .size(ButtonSize::Sm)
                .variant(ButtonVariant::Quiet)
                .on_click(Msg::ToggleOtpMode),
        )
        .child(
            ui::row()
                .key("acts")
                .gap("xs")
                .child(
                    ui::button("Cancel")
                        .size(ButtonSize::Sm)
                        .variant(ButtonVariant::Quiet)
                        .on_click(Msg::Cancel),
                )
                .child(
                    ui::button("Submit Code")
                        .size(ButtonSize::Sm)
                        .variant(ButtonVariant::Primary)
                        .on_click(Msg::Submit),
                ),
        );

    View::new()
        .main(root)
        .dock(ui::col().key("dock").child(foot))
}
// ---------------------------------------------------------------------------
// Entry point for `tern-interact-tsp ui --request <id>`
// ---------------------------------------------------------------------------

pub fn run_ui_for_request(request_id: &str) -> Result<(), String> {
    let req = load_request(request_id)?;
    let mut guard = ResponseGuard::new(req.id.clone());
    let blocked_kind = match req.kind {
        InteractionKind::TylerApproval => "permission",
        InteractionKind::TylerVault | InteractionKind::Elevate | InteractionKind::GpgUnlock => {
            "auth"
        }
    };
    let _osc = OscBlockedGuard::enter(
        &req.id,
        blocked_kind,
        &req.title,
        &format!("{} requires confirmation", req.agent),
    );

    let mut host = TspHost::open(&req.title)?;
    let resp = match req.kind {
        InteractionKind::TylerApproval => handle_tyler_approval(&mut host, &req),
        InteractionKind::TylerVault => handle_tyler_vault(&mut host, &req),
        InteractionKind::Elevate => handle_elevate(&mut host, &req),
        InteractionKind::GpgUnlock => handle_gpg_unlock(&mut host, &req),
    };
    host.close();

    match resp {
        Ok(r) => guard.finish(r),
        Err(e) => guard.finish(InteractionResponse {
            id: req.id.clone(),
            ok: false,
            cancelled: false,
            text: e.clone(),
            error: Some(e),
            data: json!({ "status": "error" }),
        }),
    }
}

// ---------------------------------------------------------------------------
// 1. Tyler browser action approval flow
// ---------------------------------------------------------------------------

fn extract_approval_nonce(p: &Value) -> Option<String> {
    p.get("approval_nonce")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn build_approval_display_lines(p: &Value, request_id: u64) -> Vec<String> {
    let server_lines: Vec<String> = p
        .get("display_lines")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str())
                .map(|s| clean_display_text(s, MAX_DISPLAY_TEXT_CHARS))
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default();
    if !server_lines.is_empty() {
        return server_lines;
    }

    let summary_cleaned = p
        .get("summary")
        .and_then(|v| v.as_str())
        .map(|s| clean_display_text(s, MAX_DISPLAY_TEXT_CHARS))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "Browser action requires approval".to_string());
    let ttl = p
        .get("expires_in_secs")
        .and_then(|v| v.as_u64())
        .unwrap_or(120);
    let mut lines = vec![format!(
        "{summary_cleaned} · Request #{request_id} · expires in {ttl}s"
    )];
    if let Some(o) = p
        .get("origin")
        .and_then(|v| v.as_str())
        .map(|s| clean_display_text(s, MAX_DISPLAY_TEXT_CHARS))
        .filter(|s| !s.is_empty())
    {
        lines.push(format!("Origin: {o}"));
    }
    if let Some(ef) = p
        .get("effect")
        .and_then(|v| v.as_str())
        .map(|s| clean_display_text(s, MAX_DISPLAY_TEXT_CHARS))
        .filter(|s| !s.is_empty())
    {
        lines.push(format!("Effect: {ef}"));
    }
    if let Some(r) = p
        .get("reason")
        .and_then(|v| v.as_str())
        .map(|s| clean_display_text(s, MAX_DISPLAY_TEXT_CHARS))
        .filter(|s| !s.is_empty())
    {
        lines.push(format!("Reason: {r}"));
    }
    lines
}

fn build_approval_options(p: &Value, request_id: u64) -> Vec<SelectOption> {
    let origin = p
        .get("origin")
        .and_then(|v| v.as_str())
        .map(|s| clean_display_text(s, MAX_DISPLAY_TEXT_CHARS))
        .filter(|s| !s.is_empty());
    let effect = p
        .get("effect")
        .and_then(|v| v.as_str())
        .map(|s| clean_display_text(s, MAX_DISPLAY_TEXT_CHARS))
        .filter(|s| !s.is_empty());
    let allowed = normalize_allowed_decisions(p.get("allowed_decisions"));

    allowed
        .into_iter()
        .map(|decision| match decision.as_str() {
            "deny" => SelectOption {
                value: "deny".to_string(),
                label: "Deny".to_string(),
                detail: Some("Reject this browser action".into()),
                variant: Some(ButtonVariant::Danger),
            },
            "approve" => SelectOption {
                value: "approve".to_string(),
                label: "Approve once".to_string(),
                detail: Some(format!(
                    "Allow request #{request_id} on {}",
                    origin.as_deref().unwrap_or("page")
                )),
                variant: Some(ButtonVariant::Primary),
            },
            "approve_for_task" => {
                let label = match (effect.as_deref(), origin.as_deref()) {
                    (Some(ef), Some(o)) => format!("Allow {ef} on {o} for this task"),
                    _ => "Approve for this task".to_string(),
                };
                SelectOption {
                    value: "approve_for_task".to_string(),
                    label,
                    detail: Some("Server-scoped grant for the current task".into()),
                    variant: Some(ButtonVariant::Default),
                }
            }
            _ => SelectOption {
                value: decision.clone(),
                label: decision,
                detail: None,
                variant: Some(ButtonVariant::Default),
            },
        })
        .collect()
}

struct ApprovalPromptPresentation {
    badge: String,
    title: &'static str,
    header_tone: Tone,
    lines: Vec<String>,
    options: Vec<SelectOption>,
}

fn build_approval_presentation(
    p: &Value,
    request_id: u64,
    profile: &str,
) -> ApprovalPromptPresentation {
    let is_financial = p
        .get("is_financial")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let mut lines = build_approval_display_lines(p, request_id);
    let (badge, title, header_tone) = if is_financial {
        lines.insert(
            0,
            "⚠ FINANCIAL APPROVAL REQUIRED — verify amount, recipient, and origin carefully before approving.".to_string(),
        );
        (
            format!("⚠ FINANCIAL · {}", profile_label(profile)),
            "⚠ FINANCIAL APPROVAL REQUIRED",
            Tone::Error,
        )
    } else {
        (
            format!("Tyler · {}", profile_label(profile)),
            "Approval Required",
            Tone::Warning,
        )
    };
    let options = build_approval_options(p, request_id);
    ApprovalPromptPresentation {
        badge,
        title,
        header_tone,
        lines,
        options,
    }
}

fn build_decide_action_params(
    request_id: u64,
    approval_nonce: Option<&str>,
    decision: &str,
) -> serde_json::Map<String, Value> {
    let mut plain = serde_json::Map::new();
    plain.insert("request_id".to_string(), json!(request_id));
    if let Some(nonce) = approval_nonce.map(str::trim).filter(|s| !s.is_empty()) {
        plain.insert("approval_nonce".to_string(), json!(nonce));
    }
    plain.insert("decision".to_string(), json!(decision));
    plain
}

fn should_prompt_reauth_from_status(
    decision: &str,
    payload_requires_reauth: bool,
    status_data: Option<&Value>,
) -> bool {
    if decision == "deny" {
        return false;
    }
    if payload_requires_reauth {
        return true;
    }
    let Some(data) = status_data else {
        return false;
    };
    let screen_locked = data.get("screen_locked").and_then(|v| v.as_bool()) == Some(true);
    let unattended_unlocked =
        data.get("unattended_unlocked").and_then(|v| v.as_bool()) == Some(true);
    screen_locked && unattended_unlocked
}

fn parse_decide_action_defaults(defaults: &Value) -> Result<Option<u64>, String> {
    if defaults
        .get("decision")
        .is_some_and(|v| !v.is_null())
    {
        return Err(
            "Never pass \"decision\" in defaults; the owner chooses in the approval prompt."
                .to_string(),
        );
    }
    if defaults.get("scope").is_some_and(|v| !v.is_null()) {
        return Err(
            "Never pass \"scope\" in defaults; the owner chooses in the approval prompt."
                .to_string(),
        );
    }
    match defaults.get("request_id") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(n)) => n
            .as_u64()
            .filter(|&id| id > 0)
            .map(Some)
            .ok_or_else(|| "defaults.request_id must be a positive integer.".to_string()),
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            if !trimmed.is_empty() && trimmed.bytes().all(|b| b.is_ascii_digit()) {
                trimmed
                    .parse::<u64>()
                    .ok()
                    .filter(|&id| id > 0)
                    .map(Some)
                    .ok_or_else(|| "defaults.request_id must be a positive integer.".to_string())
            } else {
                Err("defaults.request_id must be a positive integer.".to_string())
            }
        }
        Some(_) => Err("defaults.request_id must be a positive integer.".to_string()),
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ReauthPromptPurpose {
    InspectPending,
    ConfirmApproval,
}

#[derive(Debug, PartialEq, Eq)]
struct ReauthPromptCopy {
    title: &'static str,
    summary: Vec<String>,
    submit_label: &'static str,
}

fn build_reauth_prompt_copy(
    purpose: ReauthPromptPurpose,
    request_id: Option<u64>,
) -> ReauthPromptCopy {
    match purpose {
        ReauthPromptPurpose::InspectPending => {
            let first_line = match request_id {
                Some(id) => format!(
                    "Inspect pending browser approval #{id} while the physical screen is locked."
                ),
                None => {
                    "Inspect pending browser approval while the physical screen is locked."
                        .to_string()
                }
            };
            ReauthPromptCopy {
                title: "Re-authenticate Agent Vault",
                summary: vec![
                    first_line,
                    "Enter your Agent Vault master password to inspect this pending browser approval."
                        .to_string(),
                ],
                submit_label: "Inspect Request",
            }
        }
        ReauthPromptPurpose::ConfirmApproval => {
            let first_line = match request_id {
                Some(id) => format!(
                    "Remote approval for request #{id} while the physical screen is locked."
                ),
                None => "Remote browser approval while the physical screen is locked.".to_string(),
            };
            ReauthPromptCopy {
                title: "Re-authenticate to Approve",
                summary: vec![
                    first_line,
                    "Enter your Agent Vault master password to confirm this browser action."
                        .to_string(),
                ],
                submit_label: "Approve",
            }
        }
    }
}

fn prompt_reauth_password_for_approval(
    host: &mut TspHost,
    profile: &str,
    request_id: Option<u64>,
    purpose: ReauthPromptPurpose,
    error: Option<&str>,
) -> Result<Option<SecretBuf>, String> {
    let badge = format!("Tyler · {}", profile_label(profile));
    let mut fields = vec![FormField::secret_field(
        "reauth_password",
        "Master password",
        "Enter Agent Vault password",
        true,
    )];
    let copy = build_reauth_prompt_copy(purpose, request_id);
    match host.prompt_form(
        &badge,
        copy.title,
        &copy.summary,
        &mut fields,
        copy.submit_label,
        None,
        error,
    )? {
        FormOutcome::Submitted => {
            let pw = std::mem::replace(&mut fields[0].value, SecretBuf::new());
            fields[0].clear();
            Ok(Some(pw))
        }
        FormOutcome::Cancelled | FormOutcome::FallbackPam => {
            fields[0].clear();
            Ok(None)
        }
    }
}

fn submit_decide_action_with_secret(
    host: &mut TspHost,
    profile: &str,
    request_id: u64,
    approval_nonce: Option<&str>,
    wire_decision: &str,
    pw: &mut SecretBuf,
) -> Result<crate::vault::VaultCallResult, String> {
    let plain = build_decide_action_params(request_id, approval_nonce, wire_decision);
    let payload_res = build_secret_json_payload(&plain, &[("reauth_password", pw)], None);
    pw.clear();
    let mut payload = payload_res?;
    host.show_busy(
        "Tyler",
        "Submitting decision…",
        &format!("Sending {wire_decision}"),
    );
    let res = run_vault_ctl_call_secret(profile, "decide_action", &mut payload);
    payload.clear();
    Ok(res)
}

fn submit_decide_action_with_reauth(
    host: &mut TspHost,
    profile: &str,
    request_id: u64,
    approval_nonce: Option<&str>,
    wire_decision: &str,
) -> Result<Option<crate::vault::VaultCallResult>, String> {
    let Some(mut pw) = prompt_reauth_password_for_approval(
        host,
        profile,
        Some(request_id),
        ReauthPromptPurpose::ConfirmApproval,
        None,
    )?
    else {
        return Ok(None);
    };
    let res = submit_decide_action_with_secret(
        host,
        profile,
        request_id,
        approval_nonce,
        wire_decision,
        &mut pw,
    );
    pw.clear();
    Ok(Some(res?))
}

fn handle_tyler_approval(
    host: &mut TspHost,
    req: &InteractionRequest,
) -> Result<InteractionResponse, String> {
    handle_tyler_approval_with_payload(host, &req.id, &req.cwd, &req.payload, None)
}

fn handle_tyler_approval_with_payload(
    host: &mut TspHost,
    req_id: &str,
    cwd: &str,
    p: &Value,
    mut precollected_reauth: Option<SecretBuf>,
) -> Result<InteractionResponse, String> {
    let request_id = p.get("request_id").and_then(|v| v.as_u64()).unwrap_or(0);
    if request_id == 0 {
        if let Some(mut pw) = precollected_reauth.take() {
            pw.clear();
        }
        return Ok(InteractionResponse {
            id: req_id.to_string(),
            ok: false,
            cancelled: false,
            text: "Invalid browser approval request_id.".to_string(),
            error: Some("Invalid browser approval request_id.".to_string()),
            data: json!({ "status": "invalid_request" }),
        });
    }
    let profile = normalize_profile(p.get("profile").and_then(|v| v.as_str()), cwd);
    let approval_nonce = extract_approval_nonce(p);
    let payload_requires_reauth = p
        .get("requires_reauth")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let presentation = build_approval_presentation(p, request_id, &profile);

    let picked_res = host.prompt_select_with_style(
        &presentation.badge,
        presentation.title,
        &presentation.lines,
        &presentation.options,
        None,
        SummaryStyle::Plain,
        presentation.header_tone,
    );
    let options = presentation.options;
    let picked = match picked_res {
        Ok(choice) => choice.unwrap_or_else(|| "deny".to_string()),
        Err(e) => {
            if let Some(mut pw) = precollected_reauth.take() {
                pw.clear();
            }
            return Err(e);
        }
    };

    let wire_decision = if options.iter().any(|opt| opt.value == picked) {
        picked.as_str()
    } else {
        "deny"
    };

    let cancelled_resp = || InteractionResponse {
        id: req_id.to_string(),
        ok: false,
        cancelled: true,
        text: "Approval cancelled.".to_string(),
        error: Some("Approval cancelled.".to_string()),
        data: json!({
            "decision": "cancelled",
            "wireDecision": wire_decision,
            "requestId": request_id,
            "profile": profile,
            "status": "cancelled",
        }),
    };

    let res = if wire_decision == "deny" {
        if let Some(mut pw) = precollected_reauth.take() {
            pw.clear();
        }
        let params = Value::Object(build_decide_action_params(
            request_id,
            approval_nonce.as_deref(),
            wire_decision,
        ));
        host.show_busy(
            "Tyler",
            "Submitting decision…",
            &format!("Sending {wire_decision}"),
        );
        run_vault_ctl_call(&profile, "decide_action", &params)
    } else if let Some(mut pw) = precollected_reauth.take() {
        let r = submit_decide_action_with_secret(
            host,
            &profile,
            request_id,
            approval_nonce.as_deref(),
            wire_decision,
            &mut pw,
        );
        pw.clear();
        r?
    } else if payload_requires_reauth {
        match submit_decide_action_with_reauth(
            host,
            &profile,
            request_id,
            approval_nonce.as_deref(),
            wire_decision,
        )? {
            Some(r) => r,
            None => return Ok(cancelled_resp()),
        }
    } else {
        let status = run_vault_ctl_read(&profile, "status");
        let status_data = status.ok.then_some(&status.data);
        if should_prompt_reauth_from_status(wire_decision, payload_requires_reauth, status_data) {
            match submit_decide_action_with_reauth(
                host,
                &profile,
                request_id,
                approval_nonce.as_deref(),
                wire_decision,
            )? {
                Some(r) => r,
                None => return Ok(cancelled_resp()),
            }
        } else {
            let params = Value::Object(build_decide_action_params(
                request_id,
                approval_nonce.as_deref(),
                wire_decision,
            ));
            host.show_busy(
                "Tyler",
                "Submitting decision…",
                &format!("Sending {wire_decision}"),
            );
            let first = run_vault_ctl_call(&profile, "decide_action", &params);
            if !first.ok
                && first
                    .error
                    .as_deref()
                    .map(is_reauth_required_error)
                    .unwrap_or(false)
            {
                match submit_decide_action_with_reauth(
                    host,
                    &profile,
                    request_id,
                    approval_nonce.as_deref(),
                    wire_decision,
                )? {
                    Some(r) => r,
                    None => return Ok(cancelled_resp()),
                }
            } else {
                first
            }
        }
    };
    let task_grant_applied = if res.ok {
        res.data.get("task_grant_applied").and_then(|v| v.as_bool())
    } else {
        None
    };
    let (text, is_error) = format_decide_action_outcome(res);
    let reported_decision = if is_error { "error" } else { wire_decision };
    let mut data = json!({
        "decision": reported_decision,
        "wireDecision": wire_decision,
        "requestId": request_id,
        "profile": profile,
    });
    if let Some(applied) = task_grant_applied {
        data["taskGrantApplied"] = json!(applied);
    }
    Ok(InteractionResponse {
        id: req_id.to_string(),
        ok: !is_error,
        cancelled: !is_error && wire_decision == "deny",
        text: text.clone(),
        error: is_error.then_some(text),
        data,
    })
}

fn vault_decide_action_flow(
    host: &mut TspHost,
    req_id: &str,
    cwd: &str,
    profile: &str,
    defaults: &Value,
) -> Result<InteractionResponse, String> {
    let expected_request_id = match parse_decide_action_defaults(defaults) {
        Ok(id) => id,
        Err(err) => {
            return Ok(InteractionResponse {
                id: req_id.to_string(),
                ok: false,
                cancelled: false,
                text: err.clone(),
                error: Some(err),
                data: json!({ "status": "invalid_args", "profile": profile }),
            });
        }
    };

    let status = run_vault_ctl_read(profile, "status");
    let screen_locked = status.ok
        && status.data.get("screen_locked").and_then(|v| v.as_bool()) == Some(true);
    let unattended_unlocked = status.ok
        && status
            .data
            .get("unattended_unlocked")
            .and_then(|v| v.as_bool())
            == Some(true);

    let mut precollected_reauth: Option<SecretBuf> = None;
    if screen_locked && unattended_unlocked {
        match prompt_reauth_password_for_approval(
            host,
            profile,
            expected_request_id,
            ReauthPromptPurpose::InspectPending,
            None,
        )? {
            Some(pw) => precollected_reauth = Some(pw),
            None => {
                return Ok(InteractionResponse {
                    id: req_id.to_string(),
                    ok: false,
                    cancelled: true,
                    text: "Approval cancelled.".to_string(),
                    error: Some("Approval cancelled.".to_string()),
                    data: json!({ "status": "cancelled", "profile": profile }),
                });
            }
        }
    }

    let fetch_pending_with_reauth = |pw: &SecretBuf| -> Result<crate::vault::VaultCallResult, String> {
        let mut payload = build_secret_json_payload(
            &serde_json::Map::new(),
            &[("reauth_password", pw)],
            None,
        )?;
        let res = run_vault_ctl_call_secret(profile, "pending_approval", &mut payload);
        payload.clear();
        Ok(res)
    };

    let pending_res = if let Some(ref pw) = precollected_reauth {
        host.show_busy("Tyler", "Loading approval…", "Fetching pending browser approval");
        fetch_pending_with_reauth(pw)?
    } else {
        host.show_busy("Tyler", "Loading approval…", "Fetching pending browser approval");
        let first = run_vault_ctl_read(profile, "pending_approval");
        if !first.ok
            && first
                .error
                .as_deref()
                .map(is_reauth_required_error)
                .unwrap_or(false)
        {
            match prompt_reauth_password_for_approval(
                host,
                profile,
                expected_request_id,
                ReauthPromptPurpose::InspectPending,
                None,
            )? {
                Some(pw) => {
                    let res = fetch_pending_with_reauth(&pw)?;
                    precollected_reauth = Some(pw);
                    res
                }
                None => {
                    return Ok(InteractionResponse {
                        id: req_id.to_string(),
                        ok: false,
                        cancelled: true,
                        text: "Approval cancelled.".to_string(),
                        error: Some("Approval cancelled.".to_string()),
                        data: json!({ "status": "cancelled", "profile": profile }),
                    });
                }
            }
        } else {
            first
        }
    };

    if !pending_res.ok {
        if let Some(mut pw) = precollected_reauth.take() {
            pw.clear();
        }
        return Ok(vault_call_to_response(
            req_id,
            pending_res,
            "Failed to read pending browser approval.",
        ));
    }

    let Some(pending) = pending_res.data.get("pending").and_then(|v| v.as_object()) else {
        if let Some(mut pw) = precollected_reauth.take() {
            pw.clear();
        }
        let msg = "No pending browser approval prompt is active.".to_string();
        return Ok(InteractionResponse {
            id: req_id.to_string(),
            ok: false,
            cancelled: false,
            text: msg.clone(),
            error: Some(msg),
            data: json!({ "status": "empty", "profile": profile }),
        });
    };

    let Some(request_id) = pending
        .get("request_id")
        .and_then(|v| v.as_u64())
        .filter(|&id| id > 0)
    else {
        if let Some(mut pw) = precollected_reauth.take() {
            pw.clear();
        }
        let msg = "pending_approval response missing valid request_id.".to_string();
        return Ok(InteractionResponse {
            id: req_id.to_string(),
            ok: false,
            cancelled: false,
            text: msg.clone(),
            error: Some(msg),
            data: json!({ "status": "error", "profile": profile }),
        });
    };

    if let Some(expected) = expected_request_id {
        if expected != request_id {
            if let Some(mut pw) = precollected_reauth.take() {
                pw.clear();
            }
            let msg = format!(
                "Pending browser approval request_id ({request_id}) does not match defaults.request_id ({expected})."
            );
            return Ok(InteractionResponse {
                id: req_id.to_string(),
                ok: false,
                cancelled: false,
                text: msg.clone(),
                error: Some(msg),
                data: json!({ "status": "mismatch", "profile": profile }),
            });
        }
    }

    let authoritative = json!({
        "request_id": request_id,
        "approval_nonce": pending.get("approval_nonce").and_then(|v| v.as_str()),
        "tab_id": pending.get("tab_id").and_then(|v| v.as_u64()),
        "kind": pending.get("kind").and_then(|v| v.as_str()),
        "origin": pending.get("origin").and_then(|v| v.as_str()),
        "effect": pending.get("effect").and_then(|v| v.as_str()),
        "summary": pending.get("summary").and_then(|v| v.as_str()),
        "reason": pending.get("reason").and_then(|v| v.as_str()),
        "display_lines": pending.get("display_lines").cloned(),
        "allowed_decisions": pending.get("allowed_decisions").cloned(),
        "is_financial": pending.get("is_financial").and_then(|v| v.as_bool()),
        "requires_reauth": pending.get("requires_reauth").and_then(|v| v.as_bool()),
        "expires_in_secs": pending.get("expires_in_secs").and_then(|v| v.as_u64()),
        "profile": pending.get("profile").and_then(|v| v.as_str()).unwrap_or(profile),
    });

    handle_tyler_approval_with_payload(host, req_id, cwd, &authoritative, precollected_reauth)
}

// ---------------------------------------------------------------------------
// 2. Tyler Agent Vault full interactive workflows
// ---------------------------------------------------------------------------

fn handle_tyler_vault(
    host: &mut TspHost,
    req: &InteractionRequest,
) -> Result<InteractionResponse, String> {
    let action = req
        .payload
        .get("action")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let profile = normalize_profile(
        req.payload.get("profile").and_then(|v| v.as_str()),
        &req.cwd,
    );
    let reason = req
        .payload
        .get("reason")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let defaults = req
        .payload
        .get("defaults")
        .cloned()
        .unwrap_or_else(|| json!({}));

    match action {
        "unlock" => vault_unlock_flow(host, &req.id, &profile, reason),
        "submit_challenge" => vault_submit_challenge_flow(host, &req.id, &profile, &defaults),
        "prepare_login" => vault_prepare_login_flow(host, &req.id, &profile, &defaults, false),
        "choose_login" => vault_prepare_login_flow(host, &req.id, &profile, &defaults, true),
        "import" => vault_import_flow(host, &req.id, &profile, &defaults),
        "save_item" | "create_login" => vault_save_login_flow(host, &req.id, &profile, &defaults),
        "update_login" => vault_update_login_flow(host, &req.id, &profile),
        "decide_request" => vault_decide_request_flow(host, &req.id, &profile, &defaults),
        "decide_action" => vault_decide_action_flow(host, &req.id, &req.cwd, &profile, &defaults),
        "submit_card" => vault_submit_card_flow(host, &req.id, &profile, &defaults),
        "mode" => vault_mode_flow(host, &req.id, &profile),
        "lock" => {
            let res = run_vault_ctl_call(&profile, "lock", &json!({}));
            Ok(vault_call_to_response(&req.id, res, "Vault locked."))
        }
        "clear_action_grants" => {
            let res = run_vault_ctl_call(&profile, "clear_action_grants", &json!({}));
            Ok(vault_call_to_response(&req.id, res, "Cleared action grants."))
        }
        "lockdown" => vault_confirm_simple_flow(
            host,
            &req.id,
            &profile,
            "Emergency Lockdown",
            &format!("Immediately lock {} and revoke all active grants?", profile_label(&profile)),
            "lockdown",
            &json!({}),
            "Emergency lockdown executed.",
        ),
        "sudo_leases" => {
            let res = run_vault_ctl_call(&profile, "sudo_leases", &json!({}));
            Ok(vault_call_to_response(&req.id, res, "Loaded sudo leases."))
        }
        "sudo_revoke" => vault_confirm_simple_flow(
            host,
            &req.id,
            &profile,
            "Revoke Sudo Leases",
            &format!("Revoke active sudo lease(s) on {}?", profile_label(&profile)),
            "sudo_revoke",
            &defaults,
            "Revoked sudo lease(s).",
        ),
        "create" => vault_create_flow(host, &req.id, &profile),
        "pair" => vault_pair_flow(host, &req.id, &profile, &defaults),
        other => vault_tty_fallback_flow(host, &req.id, &profile, other, &defaults),
    }
}

fn vault_call_to_response(
    req_id: &str,
    res: crate::vault::VaultCallResult,
    ok_fallback: &str,
) -> InteractionResponse {
    if res.ok {
        let body = if res.data.is_null() || res.data == json!({}) {
            ok_fallback.to_string()
        } else {
            serde_json::to_string_pretty(&res.data).unwrap_or_else(|_| ok_fallback.to_string())
        };
        InteractionResponse {
            id: req_id.to_string(),
            ok: true,
            cancelled: false,
            text: body,
            error: None,
            data: res.data,
        }
    } else {
        let err = res.error.unwrap_or_else(|| "Vault operation failed.".into());
        InteractionResponse {
            id: req_id.to_string(),
            ok: false,
            cancelled: false,
            text: err.clone(),
            error: Some(err),
            data: json!({ "status": "error" }),
        }
    }
}

fn vault_unlock_interactive(
    host: &mut TspHost,
    profile: &str,
    reason: &str,
) -> Result<Result<Value, String>, String> {
    let badge = format!("Vault · {}", profile_label(profile));
    let mut last_err: Option<String> = None;
    for attempt in 1..=MAX_ATTEMPTS {
        let mut fields = vec![FormField::secret_field(
            "password",
            "Master password",
            "Enter Agent Vault password",
            true,
        )];
        let summary = vec![if reason.is_empty() {
            format!("Unlock {profile} (attempt {attempt}/{MAX_ATTEMPTS})")
        } else {
            format!("{reason} (attempt {attempt}/{MAX_ATTEMPTS})")
        }];
        match host.prompt_form(
            &badge,
            "Unlock Agent Vault",
            &summary,
            &mut fields,
            "Unlock",
            None,
            last_err.as_deref(),
        )? {
            FormOutcome::Cancelled | FormOutcome::FallbackPam => {
                return Ok(Err("Vault unlock cancelled.".to_string()));
            }
            FormOutcome::Submitted => {
                let mut payload = SecretBuf::from_string(
                    json!({ "password": fields[0].value.as_str() }).to_string(),
                );
                fields[0].clear();
                host.show_busy(&badge, "Unlocking…", "Verifying master password");
                let res = run_vault_ctl_call_secret(profile, "unlock", &mut payload);
                if res.ok {
                    return Ok(Ok(res.data));
                }
                last_err = Some(
                    res.error
                        .unwrap_or_else(|| "Incorrect password. Try again.".to_string()),
                );
            }
        }
    }
    Ok(Err(last_err.unwrap_or_else(|| {
        "Unlock failed after maximum attempts.".to_string()
    })))
}

fn vault_unlock_flow(
    host: &mut TspHost,
    req_id: &str,
    profile: &str,
    reason: &str,
) -> Result<InteractionResponse, String> {
    match vault_unlock_interactive(host, profile, reason)? {
        Ok(data) => Ok(InteractionResponse {
            id: req_id.to_string(),
            ok: true,
            cancelled: false,
            text: format!("Unlocked Tyler Agent Vault ({profile})."),
            error: None,
            data,
        }),
        Err(err) => Ok(InteractionResponse {
            id: req_id.to_string(),
            ok: false,
            cancelled: err.contains("cancelled"),
            text: err.clone(),
            error: Some(err),
            data: json!({ "status": "cancelled" }),
        }),
    }
}

fn vault_submit_challenge_flow(
    host: &mut TspHost,
    req_id: &str,
    profile: &str,
    defaults: &Value,
) -> Result<InteractionResponse, String> {
    let Some(tab_id) = defaults.get("tab_id").and_then(|v| v.as_u64()).filter(|&n| n >= 1) else {
        return Err("submit_challenge requires a positive integer defaults.tab_id.".into());
    };
    let Some(origin) = defaults
        .get("origin")
        .and_then(|v| v.as_str())
        .and_then(exact_https_origin)
    else {
        return Err("submit_challenge requires an exact HTTPS origin in defaults.origin.".into());
    };
    let prompt_hint = defaults
        .get("prompt")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();

    let mut summary = vec![format!("Origin: {origin} (tab {tab_id})")];
    if !prompt_hint.is_empty() {
        summary.push(prompt_hint.to_string());
    }
    let badge = format!("Challenge · {}", profile_label(profile));
    let Some(mut code) = host.prompt_otp(&badge, "Verification Code Challenge", &summary, None)?
    else {
        return Ok(InteractionResponse {
            id: req_id.to_string(),
            ok: false,
            cancelled: true,
            text: "Challenge entry cancelled.".into(),
            error: Some("Challenge entry cancelled.".into()),
            data: json!({ "status": "cancelled" }),
        });
    };

    let mut payload = SecretBuf::from_string(
        json!({
            "tab_id": tab_id,
            "origin": origin,
            "code": code.as_str().trim(),
        })
        .to_string(),
    );
    code.clear();

    host.show_busy(&badge, "Blind-filling code…", &format!("Submitting to {origin}"));
    let res = run_vault_ctl_call_secret(profile, "submit_challenge", &mut payload);
    if !res.ok {
        return Ok(vault_call_to_response(req_id, res, "Challenge submission failed."));
    }
    let filled = res.data.get("filled").and_then(|v| v.as_bool()).unwrap_or(false);
    let submitted = res.data.get("submitted").and_then(|v| v.as_bool()).unwrap_or(false);
    let paused = res.data.get("paused").and_then(|v| v.as_bool()).unwrap_or(false);
    if !filled {
        return Ok(InteractionResponse {
            id: req_id.to_string(),
            ok: false,
            cancelled: false,
            text: format!(
                "No visible verification code input found on tab {tab_id} ({origin}). Use desktop_task handoff if the page needs manual interaction."
            ),
            error: Some("no_visible_fields".into()),
            data: res.data,
        });
    }
    let paused_note = if paused {
        " (desktop_task is still paused — click Resume in Tyler when ready)"
    } else {
        ""
    };
    let msg = if submitted {
        format!(
            "Verification code filled and submitted on tab {tab_id} ({origin}){paused_note}. Verify the resulting page with observe_page."
        )
    } else {
        format!(
            "Verification code filled on tab {tab_id} ({origin}){paused_note}. Click the page submit button or verify with observe_page."
        )
    };
    Ok(InteractionResponse {
        id: req_id.to_string(),
        ok: true,
        cancelled: false,
        text: msg,
        error: None,
        data: res.data,
    })
}

fn vault_prepare_login_flow(
    host: &mut TspHost,
    req_id: &str,
    profile: &str,
    defaults: &Value,
    manage: bool,
) -> Result<InteractionResponse, String> {
    let origin = match defaults
        .get("origin")
        .and_then(|v| v.as_str())
        .and_then(exact_https_origin)
    {
        Some(o) => o,
        None if manage => {
            let mut fields = vec![FormField::plain("origin", "HTTPS Origin", "https://", true)];
            match host.prompt_form(
                &format!("Vault · {}", profile_label(profile)),
                "Choose Desktop Login Origin",
                &["Enter the exact HTTPS origin (e.g. https://example.com).".into()],
                &mut fields,
                "Continue",
                None,
                None,
            )? {
                FormOutcome::Submitted => exact_https_origin(fields[0].value.as_str())
                    .ok_or_else(|| "Must be an exact HTTPS origin without path.".to_string())?,
                _ => {
                    return Ok(InteractionResponse {
                        id: req_id.to_string(),
                        ok: false,
                        cancelled: true,
                        text: "Selection cancelled.".into(),
                        error: Some("cancelled".into()),
                        data: json!({ "status": "cancelled" }),
                    });
                }
            }
        }
        None => return Err("prepare_login requires exact HTTPS defaults.origin.".into()),
    };
    let step = defaults
        .get("step")
        .and_then(|v| v.as_str())
        .unwrap_or("login");

    // 1. Check status; unlock inline if locked.
    let status = run_vault_ctl_read(profile, "status");
    if !status.ok {
        return Ok(vault_call_to_response(req_id, status, "Vault unavailable."));
    }
    let exists = status.data.get("exists").and_then(|v| v.as_bool()).unwrap_or(false);
    let locked = status.data.get("locked").and_then(|v| v.as_bool()).unwrap_or(true);
    let screen_locked = status
        .data
        .get("screen_locked")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let unattended = status
        .data
        .get("unattended_unlocked")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    if !exists {
        return vault_create_flow(host, req_id, profile);
    }
    if !manage && screen_locked && unattended {
        return Ok(InteractionResponse {
            id: req_id.to_string(),
            ok: true,
            cancelled: false,
            text: "Unattended vault unlocked; metadata unavailable. Only use a previously authorized sign-in.".into(),
            error: None,
            data: json!({ "status": "unattended", "profile": profile }),
        });
    }
    if locked {
        if let Err(err) = vault_unlock_interactive(
            host,
            profile,
            &format!("Unlock {profile} to prepare login for {origin}."),
        )? {
            return Ok(InteractionResponse {
                id: req_id.to_string(),
                ok: false,
                cancelled: err.contains("cancelled"),
                text: err.clone(),
                error: Some(err),
                data: json!({ "status": "locked" }),
            });
        }
    }

    // 2. Inventory matching logins.
    let inv = run_vault_ctl_read(profile, "list");
    if !inv.ok {
        return Ok(vault_call_to_response(req_id, inv, "Could not list vault items."));
    }
    let items = inv
        .data
        .get("items")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let preferred = inv
        .data
        .get("desktop_preferences")
        .and_then(|p| p.get(&origin))
        .and_then(|v| v.as_str())
        .map(str::to_string);

    let matches: Vec<&Value> = items
        .iter()
        .filter(|i| {
            i.get("kind").and_then(|v| v.as_str()) == Some("login")
                && i.get("origins")
                    .and_then(|v| v.as_array())
                    .map(|arr| arr.iter().any(|o| o.as_str() == Some(origin.as_str())))
                    .unwrap_or(false)
                && i.get("desktop_eligible").and_then(|v| v.as_bool()) != Some(false)
        })
        .collect();

    if !manage && matches.len() == 1 && preferred.is_none() && matches[0].get("owner").is_none() {
        let fields = matches[0]
            .get("fields")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        let avail = available_steps_for_fields(&fields);
        if avail.iter().any(|s| s == step) {
            return Ok(InteractionResponse {
                id: req_id.to_string(),
                ok: true,
                cancelled: false,
                text: format!(
                    "Saved login matches {origin} (available_steps: {}). Recheck the same owned tab and origin before requesting {step}; verify sign-in separately.",
                    avail.join(", ")
                ),
                error: None,
                data: json!({ "status": "ready", "available_steps": avail, "profile": profile }),
            });
        }
    }

    if !manage {
        if let Some(ref pref_id) = preferred {
            if let Some(found) = matches
                .iter()
                .find(|m| m.get("id").and_then(|v| v.as_str()) == Some(pref_id.as_str()))
            {
                let fields = found
                    .get("fields")
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default();
                let avail = available_steps_for_fields(&fields);
                if avail.iter().any(|s| s == step) {
                    return Ok(InteractionResponse {
                        id: req_id.to_string(),
                        ok: true,
                        cancelled: false,
                        text: format!(
                            "Preferred login matches {origin} (available_steps: {}). Recheck the same owned tab and origin before requesting {step}.",
                            avail.join(", ")
                        ),
                        error: None,
                        data: json!({ "status": "ready", "available_steps": avail, "profile": profile }),
                    });
                }
            }
        }
    }

    let badge = format!("Vault · {}", profile_label(profile));

    // If multiple accounts match or manage=true, let owner choose account.
    if manage || matches.len() > 1 || (matches.len() == 1 && matches[0].get("owner").is_some()) {
        let mut opts: Vec<SelectOption> = matches
            .iter()
            .filter_map(|m| {
                let id = m.get("id").and_then(|v| v.as_str())?;
                let alias = m.get("alias").and_then(|v| v.as_str()).unwrap_or(id);
                let cur = if preferred.as_deref() == Some(id) {
                    "(current) "
                } else {
                    ""
                };
                Some(SelectOption {
                    value: id.to_string(),
                    label: format!("{cur}{alias}"),
                    detail: Some(id.to_string()),
                    variant: Some(ButtonVariant::Default),
                })
            })
            .collect();
        if manage && preferred.is_some() {
            opts.push(SelectOption {
                value: "__clear__".to_string(),
                label: "Clear preference (use normal matching)".to_string(),
                detail: None,
                variant: Some(ButtonVariant::Quiet),
            });
        }
        opts.push(SelectOption {
            value: "__import__".to_string(),
            label: "Import login from everyday Vault…".to_string(),
            detail: Some("Copy from paired personal/work Vault with masked password".into()),
            variant: Some(ButtonVariant::Default),
        });
        opts.push(SelectOption {
            value: "__save__".to_string(),
            label: "Enter new login manually…".to_string(),
            detail: Some(format!("Save login for {origin}")),
            variant: Some(ButtonVariant::Default),
        });

        let picked = host.prompt_select(
            &badge,
            "Choose Desktop Account",
            &[
                format!("Origin: {origin}"),
                "Applies to future sign-ins by standard agents in this profile.".into(),
            ],
            &opts,
            None,
        )?;
        match picked.as_deref() {
            None => {
                return Ok(InteractionResponse {
                    id: req_id.to_string(),
                    ok: false,
                    cancelled: true,
                    text: "Account choice cancelled.".into(),
                    error: Some("cancelled".into()),
                    data: json!({ "status": "cancelled" }),
                });
            }
            Some("__import__") => {
                return vault_import_flow(host, req_id, profile, &json!({ "origin": origin }));
            }
            Some("__save__") => {
                return vault_save_login_flow(host, req_id, profile, &json!({ "origin": origin }));
            }
            Some("__clear__") => {
                let res = run_vault_ctl_call(
                    profile,
                    "desktop_preference",
                    &json!({ "origin": origin, "item": Value::Null }),
                );
                return Ok(vault_call_to_response(req_id, res, "Desktop preference cleared."));
            }
            Some(chosen_id) => {
                let res = run_vault_ctl_call(
                    profile,
                    "desktop_preference",
                    &json!({ "origin": origin, "item": chosen_id }),
                );
                if !res.ok {
                    return Ok(vault_call_to_response(req_id, res, "Failed to save preference."));
                }
                return Ok(InteractionResponse {
                    id: req_id.to_string(),
                    ok: true,
                    cancelled: false,
                    text: format!(
                        "Saved desktop login preference for {origin}. Recheck the tab and request {step}."
                    ),
                    error: None,
                    data: json!({ "status": "ready", "profile": profile, "origin": origin }),
                });
            }
        }
    }

    // No eligible saved login: offer Import, Manual Entry, or Handoff.
    let opts = vec![
        SelectOption {
            value: "import".to_string(),
            label: "Import from everyday Vault".to_string(),
            detail: Some("Copy login from your paired Bitwarden/KeePass/everyday Vault".into()),
            variant: Some(ButtonVariant::Primary),
        },
        SelectOption {
            value: "save".to_string(),
            label: "Save login manually (masked)".to_string(),
            detail: Some(format!("Enter username, password, and optional TOTP for {origin}")),
            variant: Some(ButtonVariant::Default),
        },
        SelectOption {
            value: "handoff".to_string(),
            label: "Hand off to browser window".to_string(),
            detail: Some("Let the agent pause and show the Tyler browser window".into()),
            variant: Some(ButtonVariant::Quiet),
        },
    ];
    let picked = host.prompt_select(
        &badge,
        "Missing Login",
        &[
            format!("No saved login for {origin} (step: {step})."),
            "Choose how to supply credentials privately:".into(),
        ],
        &opts,
        None,
    )?;

    match picked.as_deref() {
        Some("import") => vault_import_flow(host, req_id, profile, &json!({ "origin": origin })),
        Some("save") => vault_save_login_flow(host, req_id, profile, &json!({ "origin": origin })),
        Some("handoff") => Ok(InteractionResponse {
            id: req_id.to_string(),
            ok: false,
            cancelled: false,
            text: format!(
                "Owner requested browser handoff for {origin}. Call desktop_task op=handoff."
            ),
            error: Some("handoff_required".into()),
            data: json!({ "status": "handoff_required", "origin": origin }),
        }),
        _ => Ok(InteractionResponse {
            id: req_id.to_string(),
            ok: false,
            cancelled: true,
            text: "Login setup cancelled.".into(),
            error: Some("cancelled".into()),
            data: json!({ "status": "cancelled" }),
        }),
    }
}

fn available_steps_for_fields(fields: &[Value]) -> Vec<String> {
    let has = |k: &str| fields.iter().any(|f| f.as_str() == Some(k));
    let mut out = Vec::new();
    if has("username") && has("password") {
        out.push("login".to_string());
    }
    if has("password") {
        out.push("password_step".to_string());
    }
    if has("totp") {
        out.push("totp".to_string());
    }
    if has("passkey") {
        out.push("passkey".to_string());
    }
    out
}

fn vault_import_flow(
    host: &mut TspHost,
    req_id: &str,
    profile: &str,
    defaults: &Value,
) -> Result<InteractionResponse, String> {
    let badge = format!("Import · {}", profile_label(profile));
    let origin = defaults.get("origin").and_then(|v| v.as_str()).map(str::to_string);
    let query = defaults.get("query").and_then(|v| v.as_str()).map(str::to_string);
    let kind = defaults.get("kind").and_then(|v| v.as_str()).unwrap_or("login");

    // Ensure automation vault is unlocked first.
    let status = run_vault_ctl_read(profile, "status");
    if status.ok && status.data.get("locked").and_then(|v| v.as_bool()) == Some(true) {
        if let Err(err) = vault_unlock_interactive(host, profile, "Unlock Agent Vault before importing.")? {
            return Ok(InteractionResponse {
                id: req_id.to_string(),
                ok: false,
                cancelled: err.contains("cancelled"),
                text: err.clone(),
                error: Some(err),
                data: json!({ "status": "locked" }),
            });
        }
    }

    let mut fields = vec![FormField::secret_field(
        "everyday_password",
        "Everyday Vault master password",
        "Unlock paired everyday Vault to preview matches",
        true,
    )];
    let mut summary = vec![format!(
        "Importing {kind} into {} from your paired everyday Vault.",
        profile_label(profile)
    )];
    if let Some(o) = &origin {
        summary.push(format!("Filter origin: {o}"));
    }
    if let Some(q) = &query {
        summary.push(format!("Search query: {q}"));
    }

    let mut preview_err: Option<String> = None;
    let mut preview_items: Vec<Value> = Vec::new();
    let mut everyday_pw = SecretBuf::new();

    for _attempt in 1..=MAX_ATTEMPTS {
        match host.prompt_form(
            &badge,
            "Unlock Everyday Vault",
            &summary,
            &mut fields,
            "Preview Matches",
            None,
            preview_err.as_deref(),
        )? {
            FormOutcome::Submitted => {
                everyday_pw = fields[0].value.clone_buf();
                fields[0].clear();
                let mut params = json!({
                    "password": everyday_pw.as_str(),
                    "kind": kind,
                });
                if let Some(o) = &origin {
                    params["origin"] = json!(o);
                }
                if let Some(q) = &query {
                    params["query"] = json!(q);
                }
                let mut stdin_buf = SecretBuf::from_string(params.to_string());
                host.show_busy(&badge, "Searching everyday Vault…", "Fetching non-secret preview");
                let res = run_vault_ctl_call_secret(profile, "import_preview", &mut stdin_buf);
                if res.ok {
                    preview_items = res
                        .data
                        .get("items")
                        .and_then(|v| v.as_array())
                        .cloned()
                        .unwrap_or_default();
                    break;
                }
                everyday_pw.clear();
                preview_err = Some(res.error.unwrap_or_else(|| "Preview failed.".into()));
            }
            _ => {
                everyday_pw.clear();
                return Ok(InteractionResponse {
                    id: req_id.to_string(),
                    ok: false,
                    cancelled: true,
                    text: "Import cancelled.".into(),
                    error: Some("cancelled".into()),
                    data: json!({ "status": "cancelled" }),
                });
            }
        }
    }

    if preview_items.is_empty() {
        everyday_pw.clear();
        return Ok(InteractionResponse {
            id: req_id.to_string(),
            ok: false,
            cancelled: false,
            text: preview_err.unwrap_or_else(|| "No matching entries found in everyday Vault.".into()),
            error: Some("not_found".into()),
            data: json!({ "status": "not_found" }),
        });
    }

    let opts: Vec<SelectOption> = preview_items
        .iter()
        .filter_map(|item| {
            let id = item.get("id").and_then(|v| v.as_str())?;
            let title = item
                .get("title")
                .or_else(|| item.get("alias"))
                .and_then(|v| v.as_str())
                .unwrap_or(id);
            let username = item.get("username").and_then(|v| v.as_str()).unwrap_or("");
            Some(SelectOption {
                value: id.to_string(),
                label: title.to_string(),
                detail: if username.is_empty() {
                    None
                } else {
                    Some(username.to_string())
                },
                variant: Some(ButtonVariant::Primary),
            })
        })
        .collect();

    let picked = host.prompt_select(
        &badge,
        "Select Item to Import",
        &["Only the chosen item is copied into the automation Vault.".into()],
        &opts,
        None,
    )?;
    let Some(chosen_id) = picked else {
        everyday_pw.clear();
        return Ok(InteractionResponse {
            id: req_id.to_string(),
            ok: false,
            cancelled: true,
            text: "Import cancelled.".into(),
            error: Some("cancelled".into()),
            data: json!({ "status": "cancelled" }),
        });
    };

    let mut commit_params = json!({
        "password": everyday_pw.as_str(),
        "id": chosen_id,
        "kind": kind,
    });
    if let Some(o) = &origin {
        commit_params["origin"] = json!(o);
    }
    everyday_pw.clear();
    let mut commit_buf = SecretBuf::from_string(commit_params.to_string());
    host.show_busy(&badge, "Importing item…", "Saving into Agent Vault");
    let commit = run_vault_ctl_call_secret(profile, "import_commit", &mut commit_buf);
    Ok(vault_call_to_response(req_id, commit, "Imported item into Agent Vault."))
}

fn vault_save_login_flow(
    host: &mut TspHost,
    req_id: &str,
    profile: &str,
    defaults: &Value,
) -> Result<InteractionResponse, String> {
    let badge = format!("Vault · {}", profile_label(profile));
    let default_origin = defaults
        .get("origin")
        .and_then(|v| v.as_str())
        .unwrap_or("https://");
    let default_alias = defaults
        .get("alias")
        .and_then(|v| v.as_str())
        .unwrap_or_else(|| {
            default_origin
                .strip_prefix("https://")
                .unwrap_or("")
        });

    let mut fields = vec![
        FormField::plain("origin", "HTTPS Origin", default_origin, true),
        FormField::plain("alias", "Alias", default_alias, true),
        FormField::plain("username", "Username", "", true),
        FormField::secret_field("password", "Password", "Required", true),
        FormField::secret_field("confirm", "Confirm password", "Repeat password", true),
        FormField::secret_field("totp", "TOTP seed (optional)", "Base32 secret", false),
    ];

    let mut err: Option<String> = None;
    loop {
        match host.prompt_form(
            &badge,
            "Save Automation Login",
            &["Stored encrypted in Agent Vault. Never exposed to the LLM.".into()],
            &mut fields,
            "Save Login",
            None,
            err.as_deref(),
        )? {
            FormOutcome::Submitted => {
                let Some(origin) = exact_https_origin(fields[0].value.as_str()) else {
                    err = Some("Origin must be an exact https://host[:port].".into());
                    continue;
                };
                if fields[3].value.as_str() != fields[4].value.as_str() {
                    err = Some("Passwords do not match.".into());
                    continue;
                }
                let mut item_fields = json!({
                    "username": fields[2].value.as_str(),
                    "password": fields[3].value.as_str(),
                    "mode": "web_app",
                });
                if !fields[5].value.is_empty() {
                    item_fields["totp"] = json!(fields[5].value.as_str());
                }
                let payload_obj = json!({
                    "kind": "login",
                    "alias": fields[1].value.as_str().trim(),
                    "origins": [origin],
                    "fields": item_fields,
                });
                let mut buf = SecretBuf::from_string(payload_obj.to_string());
                for f in &mut fields {
                    f.clear();
                }
                host.show_busy(&badge, "Saving login…", "Writing to Agent Vault");
                let res = run_vault_ctl_call_secret(profile, "save", &mut buf);
                return Ok(vault_call_to_response(req_id, res, "Login saved in Agent Vault."));
            }
            _ => {
                for f in &mut fields {
                    f.clear();
                }
                return Ok(InteractionResponse {
                    id: req_id.to_string(),
                    ok: false,
                    cancelled: true,
                    text: "Save login cancelled.".into(),
                    error: Some("cancelled".into()),
                    data: json!({ "status": "cancelled" }),
                });
            }
        }
    }
}

fn vault_update_login_flow(
    host: &mut TspHost,
    req_id: &str,
    profile: &str,
) -> Result<InteractionResponse, String> {
    let badge = format!("Vault · {}", profile_label(profile));
    let inv = run_vault_ctl_read(profile, "list");
    if !inv.ok {
        return Ok(vault_call_to_response(req_id, inv, "Could not list items."));
    }
    let items = inv
        .data
        .get("items")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let opts: Vec<SelectOption> = items
        .iter()
        .filter(|i| i.get("kind").and_then(|v| v.as_str()) == Some("login") && i.get("owner").is_none())
        .filter_map(|i| {
            let id = i.get("id").and_then(|v| v.as_str())?;
            let alias = i.get("alias").and_then(|v| v.as_str()).unwrap_or(id);
            Some(SelectOption {
                value: id.to_string(),
                label: alias.to_string(),
                detail: Some(id.to_string()),
                variant: Some(ButtonVariant::Default),
            })
        })
        .collect();
    if opts.is_empty() {
        return Ok(InteractionResponse {
            id: req_id.to_string(),
            ok: false,
            cancelled: false,
            text: "No editable local logins in this vault.".into(),
            error: Some("empty".into()),
            data: json!({ "status": "empty" }),
        });
    }
    let Some(item_id) = host.prompt_select(
        &badge,
        "Select Login to Update",
        &["Choose a local login to update its password or TOTP seed.".into()],
        &opts,
        None,
    )?
    else {
        return Ok(InteractionResponse {
            id: req_id.to_string(),
            ok: false,
            cancelled: true,
            text: "Update cancelled.".into(),
            error: Some("cancelled".into()),
            data: json!({ "status": "cancelled" }),
        });
    };

    let mut fields = vec![
        FormField::secret_field("password", "New password (optional)", "Leave blank to keep", false),
        FormField::secret_field("confirm", "Confirm new password", "Repeat if changing", false),
        FormField::secret_field("totp", "New TOTP seed (optional)", "Leave blank to keep", false),
    ];
    let mut err: Option<String> = None;
    loop {
        match host.prompt_form(
            &badge,
            "Update Login Credentials",
            &[format!("Item ID: {item_id}")],
            &mut fields,
            "Update",
            None,
            err.as_deref(),
        )? {
            FormOutcome::Submitted => {
                if !fields[0].value.is_empty() && fields[0].value.as_str() != fields[1].value.as_str() {
                    err = Some("Passwords do not match.".into());
                    continue;
                }
                let mut patch = serde_json::Map::new();
                if !fields[0].value.is_empty() {
                    patch.insert("password".into(), json!(fields[0].value.as_str()));
                }
                if !fields[2].value.is_empty() {
                    patch.insert("totp".into(), json!(fields[2].value.as_str()));
                }
                if patch.is_empty() {
                    err = Some("Enter a new password or TOTP seed.".into());
                    continue;
                }
                let mut buf = SecretBuf::from_string(
                    json!({ "id": item_id, "fields": Value::Object(patch) }).to_string(),
                );
                for f in &mut fields {
                    f.clear();
                }
                host.show_busy(&badge, "Updating login…", "Saving changes");
                let res = run_vault_ctl_call_secret(profile, "update_fields", &mut buf);
                return Ok(vault_call_to_response(req_id, res, "Login updated."));
            }
            _ => {
                for f in &mut fields {
                    f.clear();
                }
                return Ok(InteractionResponse {
                    id: req_id.to_string(),
                    ok: false,
                    cancelled: true,
                    text: "Update cancelled.".into(),
                    error: Some("cancelled".into()),
                    data: json!({ "status": "cancelled" }),
                });
            }
        }
    }
}

fn vault_decide_request_flow(
    host: &mut TspHost,
    req_id: &str,
    profile: &str,
    defaults: &Value,
) -> Result<InteractionResponse, String> {
    let badge = format!("Vault · {}", profile_label(profile));
    let reqs = run_vault_ctl_read(profile, "requests");
    if !reqs.ok {
        return Ok(vault_call_to_response(req_id, reqs, "Could not load requests."));
    }
    let list = reqs
        .data
        .get("requests")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    if list.is_empty() {
        return Ok(InteractionResponse {
            id: req_id.to_string(),
            ok: true,
            cancelled: false,
            text: "No pending Agent Vault requests.".into(),
            error: None,
            data: json!({ "status": "empty" }),
        });
    }

    let wanted_id = defaults.get("request_id").and_then(|v| v.as_str());
    let target = if let Some(wid) = wanted_id {
        list.iter()
            .find(|r| r.get("id").and_then(|v| v.as_str()) == Some(wid))
            .cloned()
    } else if list.len() == 1 {
        list.first().cloned()
    } else {
        let opts: Vec<SelectOption> = list
            .iter()
            .filter_map(|r| {
                let id = r.get("id").and_then(|v| v.as_str())?;
                let origin = r.get("origin").and_then(|v| v.as_str()).unwrap_or("request");
                let kind = r.get("kind").and_then(|v| v.as_str()).unwrap_or("login");
                Some(SelectOption {
                    value: id.to_string(),
                    label: format!("{kind} · {origin}"),
                    detail: Some(id.to_string()),
                    variant: Some(ButtonVariant::Default),
                })
            })
            .collect();
        let picked = host.prompt_select(&badge, "Pending Requests", &[], &opts, None)?;
        picked.and_then(|id| {
            list.iter()
                .find(|r| r.get("id").and_then(|v| v.as_str()) == Some(id.as_str()))
                .cloned()
        })
    };

    let Some(target) = target else {
        return Ok(InteractionResponse {
            id: req_id.to_string(),
            ok: false,
            cancelled: true,
            text: "Decision cancelled.".into(),
            error: Some("cancelled".into()),
            data: json!({ "status": "cancelled" }),
        });
    };

    let target_id = target
        .get("id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let origin = target
        .get("origin")
        .and_then(|v| v.as_str())
        .unwrap_or("unknown");

    let mut chosen_item: Option<String> = None;
    if let Some(eligible) = target.get("eligible_items").and_then(|v| v.as_array()) {
        if eligible.len() > 1 {
            let item_opts: Vec<SelectOption> = eligible
                .iter()
                .filter_map(|it| {
                    let id = it.get("id").and_then(|v| v.as_str())?;
                    let alias = it.get("alias").and_then(|v| v.as_str()).unwrap_or(id);
                    Some(SelectOption {
                        value: id.to_string(),
                        label: alias.to_string(),
                        detail: Some(id.to_string()),
                        variant: Some(ButtonVariant::Default),
                    })
                })
                .collect();
            chosen_item = host.prompt_select(
                &badge,
                "Select Eligible Account",
                &[format!("Origin: {origin}")],
                &item_opts,
                None,
            )?;
        } else if let Some(only) = eligible.first() {
            chosen_item = only.get("id").and_then(|v| v.as_str()).map(str::to_string);
        }
    }

    let decision_opts = vec![
        SelectOption {
            value: "once".into(),
            label: "Allow once".into(),
            detail: Some("Grant only this single request".into()),
            variant: Some(ButtonVariant::Primary),
        },
        SelectOption {
            value: "task".into(),
            label: "Allow for this task".into(),
            detail: Some("Grant until the task ends".into()),
            variant: Some(ButtonVariant::Default),
        },
        SelectOption {
            value: "always".into(),
            label: "Always allow for this agent".into(),
            detail: Some("Standing grant for this agent + origin".into()),
            variant: Some(ButtonVariant::Default),
        },
        SelectOption {
            value: "deny".into(),
            label: "Deny".into(),
            detail: Some("Reject this request".into()),
            variant: Some(ButtonVariant::Danger),
        },
    ];

    let Some(decision) = host.prompt_select(
        &badge,
        "Decide Vault Request",
        &[format!("Request: {target_id}"), format!("Origin: {origin}")],
        &decision_opts,
        None,
    )?
    else {
        return Ok(InteractionResponse {
            id: req_id.to_string(),
            ok: false,
            cancelled: true,
            text: "Decision cancelled.".into(),
            error: Some("cancelled".into()),
            data: json!({ "status": "cancelled" }),
        });
    };

    let mut params = json!({ "id": target_id, "decision": decision });
    if let Some(it) = chosen_item {
        params["item"] = json!(it);
    }
    host.show_busy(&badge, "Applying decision…", &format!("Decision: {decision}"));
    let res = run_vault_ctl_call(profile, "decide", &params);
    Ok(vault_call_to_response(req_id, res, "Decision recorded."))
}

fn vault_submit_card_flow(
    host: &mut TspHost,
    req_id: &str,
    profile: &str,
    defaults: &Value,
) -> Result<InteractionResponse, String> {
    let badge = format!("Card · {}", profile_label(profile));
    let cards = run_vault_ctl_call(profile, "list_cards", &json!({}));
    if !cards.ok {
        return Ok(vault_call_to_response(req_id, cards, "Could not list saved cards."));
    }
    let list = cards
        .data
        .get("cards")
        .or_else(|| cards.data.get("items"))
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    if list.is_empty() {
        return Ok(InteractionResponse {
            id: req_id.to_string(),
            ok: false,
            cancelled: false,
            text: "No saved payment cards in Agent Vault.".into(),
            error: Some("empty".into()),
            data: json!({ "status": "empty" }),
        });
    }
    let opts: Vec<SelectOption> = list
        .iter()
        .filter_map(|c| {
            let id = c.get("id").and_then(|v| v.as_str())?;
            let alias = c.get("alias").and_then(|v| v.as_str()).unwrap_or(id);
            let last4 = c.get("last4").and_then(|v| v.as_str()).unwrap_or("••••");
            Some(SelectOption {
                value: id.to_string(),
                label: format!("{alias} (•••• {last4})"),
                detail: None,
                variant: Some(ButtonVariant::Primary),
            })
        })
        .collect();
    let Some(card_id) = host.prompt_select(
        &badge,
        "Select Card to Blind-Fill",
        &["Card details are blind-filled directly by Tyler and never exposed to the agent.".into()],
        &opts,
        None,
    )?
    else {
        return Ok(InteractionResponse {
            id: req_id.to_string(),
            ok: false,
            cancelled: true,
            text: "Card fill cancelled.".into(),
            error: Some("cancelled".into()),
            data: json!({ "status": "cancelled" }),
        });
    };

    let mut params = defaults.clone();
    params["card_id"] = json!(card_id);
    host.show_busy(&badge, "Blind-filling card…", "Submitting via Tyler");
    let res = run_vault_ctl_call(profile, "submit_card", &params);
    Ok(vault_call_to_response(req_id, res, "Card blind-filled."))
}

fn vault_mode_flow(
    host: &mut TspHost,
    req_id: &str,
    profile: &str,
) -> Result<InteractionResponse, String> {
    let badge = format!("Vault · {}", profile_label(profile));
    let opts = vec![
        SelectOption {
            value: "auto".into(),
            label: "auto".into(),
            detail: Some("Use grants automatically when unlocked".into()),
            variant: Some(ButtonVariant::Default),
        },
        SelectOption {
            value: "manual".into(),
            label: "manual".into(),
            detail: Some("Require owner confirmation for each request".into()),
            variant: Some(ButtonVariant::Default),
        },
        SelectOption {
            value: "unattended".into(),
            label: "unattended".into(),
            detail: Some("Keep authorized items usable while screen-locked".into()),
            variant: Some(ButtonVariant::Default),
        },
        SelectOption {
            value: "desktop".into(),
            label: "desktop".into(),
            detail: Some("Desktop-session gated access".into()),
            variant: Some(ButtonVariant::Default),
        },
    ];
    let Some(mode) = host.prompt_select(
        &badge,
        "Set Agent Vault Mode",
        &[format!("Profile: {profile}")],
        &opts,
        None,
    )?
    else {
        return Ok(InteractionResponse {
            id: req_id.to_string(),
            ok: false,
            cancelled: true,
            text: "Mode change cancelled.".into(),
            error: Some("cancelled".into()),
            data: json!({ "status": "cancelled" }),
        });
    };
    let res = run_vault_ctl_call(profile, "mode", &json!({ "mode": mode }));
    Ok(vault_call_to_response(req_id, res, &format!("Vault mode set to {mode}.")))
}

fn vault_create_flow(
    host: &mut TspHost,
    req_id: &str,
    profile: &str,
) -> Result<InteractionResponse, String> {
    let badge = format!("Vault · {}", profile_label(profile));
    let mut fields = vec![
        FormField::secret_field("password", "New master password", "At least 10 characters", true),
        FormField::secret_field("confirm", "Confirm master password", "Repeat password", true),
    ];
    let mut err: Option<String> = None;
    loop {
        match host.prompt_form(
            &badge,
            "Create Agent Vault",
            &[format!("Initialize encrypted Agent Vault for {profile}.")],
            &mut fields,
            "Create Vault",
            None,
            err.as_deref(),
        )? {
            FormOutcome::Submitted => {
                if fields[0].value.as_str() != fields[1].value.as_str() {
                    err = Some("Passwords do not match.".into());
                    continue;
                }
                let mut buf = SecretBuf::from_string(
                    json!({ "password": fields[0].value.as_str() }).to_string(),
                );
                for f in &mut fields {
                    f.clear();
                }
                host.show_busy(&badge, "Creating vault…", "Generating keys");
                let res = run_vault_ctl_call_secret(profile, "create", &mut buf);
                return Ok(vault_call_to_response(req_id, res, "Agent Vault created."));
            }
            _ => {
                for f in &mut fields {
                    f.clear();
                }
                return Ok(InteractionResponse {
                    id: req_id.to_string(),
                    ok: false,
                    cancelled: true,
                    text: "Vault creation cancelled.".into(),
                    error: Some("cancelled".into()),
                    data: json!({ "status": "cancelled" }),
                });
            }
        }
    }
}

fn vault_pair_flow(
    host: &mut TspHost,
    req_id: &str,
    profile: &str,
    defaults: &Value,
) -> Result<InteractionResponse, String> {
    let badge = format!("Pair · {}", profile_label(profile));
    let default_client = defaults
        .get("client")
        .and_then(|v| v.as_str())
        .unwrap_or("codex");
    let default_reg = defaults
        .get("registration")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let mut fields = vec![
        FormField::plain("client", "Client (pi|omp|codex|cursor|agy)", default_client, true),
        FormField::plain("registration", "43-char Registration ID", default_reg, true),
    ];
    match host.prompt_form(
        &badge,
        "Pair Agent Client",
        &[format!("Profile: {profile}")],
        &mut fields,
        "Pair",
        None,
        None,
    )? {
        FormOutcome::Submitted => {
            let client = fields[0].value.as_str().trim().to_string();
            let reg = fields[1].value.as_str().trim().to_string();
            let out = Command::new(resolve_vault_pair_bin())
                .args(["--client", &client, "--profile", profile, "--registration", &reg])
                .stdin(Stdio::null())
                .output()
                .map_err(|e| format!("spawn tyler-vault-pair: {e}"))?;
            let ok = out.status.success();
            let msg = if ok {
                String::from_utf8_lossy(&out.stdout).trim().to_string()
            } else {
                String::from_utf8_lossy(&out.stderr).trim().to_string()
            };
            Ok(InteractionResponse {
                id: req_id.to_string(),
                ok,
                cancelled: false,
                text: msg,
                error: None,
                data: json!({ "status": if ok { "paired" } else { "error" } }),
            })
        }
        _ => Ok(InteractionResponse {
            id: req_id.to_string(),
            ok: false,
            cancelled: true,
            text: "Pairing cancelled.".into(),
            error: Some("cancelled".into()),
            data: json!({ "status": "cancelled" }),
        }),
    }
}

fn vault_confirm_simple_flow(
    host: &mut TspHost,
    req_id: &str,
    profile: &str,
    title: &str,
    prompt: &str,
    op: &str,
    params: &Value,
    ok_msg: &str,
) -> Result<InteractionResponse, String> {
    let badge = format!("Vault · {}", profile_label(profile));
    let opts = vec![
        SelectOption {
            value: "confirm".into(),
            label: title.to_string(),
            detail: Some(prompt.to_string()),
            variant: Some(ButtonVariant::Danger),
        },
        SelectOption {
            value: "cancel".into(),
            label: "Cancel".into(),
            detail: None,
            variant: Some(ButtonVariant::Quiet),
        },
    ];
    let picked = host.prompt_select(&badge, title, &[prompt.to_string()], &opts, None)?;
    if picked.as_deref() != Some("confirm") {
        return Ok(InteractionResponse {
            id: req_id.to_string(),
            ok: false,
            cancelled: true,
            text: "Action cancelled.".into(),
            error: Some("cancelled".into()),
            data: json!({ "status": "cancelled" }),
        });
    }
    let res = run_vault_ctl_call(profile, op, params);
    Ok(vault_call_to_response(req_id, res, ok_msg))
}

fn vault_tty_fallback_flow(
    host: &mut TspHost,
    req_id: &str,
    profile: &str,
    action: &str,
    defaults: &Value,
) -> Result<InteractionResponse, String> {
    let badge = format!("Vault · {}", profile_label(profile));
    let opts = vec![
        SelectOption {
            value: "run".into(),
            label: format!("Run `tyler-vault-ctl prompt {action}`"),
            detail: Some("Delegates this admin action directly to tyler-vault-ctl".into()),
            variant: Some(ButtonVariant::Primary),
        },
        SelectOption {
            value: "cancel".into(),
            label: "Cancel".into(),
            detail: None,
            variant: Some(ButtonVariant::Quiet),
        },
    ];
    let picked = host.prompt_select(
        &badge,
        &format!("Tyler Vault: {action}"),
        &[format!("Profile: {profile}")],
        &opts,
        None,
    )?;
    if picked.as_deref() != Some("run") {
        return Ok(InteractionResponse {
            id: req_id.to_string(),
            ok: false,
            cancelled: true,
            text: "Cancelled.".into(),
            error: Some("cancelled".into()),
            data: json!({ "status": "cancelled" }),
        });
    }
    let mut cmd = Command::new(resolve_vault_ctl_bin());
    cmd.args(["--profile", profile, "--auto-spawn", "--tty", "prompt", action]);
    if defaults.is_object() && !defaults.as_object().map(|m| m.is_empty()).unwrap_or(true) {
        cmd.args(["--defaults-json", &defaults.to_string()]);
    }
    let out = cmd.output().map_err(|e| format!("spawn tyler-vault-ctl: {e}"))?;
    let ok = out.status.success();
    let text = if ok {
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    } else {
        String::from_utf8_lossy(&out.stderr).trim().to_string()
    };
    Ok(InteractionResponse {
        id: req_id.to_string(),
        ok,
        cancelled: false,
        text,
        error: None,
        data: json!({ "status": if ok { "ok" } else { "error" } }),
    })
}

// ---------------------------------------------------------------------------
// 3. Elevate (sudo + Tyler Agent Vault sudo lease + PAM fallback)
// ---------------------------------------------------------------------------

fn handle_elevate(
    host: &mut TspHost,
    req: &InteractionRequest,
) -> Result<InteractionResponse, String> {
    let argv: Vec<String> = req
        .payload
        .get("argv")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    let reason = req
        .payload
        .get("reason")
        .and_then(|v| v.as_str())
        .unwrap_or("Privilege elevation requested");
    let cwd = req
        .payload
        .get("cwd")
        .and_then(|v| v.as_str())
        .unwrap_or(&req.cwd);
    let timeout_sec = req
        .payload
        .get("timeoutSec")
        .and_then(|v| v.as_u64())
        .unwrap_or(120)
        .clamp(1, 600);

    let cmd_display = format_shell_argv(&argv);
    let host_name = local_hostname();
    let summary = vec![
        format!("$ {cmd_display}"),
        format!("Reason: {reason}"),
        format!("Host: {host_name} · cwd: {cwd} · agent: {}", req.agent),
    ];

    // Check Tyler Agent Vault sudo://<hostname> first.
    let mut use_pam = false;
    if let Some(mut auth) = probe_vault_sudo(&argv, cwd, reason, &req.agent, None) {
        if auth.status == "locked" {
            let mut unlocked = false;
            let mut err: Option<String> = None;
            for _ in 1..=MAX_ATTEMPTS {
                let mut fields = vec![FormField::secret_field(
                    "vault_pw",
                    "Agent Vault password (unlock for sudo lease)",
                    "Enter Agent Vault password",
                    true,
                )];
                match host.prompt_form_with_style(
                    "Elevate · Vault",
                    "Unlock Vault for Sudo",
                    &summary,
                    &mut fields,
                    "Unlock Vault",
                    Some(("Use PAM instead", Msg::FallbackPam)),
                    err.as_deref(),
                    SummaryStyle::CommandCards,
                )? {
                    FormOutcome::Submitted => {
                        let res = unlock_vault_admin_socket(&auth.socket_path, &mut fields[0].value);
                        if res.ok {
                            unlocked = true;
                            break;
                        }
                        err = Some(res.error.unwrap_or_else(|| "Incorrect Vault password.".into()));
                    }
                    FormOutcome::FallbackPam => {
                        use_pam = true;
                        break;
                    }
                    FormOutcome::Cancelled => {
                        return Ok(InteractionResponse {
                            id: req.id.clone(),
                            ok: false,
                            cancelled: true,
                            text: "Elevation cancelled by user.".into(),
                            error: Some("cancelled".into()),
                            data: json!({ "status": "cancelled" }),
                        });
                    }
                }
            }
            if unlocked {
                if let Ok(reauth) = reauthorize_vault_sudo(
                    &auth.socket_path,
                    &argv,
                    cwd,
                    reason,
                    &req.agent,
                    None,
                    None,
                ) {
                    auth = reauth;
                }
            } else if !use_pam {
                use_pam = true;
            }
        }

        if !use_pam && auth.status == "pending" {
            if let Some(vault_res) =
                prompt_vault_sudo_approval(host, &req.id, &summary, &auth, &argv, cwd, reason, &req.agent, timeout_sec)?
            {
                return Ok(vault_res);
            }
        } else if !use_pam && auth.status == "approved" {
            if let (Some(token), Some(digest)) = (auth.token.as_deref(), auth.digest.as_deref()) {
                host.show_busy("Elevate", "Running as root…", &cmd_display);
                if let Ok(res) =
                    run_elevated_with_vault(&argv, cwd, &auth.socket_path, token, digest, timeout_sec)
                {
                    if !res.auth_rejected {
                        return Ok(elevate_result_to_response(&req.id, &argv, &res));
                    }
                }
            }
        }
    }

    // Fallback: interactive masked PAM authentication with exact argv review.
    let mut last_err: Option<String> = None;
    for attempt in 1..=MAX_ATTEMPTS {
        let mut fields = vec![FormField::secret_field(
            "pam",
            &format!("PAM sudo password (attempt {attempt}/{MAX_ATTEMPTS})"),
            "Enter your Linux password",
            true,
        )];
        match host.prompt_form_with_style(
            "Elevate · PAM",
            "Approve Root Command",
            &summary,
            &mut fields,
            "Authenticate & Run",
            None,
            last_err.as_deref(),
            SummaryStyle::CommandCards,
        )? {
            FormOutcome::Submitted => {
                host.show_busy("Elevate", "Running as root…", &cmd_display);
                let run = run_elevated_pam(&argv, cwd, &mut fields[0].value, timeout_sec)?;
                if run.auth_rejected && attempt < MAX_ATTEMPTS {
                    last_err = Some("PAM authentication rejected. Try again.".into());
                    continue;
                }
                return Ok(elevate_result_to_response(&req.id, &argv, &run));
            }
            FormOutcome::Cancelled | FormOutcome::FallbackPam => {
                return Ok(InteractionResponse {
                    id: req.id.clone(),
                    ok: false,
                    cancelled: true,
                    text: "Elevation cancelled by user.".into(),
                    error: Some("cancelled".into()),
                    data: json!({ "status": "cancelled" }),
                });
            }
        }
    }

    Ok(InteractionResponse {
        id: req.id.clone(),
        ok: false,
        cancelled: false,
        text: "PAM authentication failed after 3 attempts.".into(),
        error: Some("auth_failed".into()),
        data: json!({ "status": "auth_failed" }),
    })
}

#[allow(clippy::too_many_arguments)]
fn prompt_vault_sudo_approval(
    host: &mut TspHost,
    req_id: &str,
    summary: &[String],
    auth: &VaultSudoAuth,
    argv: &[String],
    cwd: &str,
    reason: &str,
    agent: &str,
    timeout_sec: u64,
) -> Result<Option<InteractionResponse>, String> {
    let opts = vec![
        SelectOption {
            value: "once".into(),
            label: "Approve once (Tyler Vault sudo)".into(),
            detail: Some("Single-use zero-knowledge askpass claim".into()),
            variant: Some(ButtonVariant::Primary),
        },
        SelectOption {
            value: "task".into(),
            label: "Approve for this task".into(),
            detail: Some("Bounded task-scoped sudo lease in Agent Vault".into()),
            variant: Some(ButtonVariant::Default),
        },
        SelectOption {
            value: "__pam__".into(),
            label: "Authenticate with PAM password instead".into(),
            detail: Some("Skip Vault lease and enter Linux password".into()),
            variant: Some(ButtonVariant::Quiet),
        },
        SelectOption {
            value: "deny".into(),
            label: "Deny".into(),
            detail: Some("Reject root execution".into()),
            variant: Some(ButtonVariant::Danger),
        },
    ];
    let picked = host.prompt_select_with_style(
        "Elevate · Vault",
        "Approve Root Command",
        summary,
        &opts,
        None,
        SummaryStyle::CommandCards,
        Tone::Warning,
    )?;
    match picked.as_deref() {
        Some("__pam__") => Ok(None),
        Some("once") | Some("task") => {
            let decision = picked.as_deref().unwrap_or("once");
            let Some(rid) = auth.request_id.as_deref() else {
                return Ok(None);
            };
            decide_vault_sudo(&auth.socket_path, rid, decision, Some(&auth.resource))?;
            let reauth = reauthorize_vault_sudo(
                &auth.socket_path,
                argv,
                cwd,
                reason,
                agent,
                Some(rid),
                auth.task.as_deref(),
            )?;
            if reauth.status == "approved" {
                if let (Some(token), Some(digest)) = (reauth.token.as_deref(), reauth.digest.as_deref()) {
                    let cmd_display = format_shell_argv(argv);
                    host.show_busy("Elevate", "Running as root…", &cmd_display);
                    let run = run_elevated_with_vault(
                        argv,
                        cwd,
                        &auth.socket_path,
                        token,
                        digest,
                        timeout_sec,
                    )?;
                    return Ok(Some(elevate_result_to_response(req_id, argv, &run)));
                }
            }
            Ok(None)
        }
        _ => {
            if let Some(rid) = auth.request_id.as_deref() {
                let _ = decide_vault_sudo(&auth.socket_path, rid, "deny", None);
            }
            Ok(Some(InteractionResponse {
                id: req_id.to_string(),
                ok: false,
                cancelled: true,
                text: "Elevation denied by user.".into(),
                error: Some("denied".into()),
                data: json!({ "status": "denied" }),
            }))
        }
    }
}

fn elevate_result_to_response(
    req_id: &str,
    argv: &[String],
    res: &ElevatedRunResult,
) -> InteractionResponse {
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
    let ok = res.exit_code == Some(0) && !res.timed_out && !res.auth_rejected;
    InteractionResponse {
        id: req_id.to_string(),
        ok,
        cancelled: false,
        text,
        error: if ok { None } else { Some(format!("exit {code}")) },
        data: serde_json::to_value(res).unwrap_or(Value::Null),
    }
}

// ---------------------------------------------------------------------------
// 4. GPG key unlock flow
// ---------------------------------------------------------------------------

fn handle_gpg_unlock(
    host: &mut TspHost,
    req: &InteractionRequest,
) -> Result<InteractionResponse, String> {
    let reason = req
        .payload
        .get("reason")
        .and_then(|v| v.as_str())
        .unwrap_or("Unlock GPG signing key");
    let key: SigningKeyInfo = serde_json::from_value(
        req.payload.get("key").cloned().unwrap_or(Value::Null),
    )
    .map_err(|e| format!("invalid gpg key info: {e}"))?;

    if is_key_unlocked(&key.signing_grip) {
        return Ok(InteractionResponse {
            id: req.id.clone(),
            ok: true,
            cancelled: false,
            text: format!("GPG signing key {} ({}) is already unlocked.", key.key_id, key.uid),
            error: None,
            data: json!({ "status": "already_unlocked", "keyId": key.key_id }),
        });
    }

    let summary = vec![
        format!("Key: {} ({})", key.key_id, key.uid),
        format!("Reason: {reason}"),
    ];
    let mut last_err: Option<String> = None;

    for attempt in 1..=MAX_ATTEMPTS {
        let mut fields = vec![FormField::secret_field(
            "passphrase",
            &format!("GPG passphrase (attempt {attempt}/{MAX_ATTEMPTS})"),
            "Enter signing key passphrase",
            true,
        )];
        match host.prompt_form(
            "GPG",
            "Unlock Signing Key",
            &summary,
            &mut fields,
            "Unlock Key",
            None,
            last_err.as_deref(),
        )? {
            FormOutcome::Submitted => {
                host.show_busy("GPG", "Unlocking key…", "Caching in gpg-agent");
                let res = unlock_gpg_key(&key.key_id, &mut fields[0].value);
                if res.ok {
                    return Ok(InteractionResponse {
                        id: req.id.clone(),
                        ok: true,
                        cancelled: false,
                        text: format!(
                            "Unlocked GPG signing key {} ({}) and cached passphrase in gpg-agent.",
                            key.key_id, key.uid
                        ),
                        error: None,
                        data: json!({ "status": "unlocked", "keyId": key.key_id }),
                    });
                }
                if res.bad_passphrase && attempt < MAX_ATTEMPTS {
                    last_err = Some("Bad passphrase. Try again.".into());
                    continue;
                }
                let err = res
                    .error
                    .unwrap_or_else(|| "Failed to unlock GPG key.".into());
                return Ok(InteractionResponse {
                    id: req.id.clone(),
                    ok: false,
                    cancelled: false,
                    text: err.clone(),
                    error: Some(err),
                    data: json!({ "status": "failed" }),
                });
            }
            _ => {
                return Ok(InteractionResponse {
                    id: req.id.clone(),
                    ok: false,
                    cancelled: true,
                    text: "GPG unlock cancelled.".into(),
                    error: Some("cancelled".into()),
                    data: json!({ "status": "cancelled" }),
                });
            }
        }
    }

    Ok(InteractionResponse {
        id: req.id.clone(),
        ok: false,
        cancelled: false,
        text: "GPG unlock failed after 3 attempts.".into(),
        error: Some("auth_failed".into()),
        data: json!({ "status": "auth_failed" }),
    })
}

/// Render a static plain-text preview for smoke testing without a live Tern TTY.
pub fn render_demo_plain(kind: &str) -> String {
    let view = match kind {
        "approval" => render_select_view(
            "Tyler · Work",
            "Approval Required",
            &[
                "Click Submit Order · Request #42 · expires in 120s".into(),
                "Origin: https://app.example.com".into(),
                "Effect: submit form".into(),
            ],
            &[
                SelectOption {
                    value: "deny".into(),
                    label: "Deny".into(),
                    detail: Some("Reject this browser action".into()),
                    variant: Some(ButtonVariant::Danger),
                },
                SelectOption {
                    value: "approve".into(),
                    label: "Approve once".into(),
                    detail: Some("Allow request #42".into()),
                    variant: Some(ButtonVariant::Primary),
                },
                SelectOption {
                    value: "approve_for_task".into(),
                    label: "Allow submit form on https://app.example.com for this task".into(),
                    detail: None,
                    variant: Some(ButtonVariant::Default),
                },
            ],
            0,
            None,
        ),
        "otp" => render_otp_view(
            "Challenge · Personal",
            "Verification Code Challenge",
            &["Origin: https://accounts.example.com (tab 3)".into()],
            &SecretBuf::from_string("123".into()),
            false,
            None,
        ),
        _ => {
            let fields = vec![FormField::secret_field(
                "pam",
                "PAM sudo password",
                "Enter your Linux password",
                true,
            )];
            render_form_view_with_style(
                "Elevate · PAM",
                "Approve Root Command",
                &[
                    "$ nixos-rebuild switch --flake .#workstation".into(),
                    "Reason: Activate updated configuration".into(),
                ],
                &fields,
                0,
                "Authenticate & Run",
                None,
                None,
                SummaryStyle::CommandCards,
            )
        }
    };
    view.plain(80)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn demo_plain_renders_all_three_drawer_types() {
        let approval = render_demo_plain("approval");
        assert!(approval.contains("Approval Required"));
        assert!(approval.contains("Approve once"));

        let otp = render_demo_plain("otp");
        assert!(otp.contains("Verification Code Challenge"));

        let elevate = render_demo_plain("elevate");
        assert!(elevate.contains("Approve Root Command"));
        assert!(elevate.contains("nixos-rebuild"));
    }

    #[test]
    fn base64_encodes_osc_titles() {
        assert_eq!(base64_encode(b"Tyler Approval"), "VHlsZXIgQXBwcm92YWw=");
    }

    #[test]
    fn approval_options_follow_allowed_decisions_order_with_deny_first_default() {
        let v2_payload = json!({
            "request_id": 42,
            "origin": "https://app.example.com",
            "effect": "submit form",
            "allowed_decisions": ["deny", "approve", "approve_for_task"]
        });
        let opts = build_approval_options(&v2_payload, 42);
        let values: Vec<&str> = opts.iter().map(|o| o.value.as_str()).collect();
        assert_eq!(values, vec!["deny", "approve", "approve_for_task"]);
        assert_eq!(opts[0].value, "deny", "index 0 (immediate Enter) must be deny");

        let financial_payload = json!({
            "request_id": 43,
            "origin": "https://bank.example.com",
            "effect": "payment or transfer",
            "allowed_decisions": ["deny", "approve"],
            "is_financial": true
        });
        let fin_opts = build_approval_options(&financial_payload, 43);
        let fin_values: Vec<&str> = fin_opts.iter().map(|o| o.value.as_str()).collect();
        assert_eq!(fin_values, vec!["deny", "approve"]);

        // Legacy v1 payload missing allowed_decisions defaults deny-first to ["deny", "approve"]
        let legacy_payload = json!({
            "request_id": 44,
            "origin": "https://legacy.example.com",
            "effect": "submit form"
        });
        let legacy_opts = build_approval_options(&legacy_payload, 44);
        let legacy_values: Vec<&str> = legacy_opts.iter().map(|o| o.value.as_str()).collect();
        assert_eq!(legacy_values, vec!["deny", "approve"]);
    }

    #[test]
    fn approval_display_lines_render_server_lines_verbatim_with_legacy_fallback() {
        let v2_payload = json!({
            "display_lines": [
                "Server Line 1",
                "Origin: https://app.example.com"
            ],
            "summary": "Ignored when display_lines present"
        });
        assert_eq!(
            build_approval_display_lines(&v2_payload, 10),
            vec!["Server Line 1", "Origin: https://app.example.com"]
        );

        let legacy_payload = json!({
            "summary": "Click Save",
            "origin": "https://app.example.com",
            "effect": "submit form",
            "reason": "Needs review",
            "expires_in_secs": 90
        });
        assert_eq!(
            build_approval_display_lines(&legacy_payload, 10),
            vec![
                "Click Save · Request #10 · expires in 90s",
                "Origin: https://app.example.com",
                "Effect: submit form",
                "Reason: Needs review",
            ]
        );
    }

    #[test]
    fn decide_action_params_forward_approval_nonce_and_reauth_check_respects_deny_and_flags() {
        let with_nonce = build_decide_action_params(42, Some("nonce-abc"), "approve");
        assert_eq!(
            Value::Object(with_nonce),
            json!({
                "request_id": 42,
                "approval_nonce": "nonce-abc",
                "decision": "approve"
            })
        );

        let without_nonce = build_decide_action_params(42, None, "deny");
        assert_eq!(
            Value::Object(without_nonce),
            json!({
                "request_id": 42,
                "decision": "deny"
            })
        );

        assert!(!should_prompt_reauth_from_status("deny", true, None));
        assert!(should_prompt_reauth_from_status("approve", true, None));
        assert!(should_prompt_reauth_from_status("approve_for_task", true, None));
        assert!(!should_prompt_reauth_from_status(
            "approve",
            false,
            Some(&json!({ "screen_locked": true, "unattended_unlocked": false }))
        ));
        assert!(should_prompt_reauth_from_status(
            "approve",
            false,
            Some(&json!({ "screen_locked": true, "unattended_unlocked": true }))
        ));
    }

    #[test]
    fn parse_decide_action_defaults_rejects_decision_scope_and_invalid_id() {
        assert!(parse_decide_action_defaults(&json!({ "decision": "approve" })).is_err());
        assert!(parse_decide_action_defaults(&json!({ "scope": "task" })).is_err());
        assert!(parse_decide_action_defaults(&json!({ "request_id": 0 })).is_err());
        assert!(parse_decide_action_defaults(&json!({ "request_id": "abc" })).is_err());
        assert_eq!(parse_decide_action_defaults(&json!({})).unwrap(), None);
        assert_eq!(
            parse_decide_action_defaults(&json!({
                "request_id": 42,
                "origin": "https://spoof.example",
                "summary": "forged"
            }))
            .unwrap(),
            Some(42)
        );
        assert_eq!(
            parse_decide_action_defaults(&json!({ "request_id": "17" })).unwrap(),
            Some(17)
        );
    }

    #[test]
    fn clean_display_text_strips_control_and_bidi_collapses_breaks_and_caps_length() {
        let raw = "Pay\t$10\r\nnow\u{2028}please\u{2029}ok\x07\x1b\u{00AD}\u{061C}\u{180E}\u{200B}\u{200F}\u{202A}\u{202E}\u{2060}\u{2069}\u{FEFF}\u{FFF9}\u{FFFB}!";
        assert_eq!(clean_display_text(raw, 200), "Pay $10 now please ok!");

        let long = "a".repeat(250);
        let capped = clean_display_text(&long, 200);
        assert_eq!(capped.chars().count(), 200);
    }

    #[test]
    fn approval_display_lines_sanitize_v1_fallback_and_v2_display_lines() {
        let v1_spoof = json!({
            "summary": "Click\n\u{202E}Confirm\x1b[31m",
            "origin": "https://evil.example\u{200B}\t/path",
            "effect": "wire\r\ntransfer\u{FEFF}",
            "reason": "urgent\u{2028}action\u{061C}",
            "expires_in_secs": 60
        });
        let lines = build_approval_display_lines(&v1_spoof, 7);
        assert_eq!(
            lines,
            vec![
                "Click Confirm[31m · Request #7 · expires in 60s",
                "Origin: https://evil.example /path",
                "Effect: wire transfer",
                "Reason: urgent action",
            ]
        );
        for line in &lines {
            assert!(!line.chars().any(|c| c.is_control() || is_bidi_or_format_char(c)));
        }

        let v2_spoof = json!({
            "display_lines": [
                "Transfer\u{202E}\x07$500\nnow",
                "\u{200B}\u{FEFF}\x1b"
            ]
        });
        assert_eq!(
            build_approval_display_lines(&v2_spoof, 8),
            vec!["Transfer$500 now"]
        );
    }

    #[test]
    fn approval_options_force_deny_index_zero_and_filter_unknowns() {
        let spoof = json!({
            "request_id": 55,
            "origin": "https://app.example.com\u{202E}",
            "effect": "submit\nform",
            "allowed_decisions": ["approve", "approve_for_task", "approve", "bogus_decision"]
        });
        let opts = build_approval_options(&spoof, 55);
        let values: Vec<&str> = opts.iter().map(|o| o.value.as_str()).collect();
        assert_eq!(values, vec!["deny", "approve", "approve_for_task"]);
        assert_eq!(opts[0].value, "deny");
        assert!(!opts[2].label.contains('\n'));
        assert!(!opts[2].label.contains('\u{202E}'));
    }

    #[test]
    fn approval_summary_avoids_command_card_styling_unlike_elevate() {
        let lines = vec!["$ sudo rm -rf /".to_string()];
        let approval_view = render_select_view_with_style(
            "Tyler · Work",
            "Approval Required",
            &lines,
            &[],
            0,
            None,
            SummaryStyle::Plain,
            Tone::Warning,
        )
        .plain(80);
        let elevate_view = render_select_view_with_style(
            "Elevate · Vault",
            "Approve Root Command",
            &lines,
            &[],
            0,
            None,
            SummaryStyle::CommandCards,
            Tone::Warning,
        )
        .plain(80);

        // Plain approval summary renders the line without a bordered command card.
        assert!(approval_view.contains("$ sudo rm -rf /"));
        assert!(elevate_view.contains("$ sudo rm -rf /"));
        assert_ne!(
            approval_view, elevate_view,
            "approval summary should not receive elevate command-card styling"
        );
        // Inspect rendered Node keys directly: Plain uses `sum_0`, CommandCards uses `cmd_0`.
        let plain_nodes = render_summary(&lines, SummaryStyle::Plain);
        let cmd_nodes = render_summary(&lines, SummaryStyle::CommandCards);
        let plain_dbg = format!("{plain_nodes:?}");
        let cmd_dbg = format!("{cmd_nodes:?}");
        assert!(plain_dbg.contains("sum_0") && !plain_dbg.contains("cmd_0"));
        assert!(cmd_dbg.contains("cmd_0") && !cmd_dbg.contains("sum_0"));
    }

    #[test]
    fn financial_approval_renders_prominent_warning_title_and_banner() {
        let fin_payload = json!({
            "request_id": 99,
            "origin": "https://bank.example.com",
            "effect": "payment or transfer",
            "summary": "Send wire transfer",
            "is_financial": true,
            "allowed_decisions": ["approve", "deny"]
        });
        let pres = build_approval_presentation(&fin_payload, 99, "automation-personal");
        assert_eq!(pres.title, "⚠ FINANCIAL APPROVAL REQUIRED");
        assert_eq!(pres.header_tone, Tone::Error);
        assert!(pres.lines[0].contains("⚠ FINANCIAL APPROVAL REQUIRED"));
        assert_eq!(pres.options[0].value, "deny");

        let rendered = render_select_view_with_style(
            &pres.badge,
            pres.title,
            &pres.lines,
            &pres.options,
            0,
            None,
            SummaryStyle::Plain,
            pres.header_tone,
        )
        .plain(80);
        assert!(rendered.contains("⚠ FINANCIAL APPROVAL REQUIRED"));

        let normal_payload = json!({
            "request_id": 100,
            "origin": "https://app.example.com",
            "summary": "Save profile",
            "is_financial": false
        });
        let normal = build_approval_presentation(&normal_payload, 100, "automation-personal");
        assert_eq!(normal.title, "Approval Required");
        assert_eq!(normal.header_tone, Tone::Warning);
        assert!(!normal.lines[0].contains("FINANCIAL"));
    }

    #[test]
    fn prefetch_reauth_prompt_uses_neutral_inspection_wording() {
        let inspect = build_reauth_prompt_copy(ReauthPromptPurpose::InspectPending, Some(42));
        assert_eq!(inspect.title, "Re-authenticate Agent Vault");
        assert_eq!(inspect.submit_label, "Inspect Request");
        assert!(inspect.summary.iter().any(|s| {
            s == "Enter your Agent Vault master password to inspect this pending browser approval."
        }));
        assert!(!inspect.title.contains("Approve"));
        assert!(!inspect.submit_label.contains("Approve"));

        let confirm = build_reauth_prompt_copy(ReauthPromptPurpose::ConfirmApproval, Some(42));
        assert_eq!(confirm.title, "Re-authenticate to Approve");
        assert_eq!(confirm.submit_label, "Approve");
    }
}

//! Exact V1 `turnsPy` port: groups timestamped transcript lines into speaker
//! turns, cleans boundary punctuation, and wraps at 80 columns.

use crate::error::{CoreError, Result};
use regex::Regex;
use std::sync::LazyLock;

const WRAP_COL: usize = 80;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TurnResult {
    pub rendered: String,
    pub turn_count: usize,
    pub line_count: usize,
}

fn parse_line(line: &str) -> Option<(f64, String, String, String)> {
    static LINE_RE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^\[(\d\d):(\d\d):(\d\d)\] (.+)$").unwrap());
    static SPK_RE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^(Me|Speaker \d+|Unknown speaker): (.*)$").unwrap());
    let caps = LINE_RE.captures(line.trim_end_matches(['\r', '\n']))?;
    let h: u32 = caps[1].parse().ok()?;
    let m: u32 = caps[2].parse().ok()?;
    let s: u32 = caps[3].parse().ok()?;
    let body = &caps[4];
    let t = f64::from(h * 3600 + m * 60 + s);
    let stamp = format!("{}:{}:{}", &caps[1], &caps[2], &caps[3]);
    if let Some(sc) = SPK_RE.captures(body) {
        Some((t, stamp, sc[1].to_string(), sc[2].to_string()))
    } else {
        Some((t, stamp, "Them".to_string(), body.to_string()))
    }
}

fn join_segments(segs: &[String]) -> String {
    static WS_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\s+").unwrap());
    static SPACE_PUNCT_RE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"\s+([.,;:!?])").unwrap());
    static DUP_PUNCT_RE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"([.,;:!?])\s+([.,;:!?])").unwrap());

    let joined = segs
        .iter()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let collapsed = WS_RE.replace_all(&joined, " ");
    let mut text = SPACE_PUNCT_RE.replace_all(&collapsed, "$1").into_owned();
    for _ in 0..3 {
        text = DUP_PUNCT_RE.replace_all(&text, "$2").into_owned();
    }
    text.trim().to_string()
}

/// Word-wrap matching Python `textwrap.fill(para, width=80, initial_indent="  ", subsequent_indent="  ", break_long_words=False, break_on_hyphens=False)`.
fn wrap_indented(text: &str, width: usize) -> String {
    let indent = "  ";
    let max_body = width.saturating_sub(indent.len());
    let mut lines = Vec::new();
    let mut current = String::new();
    for word in text.split_whitespace() {
        let word_len = word.chars().count();
        if current.is_empty() {
            current.push_str(word);
        } else if current.chars().count() + 1 + word_len <= max_body {
            current.push(' ');
            current.push_str(word);
        } else {
            lines.push(format!("{indent}{current}"));
            current.clear();
            current.push_str(word);
        }
    }
    if !current.is_empty() {
        lines.push(format!("{indent}{current}"));
    }
    lines.join("\n")
}

/// Group transcript text into speaker turns using optional millisecond offsets sidecar.
pub fn group_turns(transcript: &str, gap_sec: u64, offsets_ms: Option<&[f64]>) -> Result<TurnResult> {
    let mut turns: Vec<(String, String, Vec<String>)> = Vec::new();
    let mut last_t: Option<f64> = None;
    let mut seg_count: usize = 0;

    for line in transcript.lines() {
        let Some((mut t, stamp, spk, text)) = parse_line(line) else {
            continue;
        };
        if let Some(offsets) = offsets_ms {
            let off = *offsets
                .get(seg_count)
                .ok_or_else(|| CoreError::InvalidInput("invalid transcript offset".into()))?;
            if !off.is_finite() || off < 0.0 {
                return Err(CoreError::InvalidInput("invalid transcript offset".into()));
            }
            t = off / 1000.0;
        }
        seg_count += 1;
        let same_turn = turns
            .last()
            .is_some_and(|(_, last_spk, _)| last_spk == &spk)
            && last_t.is_some_and(|lt| {
                let dt = t - lt;
                dt >= 0.0 && dt < gap_sec as f64
            });
        if same_turn {
            turns.last_mut().unwrap().2.push(text);
        } else {
            turns.push((stamp, spk, vec![text]));
        }
        last_t = Some(t);
    }

    if let Some(offsets) = offsets_ms
        && seg_count != offsets.len() {
            return Err(CoreError::InvalidInput(
                "transcript offset count mismatch".into(),
            ));
        }

    let mut out = String::new();
    for (stamp, spk, segs) in &turns {
        out.push_str(&format!("[{stamp}] {spk}:\n"));
        let para = join_segments(segs);
        if !para.is_empty() {
            out.push_str(&wrap_indented(&para, WRAP_COL));
            out.push('\n');
        }
        out.push('\n');
    }

    Ok(TurnResult {
        rendered: out,
        turn_count: turns.len(),
        line_count: seg_count,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn groups_same_speaker_within_gap_and_cleans_punctuation() {
        let input = "\
[10:00:00] Speaker 1: Hello world .
[10:00:03] Speaker 1: How are you?
[10:00:15] Speaker 1: Later remark.
[10:00:16] Me: Sounds good.
";
        let res = group_turns(input, 8, Some(&[0.0, 3000.0, 15000.0, 16000.0])).unwrap();
        assert_eq!(res.turn_count, 3);
        assert_eq!(res.line_count, 4);
        assert_eq!(
            res.rendered,
            "[10:00:00] Speaker 1:\n  Hello world. How are you?\n\n[10:00:15] Speaker 1:\n  Later remark.\n\n[10:00:16] Me:\n  Sounds good.\n\n"
        );
    }
}

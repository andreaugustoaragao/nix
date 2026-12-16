//! Parse Markdown once and produce a plain fallback and a safe Matrix body.
//! Only the archive enables model-supplied HTTPS links. Network attaches
//! separately verified source links at the Go delivery boundary.
use pulldown_cmark::{Event, Options, Parser, Tag, TagEnd, html};

/// Fit rendered text to the adapter's encoded message budget. The caller
/// reserves the envelope and any links first. Never cut Markdown or HTML.
/// Returns true if the whole text fits, so matching HTML may be included.
pub fn fit_plain(text: &mut String, byte_limit: usize, json_budget: usize) -> bool {
    const END: &str = "…";
    let mut encoded = 0;
    let mut cut = 0;
    for (i, ch) in text.char_indices() {
        let end = i + ch.len_utf8();
        encoded += match ch {
            '"' | '\\' | '\n' | '\r' | '\t' | '\u{08}' | '\u{0c}' => 2,
            '\u{00}'..='\u{1f}' => 6,
            _ => ch.len_utf8(),
        };
        if end > byte_limit || encoded > json_budget {
            text.truncate(cut);
            if byte_limit.min(json_budget) >= END.len() {
                text.push_str(END);
            }
            return false;
        }
        if end + END.len() <= byte_limit && encoded + END.len() <= json_budget {
            cut = end;
        }
    }
    true
}

pub fn render(raw: &str, allow_links: bool) -> (String, String) {
    let mut plain = String::new();
    let mut markup = String::new();
    let mut events = vec![];
    let mut link = false;
    let parsed = Parser::new_ext(raw, Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH);
    for ev in mobile_rows(parsed) {
        match &ev {
            Event::Text(s) | Event::Code(s) => plain.push_str(s),
            Event::Start(Tag::Item) => plain.push_str("• "),
            Event::End(TagEnd::TableCell) => plain.push_str("  "),
            Event::End(
                TagEnd::Paragraph
                | TagEnd::Heading(_)
                | TagEnd::CodeBlock
                | TagEnd::TableRow
                | TagEnd::TableHead
                | TagEnd::Item,
            ) => plain.push('\n'),
            Event::HardBreak | Event::SoftBreak => plain.push('\n'),
            Event::Rule => plain.push_str("\n——\n"),
            _ => {}
        }
        let safe = match ev {
            Event::Start(Tag::Image { .. }) | Event::End(TagEnd::Image) => continue,
            Event::Start(Tag::Link { ref dest_url, .. }) => {
                link = allow_links
                    && dest_url.starts_with("https://")
                    && dest_url.len() < 501
                    && !dest_url.contains('@');
                if !link {
                    continue;
                }
                ev
            }
            Event::End(TagEnd::Link) if !link => continue,
            Event::Html(s) | Event::InlineHtml(s) => {
                plain.push_str(&s);
                Event::Text(s)
            }
            Event::SoftBreak => Event::HardBreak,
            other => other,
        };
        events.push(safe);
    }
    html::push_html(&mut markup, events.into_iter());
    let markup = markup
        .replace("<strong>", "<strong><span data-mx-color=\"#16847A\">")
        .replace("</strong>", "</span></strong>")
        .replace("<code>", "<code><span data-mx-color=\"#8173D2\">")
        .replace("</code>", "</span></code>")
        .replace(
            "<blockquote>",
            "<blockquote><span data-mx-color=\"#B47720\">",
        )
        .replace("</blockquote>", "</span></blockquote>");
    let plain = plain.trim().to_owned();
    if plain.is_empty() {
        return (
            "No readable result.".into(),
            "<p>No readable result.</p>".into(),
        );
    }
    (plain, markup)
}

// A phone screen may be narrower than a single table row. Reuse the
// Markdown parser's cells so escaped pipes, inline markup and links survive.
fn mobile_rows<'a>(input: impl Iterator<Item = Event<'a>>) -> Vec<Event<'a>> {
    let mut out = Vec::new();
    let mut headers: Vec<String> = Vec::new();
    let mut head = false;
    let mut col = 0;
    for event in input {
        match event {
            Event::Start(Tag::Table(_)) => headers.clear(),
            Event::Start(Tag::TableHead) => head = true,
            Event::Start(Tag::TableCell) if head => headers.push(String::new()),
            Event::End(TagEnd::TableHead) => {
                head = false;
                if headers.len() <= 2 {
                    out.extend([
                        Event::Start(Tag::Paragraph),
                        Event::Start(Tag::Strong),
                        Event::Text(headers.join(" · ").into()),
                        Event::End(TagEnd::Strong),
                        Event::End(TagEnd::Paragraph),
                    ]);
                }
                out.push(Event::Start(Tag::List(None)));
            }
            e if head => {
                if let (Some(h), Event::Text(v) | Event::Code(v)) = (headers.last_mut(), e) {
                    h.push_str(&v)
                }
            }
            Event::Start(Tag::TableRow) => {
                col = 0;
                out.push(Event::Start(Tag::Item));
            }
            Event::Start(Tag::TableCell) => {
                if col == 0 {
                    out.push(Event::Start(Tag::Strong))
                } else if headers.len() <= 2 {
                    out.push(Event::Text(" — ".into()))
                } else {
                    out.push(Event::HardBreak);
                    if let Some(h) = headers.get(col) {
                        out.push(Event::Text(format!("{h}  ").into()))
                    }
                }
            }
            Event::End(TagEnd::TableCell) => {
                if col == 0 {
                    out.push(Event::End(TagEnd::Strong))
                }
                col += 1;
            }
            Event::End(TagEnd::TableRow) => out.push(Event::End(TagEnd::Item)),
            Event::End(TagEnd::Table) => out.push(Event::End(TagEnd::List(false))),
            e => out.push(e),
        }
    }
    out
}

pub fn chart(value: &serde_json::Value) -> Option<String> {
    let rows = value.get("chart")?.as_array()?;
    if !(2..=16).contains(&rows.len()) {
        return None;
    }
    let rows: Vec<_> = rows
        .iter()
        .map(|row| {
            let label: String = row[0]
                .as_str()?
                .chars()
                .filter(|c| c.is_alphanumeric() || " .-%_/:".contains(*c))
                .take(18)
                .collect();
            let v = row[1].as_f64()?;
            (!label.trim().is_empty() && v.is_finite() && v.abs() <= 1e12).then_some((label, v))
        })
        .collect::<Option<_>>()?;
    let scale = rows.iter().map(|(_, v)| v.abs()).fold(0.0_f64, f64::max);
    if scale == 0. {
        return None;
    }
    let mut out = "\n\n```\n".to_owned();
    for (label, v) in rows {
        let n = (v.abs() / scale * 14.).round() as usize;
        let sign = if v < 0. { "−" } else { " " };
        let number = if v.fract() == 0. {
            v.to_string()
        } else {
            format!("{v:.3}")
        };
        out.push_str(&format!("{label}  {number}\n{sign}{}\n", "█".repeat(n)));
    }
    out.push_str("```");
    Some(out)
}

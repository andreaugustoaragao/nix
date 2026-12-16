//! Matrix-compatible HTML with a plain fallback. Source text cannot supply tags.
use matrix_sdk::ruma::events::room::message::RoomMessageEventContent;

pub fn message(raw: &str) -> RoomMessageEventContent {
    finish(raw, String::new(), String::new())
}

fn finish(raw: &str, footer: String, html_footer: String) -> RoomMessageEventContent {
    const PRE_ENCRYPTION_CONTENT_BYTES: usize = 38000;
    let (mut plain, mut html) = render(raw);
    html.push_str(&html_footer);
    let rich = RoomMessageEventContent::text_html(format!("{plain}{footer}"), html);
    if serde_json::to_vec(&rich).expect("Matrix text").len() <= PRE_ENCRYPTION_CONTENT_BYTES {
        return rich;
    }
    let reserved = serde_json::to_vec(&RoomMessageEventContent::text_plain(&footer))
        .expect("Matrix text")
        .len();
    agent_runtime::rich::fit_plain(
        &mut plain,
        PRE_ENCRYPTION_CONTENT_BYTES,
        PRE_ENCRYPTION_CONTENT_BYTES.saturating_sub(reserved),
    );
    plain.push_str(&footer);
    RoomMessageEventContent::text_plain(plain)
}

pub fn with_media(
    raw: &str,
    room: &matrix_sdk::ruma::RoomId,
    items: &[crate::media::Item],
) -> RoomMessageEventContent {
    if items.is_empty() {
        return message(raw);
    }
    // Change the presentation only. Conversation history keeps stable IDs.
    let mut body = raw.to_owned();
    let mut footer = String::new();
    let mut html_footer = String::new();
    for item in items {
        let cmd = format!("`!file {}`", &item.hash[..16]);
        if let (Some(event), Some(name)) = (&item.event, &item.name) {
            let url = room.matrix_to_event_uri(event.clone()).to_string();
            let label: String = name.chars().filter(|c| !c.is_control()).take(140).collect();
            // Match only our generated reference syntax, never delete prose.
            let mut marker = String::new();
            if let Some((before, _)) = body.rsplit_once(&cmd)
                && let Some((_, n)) = before.rsplit_once('[')
                && let Some(index) = n.strip_suffix("] ").and_then(|n| n.parse::<usize>().ok())
            {
                marker = format!("[{index}] ");
            }
            let entry = format!("{marker}{cmd}");
            for token in [format!("{entry} · "), format!(" · {entry}"), entry] {
                body = body.replace(&token, "");
            }
            let name = format!("{marker}{label}");
            footer.push_str(&format!("\n\n📎 {name}  {url}"));
            html_footer.push_str(&format!(
                "<p>📎 <a href=\"{}\">{}</a></p>",
                escape(&url),
                escape(&name)
            ));
        } else {
            let retry = format!(
                "Attachment unavailable. Retry with !file {}.",
                &item.hash[..16]
            );
            footer.push_str(&format!("\n\n{retry}"));
            html_footer.push_str(&format!("<p>{}</p>", escape(&retry)));
        }
    }
    let body = body.trim();
    finish(
        if body.is_empty() && items.iter().any(|item| item.event.is_some()) {
            "Attached."
        } else {
            body
        },
        footer,
        html_footer,
    )
}

fn escape(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

fn render(raw: &str) -> (String, String) {
    agent_runtime::rich::render(raw, true)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn mobile_table_cells_keep_labels_and_escape_markup() {
        let (plain, html) = render(
            "| Category | Files | Dates |\n|---|---|---|\n| **Notes** | 13 | 2018 |\n| a\\|b | 21 | <script> |",
        );
        assert!(plain.contains("• Notes\nFiles  13\nDates  2018") && plain.contains("a|b"));
        assert!(html.contains("<li>") && !html.contains("<script") && !html.contains("<table"));
    }
    #[test]
    fn reply_budget_preserves_text_and_file_links() {
        let room = matrix_sdk::ruma::room_id!("!room:example.org");
        let file = crate::media::Item {
            hash: "a".repeat(64),
            event: Some(matrix_sdk::ruma::event_id!("$picture").to_owned()),
            name: Some("a <photo>.jpg".into()),
        };
        let raw = format!("**{} ending**", "x".repeat(11100));
        for event in [
            super::message(&raw),
            super::with_media(&raw, room, std::slice::from_ref(&file)),
        ] {
            let value = serde_json::to_value(event).unwrap();
            let plain = value["body"].as_str().unwrap();
            assert!(plain.contains(" ending") && !plain.contains("**"));
            assert!(
                value["formatted_body"]
                    .as_str()
                    .unwrap()
                    .contains("ending</span></strong>")
            );
        }
        let big = format!("**{}**", "🦀\"".repeat(9000));
        let event = super::with_media(&big, room, &[file]);
        let value = serde_json::to_value(event).unwrap();
        assert!((37992..=38000).contains(&value.to_string().len()));
        let plain = value["body"].as_str().unwrap();
        assert!(
            plain.contains("…")
                && plain.contains("https://matrix.to/#/")
                && plain.contains("picture")
        );
        assert!(!plain.contains("**"));
    }

    #[test]
    fn semantic_and_safe() {
        let (p, h) = render(
            "**Summary**\n\n- `!search`\n- *test*\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n<script>alert(1)</script>\n\n![x](https://a.test/i) [bad](javascript:evil) [source](https://example.org/)",
        );
        assert!(
            h.contains("data-mx-color")
                && !h.contains("<table>")
                && p.contains("• 1 — 2")
                && h.contains("<ul>")
                && h.contains("<em>")
                && h.contains("href=\"https://example.org/")
        );
        assert!(!p.contains("**") && p.contains("Summary") && p.contains("!search"));
        assert!(!h.contains("<script") && !h.contains("<img") && !h.contains("javascript:"));
    }
}

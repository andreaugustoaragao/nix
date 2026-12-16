//! Matrix-compatible HTML with a plain fallback. Source text cannot supply tags.
use matrix_sdk::ruma::events::room::message::RoomMessageEventContent;

pub fn message(raw: &str) -> RoomMessageEventContent {
    let s = raw.chars().take(11000).collect::<String>();
    let (plain, html) = render(&s);
    if html.len() + plain.len() > 38000 {
        return RoomMessageEventContent::text_plain(plain.chars().take(8500).collect::<String>());
    }
    RoomMessageEventContent::text_html(plain, html)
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
    let mut links = Vec::new();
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
            links.push((format!("{marker}{label}"), url));
        } else {
            body.push_str(&format!("\n\nAttachment unavailable. Retry with {cmd}."));
        }
    }
    let mut body = body.trim().chars().take(10000).collect::<String>();
    if body.is_empty() {
        body.push_str("Attached.");
    }
    let (mut plain, mut html) = render(&body);
    if plain.len() + html.len() > 31000 {
        plain = plain.chars().take(4500).collect();
        html = escape(&plain);
    }
    for (name, url) in links {
        plain.push_str(&format!("\n\n📎 {name}  {url}"));
        html.push_str(&format!(
            "<p>📎 <a href=\"{}\">{}</a></p>",
            escape(&url),
            escape(&name)
        ));
    }
    RoomMessageEventContent::text_html(plain, html)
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

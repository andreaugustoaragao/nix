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

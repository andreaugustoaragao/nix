//! Matrix-compatible HTML with a plain fallback. Source text cannot supply tags.
use matrix_sdk::ruma::events::room::message::RoomMessageEventContent;
use pulldown_cmark::{Event, Options, Parser, Tag, TagEnd, html};

pub fn message(raw: &str) -> RoomMessageEventContent {
    let s = raw.chars().take(11000).collect::<String>();
    let (plain, html) = render(&s);
    if html.len() + plain.len() > 38000 {
        return RoomMessageEventContent::text_plain(plain.chars().take(8500).collect::<String>());
    }
    RoomMessageEventContent::text_html(plain, html)
}

fn render(raw: &str) -> (String, String) {
    let mut plain = String::new();
    let mut markup = String::new();
    let mut events = vec![];
    let mut link = false;
    for ev in Parser::new_ext(raw, Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH) {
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
                link = dest_url.starts_with("https://")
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
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn semantic_and_safe() {
        let (p, h) = render(
            "**Summary**\n\n- `!search`\n- *test*\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n<script>alert(1)</script>\n\n![x](https://a.test/i) [bad](javascript:evil) [source](https://example.org/)",
        );
        assert!(
            h.contains("data-mx-color")
                && h.contains("<table>")
                && h.contains("<ul>")
                && h.contains("<em>")
                && h.contains("href=\"https://example.org/")
        );
        assert!(!p.contains("**") && p.contains("Summary") && p.contains("!search"));
        assert!(!h.contains("<script") && !h.contains("<img") && !h.contains("javascript:"));
    }
}

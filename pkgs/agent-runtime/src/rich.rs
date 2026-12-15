//! Parse Markdown once and produce a plain fallback and a safe Matrix body.
//! Only the archive enables model-supplied HTTPS links. Network attaches
//! separately verified source links at the Go delivery boundary.
use pulldown_cmark::{Event, Options, Parser, Tag, TagEnd, html};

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

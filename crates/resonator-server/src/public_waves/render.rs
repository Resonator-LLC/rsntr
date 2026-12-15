//! A conversation as a page anyone may read: HTML and Markdown.
//!
//! Nothing here prints an address. People are their names ([`Shown::names`];
//! whoever has none there is "Someone"), a mention is the name, an avatar
//! is an initial. Attachments are named by their place in the wave
//! ([`Shown::files`]), never by their id. Links go to the web only
//! (`http`, `https`); a link to another wave is its text. What a reader
//! cannot use without signing in (wave apps, gadgets, form elements) is a
//! short note in its place.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fmt::Write as _;

use resonator_model::conversation::{Conversation, ConversationBlip, ConversationThread};
use resonator_model::docop::{BootstrapDocument, DocOpComponent};

/// An attachment shown in the wave: the `n`-th of [`Shown::files`] is
/// served at `<path>/a/<n>`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShownFile {
    /// The id as the element in the blip names it. Never printed.
    pub attachment: String,
    /// The name it was uploaded with.
    pub name: String,
    /// Media served with a browser display type.
    pub image: bool,
    pub video: bool,
    pub size: u64,
}

/// What the page needs besides the conversation.
#[derive(Debug, Clone, Default)]
pub struct Shown {
    /// The path of the page, `/p/<domain>/<wave>`.
    pub path: String,
    /// The origin the page is served from, for absolute links.
    pub origin: String,
    /// The name of the server, for the foot of the page.
    pub site: String,
    /// What changes when the page would: the versions of what is shown.
    pub version: String,
    /// Whether search engines and language models may take it.
    pub indexed: bool,
    /// Address to display name.
    pub names: HashMap<String, String>,
    /// The attachments that may be shown, in the order they are served.
    pub files: Vec<ShownFile>,
    /// Emoji and how many reacted with it, by blip id.
    pub reactions: BTreeMap<String, Vec<(String, usize)>>,
}

impl Shown {
    fn name(&self, address: &str) -> &str {
        self.names.get(address).map_or("Someone", String::as_str)
    }

    fn file(&self, attachment: &str) -> Option<(usize, &ShownFile)> {
        self.files
            .iter()
            .enumerate()
            .find(|(_, file)| file.attachment == attachment)
    }
}

/// Escapes text for HTML, in content and in quoted attributes.
pub fn escape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(c),
        }
    }
    out
}

/// How a stretch of text is drawn.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct Style {
    bold: bool,
    italic: bool,
    underline: bool,
    strike: bool,
    /// A web address to go to.
    link: Option<String>,
    /// The address of who is mentioned.
    mention: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Inline {
    Text {
        text: String,
        style: Style,
    },
    /// An attachment, by the id the element names, and its caption.
    Image {
        attachment: String,
        caption: String,
    },
    /// Where an inline reply thread is anchored.
    Reply(String),
    /// Something a reader cannot use here.
    Note(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LineKind {
    Plain,
    Heading(u8),
    Bullet,
    Numbered,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Line {
    kind: LineKind,
    indent: u8,
    inlines: Vec<Inline>,
}

impl Line {
    fn plain() -> Line {
        Line {
            kind: LineKind::Plain,
            indent: 0,
            inlines: Vec::new(),
        }
    }

    fn is_blank(&self) -> bool {
        self.inlines.iter().all(|inline| match inline {
            Inline::Text { text, .. } => text.trim().is_empty(),
            Inline::Reply(_) => true,
            Inline::Image { .. } | Inline::Note(_) => false,
        })
    }
}

/// The web address a link value stands for, if it is one: `http` and
/// `https` only, and "example.com/x" as the editor takes it.
fn web_link(value: &str) -> Option<String> {
    let value = value.trim();
    if value.is_empty() || value.chars().any(|c| c.is_control() || c == ' ') {
        return None;
    }
    let lower = value.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        return Some(value.to_owned());
    }
    let has_scheme = value.split_once(':').is_some_and(|(scheme, _)| {
        scheme
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '.' | '-'))
            && scheme
                .chars()
                .next()
                .is_some_and(|c| c.is_ascii_alphabetic())
    });
    if has_scheme || value.starts_with('/') {
        return None;
    }
    let host = value.split(['/', '?', '#']).next().unwrap_or("");
    let dotted = host.split('.').count() >= 2
        && host.split('.').all(|part| {
            !part.is_empty()
                && part
                    .chars()
                    .all(|c| c.is_alphanumeric() || c == '-' || c == '_')
        });
    dotted.then(|| format!("http://{value}"))
}

fn style_of(annotations: &BTreeMap<String, String>) -> Style {
    let value = |key: &str| annotations.get(key).map(String::as_str);
    let decoration = value("style/textDecoration").unwrap_or("");
    let weight = value("style/fontWeight").unwrap_or("");
    // As the editor reads them: the plain or manual link first, a link
    // to a wave next (never a web address here), then the automatic one.
    let link = match (value("link").or(value("link/manual")), value("link/wave")) {
        (Some(manual), _) => web_link(manual),
        (None, Some(_)) => None,
        (None, None) => value("link/auto").and_then(web_link),
    };
    Style {
        bold: weight == "bold" || weight.parse::<u32>().is_ok_and(|w| w >= 600),
        italic: value("style/fontStyle") == Some("italic"),
        underline: decoration.contains("underline"),
        strike: decoration.contains("line-through"),
        link,
        mention: value("mention/user")
            .filter(|address| !address.is_empty())
            .map(str::to_owned),
    }
}

/// What stands for an element that is not shown.
fn note_for(tag: &str, title: Option<&str>) -> String {
    let title = title.map(str::trim).filter(|title| !title.is_empty());
    match (tag, title) {
        ("gadget", Some(title)) => format!("App: {title}"),
        ("gadget", None) => "App".to_owned(),
        ("eqn", _) => "Formula".to_owned(),
        _ => "Not shown here".to_owned(),
    }
}

/// The lines of a blip document.
fn lines_of(doc: &BootstrapDocument) -> Vec<Line> {
    // What is open, innermost last.
    enum Open {
        Body,
        Line,
        Image {
            attachment: String,
            caption: String,
        },
        Caption,
        /// An element that is not shown, with all inside it.
        Skipped,
        Other,
    }
    let mut lines: Vec<Line> = Vec::new();
    let mut open: Vec<Open> = Vec::new();
    let mut annotations: BTreeMap<String, String> = BTreeMap::new();
    let operation = doc.as_operation();
    for component in operation.components() {
        match component {
            DocOpComponent::AnnotationBoundary(map) => {
                for key in map.end_keys() {
                    annotations.remove(key);
                }
                for change in map.changes() {
                    match &change.new_value {
                        Some(value) => annotations.insert(change.key.clone(), value.clone()),
                        None => annotations.remove(&change.key),
                    };
                }
            }
            DocOpComponent::ElementStart { tag, attributes } => {
                let skipping = open.iter().any(|o| matches!(o, Open::Skipped));
                let in_body = matches!(open.last(), Some(Open::Body));
                let attr = |name: &str| attributes.get(name);
                let next = if skipping {
                    Open::Skipped
                } else if open.is_empty() && tag == "body" {
                    Open::Body
                } else if in_body && tag == "line" {
                    let kind = match attr("t") {
                        Some("h1") => LineKind::Heading(1),
                        Some("h2") => LineKind::Heading(2),
                        Some("h3") => LineKind::Heading(3),
                        Some("h4") => LineKind::Heading(4),
                        Some("li") if attr("listyle") == Some("decimal") => LineKind::Numbered,
                        Some("li") => LineKind::Bullet,
                        _ => LineKind::Plain,
                    };
                    let indent = attr("i")
                        .and_then(|i| i.parse::<u8>().ok())
                        .unwrap_or(0)
                        .min(8);
                    lines.push(Line {
                        kind,
                        indent,
                        inlines: Vec::new(),
                    });
                    Open::Line
                } else if in_body && tag == "image" {
                    Open::Image {
                        attachment: attr("attachment").unwrap_or_default().to_owned(),
                        caption: String::new(),
                    }
                } else if matches!(open.last(), Some(Open::Image { .. })) && tag == "caption" {
                    Open::Caption
                } else if in_body && tag == "reply" {
                    if let Some(id) = attr("id").filter(|id| !id.is_empty()) {
                        push(&mut lines, Inline::Reply(id.to_owned()));
                    }
                    Open::Other
                } else if in_body {
                    push(&mut lines, Inline::Note(note_for(tag, attr("title"))));
                    Open::Skipped
                } else if open.is_empty() {
                    // Not a blip body: nothing of it is shown.
                    Open::Skipped
                } else {
                    Open::Other
                };
                open.push(next);
            }
            DocOpComponent::ElementEnd => {
                if let Some(Open::Image {
                    attachment,
                    caption,
                }) = open.pop()
                {
                    push(
                        &mut lines,
                        Inline::Image {
                            attachment,
                            caption,
                        },
                    );
                }
            }
            DocOpComponent::Characters(text) => match open.last() {
                Some(Open::Body) => {
                    let style = style_of(&annotations);
                    match lines.last_mut().and_then(|line| line.inlines.last_mut()) {
                        Some(Inline::Text {
                            text: last,
                            style: last_style,
                        }) if *last_style == style => last.push_str(text),
                        _ => push(
                            &mut lines,
                            Inline::Text {
                                text: text.clone(),
                                style,
                            },
                        ),
                    }
                }
                Some(Open::Caption) => {
                    let depth = open.len();
                    if let Some(Open::Image { caption, .. }) = open.get_mut(depth - 2) {
                        caption.push_str(text);
                    }
                }
                _ => {}
            },
            _ => {}
        }
    }
    lines
}

/// Adds to the last line; text before any line gets one.
fn push(lines: &mut Vec<Line>, inline: Inline) {
    if lines.is_empty() {
        lines.push(Line::plain());
    }
    if let Some(line) = lines.last_mut() {
        line.inlines.push(inline);
    }
}

/// `YYYY-MM-DD HH:MM UTC` and the same as RFC 3339, of milliseconds since
/// the epoch; `None` for a time that is not known.
fn times(millis: i64) -> Option<(String, String)> {
    if millis <= 0 {
        return None;
    }
    let at = jiff::Timestamp::from_millisecond(millis).ok()?;
    Some((
        at.strftime("%Y-%m-%d %H:%M UTC").to_string(),
        at.strftime("%Y-%m-%dT%H:%M:%SZ").to_string(),
    ))
}

/// The names of who wrote a blip: the author, then who else wrote in it.
fn writers(conversation: &Conversation<'_>, blip: &ConversationBlip, shown: &Shown) -> Vec<String> {
    let Some(data) = conversation.blip_data(blip.id()) else {
        return Vec::new();
    };
    let mut names: Vec<String> = Vec::new();
    for person in std::iter::once(data.author()).chain(data.contributors()) {
        let name = shown.name(person.address()).to_owned();
        if !names.contains(&name) {
            names.push(name);
        }
    }
    names
}

/// The names of the people on the conversation; a whole domain
/// (`@example.com`) is nobody.
fn people(conversation: &Conversation<'_>, shown: &Shown) -> Vec<String> {
    let mut names: Vec<String> = Vec::new();
    for person in conversation.participants() {
        if person.address().starts_with('@') {
            continue;
        }
        let name = shown.name(person.address()).to_owned();
        if !names.contains(&name) {
            names.push(name);
        }
    }
    names
}

/// Every address the page turns into a name: the participants, who
/// wrote the messages and who is mentioned in them.
pub fn addresses(conversation: &Conversation<'_>) -> Vec<String> {
    let mut found: Vec<String> = Vec::new();
    let mut add = |address: &str| {
        if !address.starts_with('@') && !found.iter().any(|a| a == address) {
            found.push(address.to_owned());
        }
    };
    for person in conversation.participants() {
        add(person.address());
    }
    for blip in conversation.blips_breadth_first() {
        let Some(data) = conversation.blip_data(blip.id()) else {
            continue;
        };
        add(data.author().address());
        for person in data.contributors() {
            add(person.address());
        }
        for line in lines_of(data.content()) {
            for inline in &line.inlines {
                if let Inline::Text { style, .. } = inline
                    && let Some(address) = &style.mention
                {
                    add(address);
                }
            }
        }
    }
    found
}

/// The text of a blip in one line, for the description of the page.
fn plain_text(lines: &[Line]) -> String {
    let mut out = String::new();
    for line in lines {
        for inline in &line.inlines {
            if let Inline::Text { text, .. } = inline {
                out.push_str(text);
            }
        }
        out.push(' ');
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn cut(text: &str, max: usize) -> String {
    match text.char_indices().nth(max) {
        Some((at, _)) => format!("{}...", text[..at].trim_end()),
        None => text.to_owned(),
    }
}

/// The title of the page and its description: the wave's title (or
/// "Untitled wave") and the start of the first message after it.
pub fn title_and_description(conversation: &Conversation<'_>) -> (String, String) {
    let title = conversation.title();
    let title = title.trim();
    let text = conversation
        .root_thread()
        .first_blip()
        .and_then(|blip| conversation.blip_content(blip.id()))
        .map(|doc| plain_text(&lines_of(doc)))
        .unwrap_or_default();
    let rest = text.strip_prefix(title).unwrap_or(&text).trim();
    let title = if title.is_empty() {
        "Untitled wave".to_owned()
    } else {
        cut(title, 120)
    };
    (title, cut(rest, 200))
}

// ---- HTML ----

struct Html<'a> {
    conversation: &'a Conversation<'a>,
    shown: &'a Shown,
    out: String,
}

impl Html<'_> {
    fn text(&mut self, text: &str, style: &Style) {
        let mut close: Vec<&str> = Vec::new();
        if let Some(link) = &style.link {
            let _ = write!(
                self.out,
                "<a href=\"{}\" rel=\"nofollow ugc noopener\">",
                escape(link)
            );
            close.push("</a>");
        }
        if style.mention.is_some() {
            self.out.push_str("<span class=\"mention\">");
            close.push("</span>");
        }
        for (on, tag, end) in [
            (style.bold, "<b>", "</b>"),
            (style.italic, "<i>", "</i>"),
            (style.underline, "<u>", "</u>"),
            (style.strike, "<s>", "</s>"),
        ] {
            if on {
                self.out.push_str(tag);
                close.push(end);
            }
        }
        match &style.mention {
            // The name of who is mentioned, whatever the text says: the
            // text may be the address.
            Some(address) => {
                let name = format!("@{}", self.shown.name(address));
                self.out.push_str(&escape(&name));
            }
            None => self.out.push_str(&escape(text)),
        }
        for end in close.iter().rev() {
            self.out.push_str(end);
        }
    }

    fn image(&mut self, attachment: &str, caption: &str) {
        let caption = caption.trim();
        match self.shown.file(attachment) {
            Some((n, file)) => {
                let name = if caption.is_empty() {
                    &file.name
                } else {
                    caption
                };
                let href = format!("{}/a/{n}", self.shown.path);
                if file.image || file.video {
                    let name = escape(name);
                    let size = match file.size {
                        n @ 0..1024 => format!("{n} B"),
                        n @ 1024..1048576 => format!("{:.1} KB", n as f64 / 1024.0),
                        n => format!("{:.1} MB", n as f64 / 1048576.0),
                    };
                    self.out.push_str("<span class=\"media\">");
                    if file.video {
                        let _ = write!(
                            self.out,
                            "<video controls playsinline preload=\"metadata\" src=\"{href}\" aria-label=\"{name}\"></video>"
                        );
                    } else {
                        let _ = write!(
                            self.out,
                            "<a class=\"picture\" href=\"{href}\"><img src=\"{href}\" alt=\"{name}\" loading=\"lazy\"></a>"
                        );
                    }
                    let _ = write!(
                        self.out,
                        "<a class=\"media-info\" download href=\"{href}\"><span>{name}</span> {size} <strong>Download</strong></a></span>"
                    );
                } else {
                    let _ = write!(
                        self.out,
                        "<a class=\"file\" href=\"{href}\">{}</a>",
                        escape(name)
                    );
                }
            }
            // A file of another wave, or one that is gone.
            None => {
                let name = if caption.is_empty() { "File" } else { caption };
                let _ = write!(self.out, "<span class=\"note\">{}</span>", escape(name));
            }
        }
    }

    /// The inline parts of a line; returns the reply threads anchored in it.
    fn inlines(&mut self, line: &Line) -> Vec<String> {
        let mut replies = Vec::new();
        for inline in &line.inlines {
            match inline {
                Inline::Text { text, style } => self.text(text, style),
                Inline::Image {
                    attachment,
                    caption,
                } => self.image(attachment, caption),
                Inline::Reply(id) => replies.push(id.clone()),
                Inline::Note(note) => {
                    let _ = write!(self.out, "<span class=\"note\">{}</span>", escape(note));
                }
            }
        }
        replies
    }

    fn close_list(&mut self, list: &mut Option<LineKind>) {
        match list.take() {
            Some(LineKind::Numbered) => self.out.push_str("</ol>"),
            Some(_) => self.out.push_str("</ul>"),
            None => {}
        }
    }

    /// The content of a blip. Returns the ids of the reply threads drawn
    /// where they are anchored.
    fn content(&mut self, blip: &ConversationBlip, lines: &[Line]) -> HashSet<String> {
        let mut drawn = HashSet::new();
        let mut list: Option<LineKind> = None;
        self.out.push_str("<div class=\"content\">");
        for line in lines {
            let listed = matches!(line.kind, LineKind::Bullet | LineKind::Numbered);
            if list.is_some() && (!listed || list != Some(line.kind)) {
                self.close_list(&mut list);
            }
            if listed && list.is_none() {
                self.out.push_str(if line.kind == LineKind::Numbered {
                    "<ol>"
                } else {
                    "<ul>"
                });
                list = Some(line.kind);
            }
            let indent = if line.indent > 0 {
                format!(" class=\"i{}\"", line.indent)
            } else {
                String::new()
            };
            let tag = match line.kind {
                LineKind::Heading(1) => "h2",
                LineKind::Heading(2) => "h3",
                LineKind::Heading(3) => "h4",
                LineKind::Heading(_) => "h5",
                LineKind::Bullet | LineKind::Numbered => "li",
                LineKind::Plain => "p",
            };
            let _ = write!(self.out, "<{tag}{indent}>");
            let replies = self.inlines(line);
            if line.is_blank() && tag == "p" {
                self.out.push_str("<br>");
            }
            let _ = write!(self.out, "</{tag}>");
            for id in replies {
                if let Some(thread) = blip.reply_thread(&id)
                    && drawn.insert(id)
                {
                    self.close_list(&mut list);
                    self.thread(thread, "thread inline");
                }
            }
        }
        self.close_list(&mut list);
        self.out.push_str("</div>");
        drawn
    }

    fn blip(&mut self, blip: &ConversationBlip) {
        let lines = self
            .conversation
            .blip_content(blip.id())
            .map(lines_of)
            .unwrap_or_default();
        let names = writers(self.conversation, blip, self.shown);
        let first = names.first().map_or("Someone", String::as_str);
        let initial: String = first.chars().take(1).flat_map(char::to_uppercase).collect();
        self.out.push_str("<article class=\"blip\"><header>");
        let _ = write!(
            self.out,
            "<span class=\"avatar\" aria-hidden=\"true\">{}</span><span class=\"author\">{}</span>",
            escape(&initial),
            escape(&names.join(", "))
        );
        let modified = self
            .conversation
            .blip_data(blip.id())
            .and_then(|data| times(data.last_modified_time()));
        if let Some((shown, machine)) = modified {
            let _ = write!(self.out, " <time datetime=\"{machine}\">{shown}</time>");
        }
        self.out.push_str("</header>");
        let drawn = self.content(blip, &lines);
        if let Some(reactions) = self.shown.reactions.get(blip.id())
            && !reactions.is_empty()
        {
            self.out.push_str("<p class=\"reactions\">");
            for (emoji, count) in reactions {
                let _ = write!(self.out, "<span>{} {count}</span>", escape(emoji));
            }
            self.out.push_str("</p>");
        }
        for thread in blip.reply_threads() {
            if !drawn.contains(thread.id()) {
                self.thread(thread, "thread");
            }
        }
        self.out.push_str("</article>");
    }

    fn thread(&mut self, thread: &ConversationThread, class: &str) {
        if thread.blips().is_empty() {
            return;
        }
        let _ = write!(self.out, "<div class=\"{class}\">");
        for blip in thread.blips() {
            self.blip(blip);
        }
        self.out.push_str("</div>");
    }
}

/// The page of a conversation.
pub fn html(conversation: &Conversation<'_>, shown: &Shown) -> String {
    let (title, description) = title_and_description(conversation);
    let mut page = Html {
        conversation,
        shown,
        out: String::new(),
    };
    let url = format!("{}{}", shown.origin, shown.path);
    page.out
        .push_str("<!doctype html>\n<html lang=\"en\"><head><meta charset=\"utf-8\">");
    page.out
        .push_str("<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">");
    page.out
        .push_str("<meta name=\"color-scheme\" content=\"light dark\">");
    let _ = write!(page.out, "<title>{}</title>", escape(&title));
    if !description.is_empty() {
        let _ = write!(
            page.out,
            "<meta name=\"description\" content=\"{}\">",
            escape(&description)
        );
    }
    if shown.indexed {
        let _ = write!(
            page.out,
            "<link rel=\"canonical\" href=\"{0}\"><link rel=\"alternate\" type=\"text/markdown\" href=\"{0}.md\">",
            escape(&url)
        );
        let _ = write!(
            page.out,
            "<meta property=\"og:type\" content=\"article\"><meta property=\"og:title\" content=\"{}\"><meta property=\"og:url\" content=\"{}\">",
            escape(&title),
            escape(&url)
        );
        if !description.is_empty() {
            let _ = write!(
                page.out,
                "<meta property=\"og:description\" content=\"{}\">",
                escape(&description)
            );
        }
    } else {
        page.out
            .push_str("<meta name=\"robots\" content=\"noindex, nofollow\">");
    }
    page.out
        .push_str("<link rel=\"stylesheet\" href=\"/p/page.css?v=2\"><script src=\"/p/page.js?v=2\" defer></script></head>\n<body>");
    let _ = write!(
        page.out,
        "<main data-path=\"{}\" data-version=\"{}\"><header class=\"wave\"><h1>{}</h1>",
        escape(&shown.path),
        escape(&shown.version),
        escape(&title)
    );
    let names = people(conversation, shown);
    if !names.is_empty() {
        let _ = write!(
            page.out,
            "<p class=\"people\">{}</p>",
            escape(&names.join(", "))
        );
    }
    page.out.push_str("</header>");
    page.thread(conversation.root_thread(), "thread root");
    page.out.push_str("</main>\n");
    let _ = write!(
        page.out,
        "<footer>A public wave on <a href=\"/\">{}</a>. Read only: its participants write it.</footer>",
        escape(&shown.site)
    );
    page.out.push_str("</body></html>\n");
    page.out
}

// ---- Markdown ----

/// Escapes what Markdown would read as markup.
fn md_escape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        if matches!(
            c,
            '\\' | '`' | '*' | '_' | '[' | ']' | '<' | '>' | '#' | '|'
        ) {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

struct Markdown<'a> {
    conversation: &'a Conversation<'a>,
    shown: &'a Shown,
    out: String,
}

impl Markdown<'_> {
    fn text(&self, text: &str, style: &Style) -> String {
        let body = match &style.mention {
            Some(address) => md_escape(&format!("@{}", self.shown.name(address))),
            None => md_escape(text),
        };
        // Marks hug the words: the spaces around stay outside them.
        let lead = body.len() - body.trim_start().len();
        let trail = body.trim_end().len();
        if trail <= lead {
            return body;
        }
        let mut core = body[lead..trail].to_owned();
        if style.strike {
            core = format!("~~{core}~~");
        }
        if style.italic {
            core = format!("*{core}*");
        }
        if style.bold {
            core = format!("**{core}**");
        }
        if let Some(link) = &style.link {
            core = format!("[{core}](<{}>)", link.replace(['<', '>'], ""));
        }
        format!("{}{core}{}", &body[..lead], &body[trail..])
    }

    fn line(&self, line: &Line) -> (String, Vec<String>) {
        let mut text = String::new();
        let mut replies = Vec::new();
        for inline in &line.inlines {
            match inline {
                Inline::Text { text: run, style } => text.push_str(&self.text(run, style)),
                Inline::Image {
                    attachment,
                    caption,
                } => {
                    let caption = caption.trim();
                    match self.shown.file(attachment) {
                        Some((n, file)) => {
                            let name = if caption.is_empty() {
                                &file.name
                            } else {
                                caption
                            };
                            let _ = write!(
                                text,
                                "{}[{}]({}{}/a/{n})",
                                if file.image { "!" } else { "" },
                                md_escape(name),
                                self.shown.origin,
                                self.shown.path
                            );
                        }
                        None => {
                            let name = if caption.is_empty() { "File" } else { caption };
                            let _ = write!(text, "({})", md_escape(name));
                        }
                    }
                }
                Inline::Reply(id) => replies.push(id.clone()),
                Inline::Note(note) => {
                    let _ = write!(text, "({})", md_escape(note));
                }
            }
        }
        (text, replies)
    }

    fn blip(&mut self, blip: &ConversationBlip, depth: usize) {
        let quote = "> ".repeat(depth);
        let lines = self
            .conversation
            .blip_content(blip.id())
            .map(lines_of)
            .unwrap_or_default();
        let names = writers(self.conversation, blip, self.shown);
        let who = if names.is_empty() {
            "Someone".to_owned()
        } else {
            names.join(", ")
        };
        let when = self
            .conversation
            .blip_data(blip.id())
            .and_then(|data| times(data.last_modified_time()))
            .map(|(shown, _)| format!(", {shown}"))
            .unwrap_or_default();
        let _ = writeln!(self.out, "{quote}**{}**{when}", md_escape(&who));
        let _ = writeln!(self.out, "{}", quote.trim_end());
        let mut drawn = HashSet::new();
        let mut number = 0;
        for line in &lines {
            let (text, replies) = self.line(line);
            let indent = "  ".repeat(usize::from(line.indent));
            if line.kind == LineKind::Numbered {
                number += 1;
            } else {
                number = 0;
            }
            let written = match line.kind {
                LineKind::Heading(level) => {
                    format!("{} {text}", "#".repeat(usize::from(level) + 1))
                }
                LineKind::Bullet => format!("{indent}- {text}"),
                LineKind::Numbered => format!("{indent}{number}. {text}"),
                LineKind::Plain => format!("{indent}{text}"),
            };
            let _ = writeln!(self.out, "{}", format!("{quote}{written}").trim_end());
            // Lines of a list stay together; other lines are paragraphs.
            if !matches!(line.kind, LineKind::Bullet | LineKind::Numbered) {
                let _ = writeln!(self.out, "{}", quote.trim_end());
            }
            for id in replies {
                if let Some(thread) = blip.reply_thread(&id)
                    && drawn.insert(id)
                {
                    self.thread(thread, depth + 1);
                }
            }
        }
        if let Some(reactions) = self.shown.reactions.get(blip.id())
            && !reactions.is_empty()
        {
            let all: Vec<String> = reactions
                .iter()
                .map(|(emoji, count)| format!("{emoji} {count}"))
                .collect();
            let _ = writeln!(self.out, "{quote}Reactions: {}", all.join(", "));
            let _ = writeln!(self.out, "{}", quote.trim_end());
        }
        for thread in blip.reply_threads() {
            if !drawn.contains(thread.id()) {
                self.thread(thread, depth + 1);
            }
        }
    }

    fn thread(&mut self, thread: &ConversationThread, depth: usize) {
        for blip in thread.blips() {
            self.blip(blip, depth);
        }
    }
}

/// The conversation as Markdown: replies are quoted one level deeper
/// than what they answer.
pub fn markdown(conversation: &Conversation<'_>, shown: &Shown) -> String {
    let (title, _) = title_and_description(conversation);
    let mut page = Markdown {
        conversation,
        shown,
        out: String::new(),
    };
    let _ = writeln!(page.out, "# {}\n", md_escape(&title));
    let names = people(conversation, shown);
    if !names.is_empty() {
        let _ = writeln!(page.out, "Participants: {}\n", md_escape(&names.join(", ")));
    }
    let _ = writeln!(page.out, "Source: {}{}\n", shown.origin, shown.path);
    page.thread(conversation.root_thread(), 0);
    // One blank line between parts at most, and one newline at the end.
    let mut out = String::with_capacity(page.out.len());
    let mut blank = false;
    for line in page.out.lines() {
        let empty = line.trim().is_empty()
            || line.trim() == ">"
            || line.trim().chars().all(|c| c == '>' || c == ' ');
        if empty && blank {
            continue;
        }
        blank = empty;
        out.push_str(line.trim_end());
        out.push('\n');
    }
    out.truncate(out.trim_end().len());
    out.push('\n');
    out
}

#[cfg(test)]
mod tests;

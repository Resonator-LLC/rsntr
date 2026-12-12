//! The header block at the top of a draft: `TO:`, `CC:`, `BCC:` and
//! `SUBJECT:` lines, a blank line, then the text of the mail.

/// The keys of the block, in the order they are written.
const KEYS: [&str; 4] = ["TO", "CC", "BCC", "SUBJECT"];

/// What a draft says, read from its text.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Draft {
    pub to: Vec<String>,
    pub cc: Vec<String>,
    pub bcc: Vec<String>,
    pub subject: String,
    pub body: String,
}

/// The block the robot puts at the top of a new draft.
pub fn header_block(to: &[String], cc: &[String], subject: &str) -> String {
    format!(
        "TO: {}\nCC: {}\nBCC: \nSUBJECT: {}\n\n",
        to.join(", "),
        cc.join(", "),
        subject.trim()
    )
}

/// The most of a mail that is quoted in an answer, in characters.
const MAX_QUOTE_CHARS: usize = 20_000;

/// The mail an answer answers, as mail programs quote it under the
/// answer: a line that says who wrote it and when, then its text with
/// `>` before every line.
pub fn quote(sender: &str, date: &str, body: &str) -> String {
    let mut quote = match (date.trim(), sender.trim()) {
        ("", "") => String::new(),
        ("", sender) => format!("{sender} wrote:\n"),
        (date, "") => format!("On {date}:\n"),
        (date, sender) => format!("On {date}, {sender} wrote:\n"),
    };
    let body = body.replace('\r', "");
    let cut = body.chars().count() > MAX_QUOTE_CHARS;
    let kept: String = body.trim().chars().take(MAX_QUOTE_CHARS).collect();
    for line in kept.lines() {
        // A line that is a quote already gets one more mark, no space.
        quote.push_str(if line.is_empty() || line.starts_with('>') {
            ">"
        } else {
            "> "
        });
        quote.push_str(line);
        quote.push('\n');
    }
    if cut {
        quote.push_str("> [...]\n");
    }
    quote.trim_end().to_owned()
}

/// The subject of an answer.
pub fn reply_subject(subject: &str) -> String {
    let subject = subject.trim();
    if subject
        .get(..3)
        .is_some_and(|s| s.eq_ignore_ascii_case("re:"))
    {
        subject.to_owned()
    } else {
        format!("Re: {subject}")
    }
}

/// A line of the block: its key and value.
fn header_line(line: &str) -> Option<(&'static str, &str)> {
    let (key, value) = line.split_once(':')?;
    let key = key.trim();
    let key = KEYS.iter().find(|k| k.eq_ignore_ascii_case(key))?;
    Some((key, value.trim()))
}

/// The addresses of a line. They are parted by commas or semicolons;
/// plain addresses with only spaces between them are taken apart too,
/// and a `mailto:` before one is dropped.
fn addresses(value: &str) -> Vec<String> {
    let mut all = Vec::new();
    for part in value.split([',', ';']) {
        let part = part.trim();
        if part.contains('<') || part.matches('@').count() < 2 {
            all.push(part);
        } else {
            all.extend(part.split_whitespace());
        }
    }
    all.into_iter()
        .map(|one| {
            let start = one.get(..7).filter(|s| s.eq_ignore_ascii_case("mailto:"));
            one[start.map_or(0, str::len)..].trim()
        })
        .filter(|one| !one.is_empty())
        .map(str::to_owned)
        .collect()
}

/// A line of the block that may lack its colon: `CC` alone, or `CC`
/// and an address. The index of its key, and where the colon is to go
/// (bytes into the line) if it is not there.
fn loose_header(line: &str) -> Option<(usize, Option<usize>)> {
    if let Some((key, _)) = header_line(line) {
        return KEYS.iter().position(|k| *k == key).map(|k| (k, None));
    }
    let indent = line.len() - line.trim_start().len();
    let word = line.split_whitespace().next()?;
    let rest = line[indent + word.len()..].trim();
    let key = KEYS.iter().position(|k| k.eq_ignore_ascii_case(word))?;
    (rest.is_empty() || rest.contains('@')).then_some((key, Some(indent + word.len())))
}

/// What the block of a draft is made of when lines of it are missing.
#[derive(Debug, Clone, Default)]
pub struct Defaults {
    pub to: Vec<String>,
    pub subject: String,
}

/// The lines at the top of a text: the block's lines (key, start, end,
/// in bytes), and the line after them, if it is not empty.
struct Top {
    lines: Vec<(usize, usize, usize, Option<usize>)>,
    /// Where the first line that is not empty starts, or the end.
    start: usize,
    text_follows: bool,
    stray: Option<String>,
}

fn top(text: &str) -> Top {
    let mut top = Top {
        lines: Vec::new(),
        start: text.len(),
        text_follows: false,
        stray: None,
    };
    let mut at = 0;
    let mut lines = text.split('\n');
    for line in lines.by_ref() {
        let end = at + line.len();
        if line.trim().is_empty() {
            if !top.lines.is_empty() {
                return top;
            }
        } else if let Some((key, colon)) = loose_header(line) {
            if top.lines.is_empty() {
                top.start = at;
            }
            top.lines.push((key, at, end, colon.map(|c| at + c)));
        } else {
            if top.lines.is_empty() {
                top.start = at;
            }
            top.text_follows = true;
            // A line of the block further down in the same paragraph:
            // this one stands between the lines of the block.
            if !top.lines.is_empty()
                && lines
                    .take_while(|l| !l.trim().is_empty())
                    .any(|l| loose_header(l).is_some())
            {
                top.stray = Some(line.trim().to_owned());
            }
            return top;
        }
        at = end + 1;
    }
    top
}

/// Never turn a split header block into body text during repair. A
/// quoted line ("> BCC: ...") is ordinary text.
fn ambiguous(text: &str, block: &Top) -> bool {
    let mut seen = [false; KEYS.len()];
    for &(key, _, _, _) in &block.lines {
        if std::mem::replace(&mut seen[key], true) {
            return true;
        }
    }
    let rest = block.lines.last().map_or(text, |line| &text[line.2..]);
    rest.lines().any(|line| {
        // A missing header after a break could be a misplaced recipient.
        // Never allow an unquoted blind copy line in the outgoing body.
        loose_header(line).is_some_and(|(key, _)| !seen[key] || KEYS[key] == "BCC")
    })
}

/// Check the final text after repair and before building a message.
pub fn complete_block(text: &str) -> bool {
    let block = top(text);
    block.lines.len() == KEYS.len()
        && block.lines.iter().all(|line| line.3.is_none())
        && !ambiguous(text, &block)
}

/// A line that stands between the lines of the block, if there is one:
/// the block cannot be read then.
pub fn stray_line(text: &str) -> Option<String> {
    top(text).stray
}

/// What is to be put into a draft's text for its block to be whole
/// again: missing lines, missing colons, the empty line under it. Each
/// is a place (in UTF-16 code units) and the text to put there; the
/// places are of the text as it is, the last one first. Nothing if the
/// block is whole, or if a line stands between its lines.
pub fn repairs(text: &str, defaults: &Defaults) -> Vec<(usize, String)> {
    let top = top(text);
    if top.stray.is_some() || ambiguous(text, &top) {
        return Vec::new();
    }
    let mut fixes: Vec<(usize, String)> = Vec::new();
    let mut put = |at: usize, what: String| match fixes.iter_mut().find(|(a, _)| *a == at) {
        Some((_, there)) => there.push_str(&what),
        None => fixes.push((at, what)),
    };
    if top.lines.is_empty() {
        // After the line break every message starts with.
        let at = top.start.max(usize::from(text.starts_with('\n')));
        let mut block = header_block(&defaults.to, &[], &defaults.subject);
        if !top.text_follows {
            block.pop();
        }
        put(at.min(text.len()), block);
    } else {
        for (_, _, end, colon) in &top.lines {
            if let Some(colon) = colon {
                put(*colon, if colon == end { ": " } else { ":" }.to_owned());
            }
        }
        let last = top.lines.iter().map(|line| line.2).max().unwrap_or(0);
        for (key, name) in KEYS.iter().enumerate() {
            if top.lines.iter().any(|line| line.0 == key) {
                continue;
            }
            let value = match *name {
                "TO" => defaults.to.join(", "),
                "SUBJECT" => defaults.subject.trim().to_owned(),
                _ => String::new(),
            };
            match top.lines.iter().find(|line| line.0 > key) {
                Some(before) => put(before.1, format!("{name}: {value}\n")),
                None => put(last, format!("\n{name}: {value}")),
            }
        }
        if top.text_follows {
            put(last, "\n".to_owned());
        }
    }
    fixes.sort_by_key(|fix| std::cmp::Reverse(fix.0));
    fixes
        .into_iter()
        .map(|(at, what)| (text[..at].encode_utf16().count(), what))
        .collect()
}

/// The text with the [`repairs`] made.
pub fn repaired(text: &str, repairs: &[(usize, String)]) -> String {
    let mut units: Vec<u16> = text.encode_utf16().collect();
    for (at, what) in repairs {
        let at = (*at).min(units.len());
        units.splice(at..at, what.encode_utf16());
    }
    String::from_utf16_lossy(&units)
}

/// The labels of the header block, for [`label_ranges`].
pub const LABELS: [&str; 4] = KEYS;

/// Where the labels (`TO:`, with the colon) are in the lines of a text
/// before its first empty line, in UTF-16 code units from the start of
/// the text. They are what is shown in bold.
pub fn label_ranges(text: &str, labels: &[&str]) -> Vec<(usize, usize)> {
    let mut ranges = Vec::new();
    let mut at = 0;
    for line in text.split('\n') {
        if line.trim().is_empty() {
            if !ranges.is_empty() {
                break;
            }
        } else if let Some((key, _)) = line.split_once(':')
            && labels.iter().any(|label| label.eq_ignore_ascii_case(key))
        {
            ranges.push((at, at + key.encode_utf16().count() + 1));
        } else {
            break;
        }
        at += line.encode_utf16().count() + 1;
    }
    ranges
}

/// Whether the text starts with a header block.
pub fn has_headers(text: &str) -> bool {
    text.lines()
        .find(|line| !line.trim().is_empty())
        .is_some_and(|line| header_line(line).is_some())
}

/// Reads a draft. Lines before the first blank line that are not of the
/// block end it: they are text already.
pub fn parse(text: &str) -> Draft {
    let mut draft = Draft::default();
    let text = text.replace('\r', "");
    let mut lines = text.lines().peekable();
    while lines.peek().is_some_and(|line| line.trim().is_empty()) {
        lines.next();
    }
    while let Some((key, value)) = lines.peek().and_then(|line| header_line(line)) {
        match key {
            "TO" => draft.to.extend(addresses(value)),
            "CC" => draft.cc.extend(addresses(value)),
            "BCC" => draft.bcc.extend(addresses(value)),
            _ => draft.subject = value.to_owned(),
        }
        lines.next();
    }
    let body: Vec<&str> = lines.collect();
    draft.body = body.join("\n").trim().to_owned();
    // Everybody gets the mail once.
    let mut seen = std::collections::HashSet::new();
    for list in [&mut draft.to, &mut draft.cc, &mut draft.bcc] {
        list.retain(|one| {
            let bare = one.rsplit('<').next().unwrap_or(one).trim_end_matches('>');
            seen.insert(bare.trim().to_lowercase())
        });
    }
    draft
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_block_is_written_and_read_back() {
        let block = header_block(
            &["a@x.org".to_owned(), "B <b@x.org>".to_owned()],
            &["c@x.org".to_owned()],
            "Re: Lunch",
        );
        assert_eq!(
            block,
            "TO: a@x.org, B <b@x.org>\nCC: c@x.org\nBCC: \nSUBJECT: Re: Lunch\n\n"
        );
        // A blip's text starts with a line break.
        let draft = parse(&format!("\n{block}Yes, at one.\n\nSee you\n"));
        assert_eq!(draft.to, ["a@x.org", "B <b@x.org>"]);
        assert_eq!(draft.cc, ["c@x.org"]);
        assert!(draft.bcc.is_empty());
        assert_eq!(draft.subject, "Re: Lunch");
        assert_eq!(draft.body, "Yes, at one.\n\nSee you");
    }

    #[test]
    fn the_owner_may_change_the_block() {
        let draft = parse("\nto: a@x.org; b@x.org\nBcc: boss@x.org\nSubject: New: plan\nHello");
        assert_eq!(draft.to, ["a@x.org", "b@x.org"]);
        assert_eq!(draft.bcc, ["boss@x.org"]);
        assert_eq!(draft.subject, "New: plan");
        assert_eq!(draft.body, "Hello");
        // No block at all: everything is text.
        let draft = parse("\nNote: just text\nmore");
        assert!(draft.to.is_empty());
        assert_eq!(draft.body, "Note: just text\nmore");
    }

    #[test]
    fn headers_are_recognised() {
        assert!(has_headers("\nTO: a@x.org\n"));
        assert!(has_headers("\n\ncc:\n"));
        assert!(!has_headers("\nHello\nTO: a@x.org"));
        assert!(!has_headers("\n"));
    }

    #[test]
    fn labels_are_found() {
        let block = header_block(&["ä@x.org".to_owned()], &[], "Re: TO: you");
        assert_eq!(
            label_ranges(&block, &LABELS),
            [(0, 3), (12, 15), (17, 21), (23, 31)]
        );
        let mail = "From: a@x.org\nTo: b@x.org\nSubject: Hi\n\nTo: is not one";
        assert_eq!(
            label_ranges(mail, &["From", "To", "Subject"]),
            [(0, 5), (14, 17), (26, 34)]
        );
        assert!(label_ranges("Hello\nTO: x", &LABELS).is_empty());
    }

    #[test]
    fn a_mail_is_quoted() {
        assert_eq!(
            quote(
                "Carol <c@x.org>",
                "Wed, 9 Dec 2026 10:00:00 +0000",
                "At one?\r\n\r\n> Lunch?\nBye\n"
            ),
            "On Wed, 9 Dec 2026 10:00:00 +0000, Carol <c@x.org> wrote:\n> At one?\n>\n>> Lunch?\n> Bye"
        );
        assert_eq!(quote("c@x.org", "", "Hi"), "c@x.org wrote:\n> Hi");
        let long = quote("", "", &"x".repeat(MAX_QUOTE_CHARS + 5));
        assert!(long.ends_with("x\n> [...]"), "{}", &long[long.len() - 20..]);
        // The quote is part of the text of the draft.
        let draft = parse("\nTO: c@x.org\nSUBJECT: Re: Hi\n\nYes.\n\nc@x.org wrote:\n> Hi");
        assert_eq!(draft.body, "Yes.\n\nc@x.org wrote:\n> Hi");
    }

    #[test]
    fn reply_subjects() {
        assert_eq!(reply_subject("Lunch"), "Re: Lunch");
        assert_eq!(reply_subject("RE: Lunch"), "RE: Lunch");
        assert_eq!(reply_subject(""), "Re: ");
    }

    fn fixed(text: &str) -> String {
        let defaults = Defaults {
            to: vec!["carol@x.org".to_owned()],
            subject: "Re: Lunch?".to_owned(),
        };
        let fixes = repairs(text, &defaults);
        let fixed = repaired(text, &fixes);
        assert!(repairs(&fixed, &defaults).is_empty(), "{fixed}");
        fixed
    }

    #[test]
    fn a_block_is_made_whole_again() {
        let whole = "\nTO: a@x.org\nCC: \nBCC: \nSUBJECT: Hi\n\nText";
        assert_eq!(fixed(whole), whole);
        // Lines are missing at the end, as when they were deleted.
        assert_eq!(
            fixed("\nTO: a@x.org\nCC: rafae\n\n\nOn Monday, x wrote:\n> Hi"),
            "\nTO: a@x.org\nCC: rafae\nBCC: \nSUBJECT: Re: Lunch?\n\n\nOn Monday, x wrote:\n> Hi"
        );
        // At the start and in the middle; the CC is not filled in again.
        assert_eq!(
            fixed("\nBCC: b@x.org\n\nText"),
            "\nTO: carol@x.org\nCC: \nBCC: b@x.org\nSUBJECT: Re: Lunch?\n\nText"
        );
        // The whole block is gone.
        assert_eq!(
            fixed("\nJust text \u{1F600} here"),
            "\nTO: carol@x.org\nCC: \nBCC: \nSUBJECT: Re: Lunch?\n\nJust text \u{1F600} here"
        );
        assert_eq!(
            fixed("\n"),
            "\nTO: carol@x.org\nCC: \nBCC: \nSUBJECT: Re: Lunch?\n"
        );
        // Colons and the empty line.
        assert_eq!(
            fixed("\nTO a@x.org\nCC\nBCC: \nSUBJECT: Hi\nText at once"),
            "\nTO: a@x.org\nCC: \nBCC: \nSUBJECT: Hi\n\nText at once"
        );
        // "To whom" is text, not a line of the block.
        assert!(fixed("\nTo whom it may concern").ends_with("\n\nTo whom it may concern"));
    }

    #[test]
    fn a_line_between_the_lines_is_left_alone() {
        let text = "\nTO: a@x.org\nrafae\nSUBJECT: Hi\n\nText";
        assert_eq!(stray_line(text).as_deref(), Some("rafae"));
        assert!(repairs(text, &Defaults::default()).is_empty());
        assert_eq!(stray_line("\nTO: a@x.org\nSUBJECT: Hi\nText\nmore"), None);
    }

    #[test]
    fn ambiguous_blocks_are_never_repaired_into_sendable_text() {
        let block = header_block(&["a@x.org".into()], &["c@x.org".into()], "Test")
            .replace("BCC: ", "BCC: hidden@x.org");
        for (offset, _) in block.match_indices('\n').take(3) {
            for gap in ["\n", "\n  \n", "\nText\n"] {
                let mut split = block.clone();
                split.insert_str(offset, gap);
                assert!(repairs(&split, &Defaults::default()).is_empty());
                assert!(!complete_block(&split));
            }
        }
        for key in KEYS {
            assert!(!complete_block(&format!("{key}: extra\n{block}Hi")));
        }
        assert!(!complete_block(&format!("{block}Hi\nBCC: secret@x.org")));
        assert!(complete_block(&format!("{block}Hi\n> BCC: old@x.org")));
    }

    #[test]
    fn generated_headers_round_trip_and_repairs_are_idempotent() {
        for prefix in ["Բարև", "Привет", "😀", "a界", "éé", "RE:", "Re:"] {
            for len in 0..32 {
                let title = format!("{prefix}{}", "ä".repeat(len));
                let subject = reply_subject(&title);
                assert_eq!(reply_subject(&subject), subject);
                let block = header_block(&["a@x.org".into()], &["c@x.org".into()], &subject)
                    .replace("BCC: ", "BCC: hidden@x.org");
                for keep in 0..16 {
                    let mut text = String::from("\n");
                    for (i, line) in block.lines().take(4).enumerate() {
                        if keep & (1 << i) != 0 {
                            text.push_str(line);
                            text.push('\n');
                        }
                    }
                    text.push_str("\nHi 😀");
                    let result = fixed(&text);
                    assert!(complete_block(&result));
                    let draft = parse(&result);
                    assert_eq!(draft.body, "Hi 😀");
                    assert_eq!(draft.cc.is_empty(), keep & 2 == 0);
                    assert_eq!(draft.bcc.is_empty(), keep & 4 == 0);
                    assert!(!draft.body.contains("hidden@x.org"));
                    if keep & 8 != 0 {
                        assert_eq!(draft.subject, subject);
                    }
                }
            }
        }
    }

    #[test]
    fn addresses_are_tidied() {
        let draft = parse(
            "TO: a@x.org b@x.org; mailto:c@x.org\nCC: A <a@x.org>, d@x.org\nBCC: D@x.org\n\nHi",
        );
        assert_eq!(draft.to, ["a@x.org", "b@x.org", "c@x.org"]);
        assert_eq!(draft.cc, ["d@x.org"]);
        assert!(draft.bcc.is_empty());
    }
}

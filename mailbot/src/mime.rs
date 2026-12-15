//! Reading mail that arrived and building mail to send.

use std::str::FromStr;

use anyhow::{Context, Result, anyhow, bail};
use lettre::message::header::ContentType;
use lettre::message::{Attachment, Mailbox as Address, MultiPart, SinglePart};
use mail_parser::{MessageParser, MimeHeaders};

use crate::draft::Draft;

/// The longest text of a mail put into a message, in characters. The
/// rest is cut: the server takes requests of 1 MiB.
const MAX_BODY_CHARS: usize = 200_000;

/// The labels of the lines at the top of a mail's message
/// ([`Incoming::text`]).
pub const LABELS: [&str; 5] = ["From", "To", "Cc", "Date", "Subject"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct File {
    pub name: String,
    pub bytes: Vec<u8>,
}

/// A mail that arrived.
#[derive(Debug, Clone, Default)]
pub struct Incoming {
    /// With the angle brackets taken off.
    pub message_id: String,
    /// The ids of the mails before it in its thread, oldest first.
    pub references: Vec<String>,
    /// As shown: `Name <address>`.
    pub from: String,
    /// Addresses only.
    pub from_address: String,
    pub reply_to: Vec<String>,
    pub to: Vec<String>,
    pub cc: Vec<String>,
    pub subject: String,
    pub date: String,
    pub body: String,
    pub files: Vec<File>,
}

fn shown(address: &mail_parser::Addr) -> Option<String> {
    let mail = address.address()?;
    Some(match address.name().map(str::trim) {
        Some(name) if !name.is_empty() && name != mail => format!("{name} <{mail}>"),
        _ => mail.to_owned(),
    })
}

fn all_shown(address: Option<&mail_parser::Address>) -> Vec<String> {
    address
        .map(|a| a.iter().filter_map(shown).collect())
        .unwrap_or_default()
}

fn plain(address: Option<&mail_parser::Address>) -> Vec<String> {
    address
        .map(|a| {
            a.iter()
                .filter_map(|a| a.address().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default()
}

fn ids(value: &mail_parser::HeaderValue) -> Vec<String> {
    match value.as_text_list() {
        Some(list) => list.iter().map(|id| id.to_string()).collect(),
        None => value.as_text().map(str::to_owned).into_iter().collect(),
    }
}

/// An id for a mail that has none: the same bytes give the same id.
fn made_up_id(raw: &[u8]) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in raw {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    format!("{hash:016x}.{}@mailbot.invalid", raw.len())
}

/// The bytes are not a mail. Reading them again gives the same.
#[derive(Debug)]
pub struct NotAMail;

impl std::fmt::Display for NotAMail {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("not a mail")
    }
}

impl std::error::Error for NotAMail {}

/// Reads a mail (RFC 5322 bytes).
pub fn parse(raw: &[u8]) -> Result<Incoming> {
    let message = MessageParser::default().parse(raw).ok_or(NotAMail)?;
    let mut references = ids(message.references());
    for id in ids(message.in_reply_to()) {
        if !references.contains(&id) {
            references.push(id);
        }
    }
    let body = match message.body_text(0) {
        Some(text) if message.text_body_count() > 0 => text.into_owned(),
        _ => message
            .body_html(0)
            .and_then(|html| html2text::from_read(html.as_bytes(), 100).ok())
            .unwrap_or_default(),
    };
    let mut body = body.replace("\r\n", "\n").trim().to_owned();
    if body.chars().count() > MAX_BODY_CHARS {
        body = body.chars().take(MAX_BODY_CHARS).collect();
        body.push_str("\n[The rest of this mail is cut.]");
    }
    let files = message
        .attachments()
        .enumerate()
        .map(|(index, part)| File {
            name: part
                .attachment_name()
                .map(file_name)
                .filter(|name| !name.is_empty())
                .unwrap_or_else(|| {
                    if part.is_message() {
                        format!("message-{}.eml", index + 1)
                    } else {
                        format!("attachment-{}", index + 1)
                    }
                }),
            bytes: part.contents().to_vec(),
        })
        .collect();
    let from = all_shown(message.from());
    Ok(Incoming {
        message_id: message
            .message_id()
            .map(str::to_owned)
            .unwrap_or_else(|| made_up_id(raw)),
        references,
        from: from.join(", "),
        from_address: plain(message.from()).into_iter().next().unwrap_or_default(),
        reply_to: plain(message.reply_to()),
        to: all_shown(message.to()),
        cc: all_shown(message.cc()),
        subject: message.subject().unwrap_or_default().trim().to_owned(),
        date: message.date().map(|d| d.to_rfc822()).unwrap_or_default(),
        body,
        files,
    })
}

/// A file name without any folder.
fn file_name(name: &str) -> String {
    name.rsplit(['/', '\\'])
        .next()
        .unwrap_or_default()
        .trim()
        .to_owned()
}

impl Incoming {
    /// The key of the mail's thread: the id of its first mail, as far as
    /// the mail says.
    pub fn thread_key(&self) -> &str {
        self.references.first().unwrap_or(&self.message_id)
    }

    /// The mail as the text of a message. `skipped` names the files that
    /// were not uploaded.
    pub fn text(&self, skipped: &[String]) -> String {
        let mut text = format!("From: {}\nTo: {}\n", self.from, self.to.join(", "));
        if !self.cc.is_empty() {
            text.push_str(&format!("Cc: {}\n", self.cc.join(", ")));
        }
        if !self.date.is_empty() {
            text.push_str(&format!("Date: {}\n", self.date));
        }
        text.push_str(&format!("Subject: {}\n\n{}", self.subject, self.body));
        for name in skipped {
            text.push_str(&format!("\n[Not attached, too large: {name}]"));
        }
        text
    }

    /// Who an answer goes to, and who gets a copy: everybody of the mail
    /// but the mailbox itself.
    pub fn reply_recipients(&self, mailbox: &str) -> (Vec<String>, Vec<String>) {
        let own = |address: &String| address_of(address).eq_ignore_ascii_case(mailbox);
        let mut to: Vec<String> = if !self.reply_to.is_empty() {
            self.reply_to.clone()
        } else {
            vec![self.from_address.clone()]
        };
        to.retain(|a| !a.is_empty());
        let mut cc: Vec<String> = Vec::new();
        if to.iter().all(own) {
            // An answer to one's own mail goes to whom that went.
            to = self.to.iter().map(|a| address_of(a).to_owned()).collect();
        } else {
            cc.extend(self.to.iter().map(|a| address_of(a).to_owned()));
        }
        cc.extend(self.cc.iter().map(|a| address_of(a).to_owned()));
        to.retain(|a| !own(a));
        to.dedup();
        let mut seen = to.clone();
        cc.retain(|a| {
            let keep = !own(a) && !seen.iter().any(|s| s.eq_ignore_ascii_case(a));
            seen.push(a.clone());
            keep
        });
        (to, cc)
    }
}

/// The address of `Name <address>`.
pub fn address_of(shown: &str) -> &str {
    match (shown.rfind('<'), shown.rfind('>')) {
        (Some(start), Some(end)) if start < end => shown[start + 1..end].trim(),
        _ => shown.trim(),
    }
}

fn address(text: &str) -> Result<Address> {
    Address::from_str(text).map_err(|_| anyhow!("'{text}' is not a mail address"))
}

/// Whether a mail can be sent to what was written as an address.
pub fn is_address(text: &str) -> bool {
    address(text).is_ok()
}

/// A new message id of the mailbox's domain, without angle brackets.
pub fn new_message_id(mailbox: &str) -> String {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).expect("random bytes");
    let token: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    let domain = mailbox.rsplit('@').next().unwrap_or("localhost");
    format!("{token}@{domain}")
}

/// A mail to send.
pub struct Outgoing {
    pub message_id: String,
    pub message: lettre::Message,
}

/// Builds the mail of a draft. `references` are the ids of the thread so
/// far, the last one the mail answered.
pub fn build(
    from_name: &str,
    from: &str,
    draft: &Draft,
    files: Vec<File>,
    references: &[String],
) -> Result<Outgoing> {
    if draft.to.is_empty() && draft.cc.is_empty() && draft.bcc.is_empty() {
        bail!("there is nobody to send it to: write an address after TO:");
    }
    let message_id = new_message_id(from);
    let from = Address::new(
        Some(from_name.trim().to_owned()).filter(|n| !n.is_empty()),
        from.parse()
            .map_err(|_| anyhow!("'{from}' is not a mail address"))?,
    );
    let mut builder = lettre::Message::builder()
        .from(from)
        .subject(draft.subject.clone())
        .message_id(Some(format!("<{message_id}>")));
    for to in &draft.to {
        builder = builder.to(address(to)?);
    }
    for cc in &draft.cc {
        builder = builder.cc(address(cc)?);
    }
    for bcc in &draft.bcc {
        builder = builder.bcc(address(bcc)?);
    }
    if let Some(last) = references.last() {
        builder = builder.in_reply_to(format!("<{last}>"));
        let all: Vec<String> = references.iter().map(|id| format!("<{id}>")).collect();
        builder = builder.references(all.join(" "));
    }
    let text = SinglePart::plain(format!("{}\n", draft.body.replace('\n', "\r\n")));
    let message = if files.is_empty() {
        builder.singlepart(text)
    } else {
        let mut parts = MultiPart::mixed().singlepart(text);
        for file in files {
            let kind = ContentType::parse(content_type(&file.name))
                .unwrap_or(ContentType::parse("application/octet-stream").expect("a type"));
            parts = parts.singlepart(Attachment::new(file.name).body(file.bytes, kind));
        }
        builder.multipart(parts)
    }
    .context("cannot build the mail")?;
    Ok(Outgoing {
        message_id,
        message,
    })
}

/// The media type of a file, from its name.
fn content_type(name: &str) -> &'static str {
    let extension = name.rsplit('.').next().unwrap_or_default();
    match extension.to_ascii_lowercase().as_str() {
        "txt" | "md" | "log" => "text/plain",
        "csv" => "text/csv",
        "html" | "htm" => "text/html",
        "pdf" => "application/pdf",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "zip" => "application/zip",
        "json" => "application/json",
        "ics" => "text/calendar",
        "eml" => "message/rfc822",
        "doc" => "application/msword",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xls" => "application/vnd.ms-excel",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "pptx" => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "mp3" => "audio/mpeg",
        "mp4" => "video/mp4",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MAIL: &str = "From: Carol Jones <carol@x.org>\r\n\
        To: alice@mail.org, Dave <dave@y.org>\r\n\
        Cc: erin@z.org\r\n\
        Subject: Lunch?\r\n\
        Message-ID: <m2@x.org>\r\n\
        In-Reply-To: <m1@x.org>\r\n\
        References: <m0@x.org> <m1@x.org>\r\n\
        Date: Wed, 9 Dec 2026 10:00:00 +0000\r\n\
        MIME-Version: 1.0\r\n\
        Content-Type: multipart/mixed; boundary=\"b\"\r\n\
        \r\n\
        --b\r\n\
        Content-Type: text/plain; charset=utf-8\r\n\
        \r\n\
        At one?\r\n\
        --b\r\n\
        Content-Type: text/plain; name=\"menu.txt\"\r\n\
        Content-Disposition: attachment; filename=\"menu.txt\"\r\n\
        \r\n\
        soup\r\n\
        --b--\r\n";

    #[test]
    fn a_mail_is_read() {
        let mail = parse(MAIL.as_bytes()).unwrap();
        assert_eq!(mail.message_id, "m2@x.org");
        assert_eq!(mail.references, ["m0@x.org", "m1@x.org"]);
        assert_eq!(mail.thread_key(), "m0@x.org");
        assert_eq!(mail.from, "Carol Jones <carol@x.org>");
        assert_eq!(mail.to, ["alice@mail.org", "Dave <dave@y.org>"]);
        assert_eq!(mail.subject, "Lunch?");
        assert_eq!(mail.body, "At one?");
        assert_eq!(mail.files.len(), 1);
        assert_eq!(mail.files[0].name, "menu.txt");
        assert_eq!(mail.files[0].bytes, b"soup");
        let text = mail.text(&[]);
        assert!(text.starts_with("From: Carol Jones <carol@x.org>\nTo: alice@mail.org, "));
        assert!(text.ends_with("Subject: Lunch?\n\nAt one?"), "{text}");
        let (to, cc) = mail.reply_recipients("alice@mail.org");
        assert_eq!(to, ["carol@x.org"]);
        assert_eq!(cc, ["dave@y.org", "erin@z.org"]);
    }

    #[test]
    fn html_only_mail_becomes_text_and_a_mail_without_id_gets_one() {
        let raw = "From: a@x.org\r\nTo: b@y.org\r\nSubject: Hi\r\n\
            Content-Type: text/html\r\n\r\n<p>Hello <b>there</b></p>\r\n";
        let mail = parse(raw.as_bytes()).unwrap();
        assert!(mail.body.contains("Hello"), "{}", mail.body);
        assert!(!mail.body.contains("<p>"));
        assert!(mail.message_id.ends_with("@mailbot.invalid"));
        assert_eq!(mail.message_id, parse(raw.as_bytes()).unwrap().message_id);
        assert_eq!(mail.thread_key(), mail.message_id);
    }

    #[test]
    fn an_answer_to_own_mail_goes_to_its_recipients() {
        let raw = "From: alice@mail.org\r\nTo: carol@x.org\r\nCc: alice@mail.org, dave@y.org\r\n\
            Subject: Hi\r\nMessage-ID: <s1@mail.org>\r\n\r\nx\r\n";
        let mail = parse(raw.as_bytes()).unwrap();
        let (to, cc) = mail.reply_recipients("alice@mail.org");
        assert_eq!(to, ["carol@x.org"]);
        assert_eq!(cc, ["dave@y.org"]);
    }

    #[test]
    fn a_draft_is_built_into_a_mail() {
        let draft = Draft {
            to: vec!["Carol <carol@x.org>".to_owned()],
            cc: vec![],
            bcc: vec!["boss@x.org".to_owned()],
            subject: "Re: Lunch?".to_owned(),
            body: "Yes.\nAt one.".to_owned(),
        };
        let files = vec![File {
            name: "map.png".to_owned(),
            bytes: vec![1, 2, 3],
        }];
        let references = ["m0@x.org".to_owned(), "m2@x.org".to_owned()];
        let out = build("Alice", "alice@mail.org", &draft, files, &references).unwrap();
        let raw = out.message.formatted();
        let back = parse(&raw).unwrap();
        assert_eq!(back.message_id, out.message_id);
        assert_eq!(back.references, ["m0@x.org", "m2@x.org"]);
        assert_eq!(back.from, "Alice <alice@mail.org>");
        assert_eq!(back.subject, "Re: Lunch?");
        assert_eq!(back.body, "Yes.\nAt one.");
        assert_eq!(back.files.len(), 1);
        assert_eq!(back.files[0].bytes, [1, 2, 3]);
        // The hidden copy is in the envelope and not in the mail.
        let text = String::from_utf8_lossy(&raw).to_lowercase();
        assert!(!text.contains("boss@x.org"));
        let envelope: Vec<String> = out
            .message
            .envelope()
            .to()
            .iter()
            .map(|a| a.to_string())
            .collect();
        assert_eq!(envelope, ["carol@x.org", "boss@x.org"]);
        // Nobody to send to, or a bad address, is an error with words.
        let nobody = build("", "alice@mail.org", &Draft::default(), vec![], &[]);
        assert!(nobody.err().unwrap().to_string().contains("TO:"));
        let bad = Draft {
            to: vec!["not an address".to_owned()],
            ..Draft::default()
        };
        let bad = build("", "alice@mail.org", &bad, vec![], &[]);
        assert!(
            bad.err()
                .unwrap()
                .to_string()
                .contains("not a mail address")
        );
    }
}

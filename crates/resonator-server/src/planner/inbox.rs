//! The inbox: what is posted to an account's inbox address becomes a
//! planner item of that account. See `docs/inbox-address.md`.
//!
//! This is the one place where the node writes an item. It writes what
//! the client writes for a new note with no date
//! (`client/src/planner/sync/itemWave.ts`, `init`): a wave made by the
//! account, whose root blip is the text (`model/doc.ts`, `sharedDoc`) and
//! whose `planator` document holds the item id. Such an item has no other
//! field, so there is no info line and nothing in the account's
//! user-data wavelet. The shared test file holds what is written here, and
//! the client's reader is checked against it.
//!
//! Nothing here knows about HTTP; the route is
//! `http/inbox_handlers.rs`.

use std::sync::atomic::{AtomicU32, Ordering};

use base64::Engine;
use resonator_model::conversation::{
    ConversationError, WaveletBasedConversation, blips, make_wavelet_conversational, title,
};
use resonator_model::doc::line_containers::{self, LINE_TAGNAME};
use resonator_model::doc::{DocError, DocumentSink, StandaloneDocument, XmlFragment};
use resonator_model::docop::utf16::{BlipCodePointResult, is_code_point_good_for_blip};
use resonator_model::docop::{Attributes, BootstrapDocument, DocInitialization, OperationError};
use resonator_model::id::constants::CONVERSATION_ROOT_WAVELET;
use resonator_model::id::{
    IdGenerator, IdGeneratorImpl, InvalidIdError, ParticipantId, WaveId, WaveletId, WaveletName,
};
use resonator_model::operation::WaveletDelta;
use resonator_model::wavelet::{WaveView, WaveletError};
use thiserror::Error;

use super::item::FIELDS_DOC;
use crate::attachment::{
    AttachmentError, AttachmentId, AttachmentService, Upload, sanitize_file_name,
};
use crate::waveserver::{SubmitError, WaveServer};

/// Characters kept of each text that is posted (a title, a text, a
/// link). The rest is cut off.
pub const MAX_TEXT: usize = 20_000;
/// Characters kept of the title of a posted page.
const MAX_PAGE_TITLE: usize = 300;
/// Characters of a file name.
const MAX_FILE_NAME: usize = 200;
/// The text of an item made from a picture that came with no text.
pub const PICTURE_TEXT: &str = "Shared picture";

/// Why an item could not be made.
#[derive(Debug, Error)]
pub enum InboxError {
    #[error(transparent)]
    Attachment(#[from] AttachmentError),
    #[error(transparent)]
    Submit(Box<SubmitError>),
    #[error(transparent)]
    Conversation(#[from] ConversationError),
    #[error(transparent)]
    Wavelet(#[from] WaveletError),
    #[error(transparent)]
    Operation(#[from] OperationError),
    #[error(transparent)]
    Document(#[from] DocError),
    #[error(transparent)]
    Id(#[from] InvalidIdError),
    #[error("{0}")]
    Internal(String),
}

impl From<SubmitError> for InboxError {
    fn from(error: SubmitError) -> Self {
        InboxError::Submit(Box::new(error))
    }
}

// ---- what was posted, as text ----

/// A posted text as it goes into an item: line ends are `\n`, a tab is a
/// space, characters a blip must not hold are dropped, and at most
/// [`MAX_TEXT`] characters are kept. No spaces around it.
pub fn clean(text: &str) -> String {
    let mut out = String::new();
    let mut kept = 0;
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if kept == MAX_TEXT {
            break;
        }
        let c = match c {
            '\r' => {
                if chars.peek() == Some(&'\n') {
                    chars.next();
                }
                '\n'
            }
            '\t' => ' ',
            c => c,
        };
        if c == '\n' || is_code_point_good_for_blip(c) == BlipCodePointResult::Ok {
            out.push(c);
            kept += 1;
        }
    }
    out.trim().to_owned()
}

/// What was posted as a title, a text and a link, each optional, as one
/// text (`sharedText` in `model/doc.ts`): one part per line block, in
/// that order. A part that an earlier part contains is left out: apps
/// often repeat the link in the text, or the title as the text.
pub fn shared_text(title: Option<&str>, text: Option<&str>, url: Option<&str>) -> String {
    let mut out: Vec<String> = Vec::new();
    for part in [title, text, url].into_iter().flatten() {
        let part = clean(part);
        if !part.is_empty() && !out.iter().any(|have| have.contains(&part)) {
            out.push(part);
        }
    }
    out.join("\n")
}

/// The title of a posted page: the text of its first `<title>` element,
/// as it stands (character references are not resolved). `None` if it
/// has none.
pub fn page_title(html: &str) -> Option<String> {
    let lower = html.to_ascii_lowercase();
    let start = lower.find("<title")?;
    let open_end = start + html[start..].find('>')? + 1;
    let end = html[open_end..]
        .find('<')
        .map_or(html.len(), |at| open_end + at);
    let title: String = clean(&html[open_end..end].replace(['\r', '\n'], " "))
        .chars()
        .take(MAX_PAGE_TITLE)
        .collect();
    let title = title.trim();
    (!title.is_empty()).then(|| title.to_owned())
}

/// The fields of a form body (`application/x-www-form-urlencoded`), in
/// order. Bytes that are not UTF-8 after decoding are replaced.
pub fn form_fields(body: &[u8]) -> Vec<(String, String)> {
    fn decode(part: &[u8]) -> String {
        let mut out = Vec::with_capacity(part.len());
        let mut index = 0;
        while index < part.len() {
            let hex = |at: usize| part.get(at).and_then(|b| char::from(*b).to_digit(16));
            match part[index] {
                b'+' => out.push(b' '),
                b'%' => match (hex(index + 1), hex(index + 2)) {
                    (Some(high), Some(low)) => {
                        out.push((high * 16 + low) as u8);
                        index += 2;
                    }
                    _ => out.push(b'%'),
                },
                byte => out.push(byte),
            }
            index += 1;
        }
        String::from_utf8_lossy(&out).into_owned()
    }
    body.split(|byte| *byte == b'&')
        .filter(|pair| !pair.is_empty())
        .map(|pair| {
            let mut halves = pair.splitn(2, |byte| *byte == b'=');
            let key = decode(halves.next().unwrap_or_default());
            let value = decode(halves.next().unwrap_or_default());
            (key, value)
        })
        .collect()
}

/// The media type of a `Content-Type` value: without parameters, in
/// small letters.
pub fn media_type(content_type: &str) -> String {
    content_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase()
}

/// Whether a file of this media type is a page or a text, which is read
/// for its words, and not a file to keep.
pub fn is_page(kind: &str) -> bool {
    kind.starts_with("text/") || kind.contains("html")
}

/// The name a posted file is stored under: the name given, without a
/// path and without control characters, or `shared.<ext>` by its media
/// type.
pub fn file_name(given: Option<&str>, kind: &str) -> String {
    let given: String = sanitize_file_name(given.unwrap_or(""))
        .chars()
        .map(|c| {
            if matches!(c, '"' | '\\' | '/') {
                '_'
            } else {
                c
            }
        })
        .filter(|c| is_code_point_good_for_blip(*c) == BlipCodePointResult::Ok)
        .take(MAX_FILE_NAME)
        .collect();
    let given = given.trim();
    if !given.is_empty() {
        return given.to_owned();
    }
    let extension = match kind {
        "image/jpeg" => "jpg",
        "image/png" => "png",
        "image/heic" => "heic",
        "image/gif" => "gif",
        "image/webp" => "webp",
        "application/pdf" => "pdf",
        _ => "bin",
    };
    format!("shared.{extension}")
}

/// The text of an item made from a file that came with no text.
pub fn file_text(kind: &str, name: &str) -> String {
    if kind.starts_with("image/") {
        PICTURE_TEXT.to_owned()
    } else {
        name.to_owned()
    }
}

// ---- the item ----

/// A new item id, as `newId` in `model/item.ts` makes it: the time in
/// base 36 on eight places, a counter on two, something random on three.
/// Ids sort by the time they were made.
pub fn new_item_id(now: i64) -> Result<String, InboxError> {
    static COUNTER: AtomicU32 = AtomicU32::new(0);
    let counter = (COUNTER.fetch_add(1, Ordering::Relaxed) + 1) % 1296;
    let mut random = [0u8; 4];
    getrandom::fill(&mut random).map_err(|error| InboxError::Internal(error.to_string()))?;
    Ok(item_id(now, counter, u32::from_le_bytes(random) % 46656))
}

fn base36(mut value: u64, width: usize) -> String {
    const DIGITS: &[u8; 36] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut digits = Vec::new();
    loop {
        digits.push(DIGITS[(value % 36) as usize]);
        value /= 36;
        if value == 0 {
            break;
        }
    }
    while digits.len() < width {
        digits.push(b'0');
    }
    digits.reverse();
    String::from_utf8_lossy(&digits).into_owned()
}

fn item_id(now: i64, counter: u32, random: u32) -> String {
    format!(
        "{}{}{}",
        base36(now.max(0) as u64, 8),
        base36(u64::from(counter), 2),
        base36(u64::from(random), 3)
    )
}

/// A file in an item's text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Picture {
    /// The attachment id, as the element names it.
    pub attachment: String,
    /// The file name, shown as the caption.
    pub name: String,
}

/// The text of an item as a blip document (`sharedDoc` in
/// `model/doc.ts`): the first line of `text` is the title, then each
/// file on a line of its own, as the element the editor writes for an
/// upload: `<image attachment="id"><caption>name</caption></image>`.
pub fn item_document(text: &str, files: &[Picture]) -> Result<DocInitialization, InboxError> {
    let mut empty = BootstrapDocument::new();
    empty.consume(title::empty_document_with_title().as_op())?;
    let mut sink = StandaloneDocument::new(empty);
    {
        let mut doc = sink.mutable();
        let mut at = {
            let view = doc.view();
            let body = blips::body(view).ok_or(DocError::InvalidNode)?;
            view.content_end(body)
        };
        let mut lines = text.split('\n');
        if let Some(first) = lines.next().filter(|first| !first.is_empty()) {
            doc.insert_text(at, first)?;
            at += first.encode_utf16().count();
        }
        for line in lines {
            doc.create_element(at, LINE_TAGNAME, &[])?;
            if !line.is_empty() {
                doc.insert_text(at + 2, line)?;
            }
            at += 2 + line.encode_utf16().count();
        }
        for file in files {
            line_containers::append_line(&mut doc, None, None)?;
            let caption = XmlFragment::text(&file.name).wrap("caption");
            let attributes = Attributes::from_pairs([("attachment", file.attachment.as_str())])?;
            line_containers::append_to_last_line(
                &mut doc,
                &caption.wrap_with_attributes("image", attributes),
            )?;
        }
        // Last, as the client does after it has written the text
        // (`updateImplicitTitle`): the wave's title is the first line,
        // not what came after it.
        title::maybe_find_and_set_implicit_title(&mut doc)?;
    }
    Ok(sink.document().as_operation())
}

/// The deltas that make the wave of a new item of `account`: the root
/// wavelet with the account on it, the text as the root blip and the
/// item id in the `planator` document.
pub fn item_deltas(
    wave_id: &WaveId,
    account: &ParticipantId,
    now: i64,
    item_id: &str,
    content: &DocInitialization,
    ids: &mut IdGeneratorImpl,
) -> Result<Vec<(WaveletName, WaveletDelta)>, InboxError> {
    let mut view = WaveView::new(wave_id.clone(), account.clone(), now);
    let root = view.create_root()?;
    root.add_participant(account)?;
    make_wavelet_conversational(root)?;
    let mut conversation = WaveletBasedConversation::new(root, ids)?;
    conversation.append_blip_with_content("", Some(content))?;
    let fields = item_fields(item_id)?;
    conversation.edit_data_document(FIELDS_DOC, |doc| doc.append_xml(&fields).map(drop))?;
    Ok(view.take_deltas())
}

/// The `planator` document of a new item with no date: its id, as
/// `writeField` in `sync/fields.ts` writes it (the value as JSON in `j`,
/// the name in `k`).
pub fn item_fields(item_id: &str) -> Result<XmlFragment, InboxError> {
    let id = serde_json::Value::String(item_id.to_owned()).to_string();
    Ok(XmlFragment::empty().wrap_with_attributes(
        "f",
        Attributes::from_pairs([("j", id.as_str()), ("k", "id")])?,
    ))
}

/// A posted file, written to the attachment store's temporary place and
/// not yet an attachment.
pub struct PostedFile {
    pub upload: Upload,
    /// See [`file_name`].
    pub name: String,
}

/// The item that was made.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Added {
    pub wave_id: WaveId,
    pub item_id: String,
    /// The attachment a posted file became.
    pub attachment: Option<AttachmentId>,
}

/// Makes an item of `account` from a text and, if one was posted, a
/// file. The file becomes an attachment of the new wave before the wave
/// is written, so the wave never names a file that is not there; if the
/// wave cannot be written, the attachment is removed again.
pub async fn add_item(
    server: &WaveServer,
    attachments: &AttachmentService,
    now: i64,
    account: &ParticipantId,
    text: &str,
    file: Option<PostedFile>,
) -> Result<Added, InboxError> {
    let mut seed = [0u8; 9];
    getrandom::fill(&mut seed).map_err(|error| InboxError::Internal(error.to_string()))?;
    let seed = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(seed);
    let mut ids = IdGeneratorImpl::new(server.domain(), move || seed.clone());
    let wave_id = ids.new_wave_id()?;
    let root = WaveletName::of(
        wave_id.clone(),
        WaveletId::of(wave_id.domain(), CONVERSATION_ROOT_WAVELET)?,
    );
    let item_id = new_item_id(now)?;

    let mut pictures = Vec::new();
    let mut attachment = None;
    if let Some(file) = file {
        // As the client names its uploads: `<domain>/<token>`, so that
        // another server knows where the file is.
        let serialised = format!("{}/{}", server.domain(), ids.new_unique_token());
        let id = AttachmentId::deserialise(&serialised)
            .map_err(|error| InboxError::Internal(error.to_string()))?;
        attachments
            .finish_upload(file.upload, &id, &root, &file.name, Some(account))
            .await?;
        pictures.push(Picture {
            attachment: serialised,
            name: file.name,
        });
        attachment = Some(id);
    }

    let written = async {
        let content = item_document(text, &pictures)?;
        let deltas = item_deltas(&wave_id, account, now, &item_id, &content, &mut ids)?;
        for (name, delta) in deltas {
            server.submit_delta(&name, &delta).await?;
        }
        Ok::<(), InboxError>(())
    }
    .await;
    if let Err(error) = written {
        if let Some(id) = &attachment
            && let Err(error) = attachments.delete(id).await
        {
            tracing::warn!(%error, "could not remove the file of an inbox post that failed");
        }
        return Err(error);
    }
    Ok(Added {
        wave_id,
        item_id,
        attachment,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn text_is_cleaned_and_cut() {
        assert_eq!(clean("  a\r\nb\rc\td\u{0}\u{7}e \n"), "a\nb\nc de");
        assert_eq!(clean(&"x".repeat(MAX_TEXT + 5)).len(), MAX_TEXT);
        // Counted in characters, never cut inside one.
        let armenian = "\u{540}".repeat(MAX_TEXT + 1);
        assert_eq!(clean(&armenian).chars().count(), MAX_TEXT);
        assert_eq!(clean("\u{202e}abc\u{fffe}"), "abc");
    }

    #[test]
    fn parts_are_joined_and_repeats_left_out() {
        let link = "https://example.org/a";
        assert_eq!(
            shared_text(Some("A page"), None, Some(link)),
            "A page\nhttps://example.org/a"
        );
        assert_eq!(
            shared_text(Some("A page"), Some("A page"), Some(link)),
            "A page\nhttps://example.org/a"
        );
        assert_eq!(
            shared_text(None, Some("see https://example.org/a now"), Some(link)),
            "see https://example.org/a now"
        );
        assert_eq!(shared_text(None, Some("  "), None), "");
        assert_eq!(shared_text(None, None, Some(link)), link);
    }

    #[test]
    fn the_title_of_a_page_is_found() {
        assert_eq!(
            page_title("<html><head><TITLE lang=\"en\"> A\n page </TITLE></head>").as_deref(),
            Some("A  page")
        );
        assert_eq!(page_title("<p>no title</p>"), None);
        assert_eq!(page_title("<title></title>"), None);
        assert_eq!(page_title("<title>open end").as_deref(), Some("open end"));
    }

    #[test]
    fn form_bodies_are_decoded() {
        assert_eq!(
            form_fields(b"title=A+page&url=https%3A%2F%2Fexample.org%2F%3Fa%3D1&x"),
            vec![
                ("title".to_owned(), "A page".to_owned()),
                ("url".to_owned(), "https://example.org/?a=1".to_owned()),
                ("x".to_owned(), String::new()),
            ]
        );
        assert_eq!(
            form_fields(b"100%"),
            vec![("100%".to_owned(), String::new())]
        );
        assert_eq!(
            form_fields("text=%D5%80%D5%A1%D5%B5".as_bytes())[0].1,
            "\u{540}\u{561}\u{575}"
        );
    }

    #[test]
    fn files_get_a_name() {
        assert_eq!(
            file_name(Some("a/b\\photo 1.jpg"), "image/jpeg"),
            "photo 1.jpg"
        );
        assert_eq!(file_name(Some("  "), "image/jpeg"), "shared.jpg");
        assert_eq!(file_name(None, "application/pdf"), "shared.pdf");
        assert_eq!(file_name(None, "application/zip"), "shared.bin");
        assert_eq!(file_name(Some("a\"b\u{1}.txt"), ""), "a_b.txt");
        assert_eq!(file_text("image/png", "shared.png"), PICTURE_TEXT);
        assert_eq!(file_text("application/pdf", "plan.pdf"), "plan.pdf");
        assert_eq!(media_type("Text/Plain; charset=utf-8"), "text/plain");
        assert!(is_page("text/html") && is_page("application/xhtml+xml"));
        assert!(!is_page("image/png"));
    }

    #[test]
    fn ids_have_the_form_the_client_makes() {
        // 2026-11-27T10:00Z, as `(1795773600000).toString(36)` gives it.
        assert_eq!(item_id(1_795_773_600_000, 1, 0), "mwyt8hs001000");
        assert_eq!(item_id(1_795_773_600_000, 1295, 46655), "mwyt8hs0zzzzz");
        assert_eq!(item_id(0, 0, 0), "0000000000000");
        let one = new_item_id(1_795_773_600_000).unwrap();
        let two = new_item_id(1_795_773_600_000).unwrap();
        assert_eq!(one.len(), 13);
        assert!(one.starts_with("mwyt8hs0") && two.starts_with("mwyt8hs0"));
        assert_ne!(one[8..10], two[8..10]);
        assert!(
            one.bytes()
                .all(|b| b.is_ascii_digit() || b.is_ascii_lowercase())
        );
    }
}

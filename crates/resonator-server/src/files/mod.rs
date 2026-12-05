//! Files (see `docs/files.md`): the attachments of a wave seen as the
//! files of a folder. A file is an `<image attachment="id">` element in a
//! blip (the element the editor writes for any upload, picture or not)
//! whose attachment was stored for that wavelet. Its name is the caption
//! of the element, or the name it was uploaded with.

use std::collections::HashSet;

use resonator_model::conversation::{Conversation, ConversationBlip, ConversationThread};
use resonator_model::data::WaveletData;
use resonator_model::doc::DocView;

use crate::attachment::{AttachmentError, AttachmentId, AttachmentService};

pub mod tree;

/// The element that shows an attachment, and the attribute naming it.
const IMAGE_TAG: &str = "image";
const ATTACHMENT_ATTRIBUTE: &str = "attachment";
const CAPTION_TAG: &str = "caption";

/// An attachment a blip refers to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileRef {
    /// The attachment id, as the element names it.
    pub attachment: String,
    /// The caption of the element; may be empty.
    pub caption: String,
}

fn collect_blips<'a>(thread: &'a ConversationThread, out: &mut Vec<&'a ConversationBlip>) {
    for blip in thread.blips() {
        out.push(blip);
        for reply in blip.reply_threads() {
            collect_blips(reply, out);
        }
    }
}

/// The attachments the blips of a conversation wavelet refer to, in the
/// order of the conversation, each once. None for a wavelet that is no
/// conversation.
pub fn references(wavelet: &WaveletData) -> Vec<FileRef> {
    let Some(conversation) = Conversation::read(wavelet) else {
        return Vec::new();
    };
    let mut blips = Vec::new();
    collect_blips(conversation.root_thread(), &mut blips);
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for blip in blips {
        let Some(document) = wavelet.document(blip.id()) else {
            continue;
        };
        let view = DocView::new(document.content());
        for node in view.descendant_elements(view.root()) {
            if !view.has_tag(node, IMAGE_TAG) {
                continue;
            }
            let Some(attachment) = view.attribute(node, ATTACHMENT_ATTRIBUTE) else {
                continue;
            };
            if attachment.is_empty() || !seen.insert(attachment.to_owned()) {
                continue;
            }
            let caption = view
                .child_elements(node)
                .find(|child| view.has_tag(*child, CAPTION_TAG))
                .map(|caption| view.text_content(caption))
                .unwrap_or_default();
            out.push(FileRef {
                attachment: attachment.to_owned(),
                caption,
            });
        }
    }
    out
}

/// A file of a wave.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileEntry {
    pub id: AttachmentId,
    /// The name shown: the caption, or the name it was uploaded with.
    pub name: String,
    pub mime_type: String,
    pub size: u64,
    /// When it was uploaded, milliseconds since the epoch.
    pub created_at: i64,
    /// The entity tag of the bytes.
    pub etag: String,
    /// Whether there is a stored thumbnail (it is an image).
    pub image: bool,
}

/// The name a file is shown with: the caption, trimmed, unless it is
/// empty.
pub fn shown_name(caption: &str, file_name: &str) -> String {
    let caption = caption.trim();
    if caption.is_empty() {
        file_name.to_owned()
    } else {
        caption.to_owned()
    }
}

/// The files of a conversation wavelet: what its blips refer to
/// ([`references`]) and the store has for this very wavelet. An element
/// naming an attachment of another wavelet is no file here: whoever may
/// read this wavelet need not be allowed to read that one.
pub async fn of_wavelet(
    attachments: &AttachmentService,
    wavelet: &WaveletData,
) -> Result<Vec<FileEntry>, AttachmentError> {
    let name = wavelet.wavelet_name();
    let mut out = Vec::new();
    for reference in references(wavelet) {
        let Ok(id) = AttachmentId::deserialise(&reference.attachment) else {
            continue;
        };
        let Some(metadata) = attachments.metadata(&id).await? else {
            continue;
        };
        if metadata.evicted || metadata.wavelet_name().as_ref() != Some(&name) {
            continue;
        }
        out.push(FileEntry {
            name: shown_name(&reference.caption, &metadata.file_name),
            mime_type: metadata.mime_type.clone(),
            size: metadata.size,
            created_at: metadata.created_at,
            etag: metadata.etag(),
            image: metadata.image.is_some(),
            id: metadata.id,
        });
    }
    Ok(out)
}

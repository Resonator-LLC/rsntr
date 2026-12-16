//! Relocate a manifest subtree without recreating the documents it names.
use super::{Conversation, ConversationError};
use crate::docop::{Attributes, DocOp, DocOpComponent as C, invert};
use crate::id::constants::MANIFEST_DOCUMENT_ID;
use crate::wavelet::OpBasedWavelet;

#[derive(Debug, Clone)]
pub enum Placement {
    Up,
    Down,
    End,
    Reply(String),
}

fn invalid(message: &str) -> ConversationError {
    ConversationError::InvalidArgument(message.into())
}

fn retain(out: &mut Vec<C>, count: usize) {
    if count > 0 {
        out.push(C::Retain(count));
    }
}

/// For an import, insert the supplied subtree. Otherwise take it from
/// this manifest. Emit one splice so observers keep the existing blips.
pub fn place_subtree(
    wave: &mut OpBasedWavelet,
    id: &str,
    place: &Placement,
    imported: Option<Vec<C>>,
    thread_id: &str,
) -> Result<(), ConversationError> {
    let conv = Conversation::read(wave.data()).ok_or(ConversationError::NoManifest)?;
    let view = wave.document_view(MANIFEST_DOCUMENT_ID);
    let end = |at| {
        view.element_starting_at(at)
            .map(|el| view.location_after(el))
            .ok_or_else(|| invalid("Invalid manifest"))
    };
    let mut cut = None;
    let mut cleanup = None;
    let mut neighbour = None;
    let mut insert = if let Some(items) = imported {
        items
    } else {
        let blip = conv
            .blip(id)
            .ok_or_else(|| ConversationError::NoSuchBlip(id.into()))?;
        if conv.is_root_blip(id) {
            return Err(invalid("The first message cannot be moved."));
        }
        let thread = conv
            .thread_of(id)
            .ok_or_else(|| invalid("Missing thread"))?;
        let start = blip.manifest_location;
        let stop = end(start)?;
        let mut range = start..stop;
        if matches!(place, Placement::Up | Placement::Down) {
            let at = thread
                .blips()
                .iter()
                .position(|b| b.id() == id)
                .ok_or_else(|| invalid("Missing message"))?;
            let next = match place {
                Placement::Up => at.checked_sub(1),
                _ => Some(at + 1),
            };
            let other = next
                .and_then(|n| thread.blips().get(n))
                .filter(|b| !conv.is_root_blip(b.id()))
                .ok_or_else(|| invalid("The message cannot move further."))?;
            neighbour = Some(if matches!(place, Placement::Up) {
                other.manifest_location
            } else {
                end(other.manifest_location)?
            });
        } else if thread.blips().len() == 1 && !thread.id().is_empty() {
            range = thread.manifest_location..end(thread.manifest_location)?;
            if let Some(parent) = conv.parent_blip_of(thread.id()) {
                cleanup = Some((parent.id().to_owned(), thread.id().to_owned()));
            }
        }
        let mut items = Vec::new();
        let mut pos = 0;
        for c in wave
            .document(MANIFEST_DOCUMENT_ID)
            .as_operation()
            .as_op()
            .iter()
        {
            if pos >= range.end {
                break;
            }
            let len = match c {
                C::Characters(s) => s.encode_utf16().count(),
                C::AnnotationBoundary(_) => 0,
                _ => 1,
            };
            if range.contains(&pos) {
                if !matches!(c, C::ElementStart { .. } | C::ElementEnd) {
                    return Err(invalid("Unsupported manifest content."));
                }
                items.push(c.clone());
            }
            pos += len;
        }
        let subtree = items[start - range.start..stop - range.start].to_vec();
        let deleted = invert(&DocOp::new(items).map_err(|_| invalid("Invalid subtree"))?)
            .map_err(|_| invalid("Invalid subtree"))?;
        cut = Some((range, deleted.into_components()));
        subtree
    };
    let to = match place {
        Placement::Up | Placement::Down => {
            neighbour.ok_or_else(|| invalid("Cannot reorder across conversations."))?
        }
        Placement::End => end(conv.root_thread().manifest_location)? - 1,
        Placement::Reply(parent) => {
            let target = conv
                .blip(parent)
                .ok_or_else(|| ConversationError::NoSuchBlip(parent.clone()))?;
            let attributes = Attributes::from_pairs([("id", thread_id)])
                .map_err(|_| invalid("Invalid thread id"))?;
            insert.insert(
                0,
                C::ElementStart {
                    tag: "thread".into(),
                    attributes,
                },
            );
            insert.push(C::ElementEnd);
            end(target.manifest_location)? - 1
        }
    };
    let mut ops = Vec::new();
    if let Some((range, deleted)) = cut {
        if to > range.start && to < range.end {
            return Err(invalid("A message cannot be moved into its own replies."));
        }
        if to <= range.start {
            retain(&mut ops, to);
            ops.extend(insert);
            retain(&mut ops, range.start - to);
            ops.extend(deleted);
            retain(&mut ops, view.size() - range.end);
        } else {
            retain(&mut ops, range.start);
            ops.extend(deleted);
            retain(&mut ops, to - range.end);
            ops.extend(insert);
            retain(&mut ops, view.size() - to);
        }
    } else {
        retain(&mut ops, to);
        ops.extend(insert);
        retain(&mut ops, view.size() - to);
    }
    wave.apply_doc_op(
        MANIFEST_DOCUMENT_ID,
        DocOp::new(ops).map_err(|_| invalid("Invalid move"))?,
    )?;
    if let Some((parent, thread)) = cleanup {
        wave.edit_document(&parent, |doc| {
            let view = doc.view();
            let anchors: Vec<_> = view
                .descendant_elements(view.root())
                .into_iter()
                .filter(|&el| {
                    view.has_tag(el, "reply") && view.attribute(el, "id") == Some(&thread)
                })
                .map(|el| view.location(el))
                .collect();
            for at in anchors.into_iter().rev() {
                let el = doc
                    .view()
                    .element_starting_at(at)
                    .ok_or(crate::doc::DocError::InvalidNode)?;
                doc.delete_node(el)?;
            }
            Ok(())
        })?;
    }
    Ok(())
}

//! A move is one writer job, even when it changes two histories.
use super::*;
use crate::attachment::{AttachmentId, AttachmentMetadata, AttachmentService, Storing};
use crate::waveserver::{WaveServer, WaveletHost};
use base64::Engine;
use resonator_model::conversation::{
    Conversation, ConversationBlip, WaveletBasedConversation,
    movement::{Placement, place_subtree},
};
use resonator_model::docop::{Attributes, DocOp, DocOpBuilder, DocOpComponent as C};
use resonator_model::id::{
    IdGenerator, IdGeneratorImpl,
    util::{is_blip_id, is_conversational_id},
};
use resonator_model::wavelet::OpBasedWavelet;
use std::collections::{HashMap, HashSet};

#[derive(Debug)]
pub(crate) enum MoveError {
    Forbidden,
    Missing,
    Conflict(String),
    Failed,
}
use MoveError::*;

fn failed(e: impl std::fmt::Debug) -> MoveError {
    tracing::error!(error=?e,"could not move message");
    Failed
}
fn invalid(e: impl std::fmt::Display) -> MoveError {
    Conflict(e.to_string())
}

pub(crate) struct MoveRequest {
    pub source: WaveletName,
    pub dest: WaveletName,
    pub id: String,
    pub place: Placement,
}

pub(crate) struct Moved {
    pub id: String,
    pub count: usize,
    pub version: u64,
}

fn subtree<'a>(root: &'a ConversationBlip, out: &mut Vec<&'a ConversationBlip>) {
    out.push(root);
    for thread in root.reply_threads() {
        for child in thread.blips() {
            subtree(child, out);
        }
    }
}

fn element(tag: &str, pairs: &[(&str, &str)]) -> Result<C, MoveError> {
    Ok(C::ElementStart {
        tag: tag.into(),
        attributes: Attributes::from_pairs(pairs.iter().copied()).map_err(failed)?,
    })
}

fn manifest(
    blip: &ConversationBlip,
    ids: &HashMap<String, String>,
    out: &mut Vec<C>,
) -> Result<(), MoveError> {
    out.push(element("blip", &[("id", &ids[blip.id()])])?);
    for t in blip.reply_threads() {
        let mut attrs = vec![("id", ids[t.id()].as_str())];
        if t.is_inline() {
            attrs.push(("inline", "true"));
        }
        out.push(element("thread", &attrs)?);
        for b in t.blips() {
            manifest(b, ids, out)?;
        }
        out.push(C::ElementEnd);
    }
    out.push(C::ElementEnd);
    Ok(())
}

struct Transfer<'a> {
    files: &'a AttachmentService,
    copied: HashMap<String, (AttachmentMetadata, Storing<'a>)>,
    ids: IdGeneratorImpl,
}

impl Transfer<'_> {
    async fn attachment(
        &mut self,
        old: &str,
        src: &WaveletName,
        dest: &WaveletName,
        actor: &ParticipantId,
    ) -> Result<String, MoveError> {
        if let Some((meta, _)) = self.copied.get(old) {
            return Ok(meta.id.serialise());
        }
        let unavailable = || invalid("A file could not be transferred. The original was kept.");
        let id = AttachmentId::deserialise(old).map_err(|_| unavailable())?;
        let meta = self
            .files
            .metadata(&id)
            .await
            .map_err(failed)?
            .ok_or_else(unavailable)?;
        if meta.wavelet_name().as_ref() != Some(src) || meta.malware == Some(true) {
            return Err(unavailable());
        }
        let new = AttachmentId::deserialise(&format!(
            "{}/{}",
            self.ids.default_domain().to_owned(),
            self.ids.new_unique_token()
        ))
        .map_err(failed)?;
        let staged = self.copied.values().map(|(row, _)| row.size).sum::<u64>();
        if let Some((_, left)) = self.files.quota_left(actor).await.map_err(failed)?
            && staged.saturating_add(meta.size) > left
        {
            return Err(invalid("Not enough attachment storage for this move."));
        }
        let mut upload = self.files.begin_upload().await.map_err(failed)?;
        let (mut file, _) = self
            .files
            .open_file(&id)
            .await
            .map_err(failed)?
            .ok_or_else(unavailable)?;
        let mut buf = vec![0; 65536];
        loop {
            use tokio::io::AsyncReadExt;
            let n = file.read(&mut buf).await.map_err(failed)?;
            if n == 0 {
                break;
            }
            upload.write(&buf[..n]).await.map_err(|_| unavailable())?;
        }
        let staged = self
            .files
            .stage_upload(upload, &new, dest, &meta.file_name, Some(actor))
            .await
            .map_err(|_| unavailable())?;
        let result = new.serialise();
        let intact = staged.0.sha256 == meta.sha256;
        self.copied.insert(old.into(), staged);
        if !intact {
            return Err(unavailable());
        }
        Ok(result)
    }

    async fn import(
        &mut self,
        req: &MoveRequest,
        source: &WaveletData,
        dest: &mut OpBasedWavelet,
        tree: &[&ConversationBlip],
    ) -> Result<String, MoveError> {
        let mut ids = HashMap::new();
        for b in tree {
            for id in std::iter::once(b.id()).chain(b.reply_threads().iter().map(|t| t.id())) {
                if !ids.contains_key(id) {
                    ids.insert(id.to_owned(), self.ids.new_blip_id().map_err(failed)?);
                }
            }
        }
        for b in tree {
            let data = source.document(b.id()).ok_or(Missing)?;
            let id = &ids[b.id()];
            let marker = format!("moved+{id}");
            if dest.has_document(id) || dest.has_document(&marker) {
                return Err(invalid("Message id already taken."));
            }
            let mut origin = DocOpBuilder::new().component(element(
                "origin",
                &[
                    ("author", data.author().address()),
                    ("time", &data.last_modified_time().to_string()),
                ],
            )?);
            for who in data.contributors() {
                origin = origin
                    .component(element("contributor", &[("address", who.address())])?)
                    .element_end();
            }
            dest.apply_doc_op(&marker, origin.element_end().build().map_err(failed)?)
                .map_err(failed)?;
            let mut parts = data.content().as_operation().into_op().into_components();
            for c in &mut parts {
                let C::ElementStart { tag, attributes } = c else {
                    continue;
                };
                let (key, value) = match tag.as_str() {
                    "reply" => {
                        let Some(new) = attributes.get("id").and_then(|id| ids.get(id)) else {
                            continue;
                        };
                        ("id", new.clone())
                    }
                    "image" => {
                        let Some(old) = attributes.get("attachment").filter(|s| !s.is_empty())
                        else {
                            continue;
                        };
                        (
                            "attachment",
                            self.attachment(old, &req.source, &req.dest, dest.author())
                                .await?,
                        )
                    }
                    _ => continue,
                };
                *attributes = Attributes::from_pairs(
                    attributes
                        .iter()
                        .map(|(k, v)| (k, if k == key { &value } else { v })),
                )
                .map_err(failed)?;
            }
            if parts.is_empty() {
                return Err(invalid("Cannot move an empty document."));
            }
            dest.apply_doc_op(id, DocOp::new(parts).map_err(failed)?)
                .map_err(failed)?;
        }
        let mut items = Vec::new();
        manifest(tree[0], &ids, &mut items)?;
        let id = ids[&req.id].clone();
        place_subtree(dest, &id, &req.place, Some(items), &id).map_err(invalid)?;
        Ok(id)
    }
}

impl WaveServer {
    /// Spawned by the handler so a disconnected caller cannot cancel the
    /// interval between the SQLite commit and in-memory publication.
    pub(crate) async fn move_message(
        &self,
        actor: ParticipantId,
        req: MoveRequest,
        files: &AttachmentService,
    ) -> Result<Moved, MoveError> {
        let mut seed = [0; 16];
        getrandom::fill(&mut seed).map_err(failed)?;
        let token = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(seed);
        let mut transfer = Transfer {
            files,
            copied: HashMap::new(),
            ids: IdGeneratorImpl::new(self.domain(), move || token.clone()),
        };
        let result = self.move_inner(&actor, &req, &mut transfer).await;
        for (meta, _) in transfer.copied.values() {
            if result.is_ok() {
                files.announce_upload(meta);
            } else if let Err(e) = files.remove_files(&meta.id).await {
                tracing::warn!(error = ?e, "move attachment cleanup failed");
            }
        }
        result
    }

    async fn move_inner(
        &self,
        actor: &ParticipantId,
        req: &MoveRequest,
        transfer: &mut Transfer<'_>,
    ) -> Result<Moved, MoveError> {
        let mut names = vec![&req.source];
        if req.source != req.dest {
            names.push(&req.dest);
        }
        names.sort_by_key(|n| {
            (
                n.wave_id.domain().to_owned(),
                n.wave_id.id().to_owned(),
                n.wavelet_id.serialise(),
            )
        });
        let mut containers = Vec::new();
        for name in &names {
            if !is_conversational_id(&name.wavelet_id).unwrap_or(false) {
                return Err(Missing);
            }
            if !matches!(self.wavelet_host(name), WaveletHost::Local) {
                return Err(invalid("Both conversations must be hosted on this server."));
            }
            containers.push(self.wavelet(name).await.map_err(failed)?.ok_or(Missing)?);
        }
        let mut guards = Vec::new();
        let mut waves = Vec::new();
        for container in &containers {
            let state = container.state.write().await;
            container.check_state_ok().map_err(failed)?;
            let data = state.snapshot().ok_or(Missing)?;
            if !data.check_access_permission(actor, container.shared_domain_participant()) {
                return Err(Forbidden);
            }
            container
                .wait_committed(state.current_version().version())
                .await
                .map_err(failed)?;
            waves.push(OpBasedWavelet::new(
                data.clone(),
                actor.clone(),
                container.clock.now_millis(),
            ));
            guards.push(state);
        }
        let src = usize::from(names[0] != &req.source);
        let dst = usize::from(names[0] != &req.dest);
        let source = guards[src].snapshot().ok_or(Missing)?;
        let conv = Conversation::read(source).ok_or(Missing)?;
        if conv.is_root_blip(&req.id) {
            return Err(invalid("The first message cannot be moved."));
        }
        let mut tree = Vec::new();
        subtree(conv.blip(&req.id).ok_or(Missing)?, &mut tree);
        let mut seen = HashSet::new();
        if conv
            .blips_breadth_first()
            .iter()
            .any(|b| !is_blip_id(b.id()) || !seen.insert(b.id().to_owned()))
        {
            return Err(invalid("The conversation contains invalid message IDs."));
        }
        let count = tree.len();
        let id = if src == dst {
            let thread = transfer.ids.new_blip_id().map_err(failed)?;
            place_subtree(&mut waves[src], &req.id, &req.place, None, &thread).map_err(invalid)?;
            req.id.clone()
        } else {
            let new = transfer.import(req, source, &mut waves[dst], &tree).await?;
            WaveletBasedConversation::new(&mut waves[src], &mut transfer.ids)
                .map_err(invalid)?
                .delete_blip(&req.id)
                .map_err(invalid)?;
            new
        };
        let mut changes = Vec::new();
        let mut prepared = Vec::new();
        for (i, wave) in waves.iter_mut().enumerate() {
            let container = &containers[i];
            let mut state = (*guards[i]).clone();
            let delta = wave.take_delta().ok_or(Missing)?;
            let protocol = serialize_delta(&delta).map_err(failed)?;
            let signed = self.sign_delta(protocol).map_err(failed)?;
            let current = state.current_version().clone();
            let applied = build_applied_delta_in_epoch(
                signed,
                &current,
                u32::try_from(delta.len()).map_err(failed)?,
                wave.timestamp(),
                container.epoch_at(current.version()),
                None,
            )
            .map_err(failed)?;
            let transformed = build_transformed_delta(&applied, &delta).map_err(failed)?;
            let record = Arc::new(WaveletDeltaRecord::new(
                current.clone(),
                Some(applied),
                transformed,
            ));
            state
                .append_delta(record.clone(), current.version())
                .map_err(failed)?;
            changes.push((names[i].clone(), record.clone(), state.snapshot_if_due()));
            prepared.push((state, record));
        }
        let version = prepared[dst].0.current_version().version();
        guards[0]
            .access()
            .commit_move(
                changes,
                KEEP_SNAPSHOTS,
                transfer
                    .copied
                    .values()
                    .map(|(meta, _)| meta.clone())
                    .collect(),
            )
            .await
            .map_err(failed)?;
        for (i, (state, record)) in prepared.into_iter().enumerate() {
            let shared = &containers[i].shared;
            *guards[i] = state;
            let v = record.resulting_version();
            shared.version.store(v.version(), Ordering::SeqCst);
            if let Some(data) = guards[i].snapshot() {
                shared
                    .bus
                    .publish_update(data, std::slice::from_ref(&record));
            }
            shared.commit.send_modify(|s| s.version = v.clone());
            shared.bus.publish_committed(names[i], v);
        }
        Ok(Moved { id, count, version })
    }
}

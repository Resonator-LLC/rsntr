//! Emoji reactions to the messages of a conversation.
//!
//! The reactions of a conversation `conv+<x>` are in the wavelet
//! `react+<x>` of the same wave, with the participants of the
//! conversation. It is not conversational, so a reaction changes nothing
//! of the conversation: not its version, not the wave list, the archive,
//! unread counts or notices (the same holds for app wavelets,
//! [`crate::apps`]). Robots on the conversation that ask for it are told
//! of reactions as events (`resonator-robots`).
//!
//! It holds one document per person, `by+<address>`, a list of
//! `<r b="<blip id>" e="<emoji>"/>`: what that person reacted with to
//! which message. The host takes a change to a document only from the
//! person it is named after ([`check_delta`], asked by the wavelet's
//! container for every delta, local or of another server), so nobody can
//! react in another's name.
//!
//! Clients do not write the wavelet. They call [`Reactions::set`], which
//! checks the emoji and the message, brings the participants up to date
//! and submits the change as the person; on another server than the
//! host, the submission goes to the host like any other.
//!
//! Only the host can create a wavelet, and only a participant can change
//! its participants. So the host creates the reactions wavelet when one
//! of its people reacts first, and also, without waiting for that, as
//! soon as a conversation it hosts has a participant of another server
//! ([`Reactions::spawn`]: on every change of such a conversation, and once
//! at the start for those that are there). It also keeps the participants
//! those of the conversation. Both are done in the name of one of the
//! server's own people on the conversation; a conversation without any has
//! no reactions.

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::sync::{Arc, OnceLock};

use resonator_model::conversation::Conversation;
use resonator_model::data::WaveletData;
use resonator_model::doc::DocView;
use resonator_model::id::util::is_conversational_id;
use resonator_model::id::{ParticipantId, WaveId, WaveletId, WaveletName};
use resonator_model::operation::{WaveletDelta, WaveletOperationKind};
use resonator_model::version::HashedVersionFactory;
use resonator_model::wavelet::OpBasedWavelet;
use thiserror::Error;
use tokio::task::JoinHandle;

use crate::waveserver::{SubmitResult, WaveBusEvent, WaveServer, WaveletProvider};

/// The prefix of reactions wavelet ids.
pub const REACT_WAVELET_PREFIX: &str = "react+";
/// The prefix of the documents, one per person.
pub const PERSON_DOC_PREFIX: &str = "by+";
const CONVERSATION_PREFIX: &str = "conv+";
const REACTION_TAG: &str = "r";
const BLIP_ATTR: &str = "b";
const EMOJI_ATTR: &str = "e";

/// Every fully-qualified emoji of Unicode, one a line
/// (`client/scripts/gen-emoji.mjs` writes the file).
const EMOJI: &str = include_str!("emoji.txt");

/// Whether a string is one emoji a reaction can be.
pub fn is_emoji(text: &str) -> bool {
    static SET: OnceLock<HashSet<&'static str>> = OnceLock::new();
    SET.get_or_init(|| EMOJI.lines().filter(|line| !line.is_empty()).collect())
        .contains(text)
}

/// Whether a wavelet is a reactions wavelet.
pub fn is_react_wavelet(wavelet: &WaveletId) -> bool {
    wavelet.id().starts_with(REACT_WAVELET_PREFIX)
}

/// The reactions wavelet of a conversation; `None` if the wavelet is not
/// a conversation.
pub fn react_wavelet(conversation: &WaveletName) -> Option<WaveletName> {
    let id = &conversation.wavelet_id;
    if !is_conversational_id(id).unwrap_or(false) {
        return None;
    }
    let rest = id.id().strip_prefix(CONVERSATION_PREFIX)?;
    let react = WaveletId::of(id.domain(), &format!("{REACT_WAVELET_PREFIX}{rest}")).ok()?;
    Some(WaveletName::of(conversation.wave_id.clone(), react))
}

/// The conversation a reactions wavelet belongs to.
pub fn conversation_of(react: &WaveletName) -> Option<WaveletName> {
    let rest = react.wavelet_id.id().strip_prefix(REACT_WAVELET_PREFIX)?;
    let id = WaveletId::of(
        react.wavelet_id.domain(),
        &format!("{CONVERSATION_PREFIX}{rest}"),
    )
    .ok()?;
    Some(WaveletName::of(react.wave_id.clone(), id))
}

/// The document of a person's reactions.
pub fn person_doc(person: &ParticipantId) -> String {
    format!("{PERSON_DOC_PREFIX}{}", person.address())
}

/// Why the host refuses a delta to a reactions wavelet, if it does: an
/// operation on a document that is not the author's own.
pub fn check_delta(name: &WaveletName, delta: &WaveletDelta) -> Result<(), String> {
    if !is_react_wavelet(&name.wavelet_id) {
        return Ok(());
    }
    let own = person_doc(delta.author());
    for op in delta.ops() {
        if let WaveletOperationKind::Blip { blip_id, .. } = op.kind()
            && *blip_id != own
        {
            return Err(format!(
                "{} may only change their own reactions, not {blip_id}",
                delta.author()
            ));
        }
    }
    Ok(())
}

/// One emoji on a message, and who reacted with it, in the order of
/// their addresses.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Reaction {
    pub emoji: String,
    pub by: Vec<String>,
}

/// The reactions in a reactions wavelet by blip id; for each blip the
/// emoji in the order of the data. Entries of a document that are not its
/// person's cannot be there ([`check_delta`]); a person's emoji counts
/// once. With `blips`, only those of these blips.
pub fn read(
    data: &WaveletData,
    blips: Option<&BTreeSet<String>>,
) -> BTreeMap<String, Vec<Reaction>> {
    let mut found: BTreeMap<String, Vec<(String, BTreeSet<String>)>> = BTreeMap::new();
    for doc in data.documents() {
        let Some(address) = doc.id().strip_prefix(PERSON_DOC_PREFIX) else {
            continue;
        };
        for (blip, emoji) in entries(doc.content()) {
            if blips.is_some_and(|known| !known.contains(&blip)) {
                continue;
            }
            let list = found.entry(blip).or_default();
            match list.iter_mut().find(|(e, _)| *e == emoji) {
                Some((_, by)) => {
                    by.insert(address.to_owned());
                }
                None => list.push((emoji, BTreeSet::from([address.to_owned()]))),
            }
        }
    }
    found
        .into_iter()
        .map(|(blip, list)| {
            let list = list
                .into_iter()
                .map(|(emoji, by)| Reaction {
                    emoji,
                    by: by.into_iter().collect(),
                })
                .collect();
            (blip, list)
        })
        .collect()
}

/// The `(blip id, emoji)` entries of a person's document, in order.
fn entries(doc: &resonator_model::docop::BootstrapDocument) -> Vec<(String, String)> {
    let view = DocView::new(doc);
    view.child_elements(view.root())
        .filter(|&element| view.has_tag(element, REACTION_TAG))
        .filter_map(|element| {
            Some((
                view.attribute(element, BLIP_ATTR)?.to_owned(),
                view.attribute(element, EMOJI_ATTR)?.to_owned(),
            ))
        })
        .collect()
}

/// Makes the participants those of the conversation: adds the missing,
/// then removes those gone, the author last.
fn mirror(wavelet: &mut OpBasedWavelet, conversation: &[ParticipantId]) -> Result<(), String> {
    for participant in conversation {
        if !wavelet.participants().contains(participant) {
            wavelet
                .add_participant(participant)
                .map_err(|e| e.to_string())?;
        }
    }
    let author = wavelet.author().clone();
    let mut gone: Vec<ParticipantId> = wavelet
        .participants()
        .iter()
        .filter(|p| !conversation.contains(p))
        .cloned()
        .collect();
    gone.sort_by_key(|p| *p == author);
    for participant in gone {
        wavelet
            .remove_participant(&participant)
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// The wavelet to edit as `author`: the current one, or a new one.
fn editable(
    name: &WaveletName,
    current: Option<WaveletData>,
    author: &ParticipantId,
    now: i64,
) -> OpBasedWavelet {
    let data = current.unwrap_or_else(|| {
        WaveletData::empty(
            name,
            author.clone(),
            HashedVersionFactory::create_version_zero(name),
            now,
        )
    });
    OpBasedWavelet::new(data, author.clone(), now)
}

/// One person setting (`on`) or removing a reaction to a message.
struct Change<'a> {
    author: &'a ParticipantId,
    blip: &'a str,
    emoji: &'a str,
    on: bool,
}

/// The delta that sets or removes a reaction ([`Change`]), with the participants brought up to date and the author's
/// reactions to messages that are gone (`blips` are those there) taken
/// out. `None` if nothing changes.
fn set_delta(
    name: &WaveletName,
    current: Option<WaveletData>,
    conversation: &[ParticipantId],
    blips: &BTreeSet<String>,
    change: &Change<'_>,
    now: i64,
) -> Result<Option<WaveletDelta>, String> {
    Ok(changed(name, current, conversation, blips, change, now)?.take_delta())
}

/// The wavelet with a [`Change`] made, its operations not yet taken.
fn changed(
    name: &WaveletName,
    current: Option<WaveletData>,
    conversation: &[ParticipantId],
    blips: &BTreeSet<String>,
    change: &Change<'_>,
    now: i64,
) -> Result<OpBasedWavelet, String> {
    let Change {
        author,
        blip,
        emoji,
        on,
    } = *change;
    let mut wavelet = editable(name, current, author, now);
    // A new wavelet takes its first delta from its creator, who joins first.
    if wavelet.participants().is_empty() {
        wavelet.add_participant(author).map_err(|e| e.to_string())?;
    }
    let doc_id = person_doc(author);
    let mut has = false;
    wavelet
        .edit_document(&doc_id, |doc| {
            // Out: this reaction if it is being removed, a second copy of
            // it, and those to messages that are gone. One at a time: the
            // nodes are others after each change.
            loop {
                let view = doc.view();
                let mut seen = false;
                let out = view.child_elements(view.root()).find(|&element| {
                    let b = view.attribute(element, BLIP_ATTR).unwrap_or_default();
                    let e = view.attribute(element, EMOJI_ATTR).unwrap_or_default();
                    if !view.has_tag(element, REACTION_TAG) || !blips.contains(b) {
                        return true;
                    }
                    if b == blip && e == emoji {
                        let again = seen;
                        seen = true;
                        return !on || again;
                    }
                    false
                });
                match out {
                    Some(element) => doc.delete_node(element)?,
                    None => {
                        has = seen;
                        break;
                    }
                }
            }
            if on && !has {
                let end = doc.view().size();
                doc.create_element(end, REACTION_TAG, &[(BLIP_ATTR, blip), (EMOJI_ATTR, emoji)])?;
            }
            Ok(())
        })
        .map_err(|e| e.to_string())?;
    mirror(&mut wavelet, conversation)?;
    Ok(wavelet)
}

/// The delta that brings the participants up to date as `author`,
/// creating the wavelet if there is none; `None` if nothing changes.
fn mirror_delta(
    name: &WaveletName,
    current: Option<WaveletData>,
    conversation: &[ParticipantId],
    author: &ParticipantId,
    now: i64,
) -> Result<Option<WaveletDelta>, String> {
    let mut wavelet = editable(name, current, author, now);
    if wavelet.participants().is_empty() {
        wavelet.add_participant(author).map_err(|e| e.to_string())?;
    }
    mirror(&mut wavelet, conversation)?;
    Ok(wavelet.take_delta())
}

/// Why a reaction was not set. The display string is for the user.
#[derive(Debug, Error)]
pub enum ReactionError {
    #[error("That is not an emoji a reaction can be.")]
    NotEmoji,
    #[error("No such conversation.")]
    NoConversation,
    #[error("You are not on this conversation.")]
    NotParticipant,
    #[error("The message is no longer there.")]
    NoBlip,
    /// The wave is hosted elsewhere and its host has not made the
    /// reactions wavelet (an older server, or none of its people is on
    /// the conversation), or has not let this person onto it yet.
    #[error("Reactions are not available on this wave yet.")]
    NotAvailable,
    #[error("The reaction could not be saved: {0}")]
    Failed(String),
}

/// The conversation as a reaction needs it.
struct Seen {
    participants: Vec<ParticipantId>,
    blips: BTreeSet<String>,
    /// Whether the person may write the conversation.
    allowed: bool,
}

/// Sets and reads reactions, and keeps the reactions wavelets of the
/// conversations hosted here.
#[derive(Clone)]
pub struct Reactions {
    server: WaveServer,
    /// One piece of upkeep at a time.
    upkeep: Arc<tokio::sync::Mutex<()>>,
}

fn now_millis() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or(0)
}

impl Reactions {
    pub fn new(server: WaveServer) -> Self {
        Reactions {
            server,
            upkeep: Arc::new(tokio::sync::Mutex::new(())),
        }
    }

    async fn see(&self, conversation: &WaveletName, person: &ParticipantId) -> Option<Seen> {
        let shared = ParticipantId::shared_domain_participant(person.domain()).ok();
        self.server
            .with_wavelet(conversation, |data| {
                let read = Conversation::read(data)?;
                Some(Seen {
                    participants: data.participants().to_vec(),
                    blips: read
                        .blips_breadth_first()
                        .iter()
                        .map(|blip| blip.id().to_owned())
                        .collect(),
                    allowed: data.check_access_permission(person, shared.as_ref()),
                })
            })
            .await
            .ok()
            .flatten()
            .flatten()
    }

    async fn current(&self, react: &WaveletName) -> Result<Option<WaveletData>, ReactionError> {
        Ok(self
            .server
            .get_snapshot(react)
            .await
            .map_err(|e| ReactionError::Failed(e.to_string()))?
            .map(|committed| committed.snapshot))
    }

    /// Sets (`on`) or removes `person`'s reaction `emoji` to the message
    /// `blip` of a conversation. Setting one that is set, or removing one
    /// that is not, changes nothing and is fine: then there is no
    /// submission to return.
    pub async fn set(
        &self,
        person: &ParticipantId,
        conversation: &WaveletName,
        blip: &str,
        emoji: &str,
        on: bool,
    ) -> Result<Option<SubmitResult>, ReactionError> {
        if !is_emoji(emoji) {
            return Err(ReactionError::NotEmoji);
        }
        let react = react_wavelet(conversation).ok_or(ReactionError::NoConversation)?;
        let seen = self
            .see(conversation, person)
            .await
            .ok_or(ReactionError::NoConversation)?;
        if !seen.allowed {
            return Err(ReactionError::NotParticipant);
        }
        if !seen.blips.contains(blip) {
            return Err(ReactionError::NoBlip);
        }
        let hosted = self.server.is_local_wavelet(&react);
        // Changed meanwhile by someone else: the second try sees it.
        let mut last_error = String::new();
        for attempt in 0..3 {
            let mut current = self.current(&react).await?;
            let on_it = current
                .as_ref()
                .is_some_and(|data| data.participants().contains(person));
            if current.is_none() && !hosted {
                return Err(ReactionError::NotAvailable);
            }
            if current.is_some() && !on_it {
                // Someone already on it lets the person on.
                if !hosted || attempt > 0 {
                    return Err(ReactionError::NotAvailable);
                }
                self.keep(conversation).await;
                current = self.current(&react).await?;
                if !current
                    .as_ref()
                    .is_some_and(|data| data.participants().contains(person))
                {
                    return Err(ReactionError::NotAvailable);
                }
            }
            let delta = set_delta(
                &react,
                current,
                &seen.participants,
                &seen.blips,
                &Change {
                    author: person,
                    blip,
                    emoji,
                    on,
                },
                now_millis(),
            )
            .map_err(ReactionError::Failed)?;
            let Some(delta) = delta else {
                return Ok(None);
            };
            match self.server.submit_delta(&react, &delta).await {
                Ok(submitted) => return Ok(Some(submitted)),
                Err(error) => last_error = error.to_string(),
            }
        }
        Err(ReactionError::Failed(last_error))
    }

    /// The reactions to the messages of a conversation, by blip id, as
    /// `person` may see them: nothing if they are not on the reactions
    /// wavelet (or there is none).
    pub async fn of(
        &self,
        person: &ParticipantId,
        conversation: &WaveletName,
    ) -> BTreeMap<String, Vec<Reaction>> {
        let Some(react) = react_wavelet(conversation) else {
            return BTreeMap::new();
        };
        let Some(seen) = self.see(conversation, person).await else {
            return BTreeMap::new();
        };
        if !seen.allowed {
            return BTreeMap::new();
        }
        let shared = ParticipantId::shared_domain_participant(person.domain()).ok();
        self.server
            .with_wavelet(&react, |data| {
                if data.check_access_permission(person, shared.as_ref()) {
                    read(data, Some(&seen.blips))
                } else {
                    BTreeMap::new()
                }
            })
            .await
            .ok()
            .flatten()
            .unwrap_or_default()
    }

    /// One of this server's people who can act for it on a conversation's
    /// reactions wavelet: on the conversation, and on the reactions
    /// wavelet if there is one.
    fn steward(
        &self,
        conversation: &[ParticipantId],
        react: Option<&WaveletData>,
    ) -> Option<ParticipantId> {
        let domain = self.server.domain();
        let local = |p: &&ParticipantId| p.domain() == domain && !p.address().starts_with('@');
        match react {
            None => conversation.iter().find(local).cloned(),
            Some(data) => data
                .participants()
                .iter()
                .filter(local)
                .find(|p| conversation.contains(p))
                .or_else(|| data.participants().iter().find(local))
                .cloned(),
        }
    }

    /// Upkeep of the reactions wavelet of a conversation hosted here: it
    /// is created if the conversation has a participant of another server,
    /// and its participants are made those of the conversation.
    pub async fn keep(&self, conversation: &WaveletName) {
        let Some(react) = react_wavelet(conversation) else {
            return;
        };
        if !self.server.is_local_wavelet(&react) {
            return;
        }
        let _one = self.upkeep.lock().await;
        let Ok(Some(participants)) = self
            .server
            .with_wavelet(conversation, |data| data.participants().to_vec())
            .await
        else {
            return;
        };
        let Ok(current) = self.current(&react).await else {
            return;
        };
        let domain = self.server.domain();
        if current.is_none() && participants.iter().all(|p| p.domain() == domain) {
            // Made when one of them reacts.
            return;
        }
        if current.as_ref().is_some_and(|data| {
            data.participants().len() == participants.len()
                && participants.iter().all(|p| data.participants().contains(p))
        }) {
            return;
        }
        let Some(steward) = self.steward(&participants, current.as_ref()) else {
            return;
        };
        let delta = match mirror_delta(&react, current, &participants, &steward, now_millis()) {
            Ok(Some(delta)) => delta,
            Ok(None) => return,
            Err(error) => {
                tracing::debug!(wavelet = %react, %error, "cannot bring a reactions wavelet up to date");
                return;
            }
        };
        if let Err(error) = self.server.submit_delta(&react, &delta).await {
            tracing::debug!(wavelet = %react, %error, "could not bring a reactions wavelet up to date");
        }
    }

    /// The conversations hosted here that have a participant of another
    /// server and no reactions wavelet, from the search index.
    async fn lacking(&self) -> Vec<WaveletName> {
        let domain = self.server.domain().to_owned();
        let rows = self
            .server
            .database()
            .read(move |conn| {
                let mut statement = conn.prepare(
                    "SELECT DISTINCT w.wave_domain, w.wave_id, w.wavelet_id FROM search_wavelets w \
                     JOIN search_participants p ON p.wavelet = w.id \
                     WHERE w.kind = 1 AND w.wavelet_domain = ?1 \
                       AND substr(w.wavelet_id, 1, 5) = 'conv+' \
                       AND p.participant NOT LIKE '%@' || ?1 \
                       AND NOT EXISTS (SELECT 1 FROM wavelets r \
                         WHERE r.wave_domain = w.wave_domain AND r.wave_id = w.wave_id \
                           AND r.wavelet_domain = w.wavelet_domain \
                           AND r.wavelet_id = 'react+' || substr(w.wavelet_id, 6))",
                )?;
                let rows = statement
                    .query_map([&domain], |row| {
                        Ok((
                            row.get::<_, String>(0)?,
                            row.get::<_, String>(1)?,
                            row.get::<_, String>(2)?,
                        ))
                    })?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok((domain, rows))
            })
            .await;
        let Ok((domain, rows)) = rows else {
            return Vec::new();
        };
        rows.into_iter()
            .filter_map(|(wave_domain, wave_id, wavelet_id)| {
                Some(WaveletName::of(
                    WaveId::of(&wave_domain, &wave_id).ok()?,
                    WaveletId::of(&domain, &wavelet_id).ok()?,
                ))
            })
            .collect()
    }

    /// Starts the upkeep ([`Reactions::keep`]): once for the conversations
    /// that lack a reactions wavelet, then after every change of a
    /// conversation hosted here. Abort the handle to stop.
    pub fn spawn(&self) -> JoinHandle<()> {
        let reactions = self.clone();
        let (id, mut events) = self.server.bus().subscribe_channel();
        tokio::spawn(async move {
            for conversation in reactions.lacking().await {
                reactions.keep(&conversation).await;
            }
            while let Some(event) = events.recv().await {
                let WaveBusEvent::Update {
                    wavelet_name,
                    deltas,
                    ..
                } = event
                else {
                    continue;
                };
                // Only who is on the conversation matters here.
                let people_changed = deltas.iter().any(|record| {
                    record.transformed.ops().iter().any(|op| {
                        matches!(
                            op.kind(),
                            WaveletOperationKind::AddParticipant { .. }
                                | WaveletOperationKind::RemoveParticipant { .. }
                        )
                    })
                });
                if !people_changed
                    || react_wavelet(&wavelet_name).is_none()
                    || !reactions.server.is_local_wavelet(&wavelet_name)
                {
                    continue;
                }
                // Off the loop: a submit may take its time.
                let reactions = reactions.clone();
                tokio::spawn(async move { reactions.keep(&wavelet_name).await });
            }
            reactions.server.bus().unsubscribe(id);
        })
    }
}

#[cfg(test)]
mod tests;

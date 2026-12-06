//! Public waves (see `docs/public-waves.md`): a participant makes a wave
//! readable by anyone at `/p/<wave domain>/<wave id>`, and may offer it
//! to search engines and language models.
//!
//! A row in `public_waves` is the only thing that makes a wave public on
//! this server, and only [`PublicWaves::set`] writes it, for a
//! participant of the conversation. Every server decides for itself: a
//! server that holds a copy of a wave hosted elsewhere can show that
//! copy under its own name.
//!
//! What is public is the root conversation of the wave, and the
//! reactions to it as numbers. Private replies are other wavelets and
//! are never shown, nor is anybody's own state of the wave.
//!
//! So that the participants see it on every server, the change is also
//! written into the conversation, as the person who made it: the data
//! document `public` holds one `<public at="<domain>" mode="link"/>`
//! per server that shows the wave. Clients read it; no server decides
//! anything by it.

use std::collections::BTreeSet;

use resonator_model::conversation::Conversation;
use resonator_model::data::WaveletData;
use resonator_model::id::constants::CONVERSATION_ROOT_WAVELET;
use resonator_model::id::{ParticipantId, WaveId, WaveletId, WaveletName};
use resonator_model::wavelet::OpBasedWavelet;
use thiserror::Error;

use crate::reactions;
use crate::storage::{PublicWave, PublicWaveStore, StorageError};
use crate::waveserver::{WaveServer, WaveletProvider};

pub mod render;

/// The data document of a conversation that says where it is public.
pub const PUBLIC_DOCUMENT_ID: &str = "public";
const PUBLIC_TAG: &str = "public";
const AT_ATTR: &str = "at";
const MODE_ATTR: &str = "mode";

/// Whether and how a wave is public on this server.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    /// Only its participants read it.
    Off,
    /// Anyone who has the address reads it; nothing lists it.
    Link,
    /// As `Link`, and offered to search engines and language models.
    Indexed,
}

impl Mode {
    pub fn as_str(self) -> &'static str {
        match self {
            Mode::Off => "off",
            Mode::Link => "link",
            Mode::Indexed => "indexed",
        }
    }

    pub fn parse(text: &str) -> Option<Mode> {
        match text {
            "off" => Some(Mode::Off),
            "link" => Some(Mode::Link),
            "indexed" => Some(Mode::Indexed),
            _ => None,
        }
    }
}

/// Why a wave's public state was not changed. The display string is for
/// the user.
#[derive(Debug, Error)]
pub enum PublicError {
    #[error("There is no such wave here.")]
    NotFound,
    #[error("Only a participant of the wave can change this.")]
    NotParticipant,
    #[error("This server does not offer public waves to search engines.")]
    NoIndexing,
    #[error("{0}")]
    Failed(String),
}

impl From<StorageError> for PublicError {
    fn from(error: StorageError) -> Self {
        PublicError::Failed(error.to_string())
    }
}

/// A public wave as it is now.
pub struct PublicSnapshot {
    pub row: PublicWave,
    /// The root conversation wavelet.
    pub wavelet: WaveletData,
    /// Emoji and how many reacted with it, by blip id.
    pub reactions: std::collections::BTreeMap<String, Vec<(String, usize)>>,
    /// Changes whenever what is shown does.
    pub version: String,
}

/// The public waves of this server; cheap to clone.
#[derive(Clone)]
pub struct PublicWaves {
    server: WaveServer,
    store: PublicWaveStore,
    indexing: bool,
}

/// The root conversation wavelet of a wave.
pub fn root_name(wave: &WaveId) -> Option<WaveletName> {
    let wavelet = WaveletId::of(wave.domain(), CONVERSATION_ROOT_WAVELET).ok()?;
    Some(WaveletName::of(wave.clone(), wavelet))
}

/// The key of a wave in the store and the tail of its public address:
/// `<domain>/<id>`.
pub fn wave_key(wave: &WaveId) -> String {
    format!("{}/{}", wave.domain(), wave.id())
}

/// The path of the public page of a wave.
pub fn public_path(wave: &WaveId) -> String {
    format!("/p/{}", wave_key(wave))
}

/// The delta that writes into the conversation that `domain` shows it
/// (`mode`), or no longer does; `None` if the document says so already.
fn marker_delta(
    data: WaveletData,
    author: &ParticipantId,
    domain: &str,
    mode: Mode,
    now: i64,
) -> Result<Option<resonator_model::operation::WaveletDelta>, String> {
    let mut wavelet = OpBasedWavelet::new(data, author.clone(), now);
    wavelet
        .edit_document(PUBLIC_DOCUMENT_ID, |doc| {
            // Out: what the document says of this server unless it is
            // right, and anything that is no entry. One at a time: the
            // nodes are others after each change.
            let has = loop {
                let view = doc.view();
                let mut seen = false;
                let out = view.child_elements(view.root()).find(|&element| {
                    if !view.has_tag(element, PUBLIC_TAG) {
                        return true;
                    }
                    if view.attribute(element, AT_ATTR) != Some(domain) {
                        return false;
                    }
                    let right = view.attribute(element, MODE_ATTR) == Some(mode.as_str());
                    let again = seen;
                    seen = true;
                    mode == Mode::Off || !right || again
                });
                match out {
                    Some(element) => doc.delete_node(element)?,
                    None => break seen,
                }
            };
            if mode != Mode::Off && !has {
                let end = doc.view().size();
                doc.create_element(
                    end,
                    PUBLIC_TAG,
                    &[(AT_ATTR, domain), (MODE_ATTR, mode.as_str())],
                )?;
            }
            Ok(())
        })
        .map_err(|e| e.to_string())?;
    Ok(wavelet.take_delta())
}

impl PublicWaves {
    pub fn new(server: WaveServer, indexing: bool) -> Self {
        let store = PublicWaveStore::new(server.database().clone());
        PublicWaves {
            server,
            store,
            indexing,
        }
    }

    /// Whether public waves may be offered for indexing here.
    pub fn indexing(&self) -> bool {
        self.indexing
    }

    async fn root(&self, wave: &WaveId) -> Result<Option<WaveletData>, PublicError> {
        let Some(name) = root_name(wave) else {
            return Ok(None);
        };
        Ok(self
            .server
            .get_snapshot(&name)
            .await
            .map_err(|e| PublicError::Failed(e.to_string()))?
            .map(|committed| committed.snapshot))
    }

    /// How a wave is public here.
    pub async fn mode(&self, wave: &WaveId) -> Result<Mode, PublicError> {
        Ok(match self.store.get(&wave_key(wave)).await? {
            None => Mode::Off,
            // Indexing switched off since: the row stays, the wave is
            // not offered.
            Some(row) if row.indexed && self.indexing => Mode::Indexed,
            Some(_) => Mode::Link,
        })
    }

    /// Makes a wave public or private again, as `person`, who must be a
    /// participant of its root conversation (being of a domain that is
    /// one does not count).
    pub async fn set(
        &self,
        person: &ParticipantId,
        wave: &WaveId,
        mode: Mode,
        now: i64,
    ) -> Result<(), PublicError> {
        let data = self.root(wave).await?.ok_or(PublicError::NotFound)?;
        if Conversation::read(&data).is_none() {
            return Err(PublicError::NotFound);
        }
        if !data.participants().contains(person) {
            return Err(PublicError::NotParticipant);
        }
        if mode == Mode::Indexed && !self.indexing {
            return Err(PublicError::NoIndexing);
        }
        let key = wave_key(wave);
        match mode {
            Mode::Off => {
                self.store.remove(&key).await?;
            }
            Mode::Link | Mode::Indexed => {
                self.store
                    .set(&key, mode == Mode::Indexed, person.address(), now)
                    .await?;
            }
        }
        self.mark(person, wave, mode, now).await;
        Ok(())
    }

    /// Writes the change into the conversation for its participants to
    /// see. The table has it already: a failure here is logged and the
    /// change stands.
    async fn mark(&self, person: &ParticipantId, wave: &WaveId, mode: Mode, now: i64) {
        let Some(name) = root_name(wave) else {
            return;
        };
        let mut last_error = String::new();
        // Changed meanwhile by someone else: the next try sees it.
        for _ in 0..3 {
            let data = match self.root(wave).await {
                Ok(Some(data)) => data,
                _ => return,
            };
            let delta = match marker_delta(data, person, self.server.domain(), mode, now) {
                Ok(Some(delta)) => delta,
                Ok(None) => return,
                Err(error) => {
                    last_error = error;
                    break;
                }
            };
            match self.server.submit_delta(&name, &delta).await {
                Ok(_) => return,
                Err(error) => last_error = error.to_string(),
            }
        }
        tracing::warn!(wavelet = %name, cause = %last_error, "cannot note in a wave that it is public");
    }

    /// The wave as anyone may see it; `None` unless it is public here
    /// and there. A row whose wave is gone is removed.
    pub async fn snapshot(&self, wave: &WaveId) -> Result<Option<PublicSnapshot>, PublicError> {
        let key = wave_key(wave);
        let Some(mut row) = self.store.get(&key).await? else {
            return Ok(None);
        };
        row.indexed = row.indexed && self.indexing;
        let wavelet = match self.root(wave).await? {
            Some(wavelet) if Conversation::read(&wavelet).is_some() => wavelet,
            _ => {
                self.store.remove(&key).await?;
                return Ok(None);
            }
        };
        let mut version = wavelet.version().to_string();
        let mut shown = std::collections::BTreeMap::new();
        if let Some(react) = reactions::react_wavelet(&wavelet.wavelet_name()) {
            let blips: BTreeSet<String> = Conversation::read(&wavelet)
                .map(|conversation| {
                    conversation
                        .blips_breadth_first()
                        .iter()
                        .map(|blip| blip.id().to_owned())
                        .collect()
                })
                .unwrap_or_default();
            let read = self
                .server
                .with_wavelet(&react, |data| {
                    (data.version(), reactions::read(data, Some(&blips)))
                })
                .await
                .ok()
                .flatten();
            if let Some((react_version, found)) = read {
                version = format!("{version}.{react_version}");
                shown = found
                    .into_iter()
                    .map(|(blip, list)| {
                        let counts = list
                            .into_iter()
                            .map(|reaction| (reaction.emoji, reaction.by.len()))
                            .collect();
                        (blip, counts)
                    })
                    .collect();
            }
        }
        Ok(Some(PublicSnapshot {
            row,
            wavelet,
            reactions: shown,
            version,
        }))
    }

    /// The waves offered for indexing, the newest set first.
    pub async fn indexed(&self, limit: usize) -> Result<Vec<PublicWave>, PublicError> {
        if !self.indexing {
            return Ok(Vec::new());
        }
        Ok(self.store.indexed(limit).await?)
    }
}

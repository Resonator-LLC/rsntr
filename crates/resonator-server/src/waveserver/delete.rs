//! "Delete forever": a user takes a wave out of their life for good.
//!
//! A wave is shared, so the user cannot take it from the others: they
//! leave every conversation of it, and their own state of it (the
//! user-data wavelet: read state, folders, archive) is deleted from
//! storage. A conversation that has nobody left on it is deleted from
//! storage too, as is the replica of a conversation hosted elsewhere once
//! nobody of this server is on it any more. With the last conversation
//! go the wavelets that only served it: those of its wave apps. A
//! conversation that was abandoned before (its last participant left
//! without deleting) goes with the next delete of the wave, whoever asks.
//! What [`DeltaStore::purge`]
//! deletes of a wavelet goes with it, the search index follows through
//! [`WaveBusSubscriber::wavelet_purged`], and the HTTP handler removes the
//! files of the attachments whose rows went.
//!
//! [`DeltaStore::purge`]: crate::storage::DeltaStore::purge
//! [`WaveBusSubscriber::wavelet_purged`]: super::WaveBusSubscriber::wavelet_purged

use std::time::Duration;

use resonator_model::id::util::{build_user_data_wavelet_id, is_conversational_id};
use resonator_model::id::{IdUriCodec, ParticipantId, WaveId, WaveletName};
use resonator_model::operation::{WaveletDelta, WaveletOperation, WaveletOperationContext};
use resonator_model::proto::serialize_delta;
use thiserror::Error;

use super::{SubmitError, WaveServer, WaveServerError, WaveletHost, WaveletStateError};
use crate::storage::StorageError;

/// The prefix of the ids of app wavelets (`crate::apps::wavelet`, which is
/// not built without the `apps` feature).
const APP_WAVELET_PREFIX: &str = "app+";

/// How long to wait for the host of a remote conversation to tell this
/// server that the user left it, before its replica may be deleted.
const REPLICA_WAIT: Duration = Duration::from_secs(5);

/// Why a wave could not be deleted.
#[derive(Debug, Error)]
pub enum DeleteError {
    /// The user is on no conversation of the wave and has no state of it,
    /// and nothing of the wave was left abandoned.
    #[error("there is no such wave here")]
    NotFound,
    #[error(transparent)]
    WaveServer(#[from] WaveServerError),
    #[error(transparent)]
    Submit(Box<SubmitError>),
    #[error(transparent)]
    Storage(#[from] StorageError),
    #[error("{0}")]
    Internal(String),
}

impl From<SubmitError> for DeleteError {
    fn from(error: SubmitError) -> Self {
        DeleteError::Submit(Box::new(error))
    }
}

impl From<WaveletStateError> for DeleteError {
    fn from(error: WaveletStateError) -> Self {
        DeleteError::WaveServer(error.into())
    }
}

/// What a delete did.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct DeleteOutcome {
    /// The conversations the user left.
    pub left: Vec<WaveletName>,
    /// The wavelets deleted from storage (the user-data wavelet included).
    pub purged: Vec<WaveletName>,
    /// The attachments (serialised ids) whose rows went with them; their
    /// files are the caller's to remove.
    pub attachments: Vec<String>,
}

impl WaveServer {
    /// Deletes a wave for `user` (see the module docs).
    pub async fn delete_wave_for(
        &self,
        user: &ParticipantId,
        wave_id: &WaveId,
    ) -> Result<DeleteOutcome, DeleteError> {
        let mut ids = self.inner.store.lookup(wave_id).await?;
        ids.extend(self.inner.wave_map.loaded_wavelet_ids(wave_id));
        let user_data =
            build_user_data_wavelet_id(user).map_err(|e| DeleteError::Internal(e.to_string()))?;
        let mut outcome = DeleteOutcome::default();
        let mut conversations = Vec::new();
        let mut apps = Vec::new();
        for id in ids {
            if is_conversational_id(&id).unwrap_or(false) {
                conversations.push(WaveletName::of(wave_id.clone(), id));
            } else if id.id().starts_with(APP_WAVELET_PREFIX) {
                apps.push(WaveletName::of(wave_id.clone(), id));
            }
        }

        // Leave every conversation the user is on.
        for name in &conversations {
            let on = self
                .with_wavelet(name, |data| {
                    data.participants()
                        .contains(user)
                        .then(|| data.hashed_version().clone())
                })
                .await?
                .flatten();
            let Some(version) = on else {
                continue;
            };
            let context = WaveletOperationContext::new(user.clone(), now(), 1);
            let delta = WaveletDelta::new(
                user.clone(),
                version,
                vec![WaveletOperation::remove_participant(context, user.clone())],
            );
            let delta = serialize_delta(&delta).map_err(SubmitError::InvalidDelta)?;
            self.submit_request_durably(name, delta).await?;
            outcome.left.push(name.clone());
        }

        // The user's own state of the wave.
        let user_data = WaveletName::of(wave_id.clone(), user_data);
        if let Some(attachments) = self.purge_wavelet(&user_data).await? {
            outcome.purged.push(user_data);
            outcome.attachments.extend(attachments);
        }

        // Conversations nobody (of this server, for a replica) is on. Also
        // for a user who left before asking: the conversation they
        // abandoned then is still to go. Only a user who left just now
        // waits for a host to say so.
        let wait = !outcome.left.is_empty();
        let mut remaining = false;
        for name in &conversations {
            if !self.is_abandoned(name, wait).await? {
                remaining = true;
                continue;
            }
            if let Some(attachments) = self.purge_wavelet(name).await? {
                outcome.purged.push(name.clone());
                outcome.attachments.extend(attachments);
            }
            // Its reactions go with it.
            if let Some(react) = crate::reactions::react_wavelet(name)
                && self.purge_wavelet(&react).await?.is_some()
            {
                outcome.purged.push(react);
            }
        }
        // The wavelets of the wave's apps served the conversations only.
        if !remaining {
            for name in &apps {
                if let Some(attachments) = self.purge_wavelet(name).await? {
                    outcome.purged.push(name.clone());
                    outcome.attachments.extend(attachments);
                }
            }
        }
        if outcome.left.is_empty() && outcome.purged.is_empty() {
            return Err(DeleteError::NotFound);
        }

        // Wave apps' stores: the user's own, and everyone's once the wave
        // is gone from here.
        let gone = self.inner.store.lookup(wave_id).await?.is_empty()
            && self.inner.wave_map.loaded_wavelet_ids(wave_id).is_empty();
        let (wave, account) = (wave_id.to_string(), user.address().to_owned());
        self.inner
            .db
            .write(move |conn| {
                if gone {
                    conn.prepare_cached("DELETE FROM app_kv WHERE wave = ?1")?
                        .execute([&wave])?;
                } else {
                    conn.prepare_cached("DELETE FROM app_kv WHERE wave = ?1 AND account = ?2")?
                        .execute([&wave, &account])?;
                }
                Ok(())
            })
            .await?;
        tracing::info!(
            wave = %wave_id,
            left = outcome.left.len(),
            purged = outcome.purged.len(),
            "wave deleted for a user"
        );
        Ok(outcome)
    }

    /// Whether a conversation can go: nobody is on it, or it is the
    /// replica of a conversation hosted elsewhere that nobody of this
    /// domain is on and that has no submit waiting for its host.
    /// With `wait`, a replica's host gets a while to say that the user
    /// left.
    async fn is_abandoned(&self, name: &WaveletName, wait: bool) -> Result<bool, DeleteError> {
        let local_domain = self.domain().to_owned();
        let replica = !matches!(self.host_of(name), WaveletHost::Local);
        let deadline = tokio::time::Instant::now() + REPLICA_WAIT;
        loop {
            let participants = self
                .with_wavelet(name, |data| data.participants().to_vec())
                .await?;
            let Some(participants) = participants else {
                return Ok(false);
            };
            if !replica {
                return Ok(participants.is_empty());
            }
            let ours = participants.iter().any(|p| p.domain() == local_domain);
            if !ours {
                let uri = IdUriCodec::wavelet_name_to_uri(name);
                return Ok(!self.inner.pending.has_wavelet(&uri).await?);
            }
            // The host has not told this server yet that the user left.
            if !wait || tokio::time::Instant::now() >= deadline {
                return Ok(false);
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    /// Deletes a wavelet from memory and storage, returning the ids of
    /// its attachments; None if there was nothing to delete.
    pub(crate) async fn purge_wavelet(
        &self,
        name: &WaveletName,
    ) -> Result<Option<Vec<String>>, DeleteError> {
        let Some(wavelet) = self.inner.wave_map.get(name).await? else {
            return Ok(None);
        };
        let purged = wavelet.purge(&self.inner.store).await;
        drop(wavelet);
        self.inner.wave_map.invalidate(name);
        let attachments = purged?;
        self.inner.bus.publish_purged(name);
        Ok(Some(attachments))
    }
}

fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| {
            i64::try_from(elapsed.as_millis()).unwrap_or(i64::MAX)
        })
}

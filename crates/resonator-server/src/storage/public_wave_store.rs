//! Public waves (`public_waves`, migration 24): the waves this server
//! shows to anyone, and whether it offers them for indexing.

use rusqlite::{OptionalExtension, params};

use super::{Database, StorageError};

/// A wave made public here.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PublicWave {
    /// The wave id, serialised (`domain/w+id`).
    pub wave: String,
    /// Whether it is offered to search engines and language models.
    pub indexed: bool,
    /// The address of who set it.
    pub set_by: String,
    /// When, milliseconds since the epoch.
    pub set_at: i64,
}

/// The public waves of this server; cheap to clone.
#[derive(Debug, Clone)]
pub struct PublicWaveStore {
    db: Database,
}

impl PublicWaveStore {
    pub(crate) fn new(db: Database) -> Self {
        PublicWaveStore { db }
    }

    /// The row of a wave, if it is public.
    pub async fn get(&self, wave: &str) -> Result<Option<PublicWave>, StorageError> {
        let wave = wave.to_owned();
        self.db
            .read(move |conn| {
                Ok(conn
                    .prepare_cached(
                        "SELECT wave, indexed, set_by, set_at FROM public_waves WHERE wave = ?1",
                    )?
                    .query_row([wave], |row| {
                        Ok(PublicWave {
                            wave: row.get(0)?,
                            indexed: row.get(1)?,
                            set_by: row.get(2)?,
                            set_at: row.get(3)?,
                        })
                    })
                    .optional()?)
            })
            .await
    }

    /// Makes a wave public, or changes whether it is indexed.
    pub async fn set(
        &self,
        wave: &str,
        indexed: bool,
        set_by: &str,
        at: i64,
    ) -> Result<(), StorageError> {
        let (wave, set_by) = (wave.to_owned(), set_by.to_owned());
        self.db
            .write(move |conn| {
                conn.prepare_cached(
                    "INSERT INTO public_waves (wave, indexed, set_by, set_at) \
                     VALUES (?1, ?2, ?3, ?4) \
                     ON CONFLICT (wave) DO UPDATE SET indexed = excluded.indexed, \
                     set_by = excluded.set_by, set_at = excluded.set_at",
                )?
                .execute(params![wave, indexed, set_by, at])?;
                Ok(())
            })
            .await
    }

    /// Makes a wave private again; returns whether it was public.
    pub async fn remove(&self, wave: &str) -> Result<bool, StorageError> {
        let wave = wave.to_owned();
        self.db
            .write(move |conn| {
                let changed = conn
                    .prepare_cached("DELETE FROM public_waves WHERE wave = ?1")?
                    .execute([wave])?;
                Ok(changed > 0)
            })
            .await
    }

    /// The waves offered for indexing, the newest set first, at most
    /// `limit`.
    pub async fn indexed(&self, limit: usize) -> Result<Vec<PublicWave>, StorageError> {
        let limit = i64::try_from(limit).unwrap_or(i64::MAX);
        self.db
            .read(move |conn| {
                let rows = conn
                    .prepare_cached(
                        "SELECT wave, indexed, set_by, set_at FROM public_waves \
                         WHERE indexed ORDER BY set_at DESC, wave LIMIT ?1",
                    )?
                    .query_map([limit], |row| {
                        Ok(PublicWave {
                            wave: row.get(0)?,
                            indexed: row.get(1)?,
                            set_by: row.get(2)?,
                            set_at: row.get(3)?,
                        })
                    })?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(rows)
            })
            .await
    }
}

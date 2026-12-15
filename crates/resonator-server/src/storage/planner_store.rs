//! What the planner job keeps (`planner_items`, `reminders`,
//! `planner_scans`) and the secret addresses (`calendar_addresses`,
//! `inbox_addresses`).
//! See `docs/reminders.md`.
//!
//! The first three tables are derived from the waves and can be rebuilt
//! from them. The exception is `reminders.fired_at`: it is the only
//! record that a reminder has rung.

use std::collections::HashMap;

use resonator_model::id::WaveletName;
use rusqlite::{OptionalExtension, params};

use super::{Database, StorageError};

/// One reminder of one account.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReminderRow {
    pub address: String,
    /// The wave, as `domain/id`.
    pub wave: String,
    pub item_id: String,
    /// The reminder's id within the item.
    pub reminder: String,
    /// When it rings, ms.
    pub due_at: i64,
    /// When it rang here; `None` while it waits.
    pub fired_at: Option<i64>,
}

/// The two kinds of secret address an account can have. Each has a
/// table of its own, of the same shape.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SecretKind {
    /// Gives the account's dated items as a calendar file.
    Calendar,
    /// What is posted there becomes an item of the account.
    Inbox,
}

impl SecretKind {
    fn table(self) -> &'static str {
        match self {
            SecretKind::Calendar => "calendar_addresses",
            SecretKind::Inbox => "inbox_addresses",
        }
    }
}

/// A secret address as stored: whose it is and since when. The token
/// itself is not stored.
#[derive(Clone, PartialEq, Eq)]
pub struct SecretAddress {
    pub address: String,
    /// SHA-256 of the token.
    pub token_hash: Vec<u8>,
    pub created_at: i64,
}

impl std::fmt::Debug for SecretAddress {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SecretAddress")
            .field("address", &self.address)
            .field("created_at", &self.created_at)
            .finish_non_exhaustive()
    }
}

/// The planner's tables; cheap to clone.
#[derive(Debug, Clone)]
pub struct PlannerStore {
    db: Database,
}

fn reminder(row: &rusqlite::Row<'_>) -> rusqlite::Result<ReminderRow> {
    Ok(ReminderRow {
        address: row.get(0)?,
        wave: row.get(1)?,
        item_id: row.get(2)?,
        reminder: row.get(3)?,
        due_at: row.get(4)?,
        fired_at: row.get(5)?,
    })
}

/// The `meta` key of what the scans were made with.
const SCAN_SETTINGS_KEY: &str = "planner_scan_settings";

const REMINDER_COLUMNS: &str = "address, wave, item_id, reminder, due_at, fired_at";

impl PlannerStore {
    pub(crate) fn new(db: Database) -> Self {
        PlannerStore { db }
    }

    /// Brings the rows of one wave in step with the wave. `item` is the
    /// id of the item the wave is, `accounts` the local accounts on it,
    /// `due` its reminders as `(id, when)`. With no item or no accounts
    /// every row of the wave goes. With no `due` (reminders are off) the
    /// reminders of the accounts still on the item are left as they are,
    /// so that one that rang does not ring again when reminders come
    /// back on; they are brought in step then.
    ///
    /// For each account: a reminder that is new gets a row if it is due
    /// at or after `oldest`; one that is gone loses its row; one that
    /// moved to another time, or whose item was replaced by another,
    /// waits again if that time is at or after `oldest`, and loses its
    /// row otherwise. A row whose item and time did not change is left
    /// alone, fired or not. Doing this twice changes nothing the second
    /// time.
    pub async fn sync_wave(
        &self,
        wave: String,
        item: Option<String>,
        accounts: Vec<String>,
        due: Option<Vec<(String, i64)>>,
        oldest: i64,
    ) -> Result<(), StorageError> {
        self.db
            .write(move |conn| {
                let Some(item) = item.filter(|_| !accounts.is_empty()) else {
                    conn.prepare_cached("DELETE FROM planner_items WHERE wave = ?1")?
                        .execute([&wave])?;
                    conn.prepare_cached("DELETE FROM reminders WHERE wave = ?1")?
                        .execute([&wave])?;
                    return Ok(());
                };
                let known: Vec<String> = conn
                    .prepare_cached("SELECT address FROM planner_items WHERE wave = ?1")?
                    .query_map([&wave], |row| row.get(0))?
                    .collect::<Result<_, _>>()?;
                for address in known.iter().filter(|known| !accounts.contains(known)) {
                    conn.prepare_cached(
                        "DELETE FROM planner_items WHERE wave = ?1 AND address = ?2",
                    )?
                    .execute(params![wave, address])?;
                }
                for address in &accounts {
                    conn.prepare_cached(
                        "INSERT INTO planner_items (address, wave, item_id) VALUES (?1, ?2, ?3) \
                         ON CONFLICT (address, wave) DO UPDATE SET item_id = excluded.item_id \
                         WHERE item_id <> excluded.item_id",
                    )?
                    .execute(params![address, wave, item])?;
                }
                let Some(due) = due else {
                    for address in known.iter().filter(|known| !accounts.contains(known)) {
                        conn.prepare_cached(
                            "DELETE FROM reminders WHERE wave = ?1 AND address = ?2",
                        )?
                        .execute(params![wave, address])?;
                    }
                    return Ok(());
                };
                let mut rows: HashMap<(String, String), (String, i64)> = conn
                    .prepare_cached(
                        "SELECT address, reminder, item_id, due_at FROM reminders WHERE wave = ?1",
                    )?
                    .query_map([&wave], |row| {
                        Ok(((row.get(0)?, row.get(1)?), (row.get(2)?, row.get(3)?)))
                    })?
                    .collect::<Result<_, _>>()?;
                for address in &accounts {
                    for (id, at) in &due {
                        let had = rows.remove(&(address.clone(), id.clone()));
                        if had
                            .as_ref()
                            .is_some_and(|(had_item, had_at)| *had_item == item && had_at == at)
                        {
                            continue;
                        }
                        if *at < oldest {
                            if had.is_some() {
                                conn.prepare_cached(
                                    "DELETE FROM reminders \
                                     WHERE address = ?1 AND wave = ?2 AND reminder = ?3",
                                )?
                                .execute(params![address, wave, id])?;
                            }
                            continue;
                        }
                        conn.prepare_cached(
                            "INSERT INTO reminders (address, wave, item_id, reminder, due_at) \
                             VALUES (?1, ?2, ?3, ?4, ?5) \
                             ON CONFLICT (address, wave, reminder) DO UPDATE SET \
                             item_id = excluded.item_id, due_at = excluded.due_at, \
                             fired_at = NULL",
                        )?
                        .execute(params![address, wave, item, id, at])?;
                    }
                }
                // What is left belongs to accounts or reminders that are
                // gone.
                for (address, id) in rows.into_keys() {
                    conn.prepare_cached(
                        "DELETE FROM reminders WHERE address = ?1 AND wave = ?2 AND reminder = ?3",
                    )?
                    .execute(params![address, wave, id])?;
                }
                Ok(())
            })
            .await
    }

    /// Drops every row of a wave.
    pub async fn forget_wave(&self, wave: String) -> Result<(), StorageError> {
        self.sync_wave(wave, None, Vec::new(), Some(Vec::new()), 0)
            .await
    }

    /// The waves that have rows: items of some local account.
    pub async fn known_waves(&self) -> Result<Vec<String>, StorageError> {
        self.db
            .read(move |conn| {
                let waves = conn
                    .prepare("SELECT DISTINCT wave FROM planner_items")?
                    .query_map([], |row| row.get(0))?
                    .collect::<Result<_, _>>()?;
                Ok(waves)
            })
            .await
    }

    /// The reminders that wait and are due at or before `now`, earliest
    /// first, at most `limit`.
    pub async fn due(&self, now: i64, limit: usize) -> Result<Vec<ReminderRow>, StorageError> {
        let limit = i64::try_from(limit).unwrap_or(i64::MAX);
        self.db
            .read(move |conn| {
                let rows = conn
                    .prepare_cached(&format!(
                        "SELECT {REMINDER_COLUMNS} FROM reminders \
                         WHERE fired_at IS NULL AND due_at <= ?1 ORDER BY due_at LIMIT ?2"
                    ))?
                    .query_map(params![now, limit], reminder)?
                    .collect::<Result<_, _>>()?;
                Ok(rows)
            })
            .await
    }

    /// Marks a waiting reminder as rung at `now`. `false` if it no longer
    /// waits for that time and item (it rang, moved, went or its item
    /// was replaced meanwhile): then it must not ring.
    pub async fn mark_fired(&self, row: &ReminderRow, now: i64) -> Result<bool, StorageError> {
        let row = row.clone();
        self.db
            .write(move |conn| {
                let changed = conn
                    .prepare_cached(
                        "UPDATE reminders SET fired_at = ?5 WHERE address = ?1 AND wave = ?2 \
                         AND reminder = ?3 AND due_at = ?4 AND item_id = ?6 \
                         AND fired_at IS NULL",
                    )?
                    .execute(params![
                        row.address,
                        row.wave,
                        row.reminder,
                        row.due_at,
                        now,
                        row.item_id
                    ])?;
                Ok(changed > 0)
            })
            .await
    }

    /// Drops the waiting reminders that were due before `oldest`: too
    /// late to ring. Returns how many.
    pub async fn drop_missed(&self, oldest: i64) -> Result<usize, StorageError> {
        self.db
            .write(move |conn| {
                Ok(conn
                    .prepare_cached("DELETE FROM reminders WHERE fired_at IS NULL AND due_at < ?1")?
                    .execute([oldest])?)
            })
            .await
    }

    /// An account's reminders, by time. For tests and tools.
    pub async fn reminders_of(&self, address: &str) -> Result<Vec<ReminderRow>, StorageError> {
        let address = address.to_owned();
        self.db
            .read(move |conn| {
                let rows = conn
                    .prepare_cached(&format!(
                        "SELECT {REMINDER_COLUMNS} FROM reminders WHERE address = ?1 \
                         ORDER BY due_at, wave, reminder"
                    ))?
                    .query_map([&address], reminder)?
                    .collect::<Result<_, _>>()?;
                Ok(rows)
            })
            .await
    }

    /// The waves that are items of an account, as `(wave, item id)`.
    pub async fn items_of(&self, address: &str) -> Result<Vec<(String, String)>, StorageError> {
        let address = address.to_owned();
        self.db
            .read(move |conn| {
                let rows = conn
                    .prepare_cached(
                        "SELECT wave, item_id FROM planner_items WHERE address = ?1 ORDER BY wave",
                    )?
                    .query_map([&address], |row| Ok((row.get(0)?, row.get(1)?)))?
                    .collect::<Result<_, _>>()?;
                Ok(rows)
            })
            .await
    }

    /// Makes the job read every root wavelet again if what it works out
    /// from them changed since they were read: `settings` names the
    /// settings and the revision of the calculation. Returns whether it
    /// did. The rows stay; reading the wavelets again brings them in step.
    pub async fn reset_scans_unless(&self, settings: String) -> Result<bool, StorageError> {
        self.db
            .write(move |conn| {
                let stored: Option<String> = conn
                    .prepare_cached("SELECT value FROM meta WHERE key = ?1")?
                    .query_row([SCAN_SETTINGS_KEY], |row| row.get(0))
                    .optional()?;
                if stored.as_deref() == Some(settings.as_str()) {
                    return Ok(false);
                }
                conn.execute("DELETE FROM planner_scans", [])?;
                conn.prepare_cached(
                    "INSERT INTO meta (key, value) VALUES (?1, ?2) \
                     ON CONFLICT (key) DO UPDATE SET value = excluded.value",
                )?
                .execute([SCAN_SETTINGS_KEY, settings.as_str()])?;
                Ok(true)
            })
            .await
    }

    /// Notes the version up to which the job has read each wavelet.
    /// Wavelets that are not stored yet are skipped; they are read again
    /// at the next start.
    pub async fn record_scans(&self, scans: Vec<(WaveletName, u64)>) -> Result<(), StorageError> {
        if scans.is_empty() {
            return Ok(());
        }
        self.db
            .write(move |conn| {
                let mut statement = conn.prepare_cached(
                    "INSERT INTO planner_scans (wavelet, version) \
                     SELECT id, ?5 FROM wavelets WHERE wave_domain = ?1 AND wave_id = ?2 \
                     AND wavelet_domain = ?3 AND wavelet_id = ?4 \
                     ON CONFLICT (wavelet) DO UPDATE SET version = excluded.version",
                )?;
                for (name, version) in &scans {
                    statement.execute(params![
                        name.wave_id.domain(),
                        name.wave_id.id(),
                        name.wavelet_id.domain(),
                        name.wavelet_id.id(),
                        i64::try_from(*version).unwrap_or(i64::MAX),
                    ])?;
                }
                Ok(())
            })
            .await
    }

    /// The root wavelets the job has not read at their current version.
    pub async fn stale_roots(&self) -> Result<Vec<WaveletName>, StorageError> {
        self.db
            .read(move |conn| {
                let mut statement = conn.prepare(
                    "SELECT w.wave_domain, w.wave_id, w.wavelet_domain, w.wavelet_id \
                     FROM wavelets w LEFT JOIN planner_scans s ON s.wavelet = w.id \
                     WHERE w.wavelet_id = 'conv+root' AND (s.wavelet IS NULL \
                        OR s.version != (SELECT d.resulting_version FROM deltas d \
                                         WHERE d.wavelet = w.id \
                                         ORDER BY d.applied_at_version DESC LIMIT 1))",
                )?;
                let rows = statement.query_map([], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, String>(3)?,
                    ))
                })?;
                let mut names = Vec::new();
                for row in rows {
                    let (wave_domain, wave_id, wavelet_domain, wavelet_id) = row?;
                    // Ids that no longer parse are left alone.
                    if let Ok(name) =
                        WaveletName::of_parts(&wave_domain, &wave_id, &wavelet_domain, &wavelet_id)
                    {
                        names.push(name);
                    }
                }
                Ok(names)
            })
            .await
    }

    /// Drops the rows of waves that are no longer stored. Returns how
    /// many waves went.
    pub async fn remove_orphans(&self) -> Result<usize, StorageError> {
        self.db
            .write(move |conn| {
                let gone = "NOT EXISTS (SELECT 1 FROM wavelets w \
                            WHERE w.wave_domain || '/' || w.wave_id = wave)";
                let removed =
                    conn.execute(&format!("DELETE FROM planner_items WHERE {gone}"), [])?;
                conn.execute(&format!("DELETE FROM reminders WHERE {gone}"), [])?;
                Ok(removed)
            })
            .await
    }

    /// Gives `address` a secret address of `kind` with this token hash,
    /// in place of the one it had.
    pub async fn set_secret_address(
        &self,
        kind: SecretKind,
        address: &str,
        token_hash: Vec<u8>,
        now: i64,
    ) -> Result<(), StorageError> {
        let address = address.to_owned();
        let table = kind.table();
        self.db
            .write(move |conn| {
                conn.prepare_cached(&format!(
                    "INSERT INTO {table} (address, token_hash, created_at) \
                     VALUES (?1, ?2, ?3) ON CONFLICT (address) DO UPDATE SET \
                     token_hash = excluded.token_hash, created_at = excluded.created_at"
                ))?
                .execute(params![address, token_hash, now])?;
                Ok(())
            })
            .await
    }

    /// When `address` made its secret address of `kind`; `None` if it
    /// has none.
    pub async fn secret_address_of(
        &self,
        kind: SecretKind,
        address: &str,
    ) -> Result<Option<i64>, StorageError> {
        let address = address.to_owned();
        let table = kind.table();
        self.db
            .read(move |conn| {
                Ok(conn
                    .prepare_cached(&format!(
                        "SELECT created_at FROM {table} WHERE address = ?1"
                    ))?
                    .query_row([&address], |row| row.get(0))
                    .optional()?)
            })
            .await
    }

    /// Drops the secret address of `kind` of `address`; `false` if it
    /// had none.
    pub async fn drop_secret_address(
        &self,
        kind: SecretKind,
        address: &str,
    ) -> Result<bool, StorageError> {
        let address = address.to_owned();
        let table = kind.table();
        self.db
            .write(move |conn| {
                Ok(conn
                    .prepare_cached(&format!("DELETE FROM {table} WHERE address = ?1"))?
                    .execute([&address])?
                    > 0)
            })
            .await
    }

    /// The secret address of `kind` with this token hash.
    pub async fn secret_address_by_hash(
        &self,
        kind: SecretKind,
        token_hash: Vec<u8>,
    ) -> Result<Option<SecretAddress>, StorageError> {
        let table = kind.table();
        self.db
            .read(move |conn| {
                Ok(conn
                    .prepare_cached(&format!(
                        "SELECT address, token_hash, created_at FROM {table} \
                         WHERE token_hash = ?1"
                    ))?
                    .query_row([&token_hash], |row| {
                        Ok(SecretAddress {
                            address: row.get(0)?,
                            token_hash: row.get(1)?,
                            created_at: row.get(2)?,
                        })
                    })
                    .optional()?)
            })
            .await
    }
}

#[cfg(test)]
mod tests {
    use rusqlite::Connection;

    use super::super::migrations::{MIGRATIONS, SCHEMA_VERSION, migrate, schema_version};

    const TABLES: [&str; 5] = [
        "planner_items",
        "reminders",
        "planner_scans",
        "calendar_addresses",
        "inbox_addresses",
    ];

    fn tables(conn: &Connection) -> usize {
        TABLES
            .iter()
            .filter(|table| {
                conn.query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?1",
                    [table],
                    |row| row.get::<_, i64>(0),
                )
                .unwrap()
                    == 1
            })
            .count()
    }

    #[test]
    fn a_database_of_the_version_before_gets_the_tables_and_keeps_its_rows() {
        let index = MIGRATIONS
            .iter()
            .position(|migration| {
                migration.name == "planner: items, reminders and calendar addresses"
            })
            .expect("the migration");
        // A database as the build before this migration left it.
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", true).unwrap();
        for migration in &MIGRATIONS[..index] {
            conn.execute_batch(migration.sql).unwrap();
        }
        conn.pragma_update(None, "user_version", index as u32)
            .unwrap();
        conn.execute(
            "INSERT INTO wavelets (wave_domain, wave_id, wavelet_domain, wavelet_id) \
             VALUES ('example.com', 'w+a', 'example.com', 'conv+root')",
            [],
        )
        .unwrap();
        assert_eq!(tables(&conn), 0);

        migrate(&mut conn).unwrap();
        assert_eq!(schema_version(&conn).unwrap(), SCHEMA_VERSION);
        assert_eq!(tables(&conn), TABLES.len());
        let kept: i64 = conn
            .query_row("SELECT COUNT(*) FROM wavelets", [], |row| row.get(0))
            .unwrap();
        assert_eq!(kept, 1);
        for table in TABLES {
            let rows: i64 = conn
                .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
                    row.get(0)
                })
                .unwrap();
            assert_eq!(rows, 0, "{table}");
        }

        // A reminder is stored once per account, wave and reminder, and
        // waits until it is marked.
        let insert = "INSERT INTO reminders (address, wave, item_id, reminder, due_at) \
                      VALUES ('bob@example.com', 'example.com/w+a', 'item1', ?1, 5)";
        conn.execute(insert, ["m30"]).unwrap();
        assert!(conn.execute(insert, ["m30"]).is_err());
        conn.execute(insert, ["m0"]).unwrap();
        let waiting: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM reminders WHERE fired_at IS NULL",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(waiting, 2);
        // A token hash belongs to one account, and an account has one.
        let address = "INSERT INTO calendar_addresses (address, token_hash, created_at) \
                       VALUES (?1, ?2, 1)";
        conn.execute(address, ("bob@example.com", vec![1u8; 32]))
            .unwrap();
        assert!(
            conn.execute(address, ("carol@example.com", vec![1u8; 32]))
                .is_err()
        );
        assert!(
            conn.execute(address, ("bob@example.com", vec![2u8; 32]))
                .is_err()
        );
        // What was read of a wavelet goes with the wavelet.
        conn.execute(
            "INSERT INTO planner_scans (wavelet, version) SELECT id, 7 FROM wavelets",
            [],
        )
        .unwrap();
        conn.execute("DELETE FROM wavelets", []).unwrap();
        let scans: i64 = conn
            .query_row("SELECT COUNT(*) FROM planner_scans", [], |row| row.get(0))
            .unwrap();
        assert_eq!(scans, 0);
    }
}

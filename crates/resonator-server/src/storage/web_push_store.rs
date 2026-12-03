//! Web Push subscriptions (`web_push_subscriptions`): the browsers of an
//! account that asked for notifications. See `docs/web-push.md`.

use rusqlite::{OptionalExtension, params};

use super::{Database, StorageError};

/// One browser's push subscription. `Debug` leaves out the endpoint and
/// the keys: they are not for logs.
#[derive(Clone, PartialEq, Eq)]
pub struct WebPushSubscription {
    pub id: i64,
    /// The account it belongs to.
    pub address: String,
    /// The URL at the browser's push service.
    pub endpoint: String,
    /// The browser's public key: an uncompressed P-256 point, 65 bytes.
    pub p256dh: Vec<u8>,
    /// The browser's authentication secret, 16 bytes.
    pub auth: Vec<u8>,
    /// What the person calls this browser; may be empty.
    pub label: String,
    /// The notice kinds this browser wants, separated by spaces.
    pub kinds: String,
    /// Milliseconds since the epoch.
    pub created_at: i64,
    /// When a push service last accepted a push for it.
    pub last_success_at: Option<i64>,
}

impl std::fmt::Debug for WebPushSubscription {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WebPushSubscription")
            .field("id", &self.id)
            .field("address", &self.address)
            .field("kinds", &self.kinds)
            .finish_non_exhaustive()
    }
}

/// What [`WebPushStore::put`] did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PutOutcome {
    /// A new subscription with this id.
    Added(i64),
    /// The endpoint was known; its row (this id) now has the given
    /// account, keys, label and kinds.
    Replaced(i64),
    /// The account has as many subscriptions as it may.
    TooMany,
}

/// The subscriptions; cheap to clone.
#[derive(Debug, Clone)]
pub struct WebPushStore {
    db: Database,
}

const COLUMNS: &str =
    "id, address, endpoint, p256dh, auth, label, kinds, created_at, last_success_at";

fn subscription(row: &rusqlite::Row<'_>) -> rusqlite::Result<WebPushSubscription> {
    Ok(WebPushSubscription {
        id: row.get(0)?,
        address: row.get(1)?,
        endpoint: row.get(2)?,
        p256dh: row.get(3)?,
        auth: row.get(4)?,
        label: row.get(5)?,
        kinds: row.get(6)?,
        created_at: row.get(7)?,
        last_success_at: row.get(8)?,
    })
}

impl WebPushStore {
    pub(crate) fn new(db: Database) -> Self {
        WebPushStore { db }
    }

    /// Stores a subscription of `new.address` (`id`, `created_at` of a
    /// known endpoint and `last_success_at` are kept or set here). An
    /// endpoint that is already stored, for this or another account, is
    /// replaced: a browser has one subscription, and it belongs to whoever
    /// signed in there last. A new endpoint is refused when the account
    /// already has `max` of them.
    pub async fn put(
        &self,
        new: WebPushSubscription,
        max: usize,
    ) -> Result<PutOutcome, StorageError> {
        let max = i64::try_from(max).unwrap_or(i64::MAX);
        self.db
            .write(move |conn| {
                let known: Option<i64> = conn
                    .prepare_cached("SELECT id FROM web_push_subscriptions WHERE endpoint = ?1")?
                    .query_row([&new.endpoint], |row| row.get(0))
                    .optional()?;
                let count: i64 = conn
                    .prepare_cached(
                        "SELECT COUNT(*) FROM web_push_subscriptions \
                         WHERE address = ?1 AND endpoint <> ?2",
                    )?
                    .query_row(params![new.address, new.endpoint], |row| row.get(0))?;
                if count >= max {
                    return Ok(PutOutcome::TooMany);
                }
                if let Some(id) = known {
                    conn.prepare_cached(
                        "UPDATE web_push_subscriptions SET address = ?2, p256dh = ?3, \
                         auth = ?4, label = ?5, kinds = ?6 WHERE id = ?1",
                    )?
                    .execute(params![
                        id,
                        new.address,
                        new.p256dh,
                        new.auth,
                        new.label,
                        new.kinds
                    ])?;
                    return Ok(PutOutcome::Replaced(id));
                }
                conn.prepare_cached(
                    "INSERT INTO web_push_subscriptions \
                     (address, endpoint, p256dh, auth, label, kinds, created_at) \
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                )?
                .execute(params![
                    new.address,
                    new.endpoint,
                    new.p256dh,
                    new.auth,
                    new.label,
                    new.kinds,
                    new.created_at
                ])?;
                Ok(PutOutcome::Added(conn.last_insert_rowid()))
            })
            .await
    }

    /// The subscriptions of `address`, oldest first.
    pub async fn list(&self, address: &str) -> Result<Vec<WebPushSubscription>, StorageError> {
        let address = address.to_owned();
        self.db
            .read(move |conn| {
                let rows = conn
                    .prepare_cached(&format!(
                        "SELECT {COLUMNS} FROM web_push_subscriptions \
                         WHERE address = ?1 ORDER BY id"
                    ))?
                    .query_map([address], subscription)?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(rows)
            })
            .await
    }

    /// Removes subscription `id` of `address`; returns whether it was
    /// there.
    pub async fn remove(&self, address: &str, id: i64) -> Result<bool, StorageError> {
        let address = address.to_owned();
        self.db
            .write(move |conn| {
                let changed = conn
                    .prepare_cached(
                        "DELETE FROM web_push_subscriptions WHERE id = ?1 AND address = ?2",
                    )?
                    .execute(params![id, address])?;
                Ok(changed > 0)
            })
            .await
    }

    /// Removes a subscription its push service reported gone. The
    /// endpoint is checked too, so a row replaced in the meantime stays.
    pub async fn remove_gone(&self, id: i64, endpoint: &str) -> Result<bool, StorageError> {
        let endpoint = endpoint.to_owned();
        self.db
            .write(move |conn| {
                let changed = conn
                    .prepare_cached(
                        "DELETE FROM web_push_subscriptions WHERE id = ?1 AND endpoint = ?2",
                    )?
                    .execute(params![id, endpoint])?;
                Ok(changed > 0)
            })
            .await
    }

    /// Notes that a push service accepted a push for subscription `id`.
    pub async fn mark_success(&self, id: i64, at: i64) -> Result<(), StorageError> {
        self.db
            .write(move |conn| {
                conn.prepare_cached(
                    "UPDATE web_push_subscriptions SET last_success_at = ?2 WHERE id = ?1",
                )?
                .execute(params![id, at])?;
                Ok(())
            })
            .await
    }
}

#[cfg(test)]
mod tests {
    use rusqlite::Connection;

    use super::super::migrations::{MIGRATIONS, SCHEMA_VERSION, migrate, schema_version};

    fn has_table(conn: &Connection) -> bool {
        conn.query_row(
            "SELECT COUNT(*) FROM sqlite_master \
             WHERE type = 'table' AND name = 'web_push_subscriptions'",
            [],
            |row| row.get::<_, i64>(0),
        )
        .unwrap()
            == 1
    }

    #[test]
    fn a_database_of_the_version_before_gets_the_table_and_keeps_its_rows() {
        let index = MIGRATIONS
            .iter()
            .position(|migration| migration.name == "web push subscriptions")
            .expect("the migration");
        // A database as the build before this migration left it.
        let mut conn = Connection::open_in_memory().unwrap();
        for migration in &MIGRATIONS[..index] {
            conn.execute_batch(migration.sql).unwrap();
        }
        conn.pragma_update(None, "user_version", index as u32)
            .unwrap();
        conn.execute(
            "INSERT INTO accounts (address, kind) VALUES ('bob@example.com', 'human')",
            [],
        )
        .unwrap();
        assert!(!has_table(&conn));

        migrate(&mut conn).unwrap();
        assert_eq!(schema_version(&conn).unwrap(), SCHEMA_VERSION);
        assert!(has_table(&conn));
        let kept: i64 = conn
            .query_row("SELECT COUNT(*) FROM accounts", [], |row| row.get(0))
            .unwrap();
        assert_eq!(kept, 1);
        let insert = "INSERT INTO web_push_subscriptions \
                      (address, endpoint, p256dh, auth, kinds, created_at) \
                      VALUES ('bob@example.com', ?1, x'04', x'00', 'message', 1)";
        conn.execute(insert, ["https://push.example.net/a"])
            .unwrap();
        // An endpoint is stored once.
        assert!(
            conn.execute(insert, ["https://push.example.net/a"])
                .is_err()
        );
        let (label, last): (String, Option<i64>) = conn
            .query_row(
                "SELECT label, last_success_at FROM web_push_subscriptions",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!((label.as_str(), last), ("", None));
        // Migrating again changes nothing.
        migrate(&mut conn).unwrap();
        assert!(has_table(&conn));
    }
}

//! What the robot remembers (SQLite): how far each mail folder was read,
//! which wave and message each mail is, and the drafts.

use std::path::Path;
use std::sync::{Mutex, MutexGuard};

use anyhow::{Context, Result};
use rusqlite::{Connection, OptionalExtension, params};

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS cursors (
    mailbox TEXT NOT NULL, folder TEXT NOT NULL,
    uid_validity INTEGER NOT NULL, last_uid INTEGER NOT NULL,
    PRIMARY KEY (mailbox, folder));
CREATE TABLE IF NOT EXISTS backfills (
    mailbox TEXT NOT NULL, folder TEXT NOT NULL,
    uid_validity INTEGER NOT NULL, since_date TEXT NOT NULL,
    through_uid INTEGER NOT NULL,
    PRIMARY KEY (mailbox, folder));
-- Mail that could not be handed over. A quarantined mail is passed
-- over until the operator asks for it again (`mailbot retry`).
CREATE TABLE IF NOT EXISTS failures (
    mailbox TEXT NOT NULL, folder TEXT NOT NULL,
    uid_validity INTEGER NOT NULL, uid INTEGER NOT NULL,
    attempts INTEGER NOT NULL, quarantined INTEGER NOT NULL,
    error TEXT NOT NULL,
    -- Seconds since 1970 of the last failure.
    at INTEGER NOT NULL,
    PRIMARY KEY (mailbox, folder, uid_validity, uid));
CREATE TABLE IF NOT EXISTS waves (
    wave TEXT PRIMARY KEY, mailbox TEXT NOT NULL,
    -- 'mailbox': the one wave of a single-wave mailbox; 'thread': the
    -- wave of one mail thread.
    kind TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS threads (
    mailbox TEXT NOT NULL, thread_key TEXT NOT NULL,
    wave TEXT NOT NULL, root_blip TEXT NOT NULL,
    -- The last mail under the root (single-wave mailboxes).
    last_blip TEXT,
    PRIMARY KEY (mailbox, thread_key));
CREATE TABLE IF NOT EXISTS mails (
    mailbox TEXT NOT NULL, message_id TEXT NOT NULL,
    wave TEXT NOT NULL, blip TEXT NOT NULL, thread_key TEXT NOT NULL,
    subject TEXT NOT NULL,
    -- JSON lists: the ids of the thread up to and with this mail, and who
    -- an answer goes to.
    refs TEXT NOT NULL, reply_to TEXT NOT NULL, reply_cc TEXT NOT NULL,
    PRIMARY KEY (mailbox, message_id));
CREATE INDEX IF NOT EXISTS mails_blip ON mails (wave, blip);
CREATE TABLE IF NOT EXISTS drafts (
    wave TEXT NOT NULL, blip TEXT NOT NULL, mailbox TEXT NOT NULL,
    -- The mail it answers; NULL for a new mail.
    answers TEXT,
    -- open, sending, failed, sent
    state TEXT NOT NULL,
    -- Whether the owner was told that edits after sending are not sent.
    told INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (wave, blip));
-- What an answer to a mail quotes: who wrote it, when, and its text.
CREATE TABLE IF NOT EXISTS quotes (
    mailbox TEXT NOT NULL, message_id TEXT NOT NULL,
    sender TEXT NOT NULL, date TEXT NOT NULL, body TEXT NOT NULL,
    PRIMARY KEY (mailbox, message_id));
CREATE TABLE IF NOT EXISTS notes (
    wave TEXT NOT NULL, blip TEXT NOT NULL, PRIMARY KEY (wave, blip));
";

/// A mail that is a message in a wave.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Mail {
    pub mailbox: String,
    pub message_id: String,
    pub wave: String,
    pub blip: String,
    pub thread_key: String,
    pub subject: String,
    pub refs: Vec<String>,
    pub reply_to: Vec<String>,
    pub reply_cc: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Thread {
    pub wave: String,
    pub root_blip: String,
    pub last_blip: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DraftState {
    /// Not sent; a thumbs-up sends it.
    Open,
    /// Being sent. Found at start, it may or may not have gone out.
    Sending,
    /// Sending failed; only a new thumbs-up tries again.
    Failed,
    Sent,
}

impl DraftState {
    fn name(self) -> &'static str {
        match self {
            DraftState::Open => "open",
            DraftState::Sending => "sending",
            DraftState::Failed => "failed",
            DraftState::Sent => "sent",
        }
    }

    fn of(name: &str) -> DraftState {
        match name {
            "sending" => DraftState::Sending,
            "failed" => DraftState::Failed,
            "sent" => DraftState::Sent,
            _ => DraftState::Open,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DraftRow {
    pub wave: String,
    pub blip: String,
    pub mailbox: String,
    pub answers: Option<String>,
    pub state: DraftState,
    pub told: bool,
}

/// A mail that could not be handed over (`failures`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Failure {
    pub mailbox: String,
    pub folder: String,
    pub uid_validity: u32,
    pub uid: u32,
    pub attempts: u32,
    /// Passed over until the operator asks for it again.
    pub quarantined: bool,
    pub error: String,
    /// Seconds since 1970 of the last failure.
    pub at: i64,
}

/// The longest error text kept with a failure, in characters.
const MAX_ERROR_CHARS: usize = 500;

fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

pub struct Store(Mutex<Connection>);

fn list(json: String) -> Vec<String> {
    serde_json::from_str(&json).unwrap_or_default()
}

fn json(list: &[String]) -> String {
    serde_json::to_string(list).unwrap_or_else(|_| "[]".to_owned())
}

impl Store {
    pub fn open(path: &Path) -> Result<Store> {
        let connection =
            Connection::open(path).with_context(|| format!("cannot open {}", path.display()))?;
        // The database is this process's alone. Two robots on one
        // mailbox would do everything twice, so the second one must not
        // start.
        let alone = || -> Result<Store> {
            connection.busy_timeout(std::time::Duration::ZERO)?;
            connection.pragma_update(None, "locking_mode", "EXCLUSIVE")?;
            connection.execute_batch("BEGIN IMMEDIATE; COMMIT;")?;
            Self::prepare(connection)
        };
        alone().with_context(|| {
            format!(
                "cannot use {}; is another mailbot running on it?",
                path.display()
            )
        })
    }

    pub fn in_memory() -> Result<Store> {
        Self::prepare(Connection::open_in_memory()?)
    }

    fn prepare(mut connection: Connection) -> Result<Store> {
        connection.pragma_update(None, "journal_mode", "WAL").ok();
        let tx = connection.transaction()?;
        let upgrading = !tx.table_exists(None, "backfills")?;
        tx.execute_batch(SCHEMA)?;
        if upgrading {
            // Earlier versions stored zero for both an empty folder and
            // an interrupted date search. Resolve these once on EXAMINE.
            tx.execute_batch(
                "INSERT INTO backfills
                SELECT mailbox, folder, uid_validity, '', 0 FROM cursors WHERE last_uid = 0",
            )?;
        }
        tx.commit()?;
        Ok(Store(Mutex::new(connection)))
    }

    fn db(&self) -> MutexGuard<'_, Connection> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// How far a folder was read: (UIDVALIDITY, last UID).
    pub fn cursor(&self, mailbox: &str, folder: &str) -> Result<Option<(u32, u32)>> {
        Ok(self
            .db()
            .query_row(
                "SELECT uid_validity, last_uid FROM cursors WHERE mailbox = ?1 AND folder = ?2",
                params![mailbox, folder],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?)
    }

    pub fn set_cursor(&self, mailbox: &str, folder: &str, validity: u32, uid: u32) -> Result<()> {
        self.db().execute(
            "INSERT INTO cursors VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT (mailbox, folder) DO UPDATE SET uid_validity = ?3, last_uid = ?4",
            params![mailbox, folder, validity, uid],
        )?;
        Ok(())
    }

    /// The initial date and upper UID remain fixed across retries.
    pub(crate) fn backfill(
        &self,
        mailbox: &str,
        folder: &str,
        validity: u32,
    ) -> Result<Option<(String, u32)>> {
        Ok(self.db().query_row(
            "SELECT since_date, through_uid FROM backfills WHERE mailbox=?1 AND folder=?2 AND uid_validity=?3",
            params![mailbox, folder, validity],
            |row| Ok((row.get(0)?, row.get(1)?)),
        ).optional()?)
    }

    /// Initialize, finish or reset the folder in one commit.
    pub(crate) fn reset_folder(
        &self,
        mailbox: &str,
        folder: &str,
        validity: u32,
        newest: u32,
        since: Option<&str>,
    ) -> Result<()> {
        let mut db = self.db();
        let tx = db.transaction()?;
        tx.execute(
            "DELETE FROM backfills WHERE mailbox=?1 AND folder=?2",
            params![mailbox, folder],
        )?;
        if let Some(date) = since {
            tx.execute(
                "INSERT INTO backfills VALUES (?1, ?2, ?3, ?4, ?5)",
                params![mailbox, folder, validity, date, newest],
            )?;
        }
        tx.execute(
            "INSERT OR REPLACE INTO cursors VALUES (?1, ?2, ?3, ?4)",
            params![
                mailbox,
                folder,
                validity,
                if since.is_some() { 0 } else { newest }
            ],
        )?;
        tx.commit()?;
        Ok(())
    }

    /// Counts one more failed try of a mail and gives back how many
    /// there were. The cursor stays before the mail.
    pub fn count_failure(
        &self,
        mailbox: &str,
        folder: &str,
        validity: u32,
        uid: u32,
        error: &str,
    ) -> Result<u32> {
        let error: String = error.chars().take(MAX_ERROR_CHARS).collect();
        Ok(self.db().query_row(
            "INSERT INTO failures VALUES (?1, ?2, ?3, ?4, 1, 0, ?5, ?6)
             ON CONFLICT (mailbox, folder, uid_validity, uid)
             DO UPDATE SET attempts = attempts + 1, error = ?5, at = ?6
             RETURNING attempts",
            params![mailbox, folder, validity, uid, error, now()],
            |row| row.get(0),
        )?)
    }

    /// Sets a mail aside and moves the cursor past it, in one commit, so
    /// the mail after it is read next.
    pub fn quarantine(
        &self,
        mailbox: &str,
        folder: &str,
        validity: u32,
        uid: u32,
        error: &str,
    ) -> Result<()> {
        let error: String = error.chars().take(MAX_ERROR_CHARS).collect();
        let mut db = self.db();
        let tx = db.transaction()?;
        tx.execute(
            "INSERT INTO failures VALUES (?1, ?2, ?3, ?4, 1, 1, ?5, ?6)
             ON CONFLICT (mailbox, folder, uid_validity, uid)
             DO UPDATE SET quarantined = 1, attempts = MAX(attempts, 1),
                           error = ?5, at = ?6",
            params![mailbox, folder, validity, uid, error, now()],
        )?;
        tx.execute(
            "UPDATE cursors SET last_uid = MAX(last_uid, ?4)
             WHERE mailbox = ?1 AND folder = ?2 AND uid_validity = ?3",
            params![mailbox, folder, validity, uid],
        )?;
        tx.commit()?;
        Ok(())
    }

    /// Forgets the failures of a mail that was handed over after all.
    pub fn clear_failure(
        &self,
        mailbox: &str,
        folder: &str,
        validity: u32,
        uid: u32,
    ) -> Result<()> {
        self.db().execute(
            "DELETE FROM failures
             WHERE mailbox = ?1 AND folder = ?2 AND uid_validity = ?3 AND uid = ?4",
            params![mailbox, folder, validity, uid],
        )?;
        Ok(())
    }

    /// The mail behind the cursor that the operator asked for again,
    /// oldest first.
    pub(crate) fn requeued(&self, mailbox: &str, folder: &str, validity: u32) -> Result<Vec<u32>> {
        let db = self.db();
        let mut statement = db.prepare(
            "SELECT f.uid FROM failures f JOIN cursors c
               ON c.mailbox = f.mailbox AND c.folder = f.folder
              AND c.uid_validity = f.uid_validity
             WHERE f.mailbox = ?1 AND f.folder = ?2 AND f.uid_validity = ?3
               AND f.quarantined = 0 AND f.uid <= c.last_uid
             ORDER BY f.uid",
        )?;
        let rows = statement.query_map(params![mailbox, folder, validity], |row| row.get(0))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Drops the failures of a folder that the server numbered anew:
    /// their UIDs name nothing any more. Gives back how many.
    pub(crate) fn drop_stale_failures(
        &self,
        mailbox: &str,
        folder: &str,
        validity: u32,
    ) -> Result<usize> {
        Ok(self.db().execute(
            "DELETE FROM failures
             WHERE mailbox = ?1 AND folder = ?2 AND uid_validity <> ?3",
            params![mailbox, folder, validity],
        )?)
    }

    /// Every mail that failed and is not handed over yet.
    pub fn failures(&self) -> Result<Vec<Failure>> {
        let db = self.db();
        let mut statement = db.prepare(
            "SELECT mailbox, folder, uid_validity, uid, attempts, quarantined, error, at
             FROM failures ORDER BY mailbox, folder, uid_validity, uid",
        )?;
        let rows = statement.query_map([], |row| {
            Ok(Failure {
                mailbox: row.get(0)?,
                folder: row.get(1)?,
                uid_validity: row.get(2)?,
                uid: row.get(3)?,
                attempts: row.get(4)?,
                quarantined: row.get(5)?,
                error: row.get(6)?,
                at: row.get(7)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Asks for quarantined mail again: all of it, of one mailbox, or
    /// one mail (by UID). Gives back how many are tried again.
    pub fn retry_failures(&self, mailbox: Option<&str>, uid: Option<u32>) -> Result<usize> {
        Ok(self.db().execute(
            "UPDATE failures SET quarantined = 0, attempts = 0
             WHERE quarantined = 1 AND (?1 IS NULL OR mailbox = ?1)
               AND (?2 IS NULL OR uid = ?2)",
            params![mailbox, uid],
        )?)
    }

    pub fn add_wave(&self, wave: &str, mailbox: &str, kind: &str) -> Result<()> {
        self.db().execute(
            "INSERT INTO waves VALUES (?1, ?2, ?3)",
            params![wave, mailbox, kind],
        )?;
        Ok(())
    }

    /// The mailbox and kind of a wave of the robot's.
    pub fn wave(&self, wave: &str) -> Result<Option<(String, String)>> {
        Ok(self
            .db()
            .query_row(
                "SELECT mailbox, kind FROM waves WHERE wave = ?1",
                params![wave],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?)
    }

    /// The one wave of a single-wave mailbox.
    pub fn mailbox_wave(&self, mailbox: &str) -> Result<Option<String>> {
        Ok(self
            .db()
            .query_row(
                "SELECT wave FROM waves WHERE mailbox = ?1 AND kind = 'mailbox'",
                params![mailbox],
                |row| row.get(0),
            )
            .optional()?)
    }

    pub fn thread(&self, mailbox: &str, key: &str) -> Result<Option<Thread>> {
        Ok(self
            .db()
            .query_row(
                "SELECT wave, root_blip, last_blip FROM threads
                 WHERE mailbox = ?1 AND thread_key = ?2",
                params![mailbox, key],
                |row| {
                    Ok(Thread {
                        wave: row.get(0)?,
                        root_blip: row.get(1)?,
                        last_blip: row.get(2)?,
                    })
                },
            )
            .optional()?)
    }

    pub fn set_thread(&self, mailbox: &str, key: &str, thread: &Thread) -> Result<()> {
        Self::set_thread_in(&self.db(), mailbox, key, thread)
    }

    fn set_thread_in(db: &Connection, mailbox: &str, key: &str, thread: &Thread) -> Result<()> {
        db.execute(
            "INSERT OR REPLACE INTO threads VALUES (?1, ?2, ?3, ?4, ?5)",
            params![
                mailbox,
                key,
                thread.wave,
                thread.root_blip,
                thread.last_blip
            ],
        )?;
        Ok(())
    }

    pub fn add_mail(&self, mail: &Mail) -> Result<()> {
        Self::add_mail_in(&self.db(), mail)
    }

    fn add_mail_in(db: &Connection, mail: &Mail) -> Result<()> {
        db.execute(
            "INSERT OR REPLACE INTO mails VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                mail.mailbox,
                mail.message_id,
                mail.wave,
                mail.blip,
                mail.thread_key,
                mail.subject,
                json(&mail.refs),
                json(&mail.reply_to),
                json(&mail.reply_cc)
            ],
        )?;
        Ok(())
    }

    /// If this commit fails the draft stays "sending": SMTP may already
    /// have accepted it, so recovery must never retry automatically.
    pub(crate) fn record_sent(
        &self,
        mail: &Mail,
        sender: &str,
        date: &str,
        body: &str,
    ) -> Result<()> {
        let mut db = self.db();
        let tx = db.transaction()?;
        let updated = tx.execute(
            "UPDATE drafts SET state='sent' WHERE wave=?1 AND blip=?2 AND mailbox=?3 AND state='sending'",
            params![mail.wave, mail.blip, mail.mailbox],
        )?;
        anyhow::ensure!(updated == 1, "draft is no longer sending");
        if mail.thread_key == mail.message_id {
            Self::set_thread_in(
                &tx,
                &mail.mailbox,
                &mail.thread_key,
                &Thread {
                    wave: mail.wave.clone(),
                    root_blip: mail.blip.clone(),
                    last_blip: None,
                },
            )?;
        }
        Self::add_mail_in(&tx, mail)?;
        Self::add_quote_in(&tx, &mail.mailbox, &mail.message_id, sender, date, body)?;
        tx.commit()?;
        Ok(())
    }

    fn mail_where(&self, condition: &str, a: &str, b: &str) -> Result<Option<Mail>> {
        Ok(self
            .db()
            .query_row(
                &format!(
                    "SELECT mailbox, message_id, wave, blip, thread_key, subject, refs,
                            reply_to, reply_cc FROM mails WHERE {condition}"
                ),
                params![a, b],
                |row| {
                    Ok(Mail {
                        mailbox: row.get(0)?,
                        message_id: row.get(1)?,
                        wave: row.get(2)?,
                        blip: row.get(3)?,
                        thread_key: row.get(4)?,
                        subject: row.get(5)?,
                        refs: list(row.get(6)?),
                        reply_to: list(row.get(7)?),
                        reply_cc: list(row.get(8)?),
                    })
                },
            )
            .optional()?)
    }

    pub fn mail(&self, mailbox: &str, message_id: &str) -> Result<Option<Mail>> {
        self.mail_where("mailbox = ?1 AND message_id = ?2", mailbox, message_id)
    }

    /// The mail a message is.
    pub fn mail_at(&self, wave: &str, blip: &str) -> Result<Option<Mail>> {
        self.mail_where("wave = ?1 AND blip = ?2", wave, blip)
    }

    pub fn add_draft(&self, draft: &DraftRow) -> Result<()> {
        self.db().execute(
            "INSERT OR IGNORE INTO drafts VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                draft.wave,
                draft.blip,
                draft.mailbox,
                draft.answers,
                draft.state.name(),
                draft.told
            ],
        )?;
        Ok(())
    }

    fn drafts_where(&self, condition: &str, a: &str, b: &str) -> Result<Vec<DraftRow>> {
        let db = self.db();
        let mut statement = db.prepare(&format!(
            "SELECT wave, blip, mailbox, answers, state, told FROM drafts WHERE {condition}"
        ))?;
        let rows = statement.query_map(params![a, b], |row| {
            Ok(DraftRow {
                wave: row.get(0)?,
                blip: row.get(1)?,
                mailbox: row.get(2)?,
                answers: row.get(3)?,
                state: DraftState::of(&row.get::<_, String>(4)?),
                told: row.get(5)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn draft(&self, wave: &str, blip: &str) -> Result<Option<DraftRow>> {
        Ok(self
            .drafts_where("wave = ?1 AND blip = ?2", wave, blip)?
            .into_iter()
            .next())
    }

    /// The drafts that are not sent.
    pub fn unsent_drafts(&self, mailbox: &str) -> Result<Vec<DraftRow>> {
        self.drafts_where("state <> ?1 AND mailbox = ?2", "sent", mailbox)
    }

    pub fn set_draft_state(&self, wave: &str, blip: &str, state: DraftState) -> Result<()> {
        self.db().execute(
            "UPDATE drafts SET state = ?3 WHERE wave = ?1 AND blip = ?2",
            params![wave, blip, state.name()],
        )?;
        Ok(())
    }

    pub fn set_draft_told(&self, wave: &str, blip: &str) -> Result<()> {
        self.db().execute(
            "UPDATE drafts SET told = 1 WHERE wave = ?1 AND blip = ?2",
            params![wave, blip],
        )?;
        Ok(())
    }

    /// Keeps what an answer to the mail quotes.
    pub fn add_quote(
        &self,
        mailbox: &str,
        message_id: &str,
        sender: &str,
        date: &str,
        body: &str,
    ) -> Result<()> {
        Self::add_quote_in(&self.db(), mailbox, message_id, sender, date, body)
    }

    fn add_quote_in(
        db: &Connection,
        mailbox: &str,
        message_id: &str,
        sender: &str,
        date: &str,
        body: &str,
    ) -> Result<()> {
        db.execute(
            "INSERT OR REPLACE INTO quotes VALUES (?1, ?2, ?3, ?4, ?5)",
            params![mailbox, message_id, sender, date, body],
        )?;
        Ok(())
    }

    /// Who wrote a mail, when, and its text.
    pub fn quote(
        &self,
        mailbox: &str,
        message_id: &str,
    ) -> Result<Option<(String, String, String)>> {
        Ok(self
            .db()
            .query_row(
                "SELECT sender, date, body FROM quotes WHERE mailbox = ?1 AND message_id = ?2",
                params![mailbox, message_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()?)
    }

    /// Remembers a message of the robot's own that is not a mail ("Sent").
    pub fn add_note(&self, wave: &str, blip: &str) -> Result<()> {
        self.db().execute(
            "INSERT OR IGNORE INTO notes VALUES (?1, ?2)",
            params![wave, blip],
        )?;
        Ok(())
    }

    pub fn is_note(&self, wave: &str, blip: &str) -> Result<bool> {
        Ok(self
            .db()
            .query_row(
                "SELECT 1 FROM notes WHERE wave = ?1 AND blip = ?2",
                params![wave, blip],
                |_| Ok(()),
            )
            .optional()?
            .is_some())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_database_has_one_robot() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("mailbot.db");
        let first = Store::open(&path).unwrap();
        let second = Store::open(&path).err().expect("refused");
        assert!(
            format!("{second:#}").contains("another mailbot running"),
            "{second:#}"
        );
        drop(first);
        Store::open(&path).unwrap();
    }

    #[test]
    fn sent_mail_commits_as_a_unit() {
        let store = Store::in_memory().unwrap();
        let mail = Mail {
            mailbox: "a@x".into(),
            message_id: "id".into(),
            wave: "w".into(),
            blip: "b".into(),
            thread_key: "id".into(),
            subject: "hello".into(),
            refs: vec![],
            reply_to: vec![],
            reply_cc: vec![],
        };
        store
            .add_draft(&DraftRow {
                wave: mail.wave.clone(),
                blip: mail.blip.clone(),
                mailbox: mail.mailbox.clone(),
                answers: None,
                state: DraftState::Sending,
                told: false,
            })
            .unwrap();
        store.db().execute_batch("CREATE TRIGGER fail BEFORE INSERT ON quotes BEGIN SELECT RAISE(ABORT, 'full'); END;").unwrap();
        assert!(store.record_sent(&mail, "a", "now", "body").is_err());
        assert_eq!(
            store.draft("w", "b").unwrap().unwrap().state,
            DraftState::Sending
        );
        assert!(store.thread("a@x", "id").unwrap().is_none());
        assert!(store.mail_at("w", "b").unwrap().is_none());
        store.db().execute_batch("DROP TRIGGER fail").unwrap();
        store.record_sent(&mail, "a", "now", "body").unwrap();
        assert_eq!(
            store.draft("w", "b").unwrap().unwrap().state,
            DraftState::Sent
        );
        assert_eq!(store.thread("a@x", "id").unwrap().unwrap().root_blip, "b");
        assert_eq!(store.mail_at("w", "b").unwrap(), Some(mail));
        assert_eq!(store.quote("a@x", "id").unwrap().unwrap().2, "body");
    }

    #[test]
    fn a_quarantined_mail_is_passed_over_until_asked_for() {
        let store = Store::in_memory().unwrap();
        store.set_cursor("a@x", "INBOX", 7, 4).unwrap();
        assert_eq!(store.count_failure("a@x", "INBOX", 7, 5, "no").unwrap(), 1);
        assert_eq!(store.count_failure("a@x", "INBOX", 7, 5, "no").unwrap(), 2);
        assert_eq!(store.cursor("a@x", "INBOX").unwrap(), Some((7, 4)));
        assert!(!store.failures().unwrap()[0].quarantined);
        store.quarantine("a@x", "INBOX", 7, 5, "never").unwrap();
        assert_eq!(store.cursor("a@x", "INBOX").unwrap(), Some((7, 5)));
        let kept = store.failures().unwrap();
        assert_eq!(kept.len(), 1);
        assert!(kept[0].quarantined);
        assert_eq!((kept[0].uid, kept[0].attempts), (5, 2));
        assert_eq!(kept[0].error, "never");
        // Set aside: not tried by itself.
        assert!(store.requeued("a@x", "INBOX", 7).unwrap().is_empty());
        assert_eq!(store.retry_failures(Some("b@x"), None).unwrap(), 0);
        assert_eq!(store.retry_failures(Some("a@x"), Some(5)).unwrap(), 1);
        assert_eq!(store.requeued("a@x", "INBOX", 7).unwrap(), [5]);
        // An older quarantine does not move the cursor back.
        store.set_cursor("a@x", "INBOX", 7, 9).unwrap();
        store.quarantine("a@x", "INBOX", 7, 5, "again").unwrap();
        assert_eq!(store.cursor("a@x", "INBOX").unwrap(), Some((7, 9)));
        store.clear_failure("a@x", "INBOX", 7, 5).unwrap();
        assert!(store.failures().unwrap().is_empty());
        store.quarantine("a@x", "INBOX", 7, 6, "old").unwrap();
        assert_eq!(store.drop_stale_failures("a@x", "INBOX", 8).unwrap(), 1);
    }

    #[test]
    fn rows_are_kept() {
        let store = Store::in_memory().unwrap();
        assert_eq!(store.cursor("a@x", "INBOX").unwrap(), None);
        store.set_cursor("a@x", "INBOX", 7, 10).unwrap();
        store.set_cursor("a@x", "INBOX", 7, 12).unwrap();
        assert_eq!(store.cursor("a@x", "INBOX").unwrap(), Some((7, 12)));

        store.add_wave("x/w+1", "a@x", "mailbox").unwrap();
        assert_eq!(store.mailbox_wave("a@x").unwrap().as_deref(), Some("x/w+1"));
        assert_eq!(
            store.wave("x/w+1").unwrap(),
            Some(("a@x".to_owned(), "mailbox".to_owned()))
        );

        let mail = Mail {
            mailbox: "a@x".to_owned(),
            message_id: "m1@y".to_owned(),
            wave: "x/w+1".to_owned(),
            blip: "b+1".to_owned(),
            thread_key: "m1@y".to_owned(),
            subject: "Hi".to_owned(),
            refs: vec!["m1@y".to_owned()],
            reply_to: vec!["c@y".to_owned()],
            reply_cc: vec![],
        };
        store.add_mail(&mail).unwrap();
        assert_eq!(store.mail("a@x", "m1@y").unwrap(), Some(mail.clone()));
        assert_eq!(store.mail_at("x/w+1", "b+1").unwrap(), Some(mail));
        assert_eq!(store.mail_at("x/w+1", "b+2").unwrap(), None);

        let draft = DraftRow {
            wave: "x/w+1".to_owned(),
            blip: "b+2".to_owned(),
            mailbox: "a@x".to_owned(),
            answers: Some("m1@y".to_owned()),
            state: DraftState::Open,
            told: false,
        };
        store.add_draft(&draft).unwrap();
        assert_eq!(store.unsent_drafts("a@x").unwrap(), vec![draft.clone()]);
        assert!(store.unsent_drafts("another@x").unwrap().is_empty());
        store
            .set_draft_state("x/w+1", "b+2", DraftState::Sent)
            .unwrap();
        store.set_draft_told("x/w+1", "b+2").unwrap();
        assert!(store.unsent_drafts("a@x").unwrap().is_empty());
        let now = store.draft("x/w+1", "b+2").unwrap().unwrap();
        assert_eq!(now.state, DraftState::Sent);
        assert!(now.told);

        assert_eq!(store.quote("a@x", "m1@y").unwrap(), None);
        store
            .add_quote("a@x", "m1@y", "C <c@y>", "today", "Hi")
            .unwrap();
        assert_eq!(
            store.quote("a@x", "m1@y").unwrap(),
            Some(("C <c@y>".to_owned(), "today".to_owned(), "Hi".to_owned()))
        );

        assert!(!store.is_note("x/w+1", "b+3").unwrap());
        store.add_note("x/w+1", "b+3").unwrap();
        assert!(store.is_note("x/w+1", "b+3").unwrap());
    }
}

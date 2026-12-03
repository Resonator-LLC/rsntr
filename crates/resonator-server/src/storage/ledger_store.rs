//! The ledger tables (`balances`, `ledger_entries`; see `docs/ledger.md`).
//!
//! Every change is one job of the single writer thread, which runs it in
//! a savepoint of its own: the entry (two for a transfer) is written and
//! the balance updated together, or nothing is. Changes never overlap, so
//! two debits cannot both spend the same balance. Entries are only ever
//! added; triggers in the schema refuse updates and deletes.
//!
//! A change carries the caller's reference. A second change with the same
//! caller and reference writes nothing and answers with the entries of the
//! first, provided it asks for the same thing.

use rusqlite::{Connection, OptionalExtension, params};

use super::{Database, StorageError};

/// The kind of a ledger entry.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EntryKind {
    Credit,
    Debit,
    Transfer,
}

impl EntryKind {
    pub fn as_str(self) -> &'static str {
        match self {
            EntryKind::Credit => "credit",
            EntryKind::Debit => "debit",
            EntryKind::Transfer => "transfer",
        }
    }

    fn parse(text: &str) -> Option<Self> {
        match text {
            "credit" => Some(EntryKind::Credit),
            "debit" => Some(EntryKind::Debit),
            "transfer" => Some(EntryKind::Transfer),
            _ => None,
        }
    }
}

/// One row of `ledger_entries`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LedgerEntry {
    pub id: i64,
    /// The account whose balance changed.
    pub owner: String,
    /// Plus for a credit, minus for a debit.
    pub amount: i64,
    /// The owner's balance after this entry.
    pub balance_after: i64,
    pub kind: EntryKind,
    /// The other side: an account's address or a service's name.
    pub counterparty_account: String,
    /// The server the other side is on.
    pub counterparty_server: String,
    /// Who asked for the change.
    pub caller: String,
    pub reference: String,
    pub note: String,
    /// Milliseconds since the epoch.
    pub created_at: i64,
}

/// What a change does.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ChangeKind {
    /// Adds `amount` to the owner's balance.
    Credit,
    /// Takes `amount` from the owner's balance. With `up_to`, takes what
    /// is there when the balance is smaller (and nothing when it is
    /// empty) instead of failing.
    Debit { up_to: bool },
    /// Takes `amount` from the owner's balance and adds it to `to`'s.
    Transfer { to: String },
}

/// A change to make.
#[derive(Debug, Clone)]
pub struct Change {
    pub kind: ChangeKind,
    /// The account credited or debited; the sender of a transfer.
    pub owner: String,
    /// More than zero.
    pub amount: i64,
    /// The other side of a credit or debit (a transfer names its own).
    pub counterparty_account: String,
    pub counterparty_server: String,
    pub caller: String,
    pub reference: String,
    pub note: String,
    /// Milliseconds since the epoch.
    pub at: i64,
    /// Whether a debit may take a balance below zero.
    pub allow_negative: bool,
}

/// A change that was made, or the earlier one a repeated request named.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Applied {
    /// The entries: one, two for a transfer (the sender's first), none
    /// for a debit `up_to` of an empty balance.
    pub entries: Vec<LedgerEntry>,
    /// Whether this is the answer to a repeated request: nothing was
    /// written now.
    pub replayed: bool,
}

/// Why a change was not made. Nothing was written.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Refusal {
    /// The balance is too small for the debit.
    Insufficient { balance: i64 },
    /// There is no such account on this server.
    NoAccount(String),
    /// The caller used this reference before, for a different request.
    ReferenceReused,
    /// The balance would not fit in 64 bits.
    Overflow,
    /// The request makes no sense (for example a transfer to oneself).
    Invalid(String),
}

/// What [`LedgerStore::audit`] found.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Audit {
    /// Accounts with a balance row or an entry.
    pub accounts: u64,
    pub entries: u64,
    /// One line per thing that is wrong; empty when the ledger is sound.
    pub problems: Vec<String>,
}

/// The ledger tables; cheap to clone.
#[derive(Debug, Clone)]
pub struct LedgerStore {
    db: Database,
}

const ENTRY_COLUMNS: &str = "id, owner, amount, balance_after, kind, counterparty_account, \
                             counterparty_server, caller, reference, note, created_at";

fn entry_of(row: &rusqlite::Row<'_>) -> rusqlite::Result<LedgerEntry> {
    let kind: String = row.get(4)?;
    Ok(LedgerEntry {
        id: row.get(0)?,
        owner: row.get(1)?,
        amount: row.get(2)?,
        balance_after: row.get(3)?,
        kind: EntryKind::parse(&kind).ok_or_else(|| {
            rusqlite::Error::FromSqlConversionFailure(
                4,
                rusqlite::types::Type::Text,
                format!("unknown ledger entry kind '{kind}'").into(),
            )
        })?,
        counterparty_account: row.get(5)?,
        counterparty_server: row.get(6)?,
        caller: row.get(7)?,
        reference: row.get(8)?,
        note: row.get(9)?,
        created_at: row.get(10)?,
    })
}

fn balance_of(conn: &Connection, owner: &str) -> Result<Option<i64>, StorageError> {
    Ok(conn
        .prepare_cached("SELECT balance FROM balances WHERE owner = ?1")?
        .query_row([owner], |row| row.get(0))
        .optional()?)
}

fn has_account(conn: &Connection, address: &str) -> Result<bool, StorageError> {
    Ok(conn
        .prepare_cached("SELECT 1 FROM accounts WHERE address = ?1")?
        .query_row([address], |_| Ok(()))
        .optional()?
        .is_some())
}

/// Writes one entry and sets the owner's balance to `balance_after`.
#[allow(clippy::too_many_arguments)]
fn post(
    conn: &Connection,
    change: &Change,
    kind: EntryKind,
    owner: &str,
    amount: i64,
    balance_after: i64,
    counterparty: (&str, &str),
) -> Result<LedgerEntry, StorageError> {
    conn.prepare_cached(
        "INSERT INTO balances (owner, balance, created_at) VALUES (?1, ?2, ?3) \
         ON CONFLICT (owner) DO UPDATE SET balance = excluded.balance",
    )?
    .execute(params![owner, balance_after, change.at])?;
    conn.prepare_cached(
        "INSERT INTO ledger_entries (owner, amount, balance_after, kind, \
         counterparty_account, counterparty_server, caller, reference, note, created_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
    )?
    .execute(params![
        owner,
        amount,
        balance_after,
        kind.as_str(),
        counterparty.0,
        counterparty.1,
        change.caller,
        change.reference,
        change.note,
        change.at
    ])?;
    Ok(LedgerEntry {
        id: conn.last_insert_rowid(),
        owner: owner.to_owned(),
        amount,
        balance_after,
        kind,
        counterparty_account: counterparty.0.to_owned(),
        counterparty_server: counterparty.1.to_owned(),
        caller: change.caller.clone(),
        reference: change.reference.clone(),
        note: change.note.clone(),
        created_at: change.at,
    })
}

/// Whether `entries`, written for an earlier request with the same
/// caller and reference, are what `change` asks for.
fn same_request(change: &Change, entries: &[LedgerEntry]) -> bool {
    match (&change.kind, entries) {
        (ChangeKind::Credit, [entry]) => {
            entry.kind == EntryKind::Credit
                && entry.owner == change.owner
                && entry.amount == change.amount
        }
        (ChangeKind::Debit { up_to }, [entry]) => {
            entry.kind == EntryKind::Debit
                && entry.owner == change.owner
                && (entry.amount == -change.amount || (*up_to && -entry.amount <= change.amount))
        }
        (ChangeKind::Transfer { to }, [out, into]) => {
            out.kind == EntryKind::Transfer
                && into.kind == EntryKind::Transfer
                && out.owner == change.owner
                && into.owner == *to
                && out.amount == -change.amount
                && into.amount == change.amount
        }
        _ => false,
    }
}

/// Makes `change` on the writer's connection. Checks everything before it
/// writes anything; an error after the first write rolls the job back.
fn apply(conn: &Connection, change: &Change) -> Result<Result<Applied, Refusal>, StorageError> {
    if change.amount <= 0 {
        return Ok(Err(Refusal::Invalid(
            "the amount must be more than zero".to_owned(),
        )));
    }
    if change.reference.is_empty() || change.caller.is_empty() {
        return Ok(Err(Refusal::Invalid("a reference is needed".to_owned())));
    }
    let earlier = conn
        .prepare_cached(&format!(
            "SELECT {ENTRY_COLUMNS} FROM ledger_entries \
             WHERE caller = ?1 AND reference = ?2 ORDER BY id"
        ))?
        .query_map(params![change.caller, change.reference], entry_of)?
        .collect::<Result<Vec<_>, _>>()?;
    if !earlier.is_empty() {
        return Ok(if same_request(change, &earlier) {
            Ok(Applied {
                entries: earlier,
                replayed: true,
            })
        } else {
            Err(Refusal::ReferenceReused)
        });
    }
    if !has_account(conn, &change.owner)? {
        return Ok(Err(Refusal::NoAccount(change.owner.clone())));
    }
    let balance = balance_of(conn, &change.owner)?.unwrap_or(0);
    let counterparty = (
        change.counterparty_account.as_str(),
        change.counterparty_server.as_str(),
    );
    match &change.kind {
        ChangeKind::Credit => {
            let Some(after) = balance.checked_add(change.amount) else {
                return Ok(Err(Refusal::Overflow));
            };
            let entry = post(
                conn,
                change,
                EntryKind::Credit,
                &change.owner,
                change.amount,
                after,
                counterparty,
            )?;
            Ok(Ok(Applied {
                entries: vec![entry],
                replayed: false,
            }))
        }
        ChangeKind::Debit { up_to } => {
            let mut amount = change.amount;
            if !change.allow_negative && balance < amount {
                if !*up_to {
                    return Ok(Err(Refusal::Insufficient { balance }));
                }
                amount = balance.max(0);
                if amount == 0 {
                    return Ok(Ok(Applied {
                        entries: Vec::new(),
                        replayed: false,
                    }));
                }
            }
            let Some(after) = balance.checked_sub(amount) else {
                return Ok(Err(Refusal::Overflow));
            };
            let entry = post(
                conn,
                change,
                EntryKind::Debit,
                &change.owner,
                -amount,
                after,
                counterparty,
            )?;
            Ok(Ok(Applied {
                entries: vec![entry],
                replayed: false,
            }))
        }
        ChangeKind::Transfer { to } => {
            if *to == change.owner {
                return Ok(Err(Refusal::Invalid(
                    "a transfer needs two different accounts".to_owned(),
                )));
            }
            if !has_account(conn, to)? {
                return Ok(Err(Refusal::NoAccount(to.clone())));
            }
            if !change.allow_negative && balance < change.amount {
                return Ok(Err(Refusal::Insufficient { balance }));
            }
            let to_balance = balance_of(conn, to)?.unwrap_or(0);
            let (Some(after), Some(to_after)) = (
                balance.checked_sub(change.amount),
                to_balance.checked_add(change.amount),
            ) else {
                return Ok(Err(Refusal::Overflow));
            };
            let server = change.counterparty_server.as_str();
            let out = post(
                conn,
                change,
                EntryKind::Transfer,
                &change.owner,
                -change.amount,
                after,
                (to, server),
            )?;
            let into = post(
                conn,
                change,
                EntryKind::Transfer,
                to,
                change.amount,
                to_after,
                (&change.owner, server),
            )?;
            Ok(Ok(Applied {
                entries: vec![out, into],
                replayed: false,
            }))
        }
    }
}

impl LedgerStore {
    pub(crate) fn new(db: Database) -> Self {
        LedgerStore { db }
    }

    /// Makes a change: all of it or, with a [`Refusal`] or an error,
    /// none of it.
    pub async fn apply(&self, change: Change) -> Result<Result<Applied, Refusal>, StorageError> {
        self.db.write(move |conn| apply(conn, &change)).await
    }

    /// What `owner` holds; zero without a balance row.
    pub async fn balance(&self, owner: &str) -> Result<i64, StorageError> {
        let owner = owner.to_owned();
        self.db
            .read(move |conn| Ok(balance_of(conn, &owner)?.unwrap_or(0)))
            .await
    }

    /// The entries of `owner`, newest first: those with an id below
    /// `before` (all when `None`), at most `limit`.
    pub async fn entries(
        &self,
        owner: &str,
        before: Option<i64>,
        limit: usize,
    ) -> Result<Vec<LedgerEntry>, StorageError> {
        let owner = owner.to_owned();
        let limit = i64::try_from(limit).unwrap_or(i64::MAX);
        self.db
            .read(move |conn| {
                Ok(conn
                    .prepare_cached(&format!(
                        "SELECT {ENTRY_COLUMNS} FROM ledger_entries \
                         WHERE owner = ?1 AND id < ?2 ORDER BY id DESC LIMIT ?3"
                    ))?
                    .query_map(params![owner, before.unwrap_or(i64::MAX), limit], entry_of)?
                    .collect::<Result<Vec<_>, _>>()?)
            })
            .await
    }

    /// The newest entry of `caller` whose reference starts with `prefix`.
    pub async fn latest_with_prefix(
        &self,
        caller: &str,
        prefix: &str,
    ) -> Result<Option<LedgerEntry>, StorageError> {
        let caller = caller.to_owned();
        let prefix = prefix.to_owned();
        // Text compares byte by byte: everything that starts with the
        // prefix sorts below the prefix followed by the last character.
        let end = format!("{prefix}{}", char::MAX);
        self.db
            .read(move |conn| {
                Ok(conn
                    .prepare_cached(&format!(
                        "SELECT {ENTRY_COLUMNS} FROM ledger_entries \
                         WHERE caller = ?1 AND reference >= ?2 AND reference < ?3 \
                         ORDER BY id DESC LIMIT 1"
                    ))?
                    .query_row(params![caller, prefix, end], entry_of)
                    .optional()?)
            })
            .await
    }

    /// Checks the whole ledger: for every account the amounts of its
    /// entries add up, entry by entry, to the balance each one records and
    /// in the end to its balance row; and a transfer's two entries cancel
    /// out.
    pub async fn audit(&self, allow_negative: bool) -> Result<Audit, StorageError> {
        self.db
            .read(move |conn| {
                let mut audit = Audit::default();
                let mut sums: std::collections::BTreeMap<String, i64> = Default::default();
                let mut statement = conn.prepare(
                    "SELECT id, owner, amount, balance_after FROM ledger_entries ORDER BY id",
                )?;
                let mut rows = statement.query([])?;
                while let Some(row) = rows.next()? {
                    let (id, owner, amount, after): (i64, String, i64, i64) =
                        (row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?);
                    audit.entries += 1;
                    let sum = sums.entry(owner.clone()).or_insert(0);
                    *sum = sum.saturating_add(amount);
                    if *sum != after {
                        audit.problems.push(format!(
                            "{owner}: entry {id} records a balance of {after}, but the entries \
                             up to it add up to {sum}"
                        ));
                        // Report each break once.
                        *sum = after;
                    }
                    if after < 0 && !allow_negative {
                        audit
                            .problems
                            .push(format!("{owner}: entry {id} leaves a negative balance"));
                    }
                }
                let mut statement = conn.prepare("SELECT owner, balance FROM balances")?;
                let mut rows = statement.query([])?;
                let mut seen = std::collections::BTreeSet::new();
                while let Some(row) = rows.next()? {
                    let (owner, balance): (String, i64) = (row.get(0)?, row.get(1)?);
                    let sum = sums.get(&owner).copied().unwrap_or(0);
                    if sum != balance {
                        audit.problems.push(format!(
                            "{owner}: the balance is {balance}, but the entries add up to {sum}"
                        ));
                    }
                    seen.insert(owner);
                }
                for owner in sums.keys() {
                    if !seen.contains(owner) {
                        audit
                            .problems
                            .push(format!("{owner}: has entries but no balance row"));
                    }
                }
                audit.accounts = sums
                    .keys()
                    .chain(seen.iter())
                    .collect::<std::collections::BTreeSet<_>>()
                    .len() as u64;
                let mut statement = conn.prepare(
                    "SELECT caller, reference, COUNT(*), SUM(amount) FROM ledger_entries \
                     WHERE kind = 'transfer' GROUP BY caller, reference \
                     HAVING COUNT(*) <> 2 OR SUM(amount) <> 0",
                )?;
                let mut rows = statement.query([])?;
                while let Some(row) = rows.next()? {
                    let (caller, reference): (String, String) = (row.get(0)?, row.get(1)?);
                    audit.problems.push(format!(
                        "the transfer '{reference}' of {caller} does not have two entries that \
                         cancel out"
                    ));
                }
                Ok(audit)
            })
            .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::DatabaseOptions;
    use crate::storage::migrations::{MIGRATIONS, SCHEMA_VERSION};

    const ALICE: &str = "alice@example.com";
    const BOB: &str = "bob@example.com";

    async fn open(dir: &tempfile::TempDir) -> Database {
        let db = Database::open(dir.path().join("test.db"), DatabaseOptions::default()).unwrap();
        db.write(|conn| {
            for address in [ALICE, BOB, "carol@example.com"] {
                conn.execute(
                    "INSERT OR IGNORE INTO accounts (address, kind) VALUES (?1, 'human')",
                    [address],
                )?;
            }
            Ok(())
        })
        .await
        .unwrap();
        db
    }

    fn change(kind: ChangeKind, owner: &str, amount: i64, reference: &str) -> Change {
        Change {
            kind,
            owner: owner.to_owned(),
            amount,
            counterparty_account: "test".to_owned(),
            counterparty_server: "example.com".to_owned(),
            caller: "node".to_owned(),
            reference: reference.to_owned(),
            note: String::new(),
            at: 1000,
            allow_negative: false,
        }
    }

    async fn assert_sound(store: &LedgerStore) {
        let audit = store.audit(false).await.unwrap();
        assert!(audit.problems.is_empty(), "{:?}", audit.problems);
    }

    #[tokio::test]
    async fn credits_and_debits_keep_entries_and_balance_together() {
        let dir = tempfile::tempdir().unwrap();
        let db = open(&dir).await;
        let store = db.ledger_store();
        assert_eq!(store.balance(ALICE).await.unwrap(), 0);
        let credited = store
            .apply(change(ChangeKind::Credit, ALICE, 10, "c1"))
            .await
            .unwrap()
            .unwrap();
        assert!(!credited.replayed);
        assert_eq!(credited.entries[0].amount, 10);
        assert_eq!(credited.entries[0].balance_after, 10);
        let debited = store
            .apply(change(ChangeKind::Debit { up_to: false }, ALICE, 4, "d1"))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(debited.entries[0].amount, -4);
        assert_eq!(debited.entries[0].balance_after, 6);
        assert_eq!(store.balance(ALICE).await.unwrap(), 6);
        // Too much: refused, nothing written.
        assert_eq!(
            store
                .apply(change(ChangeKind::Debit { up_to: false }, ALICE, 7, "d2"))
                .await
                .unwrap(),
            Err(Refusal::Insufficient { balance: 6 })
        );
        assert_eq!(store.entries(ALICE, None, 10).await.unwrap().len(), 2);
        // The same with `up_to` takes what is there, then nothing.
        let rest = store
            .apply(change(ChangeKind::Debit { up_to: true }, ALICE, 7, "d3"))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(rest.entries[0].amount, -6);
        let nothing = store
            .apply(change(ChangeKind::Debit { up_to: true }, ALICE, 7, "d4"))
            .await
            .unwrap()
            .unwrap();
        assert!(nothing.entries.is_empty());
        assert_eq!(store.balance(ALICE).await.unwrap(), 0);
        assert_sound(&store).await;
        db.close().await;
    }

    #[tokio::test]
    async fn bad_requests_and_unknown_accounts_are_refused() {
        let dir = tempfile::tempdir().unwrap();
        let db = open(&dir).await;
        let store = db.ledger_store();
        for amount in [0, -5] {
            assert!(matches!(
                store
                    .apply(change(ChangeKind::Credit, ALICE, amount, "r"))
                    .await
                    .unwrap(),
                Err(Refusal::Invalid(_))
            ));
        }
        assert!(matches!(
            store
                .apply(change(ChangeKind::Credit, ALICE, 1, ""))
                .await
                .unwrap(),
            Err(Refusal::Invalid(_))
        ));
        assert_eq!(
            store
                .apply(change(ChangeKind::Credit, "nobody@example.com", 1, "r"))
                .await
                .unwrap(),
            Err(Refusal::NoAccount("nobody@example.com".to_owned()))
        );
        store
            .apply(change(ChangeKind::Credit, ALICE, 5, "c"))
            .await
            .unwrap()
            .unwrap();
        let to = |to: &str| ChangeKind::Transfer { to: to.to_owned() };
        assert!(matches!(
            store
                .apply(change(to(ALICE), ALICE, 1, "t1"))
                .await
                .unwrap(),
            Err(Refusal::Invalid(_))
        ));
        assert_eq!(
            store
                .apply(change(to("nobody@example.com"), ALICE, 1, "t2"))
                .await
                .unwrap(),
            Err(Refusal::NoAccount("nobody@example.com".to_owned()))
        );
        assert_eq!(
            store.apply(change(to(BOB), ALICE, 6, "t3")).await.unwrap(),
            Err(Refusal::Insufficient { balance: 5 })
        );
        // A credit that would not fit.
        store
            .apply(change(ChangeKind::Credit, BOB, i64::MAX, "big"))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            store
                .apply(change(ChangeKind::Credit, BOB, 1, "more"))
                .await
                .unwrap(),
            Err(Refusal::Overflow)
        );
        assert_eq!(
            store.apply(change(to(BOB), ALICE, 1, "t4")).await.unwrap(),
            Err(Refusal::Overflow)
        );
        assert_eq!(store.balance(ALICE).await.unwrap(), 5);
        assert_eq!(store.entries(ALICE, None, 10).await.unwrap().len(), 1);
        assert_sound(&store).await;
        db.close().await;
    }

    #[tokio::test]
    async fn a_repeated_request_changes_nothing_and_answers_the_same() {
        let dir = tempfile::tempdir().unwrap();
        let db = open(&dir).await;
        let store = db.ledger_store();
        let first = store
            .apply(change(ChangeKind::Credit, ALICE, 10, "pay-1"))
            .await
            .unwrap()
            .unwrap();
        let mut again = change(ChangeKind::Credit, ALICE, 10, "pay-1");
        again.at = 9999;
        let second = store.apply(again).await.unwrap().unwrap();
        assert!(second.replayed);
        assert_eq!(second.entries, first.entries);
        assert_eq!(store.balance(ALICE).await.unwrap(), 10);
        // The same reference for something else is a mistake of the caller.
        for other in [
            change(ChangeKind::Credit, ALICE, 11, "pay-1"),
            change(ChangeKind::Credit, BOB, 10, "pay-1"),
            change(ChangeKind::Debit { up_to: false }, ALICE, 10, "pay-1"),
            change(
                ChangeKind::Transfer { to: BOB.to_owned() },
                ALICE,
                10,
                "pay-1",
            ),
        ] {
            assert_eq!(
                store.apply(other).await.unwrap(),
                Err(Refusal::ReferenceReused)
            );
        }
        // References are per caller.
        let mut other_caller = change(ChangeKind::Credit, ALICE, 10, "pay-1");
        other_caller.caller = "service:shop".to_owned();
        assert!(!store.apply(other_caller).await.unwrap().unwrap().replayed);
        assert_eq!(store.balance(ALICE).await.unwrap(), 20);
        // A repeated transfer and a repeated debit.
        let transfer = || {
            change(
                ChangeKind::Transfer { to: BOB.to_owned() },
                ALICE,
                7,
                "task-1",
            )
        };
        let first = store.apply(transfer()).await.unwrap().unwrap();
        let second = store.apply(transfer()).await.unwrap().unwrap();
        assert!(second.replayed && second.entries == first.entries);
        let debit = || change(ChangeKind::Debit { up_to: false }, ALICE, 13, "use-1");
        store.apply(debit()).await.unwrap().unwrap();
        // The balance is empty now; the repeat still answers as the first.
        assert!(store.apply(debit()).await.unwrap().unwrap().replayed);
        assert_eq!(store.balance(ALICE).await.unwrap(), 0);
        assert_eq!(store.balance(BOB).await.unwrap(), 7);
        assert_sound(&store).await;
        db.close().await;
    }

    #[tokio::test]
    async fn a_transfer_is_two_entries_or_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let db = open(&dir).await;
        let store = db.ledger_store();
        store
            .apply(change(ChangeKind::Credit, ALICE, 10, "c"))
            .await
            .unwrap()
            .unwrap();
        let moved = store
            .apply(change(
                ChangeKind::Transfer { to: BOB.to_owned() },
                ALICE,
                4,
                "t1",
            ))
            .await
            .unwrap()
            .unwrap();
        let [out, into] = &moved.entries[..] else {
            panic!("two entries");
        };
        assert_eq!(
            (out.owner.as_str(), out.amount, out.balance_after),
            (ALICE, -4, 6)
        );
        assert_eq!(
            (into.owner.as_str(), into.amount, into.balance_after),
            (BOB, 4, 4)
        );
        assert_eq!(out.counterparty_account, BOB);
        assert_eq!(into.counterparty_account, ALICE);
        assert_eq!(out.counterparty_server, "example.com");
        // The second entry fails to be written: the first is undone.
        db.write(|conn| {
            conn.execute_batch(
                "CREATE TRIGGER break_bob BEFORE INSERT ON ledger_entries \
                 WHEN NEW.owner = 'bob@example.com' \
                 BEGIN SELECT RAISE(ABORT, 'broken on purpose'); END;",
            )?;
            Ok(())
        })
        .await
        .unwrap();
        let failed = store
            .apply(change(
                ChangeKind::Transfer { to: BOB.to_owned() },
                ALICE,
                5,
                "t2",
            ))
            .await;
        assert!(matches!(failed, Err(StorageError::Sqlite(_))), "{failed:?}");
        assert_eq!(store.balance(ALICE).await.unwrap(), 6);
        assert_eq!(store.balance(BOB).await.unwrap(), 4);
        assert_eq!(store.entries(ALICE, None, 10).await.unwrap().len(), 2);
        db.write(|conn| Ok(conn.execute_batch("DROP TRIGGER break_bob")?))
            .await
            .unwrap();
        // The reference was not used up by the failure.
        let retried = store
            .apply(change(
                ChangeKind::Transfer { to: BOB.to_owned() },
                ALICE,
                5,
                "t2",
            ))
            .await
            .unwrap()
            .unwrap();
        assert!(!retried.replayed);
        assert_eq!(store.balance(ALICE).await.unwrap(), 1);
        assert_eq!(store.balance(BOB).await.unwrap(), 9);
        assert_sound(&store).await;
        db.close().await;
    }

    #[tokio::test]
    async fn entries_cannot_be_changed_or_deleted() {
        let dir = tempfile::tempdir().unwrap();
        let db = open(&dir).await;
        let store = db.ledger_store();
        store
            .apply(change(ChangeKind::Credit, ALICE, 10, "c"))
            .await
            .unwrap()
            .unwrap();
        for sql in [
            "UPDATE ledger_entries SET amount = 1000",
            "DELETE FROM ledger_entries",
        ] {
            let result = db.write(move |conn| Ok(conn.execute(sql, [])?)).await;
            assert!(matches!(result, Err(StorageError::Sqlite(_))), "{sql}");
        }
        assert_eq!(store.entries(ALICE, None, 10).await.unwrap()[0].amount, 10);
        db.close().await;
    }

    #[tokio::test]
    async fn negative_balances_only_when_allowed() {
        let dir = tempfile::tempdir().unwrap();
        let db = open(&dir).await;
        let store = db.ledger_store();
        let mut debit = change(ChangeKind::Debit { up_to: false }, ALICE, 3, "d");
        assert_eq!(
            store.apply(debit.clone()).await.unwrap(),
            Err(Refusal::Insufficient { balance: 0 })
        );
        debit.allow_negative = true;
        let applied = store.apply(debit).await.unwrap().unwrap();
        assert_eq!(applied.entries[0].balance_after, -3);
        assert!(store.audit(true).await.unwrap().problems.is_empty());
        assert_eq!(store.audit(false).await.unwrap().problems.len(), 1);
        db.close().await;
    }

    #[tokio::test]
    async fn entries_are_paged_newest_first_and_found_by_prefix() {
        let dir = tempfile::tempdir().unwrap();
        let db = open(&dir).await;
        let store = db.ledger_store();
        for n in 0..25 {
            store
                .apply(change(ChangeKind::Credit, ALICE, 1, &format!("job:a:{n}")))
                .await
                .unwrap()
                .unwrap();
        }
        store
            .apply(change(ChangeKind::Credit, BOB, 1, "job:b:0"))
            .await
            .unwrap()
            .unwrap();
        let first = store.entries(ALICE, None, 10).await.unwrap();
        assert_eq!(first.len(), 10);
        assert_eq!(first[0].balance_after, 25);
        let second = store.entries(ALICE, Some(first[9].id), 10).await.unwrap();
        assert_eq!(second[0].balance_after, 15);
        let third = store.entries(ALICE, Some(second[9].id), 10).await.unwrap();
        assert_eq!(third.len(), 5);
        assert!(third.iter().all(|entry| entry.owner == ALICE));
        let latest = store.latest_with_prefix("node", "job:a:").await.unwrap();
        assert_eq!(latest.unwrap().reference, "job:a:24");
        assert!(
            store
                .latest_with_prefix("node", "job:c:")
                .await
                .unwrap()
                .is_none()
        );
        // A prefix is text, not a pattern.
        assert!(
            store
                .latest_with_prefix("node", "job:%:")
                .await
                .unwrap()
                .is_none()
        );
        db.close().await;
    }

    #[tokio::test]
    async fn the_audit_finds_a_balance_that_does_not_match() {
        let dir = tempfile::tempdir().unwrap();
        let db = open(&dir).await;
        let store = db.ledger_store();
        store
            .apply(change(ChangeKind::Credit, ALICE, 10, "c"))
            .await
            .unwrap()
            .unwrap();
        let audit = store.audit(false).await.unwrap();
        assert_eq!((audit.accounts, audit.entries), (1, 1));
        assert!(audit.problems.is_empty());
        db.write(|conn| {
            conn.execute("UPDATE balances SET balance = 11", [])?;
            conn.execute(
                "INSERT INTO balances (owner, balance, created_at) VALUES ('bob@example.com', 5, 0)",
                [],
            )?;
            Ok(())
        })
        .await
        .unwrap();
        let audit = store.audit(false).await.unwrap();
        assert_eq!(audit.problems.len(), 2, "{:?}", audit.problems);
        assert_eq!(audit.accounts, 2);
        db.close().await;
    }

    /// A small generator of test numbers (xorshift): the same run every
    /// time.
    struct Numbers(u64);

    impl Numbers {
        fn next(&mut self, below: u64) -> u64 {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            self.0 % below
        }
    }

    #[tokio::test]
    async fn random_changes_keep_the_sum_of_entries_equal_to_the_balance() {
        let dir = tempfile::tempdir().unwrap();
        let db = open(&dir).await;
        let store = db.ledger_store();
        let accounts = [ALICE, BOB, "carol@example.com"];
        for seed in [1u64, 0x9E37_79B9_7F4A_7C15, 42] {
            let mut numbers = Numbers(seed);
            // What the balances should be, kept beside the ledger.
            let mut expected = std::collections::HashMap::new();
            for account in accounts {
                expected.insert(account, store.balance(account).await.unwrap());
            }
            let mut total: i64 = expected.values().sum();
            for step in 0..400 {
                let owner = accounts[numbers.next(3) as usize];
                let other = accounts[numbers.next(3) as usize];
                let amount = numbers.next(50) as i64 + 1;
                // Now and then a reference is used a second time.
                let reference = if numbers.next(8) == 0 && step > 0 {
                    format!("{seed}:{}", numbers.next(step))
                } else {
                    format!("{seed}:{step}")
                };
                let kind = match numbers.next(4) {
                    0 => ChangeKind::Credit,
                    1 => ChangeKind::Debit { up_to: false },
                    2 => ChangeKind::Debit { up_to: true },
                    _ => ChangeKind::Transfer {
                        to: other.to_owned(),
                    },
                };
                let applied = store
                    .apply(change(kind, owner, amount, &reference))
                    .await
                    .unwrap();
                if let Ok(applied) = applied
                    && !applied.replayed
                {
                    for entry in &applied.entries {
                        *expected.get_mut(entry.owner.as_str()).unwrap() += entry.amount;
                        if entry.kind != EntryKind::Transfer {
                            total += entry.amount;
                        }
                    }
                }
                if step % 50 == 0 {
                    assert_sound(&store).await;
                }
            }
            assert_sound(&store).await;
            let mut sum = 0;
            for account in accounts {
                let balance = store.balance(account).await.unwrap();
                assert_eq!(balance, expected[account], "{account}");
                assert!(balance >= 0);
                let entries = store.entries(account, None, 10_000).await.unwrap();
                assert_eq!(entries.iter().map(|e| e.amount).sum::<i64>(), balance);
                sum += balance;
            }
            // Transfers move, they neither make nor lose anything.
            assert_eq!(sum, total);
        }
        db.close().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn concurrent_debits_cannot_overdraw() {
        let dir = tempfile::tempdir().unwrap();
        let db = open(&dir).await;
        let store = db.ledger_store();
        store
            .apply(change(ChangeKind::Credit, ALICE, 100, "c"))
            .await
            .unwrap()
            .unwrap();
        let mut tasks = Vec::new();
        for n in 0..64 {
            let store = store.clone();
            tasks.push(tokio::spawn(async move {
                let kind = if n % 2 == 0 {
                    ChangeKind::Debit { up_to: false }
                } else {
                    ChangeKind::Transfer { to: BOB.to_owned() }
                };
                store
                    .apply(change(kind, ALICE, 7, &format!("spend-{n}")))
                    .await
                    .unwrap()
                    .is_ok()
            }));
        }
        let mut done = 0;
        for task in tasks {
            if task.await.unwrap() {
                done += 1;
            }
        }
        // 100 / 7: fourteen fit, the rest are refused.
        assert_eq!(done, 14);
        assert_eq!(store.balance(ALICE).await.unwrap(), 2);
        assert_sound(&store).await;
        db.close().await;
    }

    #[test]
    fn a_database_of_the_previous_version_gets_the_ledger_tables() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("old.db");
        let ledger = MIGRATIONS
            .iter()
            .position(|migration| migration.name.starts_with("ledger:"))
            .expect("the ledger migration");
        {
            let conn = Connection::open(&path).unwrap();
            for migration in &MIGRATIONS[..ledger] {
                conn.execute_batch(migration.sql).unwrap();
            }
            conn.pragma_update(None, "user_version", ledger as u32)
                .unwrap();
            conn.execute(
                "INSERT INTO accounts (address, kind) VALUES (?1, 'human')",
                [ALICE],
            )
            .unwrap();
            let tables: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE name IN ('balances', 'ledger_entries')",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(tables, 0);
        }
        let runtime = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        runtime.block_on(async {
            let db = Database::open(&path, DatabaseOptions::default()).unwrap();
            assert_eq!(db.schema_version().await.unwrap(), SCHEMA_VERSION);
            let store = db.ledger_store();
            // What was there stays, and the ledger starts empty.
            assert_eq!(store.balance(ALICE).await.unwrap(), 0);
            assert_eq!(store.audit(false).await.unwrap(), Audit::default());
            store
                .apply(change(ChangeKind::Credit, ALICE, 3, "c"))
                .await
                .unwrap()
                .unwrap();
            assert_eq!(store.balance(ALICE).await.unwrap(), 3);
            db.close().await;
        });
    }
}

//! The ledger: what each account holds on this server (`[ledger]`, see
//! `docs/ledger.md`). Off by default.
//!
//! A balance is a whole number of the server's smallest unit; the unit
//! has no name in code. Balances change in three ways only, never from a
//! client's session: code in the node (the built-in agents), trusted
//! services holding a token (`/ledger/service/...`), and the operator's
//! command line. Every change is one [`LedgerStore`] transaction and
//! carries the caller's reference, so a repeated request changes nothing.
//!
//! In device mode the owner switches the ledger on and off in the
//! settings; the switch is kept in the database (`meta`).

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};

use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use thiserror::Error;

use crate::clock::Clock;
use crate::config::{AgentPricing, Config, LedgerConfig, LedgerScope, MIN_SERVICE_TOKEN_CHARS};
use crate::storage::{
    Applied, Audit, Change, ChangeKind, Database, LedgerEntry, LedgerStore, Refusal, StorageError,
};

/// The meta key of device mode's switch: `1` or `0`.
pub const META_ENABLED: &str = "ledger_enabled";

/// The caller recorded for changes made by code in the node.
pub const CALLER_NODE: &str = "node";

/// The caller recorded for changes made on the command line.
pub const CALLER_OPERATOR: &str = "operator";

/// The longest reference, in characters.
pub const MAX_REFERENCE_CHARS: usize = 200;

/// The longest note, in characters.
pub const MAX_NOTE_CHARS: usize = 500;

/// Why the ledger did not do something.
#[derive(Debug, Error)]
pub enum LedgerError {
    /// The ledger is off.
    #[error("the ledger is off")]
    Off,
    #[error("the balance is too low")]
    Insufficient { balance: i64 },
    #[error("there is no account {0} on this server")]
    NoAccount(String),
    #[error("this reference was used for a different request")]
    ReferenceReused,
    #[error("the balance would be too large")]
    Overflow,
    #[error("{0}")]
    Invalid(String),
    #[error(transparent)]
    Storage(#[from] StorageError),
}

impl From<Refusal> for LedgerError {
    fn from(refusal: Refusal) -> Self {
        match refusal {
            Refusal::Insufficient { balance } => LedgerError::Insufficient { balance },
            Refusal::NoAccount(address) => LedgerError::NoAccount(address),
            Refusal::ReferenceReused => LedgerError::ReferenceReused,
            Refusal::Overflow => LedgerError::Overflow,
            Refusal::Invalid(message) => LedgerError::Invalid(message),
        }
    }
}

/// A trusted service, as authenticated by its token.
#[derive(Clone)]
pub struct Service {
    pub name: String,
    scopes: Vec<LedgerScope>,
    /// SHA-256 of the token; the token itself is not kept.
    token_hash: [u8; 32],
}

impl std::fmt::Debug for Service {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Service")
            .field("name", &self.name)
            .field("scopes", &self.scopes)
            .finish_non_exhaustive()
    }
}

impl Service {
    pub fn may(&self, scope: LedgerScope) -> bool {
        self.scopes.contains(&scope)
    }

    /// The caller recorded for this service's changes.
    pub fn caller(&self) -> String {
        format!("service:{}", self.name)
    }
}

/// The other side of a credit or debit: an account's address or a
/// service's name, and the server it is on.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Counterparty {
    pub account: String,
    pub server: String,
}

struct Inner {
    store: LedgerStore,
    db: Database,
    config: LedgerConfig,
    domain: String,
    device: bool,
    on: AtomicBool,
    services: OnceLock<Vec<Service>>,
    clock: Arc<dyn Clock>,
}

/// The ledger of this server; cheap to clone.
#[derive(Clone)]
pub struct Ledger(Arc<Inner>);

impl std::fmt::Debug for Ledger {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Ledger")
            .field("enabled", &self.enabled())
            .finish_non_exhaustive()
    }
}

fn check_text(what: &str, text: &str, most: usize) -> Result<(), LedgerError> {
    if text.chars().count() > most {
        return Err(LedgerError::Invalid(format!(
            "the {what} is longer than {most} characters"
        )));
    }
    if text.chars().any(char::is_control) {
        return Err(LedgerError::Invalid(format!(
            "the {what} holds control characters"
        )));
    }
    Ok(())
}

impl Ledger {
    /// The ledger on `db` as `config` sets it up. Reads nothing yet: see
    /// [`Ledger::start`].
    pub fn new(db: &Database, config: &Config, clock: Arc<dyn Clock>) -> Self {
        Ledger(Arc::new(Inner {
            store: db.ledger_store(),
            db: db.clone(),
            config: config.ledger.clone(),
            domain: config.domain.clone(),
            device: config.is_device(),
            on: AtomicBool::new(config.ledger.enabled),
            services: OnceLock::new(),
            clock,
        }))
    }

    /// Device mode: reads the owner's switch, which wins over the
    /// configuration once it was set.
    pub async fn load_switch(&self) -> Result<(), StorageError> {
        if self.0.device
            && let Some(stored) = self.0.db.meta(META_ENABLED).await?
        {
            self.0.on.store(stored == "1", Ordering::SeqCst);
        }
        Ok(())
    }

    /// Reads the switch and, where the ledger can be on, the tokens of
    /// the trusted services from their files. The error is the message
    /// for the operator; it never holds a token.
    pub async fn start(&self) -> Result<(), String> {
        self.load_switch().await.map_err(|e| e.to_string())?;
        if !self.available() {
            return Ok(());
        }
        let mut services = Vec::new();
        for service in &self.0.config.services {
            let name = &service.name;
            let path = &service.token_file;
            let text = std::fs::read_to_string(path).map_err(|error| {
                format!(
                    "ledger.services.{name}: cannot read the token file {}: {error}",
                    path.display()
                )
            })?;
            let token = text.trim();
            if token.chars().count() < MIN_SERVICE_TOKEN_CHARS {
                return Err(format!(
                    "ledger.services.{name}: the token in {} must have at least \
                     {MIN_SERVICE_TOKEN_CHARS} characters",
                    path.display()
                ));
            }
            let token_hash: [u8; 32] = Sha256::digest(token.as_bytes()).into();
            if services
                .iter()
                .any(|other: &Service| other.token_hash == token_hash)
            {
                return Err(format!(
                    "ledger.services.{name}: another service has the same token"
                ));
            }
            services.push(Service {
                name: name.clone(),
                scopes: service.scopes.clone(),
                token_hash,
            });
        }
        let _ = self.0.services.set(services);
        Ok(())
    }

    /// Whether the ledger can be on at all while this node runs: it is
    /// configured on, or this is a device, whose owner may switch it on.
    /// Its routes are served only then.
    pub fn available(&self) -> bool {
        self.0.config.enabled || self.0.device
    }

    /// Whether the ledger is on.
    pub fn enabled(&self) -> bool {
        self.0.on.load(Ordering::SeqCst)
    }

    /// Whether this node is a device, whose owner has the switch.
    pub fn has_switch(&self) -> bool {
        self.0.device
    }

    /// Device mode: switches the ledger on or off and remembers it.
    /// Balances and entries stay as they are while it is off.
    pub async fn set_enabled(&self, on: bool) -> Result<(), LedgerError> {
        if !self.0.device {
            return Err(LedgerError::Invalid(
                "only a device has the switch; a server is set up in its configuration".to_owned(),
            ));
        }
        self.0
            .db
            .set_meta(META_ENABLED, if on { "1" } else { "0" })
            .await?;
        self.0.on.store(on, Ordering::SeqCst);
        tracing::info!(on, "the ledger was switched");
        Ok(())
    }

    pub fn config(&self) -> &LedgerConfig {
        &self.0.config
    }

    /// The server balances here are held on.
    pub fn server(&self) -> &str {
        &self.0.domain
    }

    /// The pricing of the built-in agent `name`.
    pub fn agent_pricing(&self, name: &str) -> Option<AgentPricing> {
        self.0.config.agent_pricing(name)
    }

    /// The service a presented token belongs to.
    pub fn authenticate(&self, token: &str) -> Option<&Service> {
        let presented: [u8; 32] = Sha256::digest(token.as_bytes()).into();
        let mut found = None;
        // Every service is compared, whichever matches.
        for service in self.0.services.get()? {
            if bool::from(service.token_hash.ct_eq(&presented)) {
                found = Some(service);
            }
        }
        found
    }

    fn check_on(&self) -> Result<(), LedgerError> {
        if self.enabled() {
            Ok(())
        } else {
            Err(LedgerError::Off)
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn change(
        &self,
        kind: ChangeKind,
        owner: &str,
        amount: i64,
        counterparty: Counterparty,
        caller: &str,
        reference: &str,
        note: &str,
    ) -> Result<Applied, LedgerError> {
        self.check_on()?;
        if reference.is_empty() {
            return Err(LedgerError::Invalid("a reference is needed".to_owned()));
        }
        check_text("reference", reference, MAX_REFERENCE_CHARS)?;
        check_text("note", note, MAX_NOTE_CHARS)?;
        check_text("counterparty", &counterparty.account, MAX_REFERENCE_CHARS)?;
        check_text("counterparty", &counterparty.server, MAX_REFERENCE_CHARS)?;
        let applied = self
            .0
            .store
            .apply(Change {
                kind,
                owner: owner.to_owned(),
                amount,
                counterparty_account: counterparty.account,
                counterparty_server: counterparty.server,
                caller: caller.to_owned(),
                reference: reference.to_owned(),
                note: note.to_owned(),
                at: self.0.clock.now_millis(),
                allow_negative: self.0.config.allow_negative,
            })
            .await??;
        Ok(applied)
    }

    /// A counterparty on this server.
    pub fn here(&self, account: &str) -> Counterparty {
        Counterparty {
            account: account.to_owned(),
            server: self.0.domain.clone(),
        }
    }

    /// Adds `amount` to the balance of `owner`.
    pub async fn credit(
        &self,
        caller: &str,
        owner: &str,
        amount: i64,
        counterparty: Counterparty,
        reference: &str,
        note: &str,
    ) -> Result<Applied, LedgerError> {
        self.change(
            ChangeKind::Credit,
            owner,
            amount,
            counterparty,
            caller,
            reference,
            note,
        )
        .await
    }

    /// Takes `amount` from the balance of `owner`, or fails with
    /// [`LedgerError::Insufficient`].
    pub async fn debit(
        &self,
        caller: &str,
        owner: &str,
        amount: i64,
        counterparty: Counterparty,
        reference: &str,
        note: &str,
    ) -> Result<Applied, LedgerError> {
        self.change(
            ChangeKind::Debit { up_to: false },
            owner,
            amount,
            counterparty,
            caller,
            reference,
            note,
        )
        .await
    }

    /// Takes `amount` from the balance of `owner`, or what is there if
    /// that is less (then possibly nothing: no entry).
    pub async fn debit_up_to(
        &self,
        caller: &str,
        owner: &str,
        amount: i64,
        counterparty: Counterparty,
        reference: &str,
        note: &str,
    ) -> Result<Applied, LedgerError> {
        self.change(
            ChangeKind::Debit { up_to: true },
            owner,
            amount,
            counterparty,
            caller,
            reference,
            note,
        )
        .await
    }

    /// Moves `amount` from the balance of `from` to that of `to`, both on
    /// this server: two entries, or nothing.
    pub async fn transfer(
        &self,
        caller: &str,
        from: &str,
        to: &str,
        amount: i64,
        reference: &str,
        note: &str,
    ) -> Result<Applied, LedgerError> {
        self.change(
            ChangeKind::Transfer { to: to.to_owned() },
            from,
            amount,
            self.here(""),
            caller,
            reference,
            note,
        )
        .await
    }

    /// What `owner` holds.
    pub async fn balance(&self, owner: &str) -> Result<i64, LedgerError> {
        self.check_on()?;
        Ok(self.0.store.balance(owner).await?)
    }

    /// The entries of `owner`, newest first, below the id `before`.
    pub async fn entries(
        &self,
        owner: &str,
        before: Option<i64>,
        limit: usize,
    ) -> Result<Vec<LedgerEntry>, LedgerError> {
        self.check_on()?;
        Ok(self.0.store.entries(owner, before, limit).await?)
    }

    /// The newest entry of `caller` whose reference starts with `prefix`.
    pub async fn latest_with_prefix(
        &self,
        caller: &str,
        prefix: &str,
    ) -> Result<Option<LedgerEntry>, LedgerError> {
        self.check_on()?;
        Ok(self.0.store.latest_with_prefix(caller, prefix).await?)
    }

    /// Checks that the entries add up to the balances. Works with the
    /// ledger off too.
    pub async fn audit(&self) -> Result<Audit, StorageError> {
        self.0.store.audit(self.0.config.allow_negative).await
    }
}

/// An account's address as the ledger stores it, from `name@domain` or a
/// bare name of the server `domain`.
pub fn account_address(domain: &str, text: &str) -> Option<String> {
    if text.is_empty() {
        return None;
    }
    let full = if text.contains('@') {
        text.to_owned()
    } else {
        format!("{text}@{domain}")
    };
    resonator_model::id::ParticipantId::of(&full)
        .ok()
        .map(|participant| participant.address().to_owned())
}

/// A balance as people read it: `1250` with two decimals is `12.50`, with
/// the unit's name after it when there is one.
pub fn display_amount(amount: i64, config: &LedgerConfig) -> String {
    let decimals = usize::from(config.unit_decimals);
    let digits = amount.unsigned_abs().to_string();
    let mut text = String::new();
    if amount < 0 {
        text.push('-');
    }
    if decimals == 0 {
        text.push_str(&digits);
    } else {
        let padded = format!("{digits:0>width$}", width = decimals + 1);
        let (whole, fraction) = padded.split_at(padded.len() - decimals);
        text.push_str(whole);
        text.push('.');
        text.push_str(fraction);
    }
    if !config.unit_name.is_empty() {
        text.push(' ');
        text.push_str(&config.unit_name);
    }
    text
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::clock::SystemClock;
    use crate::config::{LedgerServiceConfig, Mode};
    use crate::storage::DatabaseOptions;

    const ALICE: &str = "alice@example.com";

    async fn database(dir: &tempfile::TempDir) -> Database {
        let db = Database::open(dir.path().join("test.db"), DatabaseOptions::default()).unwrap();
        db.write(|conn| {
            conn.execute(
                "INSERT INTO accounts (address, kind) VALUES (?1, 'human')",
                [ALICE],
            )?;
            Ok(())
        })
        .await
        .unwrap();
        db
    }

    fn config(configure: impl FnOnce(&mut Config)) -> Config {
        let mut config = Config {
            domain: "example.com".to_owned(),
            ..Config::default()
        };
        configure(&mut config);
        config
    }

    #[test]
    fn accounts_are_named_in_full_or_by_name() {
        let address = |text| account_address("example.com", text);
        assert_eq!(address("alice").as_deref(), Some(ALICE));
        assert_eq!(address("Alice@Example.com").as_deref(), Some(ALICE));
        assert_eq!(
            address("bob@other.example").as_deref(),
            Some("bob@other.example")
        );
        assert_eq!(address(""), None);
        assert_eq!(address("a@b@c"), None);
    }

    #[test]
    fn amounts_are_shown_with_the_units_decimals_and_name() {
        let mut unit = LedgerConfig::default();
        assert_eq!(display_amount(1250, &unit), "1250");
        unit.unit_decimals = 2;
        unit.unit_name = "Credits".to_owned();
        assert_eq!(display_amount(1250, &unit), "12.50 Credits");
        assert_eq!(display_amount(5, &unit), "0.05 Credits");
        assert_eq!(display_amount(-5, &unit), "-0.05 Credits");
        assert_eq!(display_amount(0, &unit), "0.00 Credits");
        assert_eq!(
            display_amount(i64::MIN, &unit),
            "-92233720368547758.08 Credits"
        );
    }

    #[tokio::test]
    async fn off_means_nothing_is_read_or_changed() {
        let dir = tempfile::tempdir().unwrap();
        let db = database(&dir).await;
        // The token file does not exist: with the ledger off nobody looks.
        let config = config(|config| {
            config.ledger.services = vec![LedgerServiceConfig {
                name: "payments".to_owned(),
                token_file: dir.path().join("missing"),
                scopes: vec![LedgerScope::Credit],
            }];
        });
        let ledger = Ledger::new(&db, &config, Arc::new(SystemClock));
        ledger.start().await.unwrap();
        assert!(!ledger.available() && !ledger.enabled() && !ledger.has_switch());
        assert!(ledger.authenticate(&"x".repeat(40)).is_none());
        let here = ledger.here("test");
        assert!(matches!(
            ledger.credit(CALLER_NODE, ALICE, 1, here, "r", "").await,
            Err(LedgerError::Off)
        ));
        assert!(matches!(ledger.balance(ALICE).await, Err(LedgerError::Off)));
        assert!(matches!(
            ledger.set_enabled(true).await,
            Err(LedgerError::Invalid(_))
        ));
        assert_eq!(ledger.audit().await.unwrap().entries, 0);
        db.close().await;
    }

    #[tokio::test]
    async fn service_tokens_come_from_files_and_are_checked() {
        let dir = tempfile::tempdir().unwrap();
        let db = database(&dir).await;
        let file = dir.path().join("payments.token");
        let service = |file: &std::path::Path| LedgerServiceConfig {
            name: "payments".to_owned(),
            token_file: file.to_owned(),
            scopes: vec![LedgerScope::Credit, LedgerScope::Read],
        };
        let on = |services: Vec<LedgerServiceConfig>| {
            config(|config| {
                config.ledger.enabled = true;
                config.ledger.services = services;
            })
        };
        // No file, then a token that is too short.
        let ledger = Ledger::new(&db, &on(vec![service(&file)]), Arc::new(SystemClock));
        assert!(ledger.start().await.unwrap_err().contains("cannot read"));
        std::fs::write(&file, "short\n").unwrap();
        let ledger = Ledger::new(&db, &on(vec![service(&file)]), Arc::new(SystemClock));
        let error = ledger.start().await.unwrap_err();
        assert!(error.contains("at least 32") && !error.contains("short"));
        // A good one; the line end is not part of it.
        let token = "t".repeat(40);
        std::fs::write(&file, format!("{token}\n")).unwrap();
        let ledger = Ledger::new(&db, &on(vec![service(&file)]), Arc::new(SystemClock));
        ledger.start().await.unwrap();
        let found = ledger.authenticate(&token).unwrap();
        assert_eq!(found.caller(), "service:payments");
        assert!(found.may(LedgerScope::Credit) && !found.may(LedgerScope::Debit));
        assert!(!format!("{found:?}").contains(&token));
        assert!(ledger.authenticate(&"u".repeat(40)).is_none());
        assert!(ledger.authenticate("").is_none());
        // Two services cannot share a token.
        let mut second = service(&file);
        second.name = "shop".to_owned();
        let ledger = Ledger::new(
            &db,
            &on(vec![service(&file), second]),
            Arc::new(SystemClock),
        );
        assert!(ledger.start().await.unwrap_err().contains("same token"));
        db.close().await;
    }

    #[tokio::test]
    async fn a_device_has_a_switch_that_is_remembered() {
        let dir = tempfile::tempdir().unwrap();
        let db = database(&dir).await;
        let device = config(|config| config.mode = Mode::Device);
        let ledger = Ledger::new(&db, &device, Arc::new(SystemClock));
        ledger.start().await.unwrap();
        assert!(ledger.available() && ledger.has_switch() && !ledger.enabled());
        ledger.set_enabled(true).await.unwrap();
        let here = ledger.here("test");
        ledger
            .credit(CALLER_OPERATOR, ALICE, 5, here, "r", "")
            .await
            .unwrap();
        // A new start finds it on.
        let again = Ledger::new(&db, &device, Arc::new(SystemClock));
        assert!(!again.enabled());
        again.start().await.unwrap();
        assert!(again.enabled());
        assert_eq!(again.balance(ALICE).await.unwrap(), 5);
        // Off: the balance stays, unseen.
        again.set_enabled(false).await.unwrap();
        assert!(matches!(again.balance(ALICE).await, Err(LedgerError::Off)));
        again.set_enabled(true).await.unwrap();
        assert_eq!(again.balance(ALICE).await.unwrap(), 5);
        // The switch wins over the configuration once set.
        let configured = config(|config| {
            config.mode = Mode::Device;
            config.ledger.enabled = true;
        });
        again.set_enabled(false).await.unwrap();
        let third = Ledger::new(&db, &configured, Arc::new(SystemClock));
        third.start().await.unwrap();
        assert!(!third.enabled());
        db.close().await;
    }

    #[tokio::test]
    async fn references_and_notes_are_bounded() {
        let dir = tempfile::tempdir().unwrap();
        let db = database(&dir).await;
        let ledger = Ledger::new(
            &db,
            &config(|config| config.ledger.enabled = true),
            Arc::new(SystemClock),
        );
        ledger.start().await.unwrap();
        let credit = |reference: String, note: String| {
            let ledger = ledger.clone();
            async move {
                let here = ledger.here("test");
                ledger
                    .credit(CALLER_NODE, ALICE, 1, here, &reference, &note)
                    .await
            }
        };
        for (reference, note) in [
            (String::new(), String::new()),
            ("r".repeat(MAX_REFERENCE_CHARS + 1), String::new()),
            ("r\n".to_owned(), String::new()),
            ("r".to_owned(), "n".repeat(MAX_NOTE_CHARS + 1)),
        ] {
            assert!(matches!(
                credit(reference, note).await,
                Err(LedgerError::Invalid(_))
            ));
        }
        credit("r".repeat(MAX_REFERENCE_CHARS), "n".repeat(MAX_NOTE_CHARS))
            .await
            .unwrap();
        assert_eq!(ledger.balance(ALICE).await.unwrap(), 1);
        db.close().await;
    }
}

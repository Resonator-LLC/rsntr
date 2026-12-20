//! Search and the inbox: which waves a participant can see that match a
//! query, as digests.
//!
//! Derived from `SearchProvider`, `AbstractSearchProviderImpl`,
//! `SimpleSearchProviderImpl`, `QueryHelper`, `PerUserWaveViewHandler` and
//! `WaveDigester` in `org.waveprotocol.box.server.waveserver` of Apache
//! Wave, licensed under the Apache License, Version 2.0.
//!
//! [`SearchProvider`] is the interface, [`SearchService`] the
//! implementation. It has three parts:
//!
//! * The index ([`index`]), in SQLite: per wavelet its participants, what
//!   its wave is sorted by, its owner's archive and follow state if it is
//!   a user-data wavelet, and its text. It answers "which waves, in which
//!   order" without loading a wave.
//! * The indexer, a task fed by the wave bus. The bus callback only puts
//!   the wavelet's name on a queue. The task reads the wavelets named
//!   (briefly, under the wavelet's read lock) and writes the index in one
//!   transaction per batch through the database's single writer; the text
//!   of a changed wavelet is written at most once per debounce interval.
//!   At start-up a second task compares the index with the stored
//!   wavelets and indexes whatever is missing or behind, in the
//!   background.
//! * The search itself: the index gives the ordered list of candidate
//!   waves; then, for the page asked for only, every wavelet is checked
//!   against the live wavelet (the index is never trusted for access) and
//!   the digest is built, or taken from a cache keyed by the versions of
//!   the wavelets it was built from.
//!
//! A search first waits (briefly, and not for ever) until the index has
//! caught up with the deltas applied before the search began, so that a
//! client that submits a delta and then searches sees its effect. The
//! text index lags by up to the debounce interval.
//!
//! # Differences from the original
//!
//! * `in:inbox`, `in:archive` and `in:mute` look at the user's supplement;
//!   the original treats every `in:` alike, as "waves I am a participant
//!   of". Any other folder name still means just that.
//! * Free-text terms are searched in the full-text index, as the
//!   original's Solr provider did; its default in-memory provider rejects
//!   them as an invalid query.
//! * `id:` filters by wave id; the original accepts the token and ignores
//!   it.
//! * The user's own user-data wavelet is always used for the unread
//!   counts. The original drops it when a `creator:` or `with:` filter
//!   does not match it, and then reports every blip as unread.
//! * The query language has more (see [`query`]): `label:`, `after:`,
//!   `before:`, `title:`, `doc:`, `-` before a token or word to exclude, and `OR`
//!   between groups of tokens. A wave matches a query with several groups
//!   if it matches any group; the groups are searched one by one and the
//!   results merged. Exclusions look only at wavelets the user may see.
//! * SQL mode ([`sql`]): over HTTP, for sessions and tokens with the `sql`
//!   scope, a query starting with `SELECT ` runs as SQL over a private
//!   copy of the user's own data. Its errors are returned in
//!   [`SearchResult::error`]. Robots and agents never get it.
//! * Digests carry the searcher's own labels (supplement folder ids).

pub mod index;
pub mod notices;
pub mod query;
pub mod sql;

use std::collections::{BTreeSet, HashMap, HashSet, VecDeque};
use std::future::Future;
use std::sync::atomic::{AtomicU8, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::Duration;

use futures_util::StreamExt;
use resonator_model::data::WaveletData;
use resonator_model::digest::{Digest, build_digest_with_supplement};
use resonator_model::id::util::{
    build_user_data_wavelet_id, is_conversational_id, is_user_data_wavelet,
};
use resonator_model::id::{
    IdSerialiser, LegacyIdSerialiser, ModernIdSerialiser, ParticipantId, WaveId, WaveletId,
    WaveletName,
};
use resonator_model::version::HashedVersion;
use thiserror::Error;
use tokio::sync::{Notify, mpsc, oneshot, watch};

use self::index::{Folder, IndexQuery, IndexStore, KIND_CONVERSATIONAL, WaveletEntry};
use self::notices::{Candidate, FinishTracker, MAX_NOTICES, NOTICE_AGE, Notice, NoticeKind};
use self::query::{TokenQueryType, build_validated_participant_ids, compare, parse_queries};
use crate::config::Config;
use crate::frontend::{DefaultPolicy, WaveletPolicy};
use crate::storage::{StorageError, WaveletDeltaRecord};
use crate::waveserver::{
    SubscriptionId, WaveBusSubscriber, WaveServer, WaveServerError, WaveletProvider,
};

/// How long a search waits for the index to catch up with the deltas
/// applied before it began.
const INDEX_WAIT: Duration = Duration::from_secs(2);

/// Wavelets indexed in one transaction.
const INDEX_BATCH: usize = 64;

/// Waves of a result page that are checked and digested at a time.
const DIGEST_CONCURRENCY: usize = 8;

/// How often quiet writing is looked for ([`notices`]).
const SWEEP_INTERVAL: Duration = Duration::from_secs(10);

/// The result of a search (`com.google.wave.api.SearchResult`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SearchResult {
    /// The query as given.
    pub query: String,
    /// The digests of the waves found, from `start_at` on.
    pub digests: Vec<Digest>,
    /// How many waves the index has for the query in all. Not exact while
    /// the index is catching up.
    pub total_results: usize,
    /// Why the query found nothing, for SQL mode (`no such column: x`).
    /// Invalid token queries find nothing without an error, as in the
    /// original.
    pub error: Option<String>,
}

/// Failure of a search. An invalid query is not a failure: it finds
/// nothing, as in the original.
#[derive(Debug, Error)]
pub enum SearchError {
    #[error(transparent)]
    Storage(#[from] StorageError),
    #[error(transparent)]
    WaveServer(#[from] WaveServerError),
}

/// Finds waves for a participant (`SearchProvider`). The interface for
/// everything that searches in process, such as robots and agents.
pub trait SearchProvider: Send + Sync {
    /// Runs `query` for `user` and returns the digests of `num_results`
    /// waves from position `start_at` of the result. `user` is trusted to
    /// be who is asking; only waves they may read are returned.
    fn search(
        &self,
        user: &ParticipantId,
        query: &str,
        start_at: usize,
        num_results: usize,
    ) -> impl Future<Output = Result<SearchResult, SearchError>> + Send;
}

/// Settings of a [`SearchService`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SearchSettings {
    /// Whether text is indexed and free-text terms are searched.
    pub fulltext_enabled: bool,
    /// How long a changed wavelet waits before its text is indexed.
    pub debounce: Duration,
    /// Digests kept in memory.
    pub digest_cache_size: usize,
    /// Whether SQL mode is available ([`sql`]).
    pub sql_enabled: bool,
}

impl Default for SearchSettings {
    fn default() -> Self {
        Self::from_config(&Config::default())
    }
}

impl SearchSettings {
    pub fn from_config(config: &Config) -> Self {
        SearchSettings {
            fulltext_enabled: config.search_fulltext_enabled,
            debounce: Duration::from_millis(config.search_index_debounce_ms.max(1)),
            digest_cache_size: config.search_digest_cache_size,
            sql_enabled: config.search_sql_enabled,
        }
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

enum Event {
    /// A wavelet changed; `seq` numbers the changes.
    Update { name: WaveletName, seq: u64 },
    /// Index everything queued so far, text included, then answer.
    Flush(oneshot::Sender<()>),
    /// Writing ended, or someone was added: notices to make.
    Finished(Vec<Candidate>),
    /// A wavelet was purged from storage: its rows go.
    Purged(WaveletName),
}

/// The queue to the indexer. Numbering and sending happen under one lock
/// so that the numbers arrive in order.
struct Feed {
    seq: u64,
    sender: mpsc::UnboundedSender<Event>,
}

const FTS_PENDING: u8 = 0;
const FTS_ON: u8 = 1;
const FTS_OFF: u8 = 2;

struct CachedDigest {
    /// The wavelets the digest was built from, with their versions.
    versions: Vec<(WaveletId, u64)>,
    digest: Digest,
    used: u64,
}

/// Digests by user and wave, least recently used out first.
struct DigestCache {
    capacity: usize,
    tick: u64,
    entries: HashMap<(String, WaveId), CachedDigest>,
}

impl DigestCache {
    fn get(&mut self, user: &str, wave: &WaveId, versions: &[(WaveletId, u64)]) -> Option<Digest> {
        self.tick += 1;
        let entry = self.entries.get_mut(&(user.to_owned(), wave.clone()))?;
        if entry.versions != versions {
            return None;
        }
        entry.used = self.tick;
        Some(entry.digest.clone())
    }

    fn put(&mut self, user: &str, wave: &WaveId, versions: Vec<(WaveletId, u64)>, digest: Digest) {
        if self.capacity == 0 {
            return;
        }
        self.tick += 1;
        self.entries.insert(
            (user.to_owned(), wave.clone()),
            CachedDigest {
                versions,
                digest,
                used: self.tick,
            },
        );
        if self.entries.len() > self.capacity {
            // Drop the least recently used tenth in one go.
            let mut used: Vec<u64> = self.entries.values().map(|entry| entry.used).collect();
            used.sort_unstable();
            let cut = used[(self.capacity / 10).min(used.len() - 1)];
            self.entries.retain(|_, entry| entry.used > cut);
        }
    }
}

/// A user's latest notices: the generation number each came with, and
/// when it came.
type NoticeQueue = VecDeque<(u64, tokio::time::Instant, Notice)>;

/// Counters that change when a user's search results may have.
struct Generations {
    /// Distinguishes the counters of this process from those of an
    /// earlier one.
    boot: u32,
    /// Changes to waves shared with the whole domain.
    shared: AtomicU64,
    users: Mutex<HashMap<String, u64>>,
    /// Per user the latest notices, with the generation number each came
    /// with. Locked after `users`, never before.
    notices: Mutex<HashMap<String, NoticeQueue>>,
    changed: Notify,
}

struct Inner {
    server: WaveServer,
    policy: Arc<dyn WaveletPolicy>,
    store: IndexStore,
    settings: SearchSettings,
    /// The shared domain participant of the wave domain.
    shared: Option<ParticipantId>,
    feed: Mutex<Feed>,
    /// The number of the last change the index reflects.
    applied: watch::Sender<u64>,
    /// Whether the catch-up at start-up is done.
    caught_up: watch::Sender<bool>,
    fts: AtomicU8,
    cache: Mutex<DigestCache>,
    generations: Generations,
    /// Locked before `feed`, never after.
    tracker: Mutex<FinishTracker>,
    sql: sql::SqlSearch,
    bus_subscription: Mutex<Option<SubscriptionId>>,
    tasks: Mutex<Vec<tokio::task::JoinHandle<()>>>,
    /// Told every notice as it is made ([`SearchService::on_notice`]).
    notice_sink: std::sync::OnceLock<NoticeSink>,
}

type NoticeSink = Box<dyn Fn(&ParticipantId, &Notice) + Send + Sync>;

struct BusAdapter(Weak<Inner>);

impl WaveBusSubscriber for BusAdapter {
    fn wavelet_update(&self, wavelet: &WaveletData, deltas: &[Arc<WaveletDeltaRecord>]) {
        // Called under the wavelet's lock: just queue the name, and follow
        // the writing in memory.
        if let Some(inner) = self.0.upgrade() {
            let name = wavelet.wavelet_name();
            let mut finished = Vec::new();
            if is_conversational_id(wavelet.wavelet_id()).unwrap_or(false) {
                let now = tokio::time::Instant::now();
                let mut tracker = lock(&inner.tracker);
                for delta in deltas {
                    finished.extend(tracker.delta(
                        &name,
                        delta.author(),
                        delta.application_timestamp(),
                        delta.transformed.ops().iter().map(|op| op.kind()),
                        inner.shared.as_ref(),
                        now,
                    ));
                }
            }
            let mut feed = lock(&inner.feed);
            feed.seq += 1;
            let seq = feed.seq;
            let _ = feed.sender.send(Event::Update { name, seq });
            if !finished.is_empty() {
                let _ = feed.sender.send(Event::Finished(finished));
            }
        }
    }

    fn wavelet_committed(&self, _wavelet_name: &WaveletName, _version: &HashedVersion) {}

    fn wavelet_reset(
        &self,
        wavelet_name: &WaveletName,
        _version: &HashedVersion,
        _rewound: &[Arc<WaveletDeltaRecord>],
    ) {
        // The rewind lowered the index row's version, so the reindex is
        // not refused as older.
        if let Some(inner) = self.0.upgrade() {
            let mut feed = lock(&inner.feed);
            feed.seq += 1;
            let seq = feed.seq;
            let _ = feed.sender.send(Event::Update {
                name: wavelet_name.clone(),
                seq,
            });
        }
    }

    fn wavelet_purged(&self, wavelet_name: &WaveletName) {
        if let Some(inner) = self.0.upgrade() {
            let _ = lock(&inner.feed)
                .sender
                .send(Event::Purged(wavelet_name.clone()));
        }
    }
}

/// What a wavelet must be like to be part of a search result
/// (`SimpleSearchProviderImpl.isWaveletMatchesCriteria`).
#[derive(Eq, PartialEq, Hash)]
struct Criteria {
    user: ParticipantId,
    shared: Option<ParticipantId>,
    /// A query without `in:` also finds waves shared with the domain.
    is_all: bool,
    with: Vec<ParticipantId>,
    creators: Vec<ParticipantId>,
}

impl Criteria {
    fn is_own_user_data(&self, wavelet: &WaveletData) -> bool {
        is_user_data_wavelet(wavelet.wavelet_id()) && *wavelet.creator() == self.user
    }

    fn matches(&self, wavelet: &WaveletData) -> bool {
        if self
            .creators
            .iter()
            .any(|creator| creator != wavelet.creator())
        {
            return false;
        }
        let participants = wavelet.participants();
        let accessible = if self.is_own_user_data(wavelet) {
            true
        } else if self.is_all {
            wavelet.check_access_permission(&self.user, self.shared.as_ref())
        } else {
            participants.contains(&self.user)
        };
        accessible && self.with.iter().all(|other| participants.contains(other))
    }
}

/// The search service; cheap to clone.
#[derive(Clone)]
pub struct SearchService {
    inner: Arc<Inner>,
}

impl std::fmt::Debug for SearchService {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SearchService")
            .field("settings", &self.inner.settings)
            .finish()
    }
}

impl SearchService {
    /// Creates the service with the default policy; see
    /// [`SearchService::with_policy`].
    pub fn new(server: WaveServer, settings: SearchSettings) -> Self {
        Self::with_policy(server, Arc::new(DefaultPolicy), settings)
    }

    /// Creates the service on `server`'s database, subscribes it to the
    /// wave bus and starts the indexer and the catch-up. Must be called
    /// within a tokio runtime.
    pub fn with_policy(
        server: WaveServer,
        policy: Arc<dyn WaveletPolicy>,
        settings: SearchSettings,
    ) -> Self {
        let (sender, receiver) = mpsc::unbounded_channel();
        let mut boot = [0u8; 4];
        let _ = getrandom::fill(&mut boot);
        let inner = Arc::new(Inner {
            store: IndexStore::new(server.database().clone()),
            shared: ParticipantId::shared_domain_participant(server.domain()).ok(),
            policy,
            feed: Mutex::new(Feed { seq: 0, sender }),
            applied: watch::Sender::new(0),
            caught_up: watch::Sender::new(false),
            fts: AtomicU8::new(if settings.fulltext_enabled {
                FTS_PENDING
            } else {
                FTS_OFF
            }),
            cache: Mutex::new(DigestCache {
                capacity: settings.digest_cache_size,
                tick: 0,
                entries: HashMap::new(),
            }),
            generations: Generations {
                boot: u32::from_le_bytes(boot),
                shared: AtomicU64::new(0),
                users: Mutex::new(HashMap::new()),
                notices: Mutex::new(HashMap::new()),
                changed: Notify::new(),
            },
            tracker: Mutex::new(FinishTracker::default()),
            sql: sql::SqlSearch::default(),
            bus_subscription: Mutex::new(None),
            tasks: Mutex::new(Vec::new()),
            notice_sink: std::sync::OnceLock::new(),
            settings,
            server,
        });
        let id = inner
            .server
            .bus()
            .subscribe(Arc::new(BusAdapter(Arc::downgrade(&inner))));
        *lock(&inner.bus_subscription) = Some(id);
        let indexer = tokio::spawn(run_indexer(Arc::downgrade(&inner), receiver));
        let catch_up = tokio::spawn(run_catch_up(Arc::downgrade(&inner)));
        lock(&inner.tasks).extend([indexer, catch_up]);
        SearchService { inner }
    }

    /// Has `sink` told every notice as it is made, with the person it is
    /// for (Web Push takes them from here). The sink runs on the indexer
    /// and must not wait. Only the first sink counts; returns whether
    /// this one was taken.
    pub fn on_notice(
        &self,
        sink: impl Fn(&ParticipantId, &Notice) + Send + Sync + 'static,
    ) -> bool {
        self.inner.notice_sink.set(Box::new(sink)).is_ok()
    }

    /// Hands `user` a notice made elsewhere (the planner job's
    /// reminders). It reaches open clients like the notices made here: it
    /// waits for `/search/changes` and wakes a waiting request. It is not
    /// given to the [`SearchService::on_notice`] sink: whoever makes a
    /// notice also decides about pushing it.
    pub fn notify(&self, user: &ParticipantId, notice: Notice) {
        self.inner.hand_out(vec![(user.clone(), notice)]);
    }

    /// Detaches from the wave bus and stops the indexer.
    pub fn shutdown(&self) {
        if let Some(id) = lock(&self.inner.bus_subscription).take() {
            self.inner.server.bus().unsubscribe(id);
        }
        for task in lock(&self.inner.tasks).drain(..) {
            task.abort();
        }
        // Nobody waits for an indexer that is gone.
        self.inner.caught_up.send_replace(true);
        self.inner.applied.send_replace(u64::MAX);
        self.inner.generations.changed.notify_waiters();
    }

    /// Whether free-text terms are searched: full text is enabled and the
    /// SQLite build has FTS5.
    pub fn full_text_available(&self) -> bool {
        self.inner.fts.load(Ordering::Relaxed) == FTS_ON
    }

    /// Waits until the catch-up at start-up is done and everything applied
    /// so far is in the index, text included. For tests and tools; a
    /// search does not need it.
    pub async fn flush(&self) {
        let mut caught_up = self.inner.caught_up.subscribe();
        if caught_up.wait_for(|done| *done).await.is_err() {
            return;
        }
        let (reply, done) = oneshot::channel();
        if lock(&self.inner.feed)
            .sender
            .send(Event::Flush(reply))
            .is_err()
        {
            return;
        }
        let _ = done.await;
    }

    /// Number of wavelets in the index.
    pub async fn indexed_wavelet_count(&self) -> Result<u64, SearchError> {
        Ok(self.inner.store.wavelet_count().await?)
    }

    /// Every wave the index has `user` on, in any folder. For deleting an
    /// account; a search goes through [`Self::search_as`].
    pub async fn waves_of(&self, user: &ParticipantId) -> Result<Vec<WaveId>, SearchError> {
        self.wait_until_indexed().await;
        Ok(self.inner.store.waves_of(user).await?)
    }

    /// A token that changes whenever the results of `user`'s searches may
    /// have changed: a wavelet they are (or were) a participant of, or one
    /// shared with the domain, was indexed at a new version. Opaque; equal
    /// tokens mean nothing changed.
    pub fn generation(&self, user: &ParticipantId) -> String {
        let generations = &self.inner.generations;
        let own = lock(&generations.users)
            .get(user.address())
            .copied()
            .unwrap_or(0);
        format!(
            "{:08x}-{}",
            generations.boot,
            own + generations.shared.load(Ordering::Relaxed)
        )
    }

    /// Waits until `user`'s generation differs from `since`, at most
    /// `timeout`, and returns the generation then.
    pub async fn changes(&self, user: &ParticipantId, since: &str, timeout: Duration) -> String {
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            let notified = self.inner.generations.changed.notified();
            tokio::pin!(notified);
            // Register before looking, so that no change is missed.
            notified.as_mut().enable();
            let current = self.generation(user);
            if current != since || lock(&self.inner.bus_subscription).is_none() {
                return current;
            }
            if tokio::time::timeout_at(deadline, notified).await.is_err() {
                return self.generation(user);
            }
        }
    }

    /// `user`'s generation and the notices that came after generation
    /// `since` (none if `since` is from an earlier process), oldest first.
    /// See [`notices`].
    pub fn notices(&self, user: &ParticipantId, since: &str) -> (String, Vec<Notice>) {
        let generations = &self.inner.generations;
        let since = since
            .split_once('-')
            .filter(|(boot, _)| *boot == format!("{:08x}", generations.boot))
            .and_then(|(_, number)| number.parse::<u64>().ok());
        let users = lock(&generations.users);
        let own = users.get(user.address()).copied().unwrap_or(0);
        let current = own + generations.shared.load(Ordering::Relaxed);
        let mut found = Vec::new();
        if let Some(since) = since {
            let now = tokio::time::Instant::now();
            if let Some(queue) = lock(&generations.notices).get(user.address()) {
                found.extend(
                    queue
                        .iter()
                        .filter(|(number, at, _)| {
                            *number > since
                                && *number <= current
                                && now.saturating_duration_since(*at) < NOTICE_AGE
                        })
                        .map(|(_, _, notice)| notice.clone()),
                );
            }
        }
        drop(users);
        (format!("{:08x}-{current}", generations.boot), found)
    }
}

impl Inner {
    fn full_text(&self) -> bool {
        self.fts.load(Ordering::Relaxed) == FTS_ON
    }

    fn bump_generations(&self, affected: &BTreeSet<String>) {
        if affected.is_empty() {
            return;
        }
        let shared = self.shared.as_ref().map(ParticipantId::address);
        {
            let mut users = lock(&self.generations.users);
            for address in affected {
                if Some(address.as_str()) == shared {
                    self.generations.shared.fetch_add(1, Ordering::Relaxed);
                } else {
                    *users.entry(address.clone()).or_insert(0) += 1;
                }
            }
        }
        self.generations.changed.notify_waiters();
    }

    /// Turns ended writing into notices for the participants and wakes
    /// their waiting requests.
    async fn deliver(&self, candidates: Vec<Candidate>) {
        let domain = self.server.domain().to_owned();
        let mut out: Vec<(ParticipantId, Notice)> = Vec::new();
        for candidate in candidates {
            let resolved = self
                .server
                .with_wavelet(&candidate.wavelet, |wavelet| {
                    notices::resolve(wavelet, &candidate, &domain, self.shared.as_ref())
                })
                .await;
            let Ok(Some(resolved)) = resolved else {
                continue;
            };
            for (user, notice) in resolved {
                if notice.kind == NoticeKind::Message
                    && self.has_muted(&user, &candidate.wavelet.wave_id).await
                {
                    continue;
                }
                out.push((user, notice));
            }
        }
        if out.is_empty() {
            return;
        }
        if let Some(sink) = self.notice_sink.get() {
            for (user, notice) in &out {
                sink(user, notice);
            }
        }
        self.hand_out(out);
    }

    /// Keeps notices for their people and wakes their waiting requests.
    fn hand_out(&self, out: Vec<(ParticipantId, Notice)>) {
        let now = tokio::time::Instant::now();
        {
            let mut users = lock(&self.generations.users);
            let mut queues = lock(&self.generations.notices);
            for (user, notice) in out {
                let own = users.entry(user.address().to_owned()).or_insert(0);
                *own += 1;
                let number = *own + self.generations.shared.load(Ordering::Relaxed);
                let queue = queues.entry(user.address().to_owned()).or_default();
                queue.retain(|(_, at, _)| now.saturating_duration_since(*at) < NOTICE_AGE);
                if queue.len() >= MAX_NOTICES {
                    queue.pop_front();
                }
                queue.push_back((number, now, notice));
            }
        }
        self.generations.changed.notify_waiters();
    }

    /// Whether `user` muted the wave.
    async fn has_muted(&self, user: &ParticipantId, wave: &WaveId) -> bool {
        use resonator_model::supplement::{ReadablePrimitiveSupplement, UserDataSupplement};
        let Ok(id) = build_user_data_wavelet_id(user) else {
            return false;
        };
        let name = WaveletName::of(wave.clone(), id);
        matches!(
            self.server
                .with_wavelet(&name, |data| UserDataSupplement::new(data).followed())
                .await,
            Ok(Some(Some(false)))
        )
    }

    /// Drops notices too old to be handed out.
    fn prune_notices(&self) {
        let now = tokio::time::Instant::now();
        lock(&self.generations.notices).retain(|_, queue| {
            queue.retain(|(_, at, _)| now.saturating_duration_since(*at) < NOTICE_AGE);
            !queue.is_empty()
        });
    }

    /// Reads the wavelets named and writes them to the index. Returns the
    /// names of the conversational ones among them.
    async fn index_wavelets(
        &self,
        names: impl IntoIterator<Item = WaveletName>,
        with_text: bool,
    ) -> Vec<WaveletName> {
        let with_text = with_text && self.full_text();
        let mut entries = Vec::new();
        let mut conversational = Vec::new();
        for name in names {
            let extracted = self
                .server
                .with_wavelet(&name, |wavelet| WaveletEntry::extract(wavelet, with_text))
                .await;
            match extracted {
                Ok(Some(mut entry)) => {
                    entry.normalize_text();
                    if entry.kind == KIND_CONVERSATIONAL {
                        conversational.push(name);
                    }
                    entries.push(entry);
                }
                // Not a wavelet of this server, or gone.
                Ok(None) => {}
                Err(error) => {
                    tracing::warn!(wavelet = %name, %error, "cannot read wavelet for the search index");
                }
            }
        }
        match self.store.write(entries, with_text).await {
            Ok(outcome) => self.bump_generations(&outcome.affected),
            Err(error) => tracing::error!(%error, "writing the search index failed"),
        }
        conversational
    }
}

/// The indexer: takes wavelet names off the queue, indexes them in
/// batches, and indexes the text of changed wavelets once per debounce
/// interval.
async fn run_indexer(inner: Weak<Inner>, mut receiver: mpsc::UnboundedReceiver<Event>) {
    /// Should the indexer ever stop while the service lives, searches
    /// must not wait for it.
    struct Stopped(Weak<Inner>);
    impl Drop for Stopped {
        fn drop(&mut self) {
            if let Some(inner) = self.0.upgrade() {
                inner.applied.send_replace(u64::MAX);
            }
        }
    }
    let _stopped = Stopped(inner.clone());
    let debounce = match inner.upgrade() {
        Some(inner) => inner.settings.debounce,
        None => return,
    };
    let mut ticker = tokio::time::interval(debounce);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut sweeper = tokio::time::interval(SWEEP_INTERVAL);
    sweeper.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    // Wavelets whose text is behind.
    let mut dirty: HashSet<WaveletName> = HashSet::new();
    loop {
        let mut names: Vec<WaveletName> = Vec::new();
        let mut seen: HashSet<WaveletName> = HashSet::new();
        let mut max_seq = 0;
        let mut flushes = Vec::new();
        let mut finished = Vec::new();
        let mut purged = Vec::new();
        let mut text_due = false;
        tokio::select! {
            event = receiver.recv() => {
                let Some(mut event) = event else { return };
                loop {
                    match event {
                        Event::Update { name, seq } => {
                            max_seq = max_seq.max(seq);
                            if seen.insert(name.clone()) {
                                names.push(name);
                            }
                        }
                        Event::Flush(reply) => {
                            flushes.push(reply);
                            break;
                        }
                        Event::Finished(candidates) => finished.extend(candidates),
                        Event::Purged(name) => {
                            purged.push(name);
                            break;
                        }
                    }
                    if names.len() >= INDEX_BATCH {
                        break;
                    }
                    match receiver.try_recv() {
                        Ok(next) => event = next,
                        Err(_) => break,
                    }
                }
            }
            _ = ticker.tick() => text_due = true,
            now = sweeper.tick() => {
                let Some(inner) = inner.upgrade() else { return };
                finished.extend(lock(&inner.tracker).sweep(now));
                inner.prune_notices();
            }
        }
        let Some(inner) = inner.upgrade() else { return };
        if !names.is_empty() {
            let conversational = inner.index_wavelets(names, false).await;
            if inner.fts.load(Ordering::Relaxed) != FTS_OFF {
                dirty.extend(conversational);
            }
        }
        if !purged.is_empty() {
            for name in &purged {
                dirty.remove(name);
            }
            match inner.store.remove_wavelets(purged, inner.full_text()).await {
                Ok(affected) => inner.bump_generations(&affected),
                Err(error) => {
                    tracing::error!(%error, "removing purged wavelets from the search index failed")
                }
            }
        }
        if max_seq > 0 {
            inner.applied.send_if_modified(|applied| {
                let advanced = max_seq > *applied;
                *applied = (*applied).max(max_seq);
                advanced
            });
        }
        if !finished.is_empty() {
            inner.deliver(finished).await;
        }
        if (text_due || !flushes.is_empty()) && !dirty.is_empty() && inner.full_text() {
            let mut pending: Vec<WaveletName> = dirty.drain().collect();
            while !pending.is_empty() {
                let rest = pending.split_off(pending.len().min(INDEX_BATCH));
                inner.index_wavelets(pending, true).await;
                pending = rest;
            }
        }
        if inner.fts.load(Ordering::Relaxed) == FTS_OFF {
            dirty.clear();
        }
        for reply in flushes {
            let _ = reply.send(());
        }
    }
}

/// The catch-up at start-up: prepares the full-text table, then indexes
/// every stored wavelet whose index row is missing or behind.
async fn run_catch_up(inner: Weak<Inner>) {
    let Some(strong) = inner.upgrade() else {
        return;
    };
    if strong.settings.fulltext_enabled {
        let state = match strong.store.prepare_full_text().await {
            Ok(true) => FTS_ON,
            Ok(false) => {
                tracing::warn!(
                    "this SQLite build has no FTS5: full-text search is disabled; \
                     queries with free-text terms will find nothing"
                );
                FTS_OFF
            }
            Err(error) => {
                tracing::error!(%error, "cannot prepare the full-text index: full-text search is disabled");
                FTS_OFF
            }
        };
        strong.fts.store(state, Ordering::Relaxed);
    }
    let fts = strong.full_text();
    match strong.store.remove_orphans(fts).await {
        Ok(0) => {}
        Ok(removed) => tracing::info!(removed, "removed stale rows from the search index"),
        Err(error) => tracing::error!(%error, "cleaning the search index failed"),
    }
    let stale = match strong.store.stale_wavelets(fts).await {
        Ok(stale) => stale,
        Err(error) => {
            tracing::error!(%error, "cannot compare the search index with the stored wavelets");
            Vec::new()
        }
    };
    drop(strong);
    let total = stale.len();
    if total > 0 {
        tracing::info!(wavelets = total, "search index is behind; catching up");
    }
    let started = std::time::Instant::now();
    let mut stale = stale.into_iter();
    loop {
        let batch: Vec<WaveletName> = stale.by_ref().take(INDEX_BATCH).collect();
        if batch.is_empty() {
            break;
        }
        // Not holding the service alive between batches.
        let Some(strong) = inner.upgrade() else {
            return;
        };
        strong.index_wavelets(batch, true).await;
        drop(strong);
        tokio::task::yield_now().await;
    }
    if total > 0 {
        tracing::info!(
            wavelets = total,
            elapsed_ms = started.elapsed().as_millis() as u64,
            "search index caught up"
        );
    }
    if let Some(strong) = inner.upgrade() {
        strong.caught_up.send_replace(true);
    }
}

/// The wave ids an `id:` filter names: `domain/id`, the legacy
/// `domain!id`, or a bare id of the user's domain.
fn parse_wave_ids(values: &[String], local_domain: &str) -> Option<Vec<WaveId>> {
    values
        .iter()
        .map(|value| {
            if value.contains('/') {
                ModernIdSerialiser.deserialise_wave_id(value).ok()
            } else if value.contains('!') {
                LegacyIdSerialiser.deserialise_wave_id(value).ok()
            } else {
                WaveId::of(local_domain, value).ok()
            }
        })
        .collect()
}

impl SearchService {
    async fn wait_until_indexed(&self) {
        let target = lock(&self.inner.feed).seq;
        let mut applied = self.inner.applied.subscribe();
        let caught_up = applied.wait_for(|applied| *applied >= target);
        if tokio::time::timeout(INDEX_WAIT, caught_up).await.is_err() {
            tracing::warn!("search index is behind; searching anyway");
        }
    }

    /// The digest of a wave for the user, from the wavelets the index has
    /// them on plus their user-data wavelet; `None` if no conversational
    /// wavelet of the wave matches the criteria on a live look.
    async fn digest(
        &self,
        criteria: &Criteria,
        wave_id: &WaveId,
        indexed: Vec<WaveletId>,
    ) -> Result<Option<Digest>, SearchError> {
        let inner = &self.inner;
        let user = &criteria.user;
        // `ensureWavesHaveUserDataWavelet`.
        let mut wavelet_ids: BTreeSet<WaveletId> = indexed.into_iter().collect();
        if let Ok(user_data) = build_user_data_wavelet_id(user) {
            wavelet_ids.insert(user_data);
        }
        let names: Vec<WaveletName> = wavelet_ids
            .into_iter()
            .map(|wavelet_id| WaveletName::of(wave_id.clone(), wavelet_id))
            .filter(|name| inner.policy.may_access(user, name))
            .collect();
        // A cheap look first: which wavelets match, at which versions.
        let include =
            |wavelet: &WaveletData| criteria.is_own_user_data(wavelet) || criteria.matches(wavelet);
        let mut versions = Vec::new();
        let mut matching = Vec::new();
        for name in names {
            let looked = inner
                .server
                .with_wavelet(&name, |wavelet| include(wavelet).then(|| wavelet.version()))
                .await;
            match looked {
                Ok(Some(Some(version))) => {
                    versions.push((name.wavelet_id.clone(), version));
                    matching.push(name);
                }
                Ok(_) => {}
                Err(error) => {
                    tracing::warn!(wavelet = %name, %error, "cannot read wavelet for search");
                }
            }
        }
        let conversational = |id: &WaveletId| is_conversational_id(id).unwrap_or(false);
        if !versions.iter().any(|(id, _)| conversational(id)) {
            return Ok(None);
        }
        if let Some(digest) = lock(&inner.cache).get(user.address(), wave_id, &versions) {
            return Ok(Some(digest));
        }
        // Copies of the wavelets, so that the digest is built outside
        // their locks.
        let mut wavelets = Vec::with_capacity(matching.len());
        for name in &matching {
            match inner.server.get_snapshot(name).await {
                Ok(Some(committed)) if include(&committed.snapshot) => {
                    wavelets.push(committed.snapshot);
                }
                Ok(_) => {}
                Err(error) => {
                    tracing::warn!(wavelet = %name, %error, "cannot read wavelet for search");
                }
            }
        }
        if !wavelets.iter().any(|w| conversational(w.wavelet_id())) {
            return Ok(None);
        }
        let versions: Vec<(WaveletId, u64)> = wavelets
            .iter()
            .map(|wavelet| (wavelet.wavelet_id().clone(), wavelet.version()))
            .collect();
        let references: Vec<&WaveletData> = wavelets.iter().collect();
        let digest = build_digest_with_supplement(user, wave_id, &references);
        lock(&inner.cache).put(user.address(), wave_id, versions, digest.clone());
        Ok(Some(digest))
    }
}

impl SearchProvider for SearchService {
    async fn search(
        &self,
        user: &ParticipantId,
        query: &str,
        start_at: usize,
        num_results: usize,
    ) -> Result<SearchResult, SearchError> {
        self.search_as(user, query, start_at, num_results, false)
            .await
    }
}

/// Whether a query is for SQL mode: it starts with `SELECT `, in any case.
pub fn is_sql_query(query: &str) -> bool {
    let query = query.trim_start();
    query
        .get(..7)
        .is_some_and(|start| start.eq_ignore_ascii_case("select "))
}

/// Candidate ids in search order, before pagination and the live access check.
enum Matches {
    Found(Arc<Criteria>, Vec<WaveId>),
    Invalid(Option<String>),
}

impl SearchService {
    /// Like [`SearchProvider::search`]; with `allow_sql`, a query starting
    /// with `SELECT ` runs in SQL mode ([`sql`]) over the user's own data.
    /// Only the HTTP endpoint allows it, for sessions and tokens with the
    /// `sql` scope; robots and agents searching in process never do.
    pub async fn search_as(
        &self,
        user: &ParticipantId,
        query: &str,
        start_at: usize,
        num_results: usize,
        allow_sql: bool,
    ) -> Result<SearchResult, SearchError> {
        self.search_excluding(user, query, None, start_at, num_results, allow_sql)
            .await
    }

    /// Subtract a second search for the same user before counting or paging.
    pub(crate) async fn search_excluding(
        &self,
        user: &ParticipantId,
        query: &str,
        exclude: Option<&str>,
        start_at: usize,
        num_results: usize,
        allow_sql: bool,
    ) -> Result<SearchResult, SearchError> {
        let nothing = |error: Option<String>| SearchResult {
            query: query.to_owned(),
            digests: Vec::new(),
            total_results: 0,
            error,
        };
        let (criteria, mut waves) = match self.matches(user, query, allow_sql).await? {
            Matches::Found(criteria, waves) => (criteria, waves),
            Matches::Invalid(error) => return Ok(nothing(error)),
        };
        if let Some(exclude) = exclude.filter(|q| !q.trim().is_empty()) {
            match self.matches(user, exclude, allow_sql).await? {
                Matches::Found(_, ids) => {
                    let hidden: HashSet<_> = ids.into_iter().collect();
                    waves.retain(|id| !hidden.contains(id));
                }
                Matches::Invalid(error) => return Ok(nothing(error)),
            }
        }
        self.page(query, &criteria, waves, start_at, num_results)
            .await
    }

    /// One unread message total per independent query. Share the live
    /// access check and digest across overlapping results when the wavelet
    /// criteria agree. An invalid query leaves only its own slot empty.
    pub(crate) async fn unread_counts(
        &self,
        user: &ParticipantId,
        queries: &[String],
        allow_sql: bool,
    ) -> Result<Vec<Option<usize>>, SearchError> {
        let mut totals = vec![None; queries.len()];
        let mut groups: HashMap<Arc<Criteria>, HashMap<WaveId, Vec<usize>>> = HashMap::new();
        for (index, query) in queries.iter().enumerate() {
            if let Matches::Found(criteria, waves) = self.matches(user, query, allow_sql).await? {
                totals[index] = Some(0);
                let members = groups.entry(criteria).or_default();
                for id in waves {
                    members.entry(id).or_default().push(index);
                }
            }
        }
        for (criteria, members) in groups {
            // Bound the number of digests held at once, even for a whole folder.
            let ids: Vec<_> = members.keys().cloned().collect();
            for chunk in ids.chunks(64) {
                let page = self
                    .page("", &criteria, chunk.to_vec(), 0, chunk.len())
                    .await?;
                for digest in page.digests {
                    for &index in &members[&digest.wave_id] {
                        *totals[index].get_or_insert(0) += digest.unread_count;
                    }
                }
            }
        }
        Ok(totals)
    }

    async fn matches(
        &self,
        user: &ParticipantId,
        query: &str,
        allow_sql: bool,
    ) -> Result<Matches, SearchError> {
        let inner = &self.inner;
        if allow_sql && is_sql_query(query) {
            if !inner.settings.sql_enabled {
                return Ok(Matches::Invalid(Some(
                    "SQL search is turned off on this server.".to_owned(),
                )));
            }
            self.wait_until_indexed().await;
            let generation = self.generation(user);
            let found = inner
                .sql
                .run(
                    inner.server.database(),
                    user,
                    inner.shared.as_ref(),
                    inner.full_text(),
                    &generation,
                    query,
                )
                .await;
            let waves = match found {
                Ok(waves) => waves,
                Err(sql::SqlError::Query(message)) => {
                    tracing::debug!(%user, %message, "SQL search failed");
                    return Ok(Matches::Invalid(Some(message)));
                }
                Err(sql::SqlError::Storage(error)) => return Err(error.into()),
            };
            // Everything the user can see, shared waves included; the
            // live check below still decides.
            let criteria = Arc::new(Criteria {
                user: user.clone(),
                shared: inner.shared.clone(),
                is_all: true,
                with: Vec::new(),
                creators: Vec::new(),
            });
            return Ok(Matches::Found(criteria, waves));
        }

        let groups = match parse_queries(query) {
            Ok(groups) => groups,
            Err(error) => {
                // Invalid query: empty result, as in the original.
                tracing::debug!(%user, %error, "invalid search query");
                return Ok(Matches::Invalid(None));
            }
        };
        let local_domain = user.domain();
        let address = |id: &ParticipantId| id.address().to_owned();
        let user_data = build_user_data_wavelet_id(user).ok();
        let mut index_queries = Vec::with_capacity(groups.len());
        let mut criteria = None;
        let mut any_all = false;
        let mut orderings = Vec::new();
        for parsed in &groups {
            let participants = |kind, negated: bool| {
                let values = if negated {
                    parsed.negated_values(kind)
                } else {
                    parsed.values(kind)
                };
                build_validated_participant_ids(values, local_domain)
            };
            let (Ok(with), Ok(creators), Ok(not_with), Ok(not_creators)) = (
                participants(TokenQueryType::With, false),
                participants(TokenQueryType::Creator, false),
                participants(TokenQueryType::With, true),
                participants(TokenQueryType::Creator, true),
            ) else {
                tracing::debug!(%user, query, "invalid participant in search query");
                return Ok(Matches::Invalid(None));
            };
            let (Some(wave_ids), Some(not_wave_ids)) = (
                parse_wave_ids(parsed.values(TokenQueryType::Id), local_domain),
                parse_wave_ids(parsed.negated_values(TokenQueryType::Id), local_domain),
            ) else {
                tracing::debug!(%user, query, "invalid wave id in search query");
                return Ok(Matches::Invalid(None));
            };
            let text = index::fts_query_in(
                &parsed.text,
                &parsed.title,
                parsed.values(TokenQueryType::Doc),
                parsed.values(TokenQueryType::Kind),
            );
            let mut not_text = index::fts_any(
                &parsed.negated_text,
                &parsed.negated_title,
                parsed.negated_values(TokenQueryType::Doc),
                parsed.negated_values(TokenQueryType::Kind),
            );
            if text.is_some() || not_text.is_some() {
                // Just after start-up the full-text table may not be there yet.
                let mut waited = Duration::ZERO;
                while inner.fts.load(Ordering::Relaxed) == FTS_PENDING && waited < INDEX_WAIT {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                    waited += Duration::from_millis(10);
                }
                if !inner.full_text() {
                    // Without the index no wave is known to hold a data
                    // document, so leaving such waves out leaves out
                    // nothing: the inbox without planner items is then
                    // the whole inbox.
                    let only_docs_left_out = text.is_none()
                        && parsed.negated_text.is_empty()
                        && parsed.negated_title.is_empty();
                    if !only_docs_left_out {
                        // This group finds nothing; another may.
                        continue;
                    }
                    not_text = None;
                }
            }
            let is_all = !parsed.has(TokenQueryType::In);
            any_all |= is_all;
            let folders = |values: &[String]| -> Vec<Folder> {
                values
                    .iter()
                    .map(String::as_str)
                    .collect::<BTreeSet<&str>>()
                    .into_iter()
                    .filter_map(|folder| match folder {
                        "inbox" => Some(Folder::Inbox),
                        "archive" => Some(Folder::Archive),
                        "mute" | "muted" => Some(Folder::Mute),
                        "trash" => Some(Folder::Trash),
                        _ => None,
                    })
                    .collect()
            };
            for order in parsed.orderings() {
                if !orderings.contains(&order) {
                    orderings.push(order);
                }
            }
            let shared = inner
                .shared
                .as_ref()
                .filter(|_| is_all)
                .map(|shared| shared.address().to_owned());
            index_queries.push(IndexQuery {
                user: address(user),
                shared,
                user_data: user_data.clone(),
                folders: folders(parsed.values(TokenQueryType::In)),
                with: with.iter().map(address).collect(),
                creators: creators.iter().map(address).collect(),
                wave_ids,
                text,
                labels: parsed.labels(false),
                after: parsed.after(),
                before: parsed.before(),
                not_folders: folders(parsed.negated_values(TokenQueryType::In)),
                not_with: not_with.iter().map(address).collect(),
                not_creators: not_creators.iter().map(address).collect(),
                not_wave_ids,
                not_labels: parsed.labels(true),
                not_text,
            });
            // One group keeps the original's live check of `with:` and
            // `creator:`; for several, the index has applied the filters
            // and the live look checks access only.
            criteria = Some(Criteria {
                user: user.clone(),
                shared: inner.shared.clone(),
                is_all,
                with,
                creators,
            });
        }
        let criteria = match (groups.len(), criteria) {
            (1, Some(criteria)) => criteria,
            _ => Criteria {
                user: user.clone(),
                shared: inner.shared.clone(),
                is_all: any_all,
                with: Vec::new(),
                creators: Vec::new(),
            },
        };
        self.wait_until_indexed().await;
        let mut found: HashMap<WaveId, query::SortKeys> = HashMap::new();
        for index_query in index_queries {
            for keys in inner.store.find_waves(index_query).await? {
                found.entry(keys.wave_id.clone()).or_insert(keys);
            }
        }
        let mut waves: Vec<query::SortKeys> = found.into_values().collect();
        waves.sort_by(|a, b| compare(&orderings, a, b));
        let waves = waves.into_iter().map(|keys| keys.wave_id).collect();
        Ok(Matches::Found(Arc::new(criteria), waves))
    }

    /// The digests of the page of `waves` from `start_at`. A wave the live
    /// check drops (the index was behind) is made up for from further down.
    async fn page(
        &self,
        query: &str,
        criteria: &Arc<Criteria>,
        waves: Vec<WaveId>,
        start_at: usize,
        num_results: usize,
    ) -> Result<SearchResult, SearchError> {
        let inner = &self.inner;
        let user = &criteria.user;
        let shared = criteria
            .shared
            .as_ref()
            .filter(|_| criteria.is_all)
            .map(|s| s.address().to_owned());
        let total_results = waves.len();
        let mut digests = Vec::new();
        let mut position = start_at;
        while digests.len() < num_results && position < waves.len() {
            let end = waves
                .len()
                .min(position.saturating_add(num_results - digests.len()));
            let page: Vec<WaveId> = waves[position..end].to_vec();
            let views = inner
                .store
                .wavelets_in_view(page.clone(), user, shared.clone())
                .await?;
            let mut built = futures_util::stream::iter(page.into_iter().zip(views))
                .map(|(wave_id, wavelets)| {
                    let (service, criteria) = (self.clone(), Arc::clone(criteria));
                    async move { service.digest(&criteria, &wave_id, wavelets).await }
                })
                .buffered(DIGEST_CONCURRENCY);
            while let Some(digest) = built.next().await {
                digests.extend(digest?);
            }
            position = end;
        }
        tracing::debug!(%user, query, results = digests.len(), total_results, "search");
        Ok(SearchResult {
            query: query.to_owned(),
            digests,
            total_results,
            error: None,
        })
    }
}

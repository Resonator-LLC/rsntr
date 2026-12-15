//! The planner job: follows the waves, keeps the planner's tables in step
//! with them and rings due reminders.
//!
//! It does no access checks of its own. It works per local participant of
//! a wave: an account gets the reminders of the items it is on, and
//! nobody else's.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::Duration;

use resonator_model::data::WaveletData;
use resonator_model::id::util::is_conversation_root_wavelet_id;
use resonator_model::id::{ParticipantId, WaveId, WaveletId, WaveletName};
use resonator_model::operation::WaveletOperationKind;
use resonator_model::version::HashedVersion;
use sha2::{Digest, Sha256};
use tokio::sync::{mpsc, oneshot};
use tokio::task::JoinHandle;

use super::ics::{self, Event as CalendarEvent};
use super::item::{self, Item};
use crate::clock::Clock;
use crate::config::Config;
use crate::search::SearchService;
use crate::search::notices::{Notice, NoticeKind, ReminderNotice};
use crate::storage::{PlannerStore, ReminderRow, StorageError, WaveletDeltaRecord};
use crate::waveserver::{SubscriptionId, WaveBusSubscriber, WaveServer};
use crate::web_push::{MAX_ID_BYTES, MAX_TAG_BYTES, Reminder, WebPush};

/// How late a reminder may ring, in ms. A reminder that was due longer
/// ago than this when the node first sees it, or when the node gets to
/// ring it (it was down, or asleep), does not ring.
pub const GRACE: i64 = 15 * 60 * 1000;

/// Raise this when the rows worked out from an unchanged wave change
/// (how reminders are calculated): every item is then read again.
const SCAN_REVISION: u32 = 1;

/// How often due reminders are looked for.
const TICK: Duration = Duration::from_secs(5);
/// Every how many ticks the versions read are written down.
const SCAN_TICKS: u32 = 12;
/// Reminders rung in one round of a tick.
const DUE_BATCH: usize = 200;
/// Rounds of one tick at most.
const DUE_ROUNDS: usize = 25;
/// Wavelets read between two pauses of the catch-up.
const CATCH_UP_BATCH: usize = 50;
/// Reminders followed per item; more are ignored.
const MAX_REMINDERS: usize = 50;
/// Items in one calendar file; more are left out.
const MAX_CALENDAR_ITEMS: usize = 5000;
/// The name calendars show for the file.
const CALENDAR_NAME: &str = "Resonator";
/// The title of an item that has none.
const UNTITLED: &str = "Untitled";

/// How the job runs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlannerSettings {
    /// Whether due reminders ring.
    pub reminders: bool,
    /// Whether calendar files are made.
    pub calendar: bool,
    /// The zone of items that name none.
    pub zone: String,
}

impl PlannerSettings {
    pub fn from_config(config: &Config) -> Self {
        PlannerSettings {
            reminders: config.planner.reminders,
            calendar: config.planner.calendar,
            zone: config.planner.fallback_zone().to_owned(),
        }
    }
}

enum Event {
    /// The wavelet changed in a way that matters: read it again.
    Changed(WaveletName),
    /// The wavelet changed in a way that does not: only its version.
    Seen(WaveletName, u64),
    Purged(WaveletName),
    Flush(oneshot::Sender<()>),
}

struct State {
    /// The waves that have rows: items of some local account.
    items: HashSet<String>,
    /// Versions read and not yet written down.
    seen: HashMap<WaveletName, u64>,
}

struct Inner {
    server: WaveServer,
    store: PlannerStore,
    search: SearchService,
    web_push: Option<WebPush>,
    clock: Arc<dyn Clock>,
    settings: PlannerSettings,
    /// The shared domain participant, who is never an account.
    shared: Option<ParticipantId>,
    sender: mpsc::UnboundedSender<Event>,
    waiting: Mutex<Option<mpsc::UnboundedReceiver<Event>>>,
    state: Mutex<State>,
    /// Set once the catch-up is through: no reminder rings before the
    /// rows are in step with the waves and the settings.
    caught_up: std::sync::atomic::AtomicBool,
    bus_subscription: Mutex<Option<SubscriptionId>>,
}

/// The planner job; cheap to clone. Nothing runs until
/// [`Planner::spawn`].
#[derive(Clone)]
pub struct Planner {
    inner: Arc<Inner>,
}

impl std::fmt::Debug for Planner {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Planner")
            .field("settings", &self.inner.settings)
            .finish_non_exhaustive()
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

struct BusAdapter(Weak<Inner>);

impl BusAdapter {
    fn send(&self, event: Event) {
        if let Some(inner) = self.0.upgrade() {
            let _ = inner.sender.send(event);
        }
    }
}

impl WaveBusSubscriber for BusAdapter {
    fn wavelet_update(&self, wavelet: &WaveletData, deltas: &[Arc<WaveletDeltaRecord>]) {
        // Called under the wavelet's lock: only look at the kinds of the
        // operations and queue the name.
        if !is_conversation_root_wavelet_id(wavelet.wavelet_id()) {
            return;
        }
        // An item's reminders change with its fields and with who is on
        // the wave. Its text is read when a reminder rings.
        let matters = deltas.iter().any(|delta| {
            delta.transformed.ops().iter().any(|op| match op.kind() {
                WaveletOperationKind::AddParticipant { .. }
                | WaveletOperationKind::RemoveParticipant { .. } => true,
                WaveletOperationKind::Blip { blip_id, .. } => blip_id == item::FIELDS_DOC,
                _ => false,
            })
        });
        let name = wavelet.wavelet_name();
        self.send(if matters {
            Event::Changed(name)
        } else {
            Event::Seen(name, wavelet.version())
        });
    }

    fn wavelet_committed(&self, _wavelet_name: &WaveletName, _version: &HashedVersion) {}

    fn wavelet_reset(
        &self,
        wavelet_name: &WaveletName,
        _version: &HashedVersion,
        _rewound: &[Arc<WaveletDeltaRecord>],
    ) {
        if is_conversation_root_wavelet_id(&wavelet_name.wavelet_id) {
            self.send(Event::Changed(wavelet_name.clone()));
        }
    }

    fn wavelet_purged(&self, wavelet_name: &WaveletName) {
        if is_conversation_root_wavelet_id(&wavelet_name.wavelet_id) {
            self.send(Event::Purged(wavelet_name.clone()));
        }
    }
}

/// What the job reads of a root wavelet.
struct Reading {
    version: u64,
    /// The local accounts on the wave.
    accounts: Vec<String>,
    item: Option<Item>,
}

/// The wave of a row, and its root wavelet.
fn root_of(wave: &str) -> Option<WaveletName> {
    let wave = WaveId::deserialise(wave).ok()?;
    let root = WaveletId::of(wave.domain(), "conv+root").ok()?;
    Some(WaveletName::of(wave, root))
}

/// The tag of a reminder's notification: the wave and the time it is
/// due, so that the notice and the push of one reminder replace each
/// other, and two reminders of one item do not. For a wave id so long
/// that the tag would pass [`MAX_TAG_BYTES`] bytes of UTF-8, the first
/// 16 bytes of the SHA-256 of the wave id, in hex, stand for it.
///
/// The client makes the same tag for its own ring (`reminderTag` in
/// `client/src/util/reminderTag.ts`). The shared test file has cases
/// (`tags` in `testdata/planner/items.json`); change both sides together.
pub(super) fn tag(wave: &str, due_at: i64) -> String {
    let tag = format!("{wave}/reminder/{due_at}");
    if tag.len() <= MAX_TAG_BYTES {
        return tag;
    }
    let digest = Sha256::digest(wave.as_bytes());
    let short: String = digest.iter().take(16).map(|b| format!("{b:02x}")).collect();
    format!("{short}/reminder/{due_at}")
}

/// The wave id a push carries. One too long for a push is left out,
/// so the reminder is still pushed: its tag has a hash then, and a tap
/// opens the route.
fn pushed_wave(wave: &str) -> Option<String> {
    (wave.len() <= MAX_ID_BYTES).then(|| wave.to_owned())
}

impl Planner {
    /// The job for `config`; `None` unless `[planner]` has reminders or
    /// the calendar address on.
    pub fn from_config(
        config: &Config,
        server: &WaveServer,
        search: &SearchService,
        web_push: Option<WebPush>,
        clock: Arc<dyn Clock>,
    ) -> Option<Self> {
        config.planner.on().then(|| {
            Self::new(
                PlannerSettings::from_config(config),
                server,
                search,
                web_push,
                clock,
            )
        })
    }

    pub fn new(
        settings: PlannerSettings,
        server: &WaveServer,
        search: &SearchService,
        web_push: Option<WebPush>,
        clock: Arc<dyn Clock>,
    ) -> Self {
        let (sender, receiver) = mpsc::unbounded_channel();
        Planner {
            inner: Arc::new(Inner {
                store: server.database().planner_store(),
                shared: ParticipantId::shared_domain_participant(server.domain()).ok(),
                server: server.clone(),
                search: search.clone(),
                web_push,
                clock,
                settings,
                sender,
                waiting: Mutex::new(Some(receiver)),
                state: Mutex::new(State {
                    items: HashSet::new(),
                    seen: HashMap::new(),
                }),
                caught_up: std::sync::atomic::AtomicBool::new(false),
                bus_subscription: Mutex::new(None),
            }),
        }
    }

    pub fn settings(&self) -> &PlannerSettings {
        &self.inner.settings
    }

    pub fn store(&self) -> &PlannerStore {
        &self.inner.store
    }

    /// Subscribes to the wave bus and starts the job's two tasks: one
    /// catches up with what changed while the job did not run and then
    /// follows the waves, the other rings due reminders. Abort the
    /// handles and call [`Planner::shutdown`] to stop. Empty if it was
    /// started before.
    pub fn spawn(&self) -> Vec<JoinHandle<()>> {
        let Some(receiver) = lock(&self.inner.waiting).take() else {
            return Vec::new();
        };
        let id = self
            .inner
            .server
            .bus()
            .subscribe(Arc::new(BusAdapter(Arc::downgrade(&self.inner))));
        *lock(&self.inner.bus_subscription) = Some(id);
        let follower = tokio::spawn(follow(Arc::downgrade(&self.inner), receiver));
        let timer = tokio::spawn(tick(Arc::downgrade(&self.inner)));
        vec![follower, timer]
    }

    /// Detaches from the wave bus.
    pub fn shutdown(&self) {
        if let Some(id) = lock(&self.inner.bus_subscription).take() {
            self.inner.server.bus().unsubscribe(id);
        }
    }

    /// Waits until the catch-up is done and everything applied so far is
    /// in the tables, and writes down the versions read. For tests and
    /// tools.
    pub async fn flush(&self) {
        let (reply, done) = oneshot::channel();
        if self.inner.sender.send(Event::Flush(reply)).is_ok() {
            let _ = done.await;
        }
        self.inner.write_scans().await;
    }

    /// Rings the reminders that are due now. The job's timer calls this;
    /// tests call it after moving their clock. Returns how many rang.
    pub async fn fire_due(&self) -> usize {
        self.inner.fire_due().await
    }

    /// The calendar file of `account`: its dated items. `origin` is the
    /// server as the reader of the file reaches it (`https://host`), for
    /// the links to the items.
    pub async fn calendar(
        &self,
        account: &ParticipantId,
        origin: &str,
    ) -> Result<String, StorageError> {
        let inner = &self.inner;
        let mut events = Vec::new();
        let items = inner.store.items_of(account.address()).await?;
        for (wave, _) in items.into_iter().take(MAX_CALENDAR_ITEMS) {
            let Some(name) = root_of(&wave) else {
                continue;
            };
            let item = inner
                .server
                .with_wavelet(&name, |data| {
                    data.participants()
                        .contains(account)
                        .then(|| item::read_item(data))
                        .flatten()
                })
                .await;
            if let Ok(Some(Some(item))) = item
                && let Some(event) = CalendarEvent::of(
                    &item,
                    &inner.settings.zone,
                    Some(format!("{origin}/waveref/{wave}")),
                )
            {
                events.push(event);
            }
        }
        Ok(ics::calendar(
            CALENDAR_NAME,
            &events,
            inner.clock.now_millis(),
        ))
    }
}

impl Inner {
    fn is_account(&self, participant: &ParticipantId) -> bool {
        participant.domain() == self.server.domain() && Some(participant) != self.shared.as_ref()
    }

    fn read(&self, data: &WaveletData) -> Reading {
        Reading {
            version: data.version(),
            accounts: data
                .participants()
                .iter()
                .filter(|participant| self.is_account(participant))
                .map(|participant| participant.address().to_owned())
                .collect(),
            // An id that is too long to be carried around is not followed.
            item: item::read_item(data).filter(|item| item.id.len() <= MAX_ID_BYTES),
        }
    }

    /// What the rows depend on besides the waves: the revision of the
    /// calculation and the settings that go into it. The zone only
    /// matters to reminders.
    fn scan_settings(&self) -> String {
        if self.settings.reminders {
            format!("{SCAN_REVISION};reminders;zone={}", self.settings.zone)
        } else {
            format!("{SCAN_REVISION};no reminders")
        }
    }

    /// Brings the rows of one wave in step with its root wavelet.
    async fn sync(&self, name: &WaveletName) {
        let Ok(wave) = name.wave_id.serialise() else {
            return;
        };
        let reading = match self.server.with_wavelet(name, |data| self.read(data)).await {
            Ok(reading) => reading,
            Err(error) => {
                tracing::warn!(%error, "the planner cannot read a wavelet");
                return;
            }
        };
        let (version, accounts, item) = match reading {
            Some(reading) => (Some(reading.version), reading.accounts, reading.item),
            None => (None, Vec::new(), None),
        };
        let is_item = item.is_some() && !accounts.is_empty();
        // Most waves are not items and never were: nothing to write.
        if is_item || lock(&self.state).items.contains(&wave) {
            let due = self.settings.reminders.then(|| match &item {
                Some(item) => item
                    .due(&self.settings.zone)
                    .into_iter()
                    .take(MAX_REMINDERS)
                    .map(|due| (due.id, due.at))
                    .collect(),
                None => Vec::new(),
            });
            let oldest = self.clock.now_millis() - GRACE;
            let synced = self
                .store
                .sync_wave(
                    wave.clone(),
                    item.map(|item| item.id),
                    accounts,
                    due,
                    oldest,
                )
                .await;
            if let Err(error) = synced {
                tracing::warn!(%error, "the planner cannot store an item");
                return;
            }
        }
        let mut state = lock(&self.state);
        if is_item {
            state.items.insert(wave);
        } else {
            state.items.remove(&wave);
        }
        if let Some(version) = version {
            state.seen.insert(name.clone(), version);
        }
    }

    async fn forget(&self, name: &WaveletName) {
        let Ok(wave) = name.wave_id.serialise() else {
            return;
        };
        let known = {
            let mut state = lock(&self.state);
            state.seen.remove(name);
            state.items.remove(&wave)
        };
        if known && let Err(error) = self.store.forget_wave(wave).await {
            tracing::warn!(%error, "the planner cannot drop an item");
        }
    }

    /// Writes down the versions read since the last time.
    async fn write_scans(&self) {
        let seen: Vec<(WaveletName, u64)> = lock(&self.state).seen.drain().collect();
        if let Err(error) = self.store.record_scans(seen).await {
            tracing::warn!(%error, "the planner cannot note what it has read");
        }
    }

    /// Reads every root wavelet that changed while the job did not run.
    async fn catch_up(self: &Arc<Self>) {
        // What was read with other settings, or by an older calculation,
        // is read again: reminders that were off, another fallback zone.
        match self.store.reset_scans_unless(self.scan_settings()).await {
            Ok(false) => {}
            Ok(true) => tracing::info!("the planner's settings changed; reading every item again"),
            Err(error) => tracing::error!(%error, "the planner cannot check its settings"),
        }
        match self.store.known_waves().await {
            Ok(waves) => lock(&self.state).items.extend(waves),
            Err(error) => tracing::error!(%error, "the planner cannot read its tables"),
        }
        match self.store.remove_orphans().await {
            Ok(0) => {}
            Ok(removed) => tracing::info!(removed, "dropped planner rows of deleted waves"),
            Err(error) => tracing::error!(%error, "cleaning the planner tables failed"),
        }
        let stale = match self.store.stale_roots().await {
            Ok(stale) => stale,
            Err(error) => {
                tracing::error!(%error, "the planner cannot find what changed");
                Vec::new()
            }
        };
        let total = stale.len();
        if total > 0 {
            tracing::info!(wavelets = total, "the planner is behind; catching up");
        }
        let started = std::time::Instant::now();
        for batch in stale.chunks(CATCH_UP_BATCH) {
            for name in batch {
                self.sync(name).await;
            }
            self.write_scans().await;
            tokio::task::yield_now().await;
        }
        if total > 0 {
            tracing::info!(
                wavelets = total,
                elapsed_ms = started.elapsed().as_millis() as u64,
                "the planner caught up"
            );
        }
    }

    /// The item of a row as it is now, if the row still holds: the
    /// account is on the wave, the item is the same and has this
    /// reminder at this time.
    async fn current(&self, row: &ReminderRow, name: &WaveletName) -> Option<Item> {
        let reading = self
            .server
            .with_wavelet(name, |data| self.read(data))
            .await
            .ok()??;
        let item = reading.item?;
        let holds = reading.accounts.contains(&row.address)
            && item.id == row.item_id
            && item
                .due(&self.settings.zone)
                .iter()
                .any(|due| due.id == row.reminder && due.at == row.due_at);
        holds.then_some(item)
    }

    async fn fire_due(&self) -> usize {
        if !self.settings.reminders || !self.caught_up.load(std::sync::atomic::Ordering::SeqCst) {
            return 0;
        }
        let mut rang = 0;
        for _ in 0..DUE_ROUNDS {
            let now = self.clock.now_millis();
            let rows = match self.store.due(now, DUE_BATCH).await {
                Ok(rows) => rows,
                Err(error) => {
                    tracing::warn!(%error, "the planner cannot read due reminders");
                    return rang;
                }
            };
            let full = rows.len() == DUE_BATCH;
            if rows.iter().any(|row| row.due_at < now - GRACE) {
                // Too late to ring: the node was down or asleep.
                match self.store.drop_missed(now - GRACE).await {
                    Ok(missed) => tracing::info!(missed, "dropped reminders that are past"),
                    Err(error) => {
                        tracing::warn!(%error, "the planner cannot drop past reminders");
                        return rang;
                    }
                }
            }
            for row in rows.iter().filter(|row| row.due_at >= now - GRACE) {
                if self.fire(row, now).await {
                    rang += 1;
                }
            }
            if !full {
                break;
            }
        }
        rang
    }

    /// Rings one reminder, once. `false` if it did not ring.
    async fn fire(&self, row: &ReminderRow, now: i64) -> bool {
        let Some(name) = root_of(&row.wave) else {
            return false;
        };
        let Some(item) = self.current(row, &name).await else {
            // The row is behind its wave: bring it in step. That takes
            // it away or moves it.
            lock(&self.state).items.insert(row.wave.clone());
            self.sync(&name).await;
            return false;
        };
        let Ok(account) = ParticipantId::of(&row.address) else {
            return false;
        };
        // Marked before it is told: a reminder never rings twice, and
        // after a crash right here it does not ring at all.
        match self.store.mark_fired(row, now).await {
            Ok(true) => {}
            Ok(false) => return false,
            Err(error) => {
                tracing::warn!(%error, "the planner cannot mark a reminder");
                return false;
            }
        }
        let title = match item.title.trim() {
            "" => UNTITLED.to_owned(),
            title => title.to_owned(),
        };
        let body = item.when_line();
        let route = format!("/waveref/{}", row.wave);
        let tag = tag(&row.wave, row.due_at);
        self.search.notify(
            &account,
            Notice {
                kind: NoticeKind::Reminder,
                wavelet: name,
                blip_id: None,
                author: String::new(),
                title: title.clone(),
                snippet: body.clone(),
                time: row.due_at,
                reminder: Some(ReminderNotice {
                    item_id: item.id.clone(),
                    route: route.clone(),
                    tag: tag.clone(),
                }),
            },
        );
        if let Some(push) = &self.web_push {
            let pushed = push.push_reminder(
                &account,
                Reminder {
                    title,
                    body,
                    route,
                    tag,
                    wave_id: pushed_wave(&row.wave),
                    item_id: Some(item.id),
                },
            );
            if let Err(error) = pushed {
                tracing::debug!(%error, "a reminder was not pushed");
            }
        }
        true
    }
}

/// The follower task: the catch-up, then the events of the wave bus.
async fn follow(inner: Weak<Inner>, mut receiver: mpsc::UnboundedReceiver<Event>) {
    if let Some(strong) = inner.upgrade() {
        strong.catch_up().await;
        strong
            .caught_up
            .store(true, std::sync::atomic::Ordering::SeqCst);
    }
    while let Some(first) = receiver.recv().await {
        let Some(strong) = inner.upgrade() else {
            return;
        };
        // Typing gives many events for one wavelet: take what is there
        // and read each wavelet once.
        let mut events = vec![first];
        while let Ok(more) = receiver.try_recv() {
            events.push(more);
        }
        let mut changed: Vec<WaveletName> = Vec::new();
        let mut replies = Vec::new();
        for event in events {
            match event {
                Event::Changed(name) => {
                    if !changed.contains(&name) {
                        changed.push(name);
                    }
                }
                Event::Seen(name, version) => {
                    lock(&strong.state).seen.insert(name, version);
                }
                Event::Purged(name) => {
                    changed.retain(|other| *other != name);
                    strong.forget(&name).await;
                }
                Event::Flush(reply) => replies.push(reply),
            }
        }
        for name in &changed {
            strong.sync(name).await;
        }
        for reply in replies {
            let _ = reply.send(());
        }
    }
}

/// The timer task: rings due reminders, and now and then writes down the
/// versions read.
async fn tick(inner: Weak<Inner>) {
    let mut ticker = tokio::time::interval(TICK);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut ticks: u32 = 0;
    loop {
        ticker.tick().await;
        let Some(strong) = inner.upgrade() else {
            return;
        };
        strong.fire_due().await;
        ticks = ticks.wrapping_add(1);
        if ticks.is_multiple_of(SCAN_TICKS) {
            strong.write_scans().await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tags_are_short_and_tell_reminders_apart() {
        assert_eq!(tag("example.com/w+abc", 5), "example.com/w+abc/reminder/5");
        assert_ne!(tag("example.com/w+abc", 5), tag("example.com/w+abc", 6));
        let long = format!("example.com/w+{}", "a".repeat(300));
        let short = tag(&long, 1_795_702_683_000);
        assert!(short.len() <= MAX_TAG_BYTES, "{short}");
        assert!(short.ends_with("/reminder/1795702683000"));
        assert_ne!(short, tag(&format!("{long}b"), 1_795_702_683_000));
    }

    #[test]
    fn a_push_leaves_out_a_wave_id_that_is_too_long() {
        assert_eq!(
            pushed_wave("example.com/w+abc").as_deref(),
            Some("example.com/w+abc")
        );
        let longest = format!("example.com/w+{}", "a".repeat(MAX_ID_BYTES - 14));
        assert_eq!(pushed_wave(&longest), Some(longest.clone()));
        assert_eq!(pushed_wave(&format!("{longest}a")), None);
    }

    #[test]
    fn a_row_names_its_root_wavelet() {
        let name = root_of("example.com/w+abc").unwrap();
        assert_eq!(name.wave_id.serialise().unwrap(), "example.com/w+abc");
        assert_eq!(name.wavelet_id.id(), "conv+root");
        assert_eq!(name.wavelet_id.domain(), "example.com");
        assert!(root_of("no wave").is_none());
    }
}

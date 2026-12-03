//! Web Push: notifications to browsers and installed web apps through
//! their push services (RFC 8030), for people with no tab open. See
//! `docs/web-push.md`.
//!
//! A browser subscribes at its push service with this server's public key
//! ([`vapid`]) and hands the subscription to the server
//! (`/push/web/subscriptions`). To notify, the server encrypts a small
//! JSON message for that browser ([`crypto`]) and POSTs it to the
//! subscription's endpoint ([`endpoint`] says which endpoints it calls).
//! The push service sees the endpoint and the size, not the content.
//!
//! What is pushed: the notices of [`crate::search::notices`] (a finished
//! message, being added to a wave), handed over by the search service,
//! and reminders ([`WebPush::push_reminder`]). Handing over only queues;
//! one background task ([`WebPush::spawn_worker`]) does the rest.
//!
//! Off unless `[web_push] enabled`, and never on in device mode: then no
//! [`WebPush`] exists, no key is made and no task runs.

pub mod crypto;
pub mod endpoint;
pub mod vapid;

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use resonator_model::id::{IdSerialiser, ModernIdSerialiser, ParticipantId};
use serde_json::json;
use sha2::{Digest, Sha256};
use thiserror::Error;
use tokio::sync::{Semaphore, mpsc};
use tokio::task::{JoinHandle, JoinSet};

use crate::auth::rate_limit::WindowLimiter;
use crate::clock::Clock;
use crate::config::Config;
use crate::profile::derived_name;
use crate::search::notices::{Notice, NoticeKind};
use crate::storage::{Database, ProfileStore, WebPushStore, WebPushSubscription};

use self::endpoint::{EndpointPolicy, GuardedResolver};
use self::vapid::VapidKey;

/// What a push is about. A subscription names the kinds it wants.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PushKind {
    /// Someone finished a new message.
    Message,
    /// Someone added the person to a wave.
    Added,
    /// A reminder is due.
    Reminder,
}

impl PushKind {
    pub const ALL: [PushKind; 3] = [PushKind::Message, PushKind::Added, PushKind::Reminder];

    pub fn as_str(self) -> &'static str {
        match self {
            PushKind::Message => "message",
            PushKind::Added => "added",
            PushKind::Reminder => "reminder",
        }
    }

    pub fn parse(name: &str) -> Option<PushKind> {
        Self::ALL.into_iter().find(|kind| kind.as_str() == name)
    }

    /// Seconds a push service keeps an undelivered push (the `TTL`
    /// header): a day for notices, half a day for reminders.
    fn ttl_secs(self) -> u32 {
        match self {
            PushKind::Message | PushKind::Added => 24 * 3600,
            PushKind::Reminder => 12 * 3600,
        }
    }

    /// The `Urgency` header: a reminder may wake a dozing device, a
    /// message waits for it to wake.
    fn urgency(self) -> &'static str {
        match self {
            PushKind::Message | PushKind::Added => "normal",
            PushKind::Reminder => "high",
        }
    }
}

/// A reminder to push, see [`WebPush::push_reminder`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Reminder {
    /// The notification's title. Cut to [`MAX_TITLE_BYTES`].
    pub title: String,
    /// The notification's text; may be empty. Cut to
    /// [`MAX_SNIPPET_BYTES`].
    pub body: String,
    /// What a tap opens: a path of the client, starting with `/`. At
    /// most [`MAX_ROUTE_BYTES`].
    pub route: String,
    /// Notifications with the same tag replace each other, on the device
    /// and (while undelivered) at the push service. At most
    /// [`MAX_TAG_BYTES`], not empty.
    pub tag: String,
    /// The wave the reminder is about, as `domain/id`, for a client that
    /// opens it without the route. At most [`MAX_ID_BYTES`].
    pub wave_id: Option<String>,
    /// The planner item the reminder is of. At most [`MAX_ID_BYTES`].
    pub item_id: Option<String>,
}

/// Why a push was not queued.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Error)]
pub enum PushError {
    #[error("the push queue is full")]
    QueueFull,
    #[error("the reminder's route must start with / and be at most 512 bytes")]
    BadRoute,
    #[error("the reminder's tag must be 1 to 200 bytes")]
    BadTag,
    #[error("the reminder's wave id and item id must be at most 200 bytes each")]
    BadId,
}

/// Limits of the message a browser gets, in bytes of UTF-8.
pub const MAX_TITLE_BYTES: usize = 200;
pub const MAX_SNIPPET_BYTES: usize = 600;
pub const MAX_NAME_BYTES: usize = 100;
pub const MAX_ROUTE_BYTES: usize = 512;
pub const MAX_TAG_BYTES: usize = 200;
pub const MAX_ID_BYTES: usize = 200;
/// The whole message as JSON is at most this; push services take about
/// 4 KB.
pub const MAX_PAYLOAD_BYTES: usize = 2048;

/// The version of the message format, `v` in the JSON.
pub const PAYLOAD_VERSION: u32 = 1;

/// Pushes waiting for the worker at most; more are dropped.
const QUEUE: usize = 1024;
/// Deliveries (one per subscription) under way at most, retries waiting
/// included; more are dropped.
const MAX_DELIVERIES: usize = 512;
/// Requests to push services at once.
const CONCURRENT_REQUESTS: usize = 16;
/// The longest `Retry-After` honoured.
const MAX_RETRY_AFTER: Duration = Duration::from_secs(60);

/// How Web Push runs.
#[derive(Debug, Clone)]
pub struct WebPushSettings {
    /// The VAPID `sub` claim: the operator's `mailto:` or `https:` URL.
    pub subject: String,
    /// Most subscriptions per account.
    pub max_subscriptions: usize,
    /// Most pushes per account in ten minutes; 0 for no limit.
    pub max_per_ten_minutes: u32,
    pub policy: EndpointPolicy,
    /// The waits before each further try when a push service answers
    /// 429 or 5xx or cannot be reached; its length is the number of
    /// retries.
    pub retry_delays: Vec<Duration>,
    pub connect_timeout: Duration,
    pub request_timeout: Duration,
}

impl WebPushSettings {
    pub fn from_config(config: &Config) -> Self {
        WebPushSettings {
            subject: config.web_push.subject.clone(),
            max_subscriptions: config.web_push.max_subscriptions,
            max_per_ten_minutes: config.web_push.max_per_ten_minutes,
            policy: EndpointPolicy {
                allow_private: config.web_push.allow_private_endpoints,
            },
            retry_delays: vec![Duration::from_secs(2), Duration::from_secs(15)],
            connect_timeout: Duration::from_secs(10),
            request_timeout: Duration::from_secs(20),
        }
    }
}

/// Counts since start, for tests and diagnosis.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct WebPushStats {
    /// Pushes a push service accepted.
    pub sent: u64,
    /// Pushes given up on (refused, or still failing after the retries).
    pub failed: u64,
    /// Pushes not tried: the queue was full or the account over its
    /// rate limit.
    pub dropped: u64,
    /// Subscriptions removed because their push service said gone.
    pub gone: u64,
}

#[derive(Default)]
struct Counters {
    sent: AtomicU64,
    failed: AtomicU64,
    dropped: AtomicU64,
    gone: AtomicU64,
}

enum Content {
    Notice(Notice),
    Reminder(Reminder),
}

struct Job {
    account: String,
    content: Content,
}

struct Inner {
    key: VapidKey,
    settings: WebPushSettings,
    store: WebPushStore,
    profiles: ProfileStore,
    clock: Arc<dyn Clock>,
    client: reqwest::Client,
    queue: mpsc::Sender<Job>,
    /// Taken by the worker.
    waiting: Mutex<Option<mpsc::Receiver<Job>>>,
    limiter: Mutex<WindowLimiter>,
    requests: Semaphore,
    counters: Counters,
}

/// The Web Push sender; cheap to clone.
#[derive(Clone)]
pub struct WebPush {
    inner: Arc<Inner>,
}

impl std::fmt::Debug for WebPush {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WebPush")
            .field("settings", &self.inner.settings)
            .finish_non_exhaustive()
    }
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

/// `text` cut to at most `max` bytes on a character boundary, with `...`
/// at the end if something was cut.
pub fn truncate(text: &str, max: usize) -> String {
    if text.len() <= max {
        return text.to_owned();
    }
    let mut cut = max.saturating_sub(3);
    while !text.is_char_boundary(cut) {
        cut -= 1;
    }
    format!("{}...", text[..cut].trim_end())
}

/// The message for a notice. The tag is the one the open client gives
/// its own notification of the same notice
/// (`client/src/ui/app/notifier.ts`), so the two replace each other.
fn notice_payload(notice: &Notice, author_name: &str) -> serde_json::Value {
    let ids = ModernIdSerialiser;
    let wave_id = ids
        .serialise_wave_id(&notice.wavelet.wave_id)
        .unwrap_or_default();
    let tag = match notice.kind {
        NoticeKind::Added => format!("{wave_id}/added"),
        NoticeKind::Message => format!("{wave_id}/{}", notice.blip_id.as_deref().unwrap_or("")),
        // Reminders are pushed with `push_reminder`, not as notices.
        NoticeKind::Reminder => match &notice.reminder {
            Some(reminder) => reminder.tag.clone(),
            None => format!("{wave_id}/reminder"),
        },
    };
    json!({
        "v": PAYLOAD_VERSION,
        "kind": notice.kind.as_str(),
        "title": truncate(&notice.title, MAX_TITLE_BYTES),
        "snippet": truncate(&notice.snippet, MAX_SNIPPET_BYTES),
        "author": notice.author,
        "authorName": truncate(author_name, MAX_NAME_BYTES),
        "waveId": wave_id,
        "waveletId": ids.serialise_wavelet_id(&notice.wavelet.wavelet_id).ok(),
        "blipId": notice.blip_id,
        "itemId": notice.reminder.as_ref().map(|reminder| reminder.item_id.as_str()),
        "route": null,
        "tag": tag,
        "time": notice.time,
    })
}

fn reminder_payload(reminder: &Reminder, time: i64) -> serde_json::Value {
    json!({
        "v": PAYLOAD_VERSION,
        "kind": PushKind::Reminder.as_str(),
        "title": truncate(&reminder.title, MAX_TITLE_BYTES),
        "snippet": truncate(&reminder.body, MAX_SNIPPET_BYTES),
        "author": null,
        "authorName": null,
        "waveId": reminder.wave_id,
        "waveletId": null,
        "blipId": null,
        "itemId": reminder.item_id,
        "route": reminder.route,
        "tag": reminder.tag,
        "time": time,
    })
}

/// The message as bytes, at most [`MAX_PAYLOAD_BYTES`]: the snippet, then
/// the title, are halved until it fits (JSON escapes can make short text
/// long). `None` if it does not fit even without them.
fn fit(mut payload: serde_json::Value) -> Option<Vec<u8>> {
    loop {
        let bytes = payload.to_string().into_bytes();
        if bytes.len() <= MAX_PAYLOAD_BYTES {
            return Some(bytes);
        }
        let field = ["snippet", "title"].into_iter().find(|field| {
            payload[*field]
                .as_str()
                .is_some_and(|text| !text.is_empty())
        })?;
        let text = payload[field].as_str().unwrap_or_default();
        let shorter = match text.len() / 2 {
            half if half < 8 => String::new(),
            half => truncate(text, half),
        };
        payload[field] = json!(shorter);
    }
}

/// The `Topic` header: undelivered pushes with the same topic replace
/// each other at the push service. Derived from the tag with the
/// subscription's secret, so the push service cannot tell which
/// subscriptions got a push about the same thing.
fn topic(auth: &[u8], tag: &str) -> String {
    let mut hash = Sha256::new();
    hash.update(auth);
    hash.update(tag.as_bytes());
    let mut topic = crypto::encode_base64url(&hash.finalize());
    topic.truncate(32);
    topic
}

/// What a push service's answer means.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Verdict {
    Accepted,
    /// The subscription is no more.
    Gone,
    /// Worth another try.
    Later,
    Refused,
}

fn verdict(status: u16) -> Verdict {
    match status {
        200..=299 => Verdict::Accepted,
        404 | 410 => Verdict::Gone,
        429 | 500..=599 => Verdict::Later,
        _ => Verdict::Refused,
    }
}

impl WebPush {
    /// The sender for `config`, with the key kept in the data directory
    /// (made on first use). `None` if Web Push is off, which it always is
    /// in device mode, or if the key cannot be read or made.
    pub fn from_config(config: &Config, db: &Database, clock: Arc<dyn Clock>) -> Option<Self> {
        if !config.web_push_on() {
            return None;
        }
        let key = VapidKey::load_or_create(&config.web_push_key_path())
            .inspect_err(|error| tracing::error!(%error, "Web Push stays off: no key"))
            .ok()?;
        Self::new(key, WebPushSettings::from_config(config), db, clock)
            .inspect_err(|error| tracing::error!(%error, "Web Push stays off"))
            .ok()
    }

    /// The sender with the given key and settings. Nothing is sent until
    /// [`WebPush::spawn_worker`] runs.
    pub fn new(
        key: VapidKey,
        settings: WebPushSettings,
        db: &Database,
        clock: Arc<dyn Clock>,
    ) -> Result<Self, reqwest::Error> {
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .dns_resolver(Arc::new(GuardedResolver(settings.policy)))
            .connect_timeout(settings.connect_timeout)
            .timeout(settings.request_timeout)
            .user_agent("resonator-web-push")
            .build()?;
        let (queue, waiting) = mpsc::channel(QUEUE);
        Ok(WebPush {
            inner: Arc::new(Inner {
                key,
                store: db.web_push_store(),
                profiles: db.profile_store(),
                clock,
                client,
                queue,
                waiting: Mutex::new(Some(waiting)),
                limiter: Mutex::new(WindowLimiter::new(
                    settings.max_per_ten_minutes,
                    10 * 60 * 1000,
                )),
                requests: Semaphore::new(CONCURRENT_REQUESTS),
                counters: Counters::default(),
                settings,
            }),
        })
    }

    /// The server's public key, as `applicationServerKey` takes it
    /// (base64url).
    pub fn public_key(&self) -> &str {
        self.inner.key.public_key()
    }

    pub fn settings(&self) -> &WebPushSettings {
        &self.inner.settings
    }

    pub fn store(&self) -> &WebPushStore {
        &self.inner.store
    }

    pub fn stats(&self) -> WebPushStats {
        let counters = &self.inner.counters;
        WebPushStats {
            sent: counters.sent.load(Ordering::Relaxed),
            failed: counters.failed.load(Ordering::Relaxed),
            dropped: counters.dropped.load(Ordering::Relaxed),
            gone: counters.gone.load(Ordering::Relaxed),
        }
    }

    fn enqueue(&self, account: &ParticipantId, content: Content) -> Result<(), PushError> {
        let job = Job {
            account: account.address().to_owned(),
            content,
        };
        self.inner.queue.try_send(job).map_err(|_| {
            self.inner.counters.dropped.fetch_add(1, Ordering::Relaxed);
            PushError::QueueFull
        })
    }

    /// Queues the push of a notice for `account`. Never waits: this is
    /// called where notices are made. With the queue full the push is
    /// dropped.
    pub fn push_notice(&self, account: &ParticipantId, notice: &Notice) {
        let _ = self.enqueue(account, Content::Notice(notice.clone()));
    }

    /// Queues the push of a reminder to every browser of `account` that
    /// wants reminders. Never waits; sending happens in the background,
    /// with the retries and limits of every push, and nothing is
    /// reported back. An account without subscriptions costs one read.
    pub fn push_reminder(
        &self,
        account: &ParticipantId,
        reminder: Reminder,
    ) -> Result<(), PushError> {
        if !reminder.route.starts_with('/') || reminder.route.len() > MAX_ROUTE_BYTES {
            return Err(PushError::BadRoute);
        }
        if reminder.tag.is_empty() || reminder.tag.len() > MAX_TAG_BYTES {
            return Err(PushError::BadTag);
        }
        let too_long = |id: &Option<String>| id.as_ref().is_some_and(|id| id.len() > MAX_ID_BYTES);
        if too_long(&reminder.wave_id) || too_long(&reminder.item_id) {
            return Err(PushError::BadId);
        }
        self.enqueue(account, Content::Reminder(reminder))
    }

    /// Starts the task that sends what is queued. Abort the handle to
    /// stop it; deliveries under way stop with it. `None` if it was
    /// started before.
    pub fn spawn_worker(&self) -> Option<JoinHandle<()>> {
        let mut waiting = lock(&self.inner.waiting).take()?;
        let inner = Arc::clone(&self.inner);
        Some(tokio::spawn(async move {
            let mut deliveries: JoinSet<()> = JoinSet::new();
            loop {
                tokio::select! {
                    job = waiting.recv() => {
                        let Some(job) = job else { return };
                        inner.start(job, &mut deliveries).await;
                    }
                    Some(_) = deliveries.join_next() => {}
                }
            }
        }))
    }
}

impl Inner {
    fn count(&self, counter: &AtomicU64) {
        counter.fetch_add(1, Ordering::Relaxed);
    }

    /// Looks up who gets the job and starts a delivery per subscription.
    async fn start(self: &Arc<Self>, job: Job, deliveries: &mut JoinSet<()>) {
        let kind = match &job.content {
            Content::Notice(notice) => match notice.kind {
                NoticeKind::Message => PushKind::Message,
                NoticeKind::Added => PushKind::Added,
                NoticeKind::Reminder => PushKind::Reminder,
            },
            Content::Reminder(_) => PushKind::Reminder,
        };
        let subscriptions = match self.store.list(&job.account).await {
            Ok(subscriptions) => subscriptions,
            Err(error) => {
                tracing::warn!(%error, "cannot read push subscriptions");
                return;
            }
        };
        let wanted: Vec<WebPushSubscription> = subscriptions
            .into_iter()
            .filter(|s| s.kinds.split(' ').any(|name| name == kind.as_str()))
            .collect();
        if wanted.is_empty() {
            return;
        }
        let now = self.clock.now_millis();
        if lock(&self.limiter).acquire(&job.account, now).is_err() {
            self.count(&self.counters.dropped);
            tracing::debug!(account = %job.account, "push dropped: over the rate limit");
            return;
        }
        let payload = match &job.content {
            Content::Notice(notice) => {
                let name = match self.profiles.get(&notice.author).await {
                    Ok(Some(profile)) if !profile.name.is_empty() => profile.name,
                    _ => derived_name(&notice.author),
                };
                notice_payload(notice, &name)
            }
            Content::Reminder(reminder) => reminder_payload(reminder, now),
        };
        let tag = payload["tag"].as_str().unwrap_or_default().to_owned();
        let Some(message) = fit(payload) else {
            self.count(&self.counters.dropped);
            return;
        };
        let message = Arc::new(message);
        for subscription in wanted {
            if deliveries.len() >= MAX_DELIVERIES {
                self.count(&self.counters.dropped);
                tracing::warn!("push dropped: too many deliveries under way");
                continue;
            }
            let (inner, message, tag) = (Arc::clone(self), Arc::clone(&message), tag.clone());
            deliveries.spawn(async move {
                inner.deliver(subscription, kind, &message, &tag).await;
            });
        }
    }

    /// Sends one message to one subscription, trying again later when
    /// the push service asks for that. Logs name the subscription by its
    /// id and the push service by its host, never the endpoint.
    async fn deliver(
        &self,
        subscription: WebPushSubscription,
        kind: PushKind,
        message: &[u8],
        tag: &str,
    ) {
        let id = subscription.id;
        let url = match self.settings.policy.check(&subscription.endpoint) {
            Ok(url) => url,
            Err(error) => {
                self.count(&self.counters.failed);
                tracing::warn!(subscription = id, %error, "push not sent");
                return;
            }
        };
        let service = url.host_str().unwrap_or_default().to_owned();
        let body = match crypto::encrypt(&subscription.p256dh, &subscription.auth, message) {
            Ok(body) => body,
            Err(error) => {
                self.count(&self.counters.failed);
                tracing::warn!(subscription = id, %error, "push not sent");
                return;
            }
        };
        let audience = endpoint::audience(&url);
        let mut delays = self.settings.retry_delays.iter();
        loop {
            let authorization = self.key.authorization(
                &audience,
                &self.settings.subject,
                self.clock.now_millis() / 1000,
            );
            let answer = {
                let Ok(_permit) = self.requests.acquire().await else {
                    return;
                };
                self.client
                    .post(url.clone())
                    .header("ttl", kind.ttl_secs())
                    .header("urgency", kind.urgency())
                    .header("topic", topic(&subscription.auth, tag))
                    .header("content-encoding", "aes128gcm")
                    .header("content-type", "application/octet-stream")
                    .header("authorization", authorization)
                    .body(body.clone())
                    .send()
                    .await
            };
            let (outcome, status, retry_after) = match &answer {
                Ok(response) => {
                    let status = response.status().as_u16();
                    let retry_after = response
                        .headers()
                        .get("retry-after")
                        .and_then(|value| value.to_str().ok())
                        .and_then(|value| value.trim().parse::<u64>().ok())
                        .map(Duration::from_secs);
                    (verdict(status), status, retry_after)
                }
                // Not reached, or no answer in time.
                Err(_) => (Verdict::Later, 0, None),
            };
            match outcome {
                Verdict::Accepted => {
                    self.count(&self.counters.sent);
                    if let Err(error) = self.store.mark_success(id, self.clock.now_millis()).await {
                        tracing::warn!(%error, "cannot note a push");
                    }
                    tracing::debug!(subscription = id, %service, kind = kind.as_str(), "pushed");
                    return;
                }
                Verdict::Gone => {
                    match self.store.remove_gone(id, &subscription.endpoint).await {
                        Ok(true) => self.count(&self.counters.gone),
                        Ok(false) => {}
                        Err(error) => tracing::warn!(%error, "cannot remove a push subscription"),
                    }
                    tracing::info!(subscription = id, %service, status, "push subscription is gone; removed");
                    return;
                }
                Verdict::Refused => {
                    self.count(&self.counters.failed);
                    tracing::warn!(subscription = id, %service, status, "push refused");
                    return;
                }
                Verdict::Later => {
                    let Some(delay) = delays.next() else {
                        self.count(&self.counters.failed);
                        tracing::warn!(subscription = id, %service, status, "push given up after retries");
                        return;
                    };
                    // What the service asks for, within bounds.
                    let wait =
                        retry_after.map_or(*delay, |asked| asked.min(MAX_RETRY_AFTER).max(*delay));
                    tokio::time::sleep(wait).await;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use resonator_model::id::{WaveId, WaveletId, WaveletName};

    use super::*;

    fn notice(kind: NoticeKind, blip: Option<&str>, title: &str, snippet: &str) -> Notice {
        Notice {
            kind,
            wavelet: WaveletName::of(
                WaveId::of("example.com", "w+abc").unwrap(),
                WaveletId::of("example.com", "conv+root").unwrap(),
            ),
            blip_id: blip.map(str::to_owned),
            author: "alice@example.com".to_owned(),
            title: title.to_owned(),
            snippet: snippet.to_owned(),
            time: 1_795_702_683_000,
            reminder: None,
        }
    }

    #[test]
    fn text_is_cut_on_character_boundaries() {
        assert_eq!(truncate("abc", 3), "abc");
        assert_eq!(truncate("abcdefgh", 6), "abc...");
        // Armenian letters are two bytes each.
        let text = "\u{0540}\u{0561}\u{0575}\u{0565}\u{0580}\u{0565}\u{0576}";
        assert_eq!(text.len(), 14);
        let cut = truncate(text, 10);
        assert_eq!(cut, "\u{0540}\u{0561}\u{0575}...");
        assert!(cut.len() <= 10);
        // Four-byte characters.
        let cut = truncate("\u{1F600}\u{1F600}\u{1F600}", 8);
        assert_eq!(cut, "\u{1F600}...");
        assert_eq!(truncate("a   bcdefgh", 6), "a...");
    }

    #[test]
    fn a_notice_becomes_a_message_with_the_tag_of_the_open_client() {
        let payload = notice_payload(
            &notice(
                NoticeKind::Message,
                Some("b+x1"),
                "Lunch plans",
                "Noon at the square",
            ),
            "Alice",
        );
        assert_eq!(
            payload,
            json!({
                "v": 1,
                "kind": "message",
                "title": "Lunch plans",
                "snippet": "Noon at the square",
                "author": "alice@example.com",
                "authorName": "Alice",
                "waveId": "example.com/w+abc",
                "waveletId": "example.com/conv+root",
                "blipId": "b+x1",
                "itemId": null,
                "route": null,
                "tag": "example.com/w+abc/b+x1",
                "time": 1_795_702_683_000_i64,
            })
        );
        let added = notice_payload(&notice(NoticeKind::Added, None, "", ""), "Alice");
        assert_eq!(added["kind"], "added");
        assert_eq!(added["tag"], "example.com/w+abc/added");
        assert_eq!(added["blipId"], json!(null));
        let added = notice_payload(&notice(NoticeKind::Added, Some("b+2"), "", "hi"), "Alice");
        assert_eq!(added["tag"], "example.com/w+abc/added");
        assert_eq!(added["blipId"], "b+2");
    }

    #[test]
    fn a_reminder_becomes_a_message_with_its_route() {
        let payload = reminder_payload(
            &Reminder {
                title: "Dentist".to_owned(),
                body: "In 30 minutes".to_owned(),
                route: "/waveref/example.com/w+abc".to_owned(),
                tag: "example.com/w+abc/reminder/5".to_owned(),
                wave_id: Some("example.com/w+abc".to_owned()),
                item_id: Some("mx7nkf9r0fvnm".to_owned()),
            },
            5,
        );
        assert_eq!(
            payload,
            json!({
                "v": 1,
                "kind": "reminder",
                "title": "Dentist",
                "snippet": "In 30 minutes",
                "author": null,
                "authorName": null,
                "waveId": "example.com/w+abc",
                "waveletId": null,
                "blipId": null,
                "itemId": "mx7nkf9r0fvnm",
                "route": "/waveref/example.com/w+abc",
                "tag": "example.com/w+abc/reminder/5",
                "time": 5,
            })
        );
    }

    #[test]
    fn messages_stay_well_under_the_push_limit() {
        // Long text is cut.
        let long = "\u{0540}".repeat(5_000);
        let bytes = fit(notice_payload(
            &notice(NoticeKind::Message, Some("b+1"), &long, &long),
            &long,
        ))
        .unwrap();
        assert!(bytes.len() <= MAX_PAYLOAD_BYTES);
        let value: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert!(value["title"].as_str().unwrap().len() <= MAX_TITLE_BYTES);
        assert!(value["snippet"].as_str().unwrap().len() <= MAX_SNIPPET_BYTES);
        assert!(value["authorName"].as_str().unwrap().len() <= MAX_NAME_BYTES);
        assert!(value["snippet"].as_str().unwrap().ends_with("..."));
        // Text that JSON escapes to six times its length still fits.
        let control = "\u{1}".repeat(600);
        let bytes = fit(notice_payload(
            &notice(NoticeKind::Message, Some("b+1"), &control[..200], &control),
            "Alice",
        ))
        .unwrap();
        assert!(bytes.len() <= MAX_PAYLOAD_BYTES);
        assert!(serde_json::from_slice::<serde_json::Value>(&bytes).is_ok());
        const { assert!(MAX_PAYLOAD_BYTES < crypto::MAX_PLAINTEXT) };
        // What cannot fit is not sent.
        let mut hopeless = notice_payload(&notice(NoticeKind::Added, None, "", ""), "Alice");
        hopeless["route"] = json!("x".repeat(MAX_PAYLOAD_BYTES));
        assert!(fit(hopeless).is_none());
    }

    #[test]
    fn topics_are_header_safe_and_differ_per_subscription() {
        let one = topic(&[1u8; 16], "example.com/w+abc/b+1");
        let two = topic(&[2u8; 16], "example.com/w+abc/b+1");
        assert_eq!(one.len(), 32);
        assert!(
            one.chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        );
        assert_ne!(one, two);
        assert_eq!(one, topic(&[1u8; 16], "example.com/w+abc/b+1"));
        assert_ne!(one, topic(&[1u8; 16], "example.com/w+abc/b+2"));
    }

    #[test]
    fn answers_of_push_services_are_understood() {
        for (status, expected) in [
            (201, Verdict::Accepted),
            (200, Verdict::Accepted),
            (204, Verdict::Accepted),
            (404, Verdict::Gone),
            (410, Verdict::Gone),
            (429, Verdict::Later),
            (500, Verdict::Later),
            (503, Verdict::Later),
            (400, Verdict::Refused),
            (401, Verdict::Refused),
            (403, Verdict::Refused),
            (413, Verdict::Refused),
            (301, Verdict::Refused),
        ] {
            assert_eq!(verdict(status), expected, "{status}");
        }
    }

    #[test]
    fn kinds_have_names_and_headers() {
        for kind in PushKind::ALL {
            assert_eq!(PushKind::parse(kind.as_str()), Some(kind));
        }
        assert_eq!(PushKind::parse("other"), None);
        assert_eq!(PushKind::Message.urgency(), "normal");
        assert_eq!(PushKind::Reminder.urgency(), "high");
        assert_eq!(PushKind::Message.ttl_secs(), 86_400);
        assert_eq!(PushKind::Reminder.ttl_secs(), 43_200);
    }
}

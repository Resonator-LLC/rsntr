//! End-to-end tests of the planner job (`docs/reminders.md`): items made
//! through the wave server, a clock the test moves, and the reminder seen
//! as a notice on `/search/changes` and as a push at a push service that
//! runs in the test. Then the calendar address. No real push service is
//! contacted.

mod common;
#[path = "common/net.rs"]
mod net;
#[path = "common/waves.rs"]
mod waves;

use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router;
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::routing::post;
use resonator_model::docop::{Attributes, DocOpBuilder, invert};
use resonator_model::id::{ParticipantId, WaveId};
use resonator_model::operation::WaveletOperation;
use resonator_server::clock::ManualClock;
use resonator_server::config::{Config, Mode};
use resonator_server::planner::{GRACE, Planner};
use resonator_server::storage::{ReminderRow, SecretKind};
use resonator_server::waveserver::WaveServer;
use resonator_server::web_push::crypto::{
    decrypt, encode_base64url, generate_secret, public_bytes,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tempfile::TempDir;

use common::{DOMAIN, add_participant, context, delta, participant, remove_participant};
use net::{TIMEOUT, TestServer};
use waves::{create_wave, root_name, wavelet};

/// Friday 2026-11-27, 10:00 UTC.
const NOW: i64 = 1_795_773_600_000;
const MINUTE: i64 = 60_000;
/// 2026-11-27T18:00 in Yerevan, where it is four hours later than UTC.
const DINNER: i64 = NOW + 4 * 60 * MINUTE;

fn user(name: &str) -> ParticipantId {
    participant(&format!("{name}@{DOMAIN}"))
}

/// A server whose clock the test moves.
struct Rig {
    server: TestServer,
    clock: Arc<ManualClock>,
}

fn reminders_on(config: &mut Config) {
    config.planner.reminders = true;
}

async fn start(configure: impl FnOnce(&mut Config)) -> Rig {
    start_in(tempfile::tempdir().unwrap(), NOW, configure).await
}

async fn start_in(dir: TempDir, now: i64, configure: impl FnOnce(&mut Config)) -> Rig {
    let clock = Arc::new(ManualClock::new(now));
    let server = TestServer::start_in_with_clock(dir, clock.clone(), configure).await;
    Rig { server, clock }
}

impl Rig {
    fn planner(&self) -> &Planner {
        self.server
            .app()
            .state()
            .planner
            .as_ref()
            .expect("the planner job")
    }

    fn waves(&self) -> WaveServer {
        self.server.app().server().clone()
    }

    /// The reminders kept for an account, once the job has read
    /// everything.
    async fn rows(&self, name: &str) -> Vec<ReminderRow> {
        self.planner().flush().await;
        self.planner()
            .store()
            .reminders_of(user(name).address())
            .await
            .unwrap()
    }

    /// `(reminder, due, fired)` of an account's rows.
    async fn due(&self, name: &str) -> Vec<(String, i64, bool)> {
        self.rows(name)
            .await
            .into_iter()
            .map(|row| (row.reminder, row.due_at, row.fired_at.is_some()))
            .collect()
    }

    /// Rings what is due now. The job's own timer may have rung it a
    /// moment earlier, so tests look at what rang, not at who rang it.
    async fn ring(&self) {
        self.planner().flush().await;
        self.planner().fire_due().await;
    }

    async fn stop(self) -> TempDir {
        self.server.stop().await
    }
}

/// Writes the `planator` document of a wave: `fields` in place of what
/// was there.
async fn set_fields(waves: &WaveServer, author: &ParticipantId, wave: &WaveId, fields: &Value) {
    let name = root_name(wave);
    let data = wavelet(waves, &name).await;
    let mut ops = Vec::new();
    if let Some(old) = data.document("planator")
        && !old.content().to_xml_string().is_empty()
    {
        let all = old.content().as_operation();
        ops.push(WaveletOperation::blip_content(
            context(author),
            "planator",
            invert(all.as_op()).expect("inverse"),
        ));
    }
    let fields = fields.as_object().expect("fields");
    if !fields.is_empty() {
        let mut builder = DocOpBuilder::new();
        for (key, value) in fields {
            let attributes = Attributes::from_pairs([
                ("j", value.to_string()),
                ("k", key.clone()),
                ("t", "1795161600000".to_owned()),
            ])
            .expect("attributes");
            builder = builder.element_start("f", attributes).element_end();
        }
        ops.push(WaveletOperation::blip_content(
            context(author),
            "planator",
            builder.build().expect("fields"),
        ));
    }
    waves
        .submit_request_as(author, &name, delta(author, data.hashed_version(), ops))
        .await
        .expect("fields");
}

/// Makes an item: a wave titled `title` with `others` on it and these
/// fields. Its item id is `item-<id>`.
async fn item(
    waves: &WaveServer,
    author: &ParticipantId,
    id: &str,
    others: &[&ParticipantId],
    title: &str,
    fields: Value,
) -> WaveId {
    let wave = create_wave(waves, author, id, others, title).await;
    let mut fields = fields;
    fields["id"] = json!(format!("item-{id}"));
    set_fields(waves, author, &wave, &fields).await;
    wave
}

/// Dinner at 18:00 in Yerevan, with a reminder half an hour before.
fn dinner() -> Value {
    json!({
        "start": "2026-11-27T18:00",
        "tz": "Asia/Yerevan",
        "duration": 60,
        "location": {"text": "Cafe X"},
        "reminders": [30],
    })
}

async fn generation(server: &TestServer, cookie: &str) -> String {
    let body: Value = server
        .get("/search/changes", Some(cookie))
        .await
        .json()
        .await
        .unwrap();
    body["generation"].as_str().unwrap().to_owned()
}

/// The reminder notices that came after `since`.
async fn reminders_since(server: &TestServer, cookie: &str, since: &str) -> Vec<Value> {
    let response = server
        .get(
            &format!("/search/changes?since={since}&timeout=0"),
            Some(cookie),
        )
        .await;
    assert_eq!(response.status(), 200);
    let body: Value = response.json().await.unwrap();
    body["finished"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|notice| notice["kind"] == "reminder")
        .cloned()
        .collect()
}

/// The reminder notices that came since the server started (and still
/// wait: a notice is kept for two minutes).
async fn reminders_since_start(server: &TestServer, cookie: &str) -> Vec<Value> {
    let now = generation(server, cookie).await;
    let boot = now.split('-').next().unwrap();
    reminders_since(server, cookie, &format!("{boot}-0")).await
}

/// A push service on loopback that keeps what it gets.
struct FakePushService {
    addr: SocketAddr,
    pushed: Arc<Mutex<Vec<Vec<u8>>>>,
    task: tokio::task::JoinHandle<()>,
}

impl FakePushService {
    async fn start() -> Self {
        let pushed: Arc<Mutex<Vec<Vec<u8>>>> = Arc::default();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let take = |State(pushed): State<Arc<Mutex<Vec<Vec<u8>>>>>,
                    Path(_name): Path<String>,
                    body: Bytes| async move {
            pushed.lock().unwrap().push(body.to_vec());
            StatusCode::CREATED
        };
        let app = Router::new()
            .route("/push/{name}", post(take))
            .with_state(pushed.clone());
        let task = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        FakePushService { addr, pushed, task }
    }

    fn endpoint(&self, name: &str) -> String {
        format!("http://{}/push/{name}", self.addr)
    }

    fn count(&self) -> usize {
        self.pushed.lock().unwrap().len()
    }

    async fn await_pushed(&self, count: usize) -> Vec<Vec<u8>> {
        let deadline = tokio::time::Instant::now() + TIMEOUT;
        while self.count() < count {
            assert!(tokio::time::Instant::now() < deadline, "no push came");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        self.pushed.lock().unwrap().clone()
    }
}

impl Drop for FakePushService {
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// The keys of a browser's push subscription.
struct Browser {
    private: Vec<u8>,
    public: Vec<u8>,
    auth: [u8; 16],
}

impl Browser {
    fn new() -> Self {
        let secret = generate_secret().unwrap();
        Browser {
            private: secret.to_bytes().to_vec(),
            public: public_bytes(&secret.public_key()),
            auth: [7; 16],
        }
    }

    async fn subscribe(&self, server: &TestServer, cookie: &str, endpoint: &str) {
        let response = server
            .http
            .post(server.url("/push/web/subscriptions"))
            .header("Cookie", cookie)
            .json(&json!({
                "endpoint": endpoint,
                "keys": {
                    "p256dh": encode_base64url(&self.public),
                    "auth": encode_base64url(&self.auth),
                },
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 201);
    }

    fn open(&self, body: &[u8]) -> Value {
        let plain = decrypt(&self.private, &self.auth, body).expect("decrypt");
        serde_json::from_slice(&plain).expect("json")
    }
}

fn web_push_on(config: &mut Config) {
    config.web_push.enabled = true;
    config.web_push.subject = "mailto:admin@example.com".to_owned();
    config.web_push.allow_private_endpoints = true;
}

#[tokio::test]
async fn off_means_nothing_runs() {
    let off = TestServer::start().await;
    assert!(off.app().state().planner.is_none());
    let waves = off.app().server().clone();
    let cookie = off.user("alice").await;
    let alice = user("alice");
    item(&waves, &alice, "w+off", &[], "Dinner", dinner()).await;
    off.app().state().search.flush().await;
    let store = waves.database().planner_store();
    assert!(
        store
            .reminders_of(alice.address())
            .await
            .unwrap()
            .is_empty()
    );
    assert!(store.items_of(alice.address()).await.unwrap().is_empty());
    assert!(store.known_waves().await.unwrap().is_empty());
    // Nothing was read, so everything is still to be read.
    waves.database().flush().await.unwrap();
    assert_eq!(store.stale_roots().await.unwrap().len(), 1);
    for path in ["/calendar/address", "/calendar/abc.ics"] {
        assert_eq!(off.get(path, Some(&cookie)).await.status(), 404, "{path}");
    }
    let session: Value = off.get("/session", None).await.json().await.unwrap();
    assert!(session.get("calendar").is_none());
    assert!(session.get("inbox").is_none());
    let subscribers = waves.bus().subscriber_count();
    off.shutdown().await;

    // On, the job is one more subscriber of the wave bus.
    let on = start(reminders_on).await;
    assert_eq!(on.waves().bus().subscriber_count(), subscribers + 1);
    // Reminders alone do not make the calendar address.
    assert_eq!(on.server.get("/calendar/address", None).await.status(), 404);
    on.stop().await;
}

#[tokio::test]
async fn a_device_runs_the_job_only_when_told() {
    let device = TestServer::start_with(|config| config.mode = Mode::Device).await;
    assert!(device.app().state().planner.is_none());
    device.shutdown().await;

    let rig = start(|config| {
        config.mode = Mode::Device;
        reminders_on(config);
    })
    .await;
    let me = user("me");
    item(&rig.waves(), &me, "w+dev", &[], "Dinner", dinner()).await;
    assert_eq!(
        rig.due("me").await,
        [("m30".to_owned(), DINNER - 30 * MINUTE, false)]
    );
    rig.clock.set(DINNER - 30 * MINUTE);
    rig.ring().await;
    assert_eq!(
        rig.due("me").await,
        [("m30".to_owned(), DINNER - 30 * MINUTE, true)]
    );
    rig.stop().await;
}

#[tokio::test]
async fn a_due_reminder_is_a_notice_and_a_push_and_rings_once() {
    let service = FakePushService::start().await;
    let rig = start(|config| {
        reminders_on(config);
        web_push_on(config);
    })
    .await;
    let alice_cookie = rig.server.user("alice").await;
    let bob_cookie = rig.server.user("bob").await;
    let (alice, bob) = (user("alice"), user("bob"));
    let browser = Browser::new();
    browser
        .subscribe(&rig.server, &bob_cookie, &service.endpoint("bob"))
        .await;
    let waves = rig.waves();
    let wave = item(&waves, &alice, "w+dinner", &[&bob], "Dinner", dinner()).await;
    let due = DINNER - 30 * MINUTE;
    assert_eq!(rig.due("bob").await, [("m30".to_owned(), due, false)]);
    assert_eq!(rig.due("alice").await, [("m30".to_owned(), due, false)]);
    let version = wavelet(&waves, &root_name(&wave)).await.version();
    let since_alice = generation(&rig.server, &alice_cookie).await;
    let since_bob = generation(&rig.server, &bob_cookie).await;

    // Not yet.
    rig.ring().await;
    rig.clock.set(due - 1);
    rig.ring().await;
    assert_eq!(rig.due("bob").await, [("m30".to_owned(), due, false)]);
    assert!(
        reminders_since(&rig.server, &bob_cookie, &since_bob)
            .await
            .is_empty()
    );

    // Now: once for each of the two.
    rig.clock.set(due);
    rig.ring().await;
    let tag = format!("example.com/w+dinner/reminder/{due}");
    let notice = json!({
        "kind": "reminder",
        "waveId": "example.com/w+dinner",
        "waveletId": "example.com/conv+root",
        "blipId": null,
        "author": null,
        "title": "Dinner",
        "snippet": "Fri 2026-11-27 18:00, 1 h (Asia/Yerevan) \u{b7} Cafe X",
        "time": due,
        "itemId": "item-w+dinner",
        "route": "/waveref/example.com/w+dinner",
        "tag": tag,
    });
    assert_eq!(
        reminders_since(&rig.server, &bob_cookie, &since_bob).await,
        std::slice::from_ref(&notice)
    );
    assert_eq!(
        reminders_since(&rig.server, &alice_cookie, &since_alice).await,
        std::slice::from_ref(&notice)
    );
    // Bob's browser gets the push; Alice has none, so nothing is sent.
    let pushes = service.await_pushed(1).await;
    assert_eq!(
        browser.open(&pushes[0]),
        json!({
            "v": 1,
            "kind": "reminder",
            "title": "Dinner",
            "snippet": "Fri 2026-11-27 18:00, 1 h (Asia/Yerevan) \u{b7} Cafe X",
            "author": null,
            "authorName": null,
            "waveId": "example.com/w+dinner",
            "waveletId": null,
            "blipId": null,
            "itemId": "item-w+dinner",
            "route": "/waveref/example.com/w+dinner",
            "tag": tag,
            "time": due,
        })
    );

    // Once: not again at the next tick, nor later.
    rig.ring().await;
    rig.clock.advance(5 * MINUTE);
    rig.ring().await;
    assert_eq!(rig.due("bob").await, [("m30".to_owned(), due, true)]);
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(service.count(), 1);
    let again = reminders_since(&rig.server, &bob_cookie, &since_bob).await;
    assert_eq!(again.len(), 1);
    // Nothing was written into the wave.
    assert_eq!(wavelet(&waves, &root_name(&wave)).await.version(), version);
    // The route is one the server knows: it leads to the wave.
    let response = rig
        .server
        .get("/waveref/example.com/w+dinner", Some(&bob_cookie))
        .await;
    assert_eq!(response.status(), 302);
    assert_eq!(response.headers()["location"], "/#example.com/w+dinner");
    rig.stop().await;
}

#[tokio::test]
async fn the_timer_rings_without_being_asked() {
    let rig = start(reminders_on).await;
    let cookie = rig.server.user("alice").await;
    let alice = user("alice");
    item(&rig.waves(), &alice, "w+timer", &[], "Dinner", dinner()).await;
    assert_eq!(rig.rows("alice").await.len(), 1);
    let since = generation(&rig.server, &cookie).await;
    rig.clock.set(DINNER - 30 * MINUTE);
    // The job looks every five seconds.
    let deadline = tokio::time::Instant::now() + TIMEOUT;
    loop {
        let found = reminders_since(&rig.server, &cookie, &since).await;
        if !found.is_empty() {
            assert_eq!(found.len(), 1);
            assert_eq!(found[0]["title"], "Dinner");
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "the timer never rang"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    rig.stop().await;
}

#[tokio::test]
async fn reminders_survive_a_restart_and_late_ones_ring_within_the_grace_time() {
    let rig = start(reminders_on).await;
    let alice = user("alice");
    rig.server.user("alice").await;
    let waves = rig.waves();
    item(&waves, &alice, "w+soon", &[], "Dinner", dinner()).await;
    let later = json!({"start": "2026-11-27T20:00", "tz": "UTC", "reminders": [0, 60]});
    item(&waves, &alice, "w+later", &[], "Concert", later).await;
    let due = DINNER - 30 * MINUTE;
    let (seven, eight) = (NOW + 9 * 60 * MINUTE, NOW + 10 * 60 * MINUTE);
    assert_eq!(
        rig.due("alice").await,
        [
            ("m30".to_owned(), due, false),
            ("m60".to_owned(), seven, false),
            ("m0".to_owned(), eight, false),
        ]
    );
    let dir = rig.stop().await;

    // The node was down when the first one was due, for five minutes.
    let rig = start_in(dir, due + 5 * MINUTE, reminders_on).await;
    let cookie = rig.server.user("alice").await;
    rig.ring().await;
    // The job may have rung it right at start, before this test asked.
    let found = reminders_since_start(&rig.server, &cookie).await;
    assert_eq!(found.len(), 1);
    assert_eq!(found[0]["time"], due);
    assert_eq!(found[0]["title"], "Dinner");
    assert_eq!(rig.rows("alice").await[0].fired_at, Some(due + 5 * MINUTE));
    let dir = rig.stop().await;

    // What rang does not ring again after another restart.
    let rig = start_in(dir, due + 6 * MINUTE, reminders_on).await;
    let cookie = rig.server.user("alice").await;
    let since = generation(&rig.server, &cookie).await;
    rig.ring().await;
    assert_eq!(rig.rows("alice").await[0].fired_at, Some(due + 5 * MINUTE));
    assert!(
        reminders_since(&rig.server, &cookie, &since)
            .await
            .is_empty()
    );
    let dir = rig.stop().await;

    // Down for longer than the grace time: that one is past and does
    // not ring. The next one is on time.
    let rig = start_in(dir, seven + GRACE + 1, reminders_on).await;
    let cookie = rig.server.user("alice").await;
    let since = generation(&rig.server, &cookie).await;
    rig.ring().await;
    assert_eq!(
        rig.due("alice").await,
        [
            ("m30".to_owned(), due, true),
            ("m0".to_owned(), eight, false)
        ]
    );
    assert!(
        reminders_since(&rig.server, &cookie, &since)
            .await
            .is_empty()
    );
    rig.clock.set(eight);
    rig.ring().await;
    let found = reminders_since(&rig.server, &cookie, &since).await;
    assert_eq!(found.len(), 1);
    assert_eq!(found[0]["time"], eight);
    assert_eq!(found[0]["title"], "Concert");
    rig.stop().await;
}

#[tokio::test]
async fn a_reminder_that_was_past_when_first_seen_does_not_ring() {
    let rig = start(reminders_on).await;
    let alice = user("alice");
    let waves = rig.waves();
    // Due an hour ago, and a day ago.
    let old = json!({"start": "2026-11-27T09:00", "tz": "UTC", "reminders": [0, 1440]});
    item(&waves, &alice, "w+old", &[], "Missed", old).await;
    assert!(rig.rows("alice").await.is_empty());
    rig.ring().await;
    // Due five minutes ago: within the grace time, it rings.
    let recent = json!({"start": "2026-11-27T09:55", "tz": "UTC", "reminders": [0]});
    item(&waves, &alice, "w+recent", &[], "Just now", recent).await;
    assert_eq!(
        rig.due("alice").await,
        [("m0".to_owned(), NOW - 5 * MINUTE, false)]
    );
    rig.ring().await;
    assert_eq!(
        rig.due("alice").await,
        [("m0".to_owned(), NOW - 5 * MINUTE, true)]
    );
    // The edge: exactly the grace time ago still rings, a moment more
    // does not.
    let edge = json!({"reminders": ["2026-11-27T09:45", "2026-11-27T09:44"], "tz": "UTC"});
    item(&waves, &alice, "w+edge", &[], "Edge", edge).await;
    assert_eq!(GRACE, 15 * MINUTE);
    rig.ring().await;
    assert_eq!(
        rig.due("alice").await,
        [
            ("w2026-11-27T09:45".to_owned(), NOW - GRACE, true),
            ("m0".to_owned(), NOW - 5 * MINUTE, true),
        ]
    );
    // All three are known as items all the same: only reminders are past.
    let items = rig.planner().store().items_of(alice.address()).await;
    assert_eq!(items.unwrap().len(), 3);
    rig.stop().await;
}

#[tokio::test]
async fn edits_move_and_remove_reminders() {
    let rig = start(reminders_on).await;
    let alice = user("alice");
    let waves = rig.waves();
    let wave = item(&waves, &alice, "w+edit", &[], "Dinner", dinner()).await;
    let first = DINNER - 30 * MINUTE;
    assert_eq!(rig.due("alice").await, [("m30".to_owned(), first, false)]);

    // The dinner moves an hour later: so does the reminder.
    let mut fields = dinner();
    fields["id"] = json!("item-w+edit");
    fields["start"] = json!("2026-11-27T19:00");
    set_fields(&waves, &alice, &wave, &fields).await;
    let second = first + 60 * MINUTE;
    assert_eq!(rig.due("alice").await, [("m30".to_owned(), second, false)]);
    rig.clock.set(first);
    rig.ring().await;
    assert_eq!(rig.due("alice").await, [("m30".to_owned(), second, false)]);
    rig.clock.set(second);
    rig.ring().await;
    assert_eq!(rig.due("alice").await, [("m30".to_owned(), second, true)]);

    // Writing the same again changes nothing: it has rung.
    set_fields(&waves, &alice, &wave, &fields).await;
    rig.ring().await;
    assert_eq!(rig.due("alice").await, [("m30".to_owned(), second, true)]);

    // It moves again, to a time still to come: it rings again then.
    fields["start"] = json!("2026-11-27T20:00");
    set_fields(&waves, &alice, &wave, &fields).await;
    let third = second + 60 * MINUTE;
    assert_eq!(rig.due("alice").await, [("m30".to_owned(), third, false)]);
    rig.clock.set(third);
    rig.ring().await;
    assert_eq!(rig.due("alice").await, [("m30".to_owned(), third, true)]);

    // It moves into the past: nothing is kept of it.
    fields["start"] = json!("2026-11-26T20:00");
    set_fields(&waves, &alice, &wave, &fields).await;
    assert!(rig.rows("alice").await.is_empty());

    // Other reminders in place of the one; then none.
    fields["start"] = json!("2026-11-28T18:00");
    fields["reminders"] = json!([10, "2026-11-28T09:00", "not a time"]);
    set_fields(&waves, &alice, &wave, &fields).await;
    let tomorrow = DINNER + 24 * 60 * MINUTE;
    assert_eq!(
        rig.due("alice").await,
        [
            (
                "w2026-11-28T09:00".to_owned(),
                tomorrow - 9 * 60 * MINUTE,
                false
            ),
            ("m10".to_owned(), tomorrow - 10 * MINUTE, false),
        ]
    );
    fields["reminders"] = json!([]);
    set_fields(&waves, &alice, &wave, &fields).await;
    assert!(rig.rows("alice").await.is_empty());
    let store = rig.planner().store();
    assert_eq!(store.items_of(alice.address()).await.unwrap().len(), 1);

    // Without its id the wave is no item any more.
    fields["reminders"] = json!([10]);
    set_fields(&waves, &alice, &wave, &fields).await;
    assert_eq!(rig.rows("alice").await.len(), 1);
    fields.as_object_mut().unwrap().remove("id");
    set_fields(&waves, &alice, &wave, &fields).await;
    assert!(rig.rows("alice").await.is_empty());
    assert!(store.items_of(alice.address()).await.unwrap().is_empty());
    rig.stop().await;
}

#[tokio::test]
async fn a_reminder_whose_row_is_behind_the_wave_does_not_ring() {
    // The row says 13:30, the wave says otherwise: the wave is right.
    let rig = start(reminders_on).await;
    let alice = user("alice");
    let waves = rig.waves();
    item(&waves, &alice, "w+behind", &[], "Dinner", dinner()).await;
    let due = DINNER - 30 * MINUTE;
    assert_eq!(rig.rows("alice").await.len(), 1);
    let store = rig.planner().store();
    // A row for a reminder the item does not have.
    store
        .sync_wave(
            "example.com/w+behind".to_owned(),
            Some("item-w+behind".to_owned()),
            vec![alice.address().to_owned()],
            Some(vec![("m30".to_owned(), due), ("m45".to_owned(), due)]),
            0,
        )
        .await
        .unwrap();
    rig.clock.set(due);
    rig.planner().fire_due().await;
    assert_eq!(rig.due("alice").await, [("m30".to_owned(), due, true)]);
    rig.stop().await;
}

#[tokio::test]
async fn each_local_account_on_the_wave_gets_its_own_and_nobody_else() {
    let rig = start(reminders_on).await;
    let (alice, bob, dave) = (user("alice"), user("bob"), user("dave"));
    let remote = participant("carol@other.example");
    let everyone = participant(&format!("@{DOMAIN}"));
    let waves = rig.waves();
    let wave = item(
        &waves,
        &alice,
        "w+team",
        &[&bob, &remote, &everyone],
        "Dinner",
        dinner(),
    )
    .await;
    let due = DINNER - 30 * MINUTE;
    let row = [("m30".to_owned(), due, false)];
    assert_eq!(rig.due("alice").await, row);
    assert_eq!(rig.due("bob").await, row);
    // Not on the wave, although the wave is shared with the domain.
    assert!(rig.rows("dave").await.is_empty());
    let store = rig.planner().store();
    for other in [&remote, &everyone] {
        assert!(
            store
                .reminders_of(other.address())
                .await
                .unwrap()
                .is_empty()
        );
        assert!(store.items_of(other.address()).await.unwrap().is_empty());
    }

    // Dave joins: he gets the reminder too.
    let name = root_name(&wave);
    let version = wavelet(&waves, &name).await.hashed_version().clone();
    waves
        .submit_request_as(
            &alice,
            &name,
            delta(&alice, &version, vec![add_participant(&alice, &dave)]),
        )
        .await
        .unwrap();
    assert_eq!(rig.due("dave").await, row);

    // Bob leaves: his reminder goes, the others stay.
    let version = wavelet(&waves, &name).await.hashed_version().clone();
    waves
        .submit_request_as(
            &alice,
            &name,
            delta(&alice, &version, vec![remove_participant(&alice, &bob)]),
        )
        .await
        .unwrap();
    assert!(rig.rows("bob").await.is_empty());
    assert!(store.items_of(bob.address()).await.unwrap().is_empty());
    assert_eq!(rig.due("alice").await, row);
    rig.clock.set(due);
    rig.ring().await;
    let rang = [("m30".to_owned(), due, true)];
    assert_eq!(rig.due("alice").await, rang);
    assert_eq!(rig.due("dave").await, rang);
    assert!(rig.rows("bob").await.is_empty());

    // An account that is removed takes its rows along.
    rig.server.user("dave").await;
    let accounts = rig.server.app().state().auth.accounts().clone();
    accounts.remove_account(&dave).await.unwrap();
    assert!(rig.rows("dave").await.is_empty());
    assert!(store.items_of(dave.address()).await.unwrap().is_empty());
    rig.stop().await;
}

#[tokio::test]
async fn a_deleted_item_has_no_reminders() {
    let rig = start(reminders_on).await;
    let (alice, bob) = (user("alice"), user("bob"));
    let waves = rig.waves();
    let wave = item(&waves, &alice, "w+gone", &[&bob], "Dinner", dinner()).await;
    assert_eq!(rig.rows("alice").await.len(), 1);
    assert_eq!(rig.rows("bob").await.len(), 1);
    // Alice deletes the item: she leaves the wave, Bob keeps it.
    waves.delete_wave_for(&alice, &wave).await.unwrap();
    assert!(rig.rows("alice").await.is_empty());
    assert_eq!(rig.rows("bob").await.len(), 1);
    // Bob deletes it too: the wave is gone from storage.
    waves.delete_wave_for(&bob, &wave).await.unwrap();
    assert!(rig.rows("bob").await.is_empty());
    let store = rig.planner().store();
    assert!(store.known_waves().await.unwrap().is_empty());
    rig.clock.set(DINNER);
    rig.ring().await;
    assert!(rig.rows("alice").await.is_empty());
    assert!(rig.rows("bob").await.is_empty());
    rig.stop().await;
}

#[tokio::test]
async fn the_job_catches_up_with_what_changed_while_it_was_off() {
    // Off: items are made, nothing is kept.
    let rig = start(|_| {}).await;
    let alice = user("alice");
    let waves = rig.waves();
    let wave = item(&waves, &alice, "w+before", &[], "Dinner", dinner()).await;
    create_wave(&waves, &alice, "w+plain", &[], "Not an item").await;
    let dir = rig.stop().await;

    // On: the item is found at start.
    let rig = start_in(dir, NOW, reminders_on).await;
    let due = DINNER - 30 * MINUTE;
    assert_eq!(rig.due("alice").await, [("m30".to_owned(), due, false)]);
    let store = rig.planner().store().clone();
    assert!(store.stale_roots().await.unwrap().is_empty());
    assert_eq!(store.known_waves().await.unwrap(), ["example.com/w+before"]);
    let dir = rig.stop().await;

    // Off again: the item changes.
    let rig = start_in(dir, NOW, |_| {}).await;
    let waves = rig.waves();
    let mut fields = dinner();
    fields["id"] = json!("item-w+before");
    fields["reminders"] = json!([10]);
    set_fields(&waves, &alice, &wave, &fields).await;
    let dir = rig.stop().await;

    // On: the change is seen.
    let rig = start_in(dir, NOW, reminders_on).await;
    let store = rig.planner().store().clone();
    assert_eq!(
        rig.due("alice").await,
        [("m10".to_owned(), DINNER - 10 * MINUTE, false)]
    );
    assert!(store.stale_roots().await.unwrap().is_empty());
    rig.stop().await;
}

// ---- The calendar address ----

fn calendar_on(config: &mut Config) {
    config.planner.calendar = true;
}

async fn post_to(server: &TestServer, path: &str, cookie: Option<&str>) -> reqwest::Response {
    let mut request = server.http.post(server.url(path));
    if let Some(cookie) = cookie {
        request = request.header("Cookie", cookie);
    }
    request.send().await.unwrap()
}

async fn delete(server: &TestServer, path: &str, cookie: Option<&str>) -> reqwest::Response {
    let mut request = server.http.delete(server.url(path));
    if let Some(cookie) = cookie {
        request = request.header("Cookie", cookie);
    }
    request.send().await.unwrap()
}

/// Makes (or renews) the calendar address of `cookie`'s account; returns
/// its path.
async fn make_address(server: &TestServer, cookie: &str) -> String {
    let response = post_to(server, "/calendar/address", Some(cookie)).await;
    assert_eq!(response.status(), 200);
    let body: Value = response.json().await.unwrap();
    body["path"].as_str().unwrap().to_owned()
}

#[tokio::test]
async fn the_calendar_address_is_made_renewed_and_dropped() {
    let rig = start(calendar_on).await;
    let server = &rig.server;
    let alice_cookie = server.user("alice").await;
    let bob_cookie = server.user("bob").await;

    // `/session` says the calendar address is on here, and not the inbox.
    let session: Value = server.get("/session", None).await.json().await.unwrap();
    assert_eq!(session["calendar"], true);
    assert!(session.get("inbox").is_none());

    // Only for someone signed in, and changing needs the write scope.
    assert_eq!(server.get("/calendar/address", None).await.status(), 401);
    assert_eq!(
        post_to(server, "/calendar/address", None).await.status(),
        401
    );
    assert_eq!(
        delete(server, "/calendar/address", None).await.status(),
        401
    );
    let (read_only, _) = server.create_token(&alice_cookie, "look", &["read"]).await;
    let refused = server
        .http
        .post(server.url("/calendar/address"))
        .bearer_auth(&read_only)
        .send()
        .await
        .unwrap();
    assert_eq!(refused.status(), 403);
    let status: Value = server
        .get_bearer("/calendar/address", &read_only)
        .await
        .json()
        .await
        .unwrap();
    assert_eq!(status, json!({"exists": false, "created_at": null}));
    let none = delete(server, "/calendar/address", Some(&alice_cookie)).await;
    assert_eq!(none.status(), 404);

    // Made: the path is told once, the token is long and not stored.
    let response = post_to(server, "/calendar/address", Some(&alice_cookie)).await;
    assert_eq!(response.status(), 200);
    let made: Value = response.json().await.unwrap();
    assert_eq!(made["created_at"], NOW);
    let path = made["path"].as_str().unwrap().to_owned();
    let token = path
        .strip_prefix("/calendar/")
        .and_then(|rest| rest.strip_suffix(".ics"))
        .expect("the path form");
    assert_eq!(token.len(), 43);
    let status: Value = server
        .get("/calendar/address", Some(&alice_cookie))
        .await
        .json()
        .await
        .unwrap();
    assert_eq!(status, json!({"exists": true, "created_at": NOW}));
    let store = rig.planner().store();
    let stored = store
        .secret_address_by_hash(
            SecretKind::Calendar,
            Sha256::digest(token.as_bytes()).to_vec(),
        )
        .await
        .unwrap()
        .expect("stored by its hash");
    assert_eq!(stored.address, "alice@example.com");
    assert_ne!(stored.token_hash, token.as_bytes());
    assert!(!format!("{stored:?}").contains("token_hash"));

    // The file needs no sign-in.
    let file = server.get(&path, None).await;
    assert_eq!(file.status(), 200);
    assert_eq!(
        file.headers()["content-type"],
        "text/calendar; charset=utf-8"
    );
    assert_eq!(file.headers()["cache-control"], "no-store");
    assert!(
        file.text()
            .await
            .unwrap()
            .starts_with("BEGIN:VCALENDAR\r\n")
    );

    // Bob's is another one.
    let bobs = make_address(server, &bob_cookie).await;
    assert_ne!(bobs, path);

    // Renewed: the old address is dead at once.
    rig.clock.advance(MINUTE);
    let renewed = make_address(server, &alice_cookie).await;
    assert_ne!(renewed, path);
    assert_eq!(server.get(&path, None).await.status(), 404);
    assert_eq!(server.get(&renewed, None).await.status(), 200);
    assert_eq!(server.get(&bobs, None).await.status(), 200);

    // Dropped.
    let dropped = delete(server, "/calendar/address", Some(&alice_cookie)).await;
    assert_eq!(dropped.status(), 204);
    assert_eq!(server.get(&renewed, None).await.status(), 404);
    let status: Value = server
        .get("/calendar/address", Some(&alice_cookie))
        .await
        .json()
        .await
        .unwrap();
    assert_eq!(status, json!({"exists": false, "created_at": null}));
    assert_eq!(server.get(&bobs, None).await.status(), 200);

    // What is no address is not found, whatever it looks like.
    for wrong in [
        "/calendar/short.ics".to_owned(),
        format!("/calendar/{}.ics", "A".repeat(43)),
        format!("/calendar/{}", "A".repeat(43)),
        format!("/calendar/{}.ics", "%2e".repeat(43)),
        "/calendar/address.ics".to_owned(),
    ] {
        assert_eq!(server.get(&wrong, None).await.status(), 404, "{wrong}");
    }
    // An account that is removed loses its address.
    let accounts = server.app().state().auth.accounts().clone();
    accounts.remove_account(&user("bob")).await.unwrap();
    assert_eq!(server.get(&bobs, None).await.status(), 404);
    rig.stop().await;
}

#[tokio::test]
async fn the_calendar_file_holds_the_dated_items_of_its_account() {
    let rig = start(calendar_on).await;
    let server = &rig.server;
    let alice_cookie = server.user("alice").await;
    let bob_cookie = server.user("bob").await;
    let (alice, bob) = (user("alice"), user("bob"));
    let waves = rig.waves();
    let shared = item(&waves, &alice, "w+dinner", &[&bob], "Dinner", dinner()).await;
    let day = json!({"start": "2026-12-31", "tz": "Asia/Yerevan"});
    item(&waves, &alice, "w+day", &[], "New Year, at home", day).await;
    item(&waves, &alice, "w+note", &[], "A note", json!({})).await;
    let bobs = json!({"start": "2026-11-30T09:00", "tz": "UTC"});
    item(&waves, &bob, "w+bob", &[], "Bob alone", bobs).await;
    create_wave(&waves, &alice, "w+plain", &[], "Not an item").await;
    rig.planner().flush().await;
    // With the calendar alone no reminder is kept.
    assert!(rig.rows("alice").await.is_empty());
    assert_eq!(rig.planner().fire_due().await, 0);

    let path = make_address(server, &alice_cookie).await;
    let file = server.get(&path, None).await.text().await.unwrap();
    let origin = server.origin();
    let lines: Vec<String> = file
        .split("\r\n")
        .map(|line| {
            // The text of an item changes when the test runs.
            match line.strip_prefix("LAST-MODIFIED:") {
                Some(_) => "LAST-MODIFIED:<when>".to_owned(),
                None => line.to_owned(),
            }
        })
        .collect();
    assert!(file.contains("LAST-MODIFIED:20"), "{file}");
    assert_eq!(
        lines,
        [
            "BEGIN:VCALENDAR".to_owned(),
            "VERSION:2.0".to_owned(),
            "PRODID:-//Resonator//Planator//EN".to_owned(),
            "CALSCALE:GREGORIAN".to_owned(),
            "METHOD:PUBLISH".to_owned(),
            "X-WR-CALNAME:Resonator".to_owned(),
            "BEGIN:VEVENT".to_owned(),
            "UID:item-w+dinner@planator".to_owned(),
            "DTSTAMP:20261127T100000Z".to_owned(),
            "LAST-MODIFIED:<when>".to_owned(),
            "DTSTART:20261127T140000Z".to_owned(),
            "DTEND:20261127T150000Z".to_owned(),
            "SUMMARY:Dinner".to_owned(),
            format!("DESCRIPTION:{origin}/waveref/example.com/w+dinner"),
            "LOCATION:Cafe X".to_owned(),
            format!("URL:{origin}/waveref/example.com/w+dinner"),
            "END:VEVENT".to_owned(),
            "BEGIN:VEVENT".to_owned(),
            "UID:item-w+day@planator".to_owned(),
            "DTSTAMP:20261127T100000Z".to_owned(),
            "LAST-MODIFIED:<when>".to_owned(),
            "DTSTART;VALUE=DATE:20261231".to_owned(),
            "DTEND;VALUE=DATE:20270101".to_owned(),
            "SUMMARY:New Year\\, at home".to_owned(),
            format!("DESCRIPTION:{origin}/waveref/example.com/w+day"),
            format!("URL:{origin}/waveref/example.com/w+day"),
            "END:VEVENT".to_owned(),
            "END:VCALENDAR".to_owned(),
            String::new(),
        ]
    );

    // Bob's file has the shared item and his own, not Alice's.
    let bob_path = make_address(server, &bob_cookie).await;
    let file = server.get(&bob_path, None).await.text().await.unwrap();
    let uids: Vec<&str> = file
        .split("\r\n")
        .filter_map(|line| line.strip_prefix("UID:"))
        .collect();
    assert_eq!(uids, ["item-w+dinner@planator", "item-w+bob@planator"]);

    // An item Alice leaves is gone from her file, and stays in Bob's.
    waves.delete_wave_for(&alice, &shared).await.unwrap();
    rig.planner().flush().await;
    let file = server.get(&path, None).await.text().await.unwrap();
    assert!(!file.contains("item-w+dinner"));
    assert!(file.contains("item-w+day"));
    let file = server.get(&bob_path, None).await.text().await.unwrap();
    assert!(file.contains("item-w+dinner"));
    rig.stop().await;
}

#[tokio::test]
async fn the_calendar_route_is_limited_per_client() {
    let rig = start(calendar_on).await;
    let server = &rig.server;
    let cookie = server.user("alice").await;
    let path = make_address(server, &cookie).await;
    let wrong = format!("/calendar/{}.ics", "B".repeat(43));
    // Thirty requests in ten minutes, right or wrong.
    for round in 0..15 {
        assert_eq!(server.get(&path, None).await.status(), 200, "{round}");
        assert_eq!(server.get(&wrong, None).await.status(), 404, "{round}");
    }
    for limited in [&path, &wrong] {
        let response = server.get(limited, None).await;
        assert_eq!(response.status(), 429);
        let wait: u64 = response.headers()["retry-after"]
            .to_str()
            .unwrap()
            .parse()
            .unwrap();
        assert!((1..=600).contains(&wait), "{wait}");
    }
    // The routes of the signed-in account are not counted.
    assert_eq!(
        server
            .get("/calendar/address", Some(&cookie))
            .await
            .status(),
        200
    );
    rig.clock.advance(10 * MINUTE);
    assert_eq!(server.get(&path, None).await.status(), 200);
    rig.stop().await;
}

#[tokio::test]
async fn on_a_device_the_calendar_file_is_for_loopback_only() {
    // The test's requests come from loopback. With loopback as a trusted
    // proxy, a forwarded address makes one come from elsewhere.
    let token = "C".repeat(43);
    let path = format!("/calendar/{token}.ics");
    for allow_remote in [false, true] {
        let rig = start(|config| {
            config.mode = Mode::Device;
            config.device.allow_remote = allow_remote;
            config.trusted_proxies = vec!["127.0.0.1".to_owned()];
            calendar_on(config);
        })
        .await;
        let me = user("me");
        item(&rig.waves(), &me, "w+dev", &[], "Dinner", dinner()).await;
        rig.planner().flush().await;
        let hash = Sha256::digest(token.as_bytes()).to_vec();
        let store = rig.planner().store();
        store
            .set_secret_address(SecretKind::Calendar, me.address(), hash, NOW)
            .await
            .unwrap();
        let local = rig.server.get(&path, None).await;
        assert_eq!(local.status(), 200);
        assert!(local.text().await.unwrap().contains("SUMMARY:Dinner"));
        let remote = rig
            .server
            .http
            .get(rig.server.url(&path))
            .header("X-Forwarded-For", "203.0.113.9")
            .send()
            .await
            .unwrap();
        let expected = if allow_remote { 200 } else { 403 };
        assert_eq!(remote.status(), expected, "allow_remote = {allow_remote}");
        rig.stop().await;
    }
}

#[tokio::test]
async fn review_calendar_then_reminders() {
    let rig = start(calendar_on).await;
    let waves = rig.waves();
    item(&waves, &user("alice"), "w+before", &[], "Dinner", dinner()).await;
    assert!(rig.rows("alice").await.is_empty());
    assert_eq!(rig.planner().store().known_waves().await.unwrap().len(), 1);
    drop(waves);
    let dir = rig.stop().await;
    let rig = start_in(dir, NOW, |cfg| {
        calendar_on(cfg);
        reminders_on(cfg);
    })
    .await;
    let due = rig.due("alice").await;
    rig.stop().await;
    assert_eq!(due, [("m30".to_owned(), DINNER - 30 * MINUTE, false)]);
}

#[tokio::test]
async fn review_replaced_item() {
    let rig = start(reminders_on).await;
    let alice = user("alice");
    let waves = rig.waves();
    let wave = item(&waves, &alice, "w+before", &[], "Dinner", dinner()).await;
    assert_eq!(rig.rows("alice").await.len(), 1);
    let mut fields = dinner();
    fields["id"] = json!("item-replaced");
    set_fields(&waves, &alice, &wave, &fields).await;
    let rows = rig.rows("alice").await;
    rig.stop().await;
    assert_eq!(rows[0].item_id, "item-replaced");
}

/// A reminder that rang stays rung through a run with reminders off.
#[tokio::test]
async fn review_reminders_off_and_on_again_do_not_ring_twice() {
    let rig = start(reminders_on).await;
    let waves = rig.waves();
    item(&waves, &user("alice"), "w+before", &[], "Dinner", dinner()).await;
    let due = DINNER - 30 * MINUTE;
    rig.clock.set(due);
    rig.ring().await;
    assert_eq!(rig.due("alice").await, [("m30".to_owned(), due, true)]);
    drop(waves);
    let dir = rig.stop().await;
    let rig = start_in(dir, due + MINUTE, calendar_on).await;
    assert_eq!(rig.due("alice").await, [("m30".to_owned(), due, true)]);
    let dir = rig.stop().await;
    let rig = start_in(dir, due + 2 * MINUTE, |cfg| {
        calendar_on(cfg);
        reminders_on(cfg);
    })
    .await;
    rig.ring().await;
    let rows = rig.due("alice").await;
    rig.stop().await;
    assert_eq!(rows, [("m30".to_owned(), due, true)]);
}

/// Another fallback zone moves the reminders of items that name none,
/// though their waves did not change.
#[tokio::test]
async fn review_zone_change_moves_reminders() {
    let rig = start(reminders_on).await;
    let waves = rig.waves();
    let mut fields = dinner();
    fields.as_object_mut().unwrap().remove("tz");
    item(&waves, &user("alice"), "w+zone", &[], "Dinner", fields).await;
    // 18:00 UTC is four hours after 18:00 in Yerevan.
    let utc = DINNER + 4 * 60 * MINUTE - 30 * MINUTE;
    assert_eq!(rig.due("alice").await, [("m30".to_owned(), utc, false)]);
    drop(waves);
    let dir = rig.stop().await;
    let rig = start_in(dir, NOW, |cfg| {
        reminders_on(cfg);
        cfg.planner.zone = "Asia/Yerevan".to_owned();
    })
    .await;
    let rows = rig.due("alice").await;
    rig.stop().await;
    assert_eq!(rows, [("m30".to_owned(), DINNER - 30 * MINUTE, false)]);
}

/// An item replaced by another with the same reminder rings once, for
/// the new item.
#[tokio::test]
async fn review_replaced_item_rings_once() {
    let rig = start(reminders_on).await;
    let alice = user("alice");
    let waves = rig.waves();
    let wave = item(&waves, &alice, "w+before", &[], "Dinner", dinner()).await;
    let mut fields = dinner();
    fields["id"] = json!("item-replaced");
    set_fields(&waves, &alice, &wave, &fields).await;
    let due = DINNER - 30 * MINUTE;
    rig.clock.set(due);
    rig.ring().await;
    rig.ring().await;
    let rows = rig.rows("alice").await;
    rig.stop().await;
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].item_id, "item-replaced");
    assert!(rows[0].fired_at.is_some());
}

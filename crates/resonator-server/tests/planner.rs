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
use resonator_server::storage::ReminderRow;
use resonator_server::waveserver::WaveServer;
use resonator_server::web_push::crypto::{
    decrypt, encode_base64url, generate_secret, public_bytes,
};
use serde_json::{Value, json};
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
            vec![("m30".to_owned(), due), ("m45".to_owned(), due)],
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

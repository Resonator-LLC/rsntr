//! End-to-end tests of Web Push (`docs/web-push.md`): the routes, and
//! pushes sent to a push service that runs in the test. The fake service
//! listens on loopback (reached through `allow_private_endpoints`, the
//! tests' escape hatch) and opens what it gets as a browser would, with
//! the subscription's private key. No real push service is contacted.

mod common;
#[path = "common/net.rs"]
mod net;
#[path = "common/waves.rs"]
mod waves;

use std::collections::VecDeque;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router;
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use resonator_model::id::{ParticipantId, WaveId};
use resonator_server::clock::SystemClock;
use resonator_server::config::{Config, Mode};
use resonator_server::storage::WebPushSubscription;
use resonator_server::waveserver::{WaveServer, WaveletProvider};
use resonator_server::web_push::crypto::{
    decrypt, encode_base64url, generate_secret, public_bytes,
};
use resonator_server::web_push::endpoint::EndpointPolicy;
use resonator_server::web_push::vapid::{VapidKey, parse_authorization, verify_token};
use resonator_server::web_push::{PushError, Reminder, WebPush, WebPushSettings};
use serde_json::{Value, json};

use common::{DOMAIN, TestDb, add_participant, delta, no_op, participant};
use net::{TIMEOUT, TestServer};
use waves::{append_blip, create_wave, root_name};

const SUBJECT: &str = "mailto:admin@example.com";

fn user(name: &str) -> ParticipantId {
    participant(&format!("{name}@{DOMAIN}"))
}

/// What the fake push service got in one request.
#[derive(Clone)]
struct Pushed {
    /// The last part of the path: which subscription.
    name: String,
    headers: HeaderMap,
    body: Vec<u8>,
}

#[derive(Clone, Default)]
struct Shared {
    pushed: Arc<Mutex<Vec<Pushed>>>,
    /// The statuses to answer with, in order; 201 when empty.
    answers: Arc<Mutex<VecDeque<u16>>>,
}

/// A push service on loopback.
struct FakePushService {
    addr: SocketAddr,
    shared: Shared,
    task: tokio::task::JoinHandle<()>,
}

async fn take_push(
    State(shared): State<Shared>,
    Path(name): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    shared.pushed.lock().unwrap().push(Pushed {
        name,
        headers,
        body: body.to_vec(),
    });
    let status = shared.answers.lock().unwrap().pop_front().unwrap_or(201);
    let status = StatusCode::from_u16(status).unwrap();
    if status.is_redirection() {
        return (status, [("location", "/push/redirected")]).into_response();
    }
    if status == StatusCode::TOO_MANY_REQUESTS {
        return (status, [("retry-after", "0")]).into_response();
    }
    status.into_response()
}

impl FakePushService {
    async fn start() -> Self {
        let shared = Shared::default();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let app = Router::new()
            .route("/push/{name}", post(take_push))
            .with_state(shared.clone());
        let task = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        FakePushService { addr, shared, task }
    }

    fn origin(&self) -> String {
        format!("http://{}", self.addr)
    }

    fn endpoint(&self, name: &str) -> String {
        format!("{}/push/{name}", self.origin())
    }

    fn answer_with(&self, statuses: &[u16]) {
        self.shared.answers.lock().unwrap().extend(statuses);
    }

    fn pushed(&self) -> Vec<Pushed> {
        self.shared.pushed.lock().unwrap().clone()
    }

    fn pushed_to(&self, name: &str) -> Vec<Pushed> {
        self.pushed()
            .into_iter()
            .filter(|push| push.name == name)
            .collect()
    }

    /// Waits until `name` got `count` requests and returns them.
    async fn await_pushed(&self, name: &str, count: usize) -> Vec<Pushed> {
        eventually(|| self.pushed_to(name).len() >= count).await;
        self.pushed_to(name)
    }

    fn stop(self) {
        self.task.abort();
    }
}

/// Waits until `done` holds.
async fn eventually(done: impl Fn() -> bool) {
    let deadline = tokio::time::Instant::now() + TIMEOUT;
    while !done() {
        assert!(tokio::time::Instant::now() < deadline, "timed out waiting");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

/// A moment in which a push that should not come could have come.
async fn a_while() {
    tokio::time::sleep(Duration::from_millis(300)).await;
}

/// The keys of a browser's push subscription.
struct Browser {
    private: Vec<u8>,
    public: Vec<u8>,
    auth: [u8; 16],
}

impl Browser {
    fn new(seed: u8) -> Self {
        let secret = generate_secret().unwrap();
        Browser {
            private: secret.to_bytes().to_vec(),
            public: public_bytes(&secret.public_key()),
            auth: [seed; 16],
        }
    }

    /// What `PushSubscription.toJSON()` gives.
    fn subscription(&self, endpoint: &str) -> Value {
        json!({
            "endpoint": endpoint,
            "expirationTime": null,
            "keys": {
                "p256dh": encode_base64url(&self.public),
                "auth": encode_base64url(&self.auth),
            },
        })
    }

    /// Opens a push as the browser would.
    fn open(&self, push: &Pushed) -> Value {
        let plain = decrypt(&self.private, &self.auth, &push.body).expect("decrypt");
        serde_json::from_slice(&plain).expect("json")
    }

    fn stored(&self, address: &str, endpoint: &str, kinds: &str) -> WebPushSubscription {
        WebPushSubscription {
            id: 0,
            address: address.to_owned(),
            endpoint: endpoint.to_owned(),
            p256dh: self.public.clone(),
            auth: self.auth.to_vec(),
            label: String::new(),
            kinds: kinds.to_owned(),
            created_at: 1,
            last_success_at: None,
        }
    }
}

fn enable(config: &mut Config) {
    config.web_push.enabled = true;
    config.web_push.subject = SUBJECT.to_owned();
    config.web_push.allow_private_endpoints = true;
}

async fn post_json(
    server: &TestServer,
    path: &str,
    cookie: Option<&str>,
    body: &Value,
) -> reqwest::Response {
    let mut request = server.http.post(server.url(path)).json(body);
    if let Some(cookie) = cookie {
        request = request.header("Cookie", cookie);
    }
    request.send().await.expect("post")
}

async fn delete(server: &TestServer, path: &str, cookie: Option<&str>) -> reqwest::Response {
    let mut request = server.http.delete(server.url(path));
    if let Some(cookie) = cookie {
        request = request.header("Cookie", cookie);
    }
    request.send().await.expect("delete")
}

async fn subscriptions(server: &TestServer, cookie: &str) -> Vec<Value> {
    let response = server.get("/push/web/subscriptions", Some(cookie)).await;
    assert_eq!(response.status(), 200);
    let body: Value = response.json().await.unwrap();
    body["subscriptions"].as_array().unwrap().clone()
}

/// Subscribes `browser` for the account of `cookie`; returns the id.
async fn subscribe(
    server: &TestServer,
    cookie: &str,
    browser: &Browser,
    endpoint: &str,
    kinds: Option<&[&str]>,
) -> i64 {
    let mut body = browser.subscription(endpoint);
    if let Some(kinds) = kinds {
        body["kinds"] = json!(kinds);
    }
    let response = post_json(server, "/push/web/subscriptions", Some(cookie), &body).await;
    assert_eq!(response.status(), 201);
    response.json::<Value>().await.unwrap()["id"]
        .as_i64()
        .unwrap()
}

/// Submits a lone no-op as `author`: "done editing".
async fn done_editing(waves: &WaveServer, author: &ParticipantId, wave: &WaveId) {
    let name = root_name(wave);
    let snapshot = waves.get_snapshot(&name).await.unwrap().unwrap().snapshot;
    waves
        .submit_request_as(
            author,
            &name,
            delta(author, snapshot.hashed_version(), vec![no_op(author)]),
        )
        .await
        .expect("no-op");
}

fn header<'a>(push: &'a Pushed, name: &str) -> &'a str {
    push.headers
        .get(name)
        .unwrap_or_else(|| panic!("no {name} header"))
        .to_str()
        .unwrap()
}

#[tokio::test]
async fn off_means_no_routes_no_key_and_no_sender() {
    let server = TestServer::start().await;
    let cookie = server.user("alice").await;
    assert!(server.app().state().web_push.is_none());
    for path in ["/push/web/key", "/push/web/subscriptions"] {
        assert_eq!(
            server.get(path, Some(&cookie)).await.status(),
            404,
            "{path}"
        );
        assert_eq!(server.get(path, None).await.status(), 404, "{path}");
    }
    let session: Value = server.get("/session", None).await.json().await.unwrap();
    assert!(session.get("web_push").is_none());
    let browser = Browser::new(1);
    let body = browser.subscription("https://push.example.net/x");
    let response = post_json(&server, "/push/web/subscriptions", Some(&cookie), &body).await;
    assert_eq!(response.status(), 404);
    let response = delete(&server, "/push/web/subscriptions/1", Some(&cookie)).await;
    assert_eq!(response.status(), 404);
    // Notices are made as before, and nothing is kept for pushing.
    let waves = server.app().server().clone();
    let (alice, bob) = (user("alice"), user("bob"));
    server.user("bob").await;
    let wave = create_wave(&waves, &alice, "w+off", &[&bob], "Plans").await;
    done_editing(&waves, &alice, &wave).await;
    server.app().state().search.flush().await;
    let dir = server.stop().await;
    assert!(!dir.path().join("web-push.key").exists());
}

#[tokio::test]
async fn a_device_never_has_web_push() {
    let server = TestServer::start_with(|config| {
        enable(config);
        config.mode = Mode::Device;
    })
    .await;
    assert!(server.app().state().config.web_push.enabled);
    assert!(!server.app().state().config.web_push_on());
    assert!(server.app().state().web_push.is_none());
    assert_eq!(server.get("/push/web/key", None).await.status(), 404);
    let dir = server.stop().await;
    assert!(!dir.path().join("web-push.key").exists());
}

#[tokio::test]
async fn enabling_needs_a_subject() {
    let dir = tempfile::tempdir().unwrap();
    let mut config = TestServer::config_in(&dir);
    config.web_push.enabled = true;
    assert!(config.validate().is_err());
    config.web_push.subject = SUBJECT.to_owned();
    assert!(config.validate().is_ok());
}

#[tokio::test]
async fn the_key_is_served_to_signed_in_accounts_and_survives_a_restart() {
    let server = TestServer::start_with(enable).await;
    let cookie = server.user("alice").await;
    assert_eq!(server.get("/push/web/key", None).await.status(), 401);
    let session: Value = server.get("/session", None).await.json().await.unwrap();
    assert_eq!(session["web_push"], true);
    let response = server.get("/push/web/key", Some(&cookie)).await;
    assert_eq!(response.status(), 200);
    let body: Value = response.json().await.unwrap();
    let key = body["public_key"].as_str().unwrap().to_owned();
    let point = resonator_server::web_push::crypto::decode_base64url(&key).unwrap();
    assert_eq!((point.len(), point[0]), (65, 4));
    let dir = server.stop().await;
    let path = dir.path().join("web-push.key");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&path).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
    }
    // The private key is in the file and nowhere in the answer.
    let private = std::fs::read_to_string(&path).unwrap();
    assert!(!body.to_string().contains(private.trim()));
    let server = TestServer::start_in(dir, enable).await;
    let cookie = server.user("alice").await;
    let again: Value = server
        .get("/push/web/key", Some(&cookie))
        .await
        .json()
        .await
        .unwrap();
    assert_eq!(again["public_key"], key.as_str());
    server.shutdown().await;
}

#[tokio::test]
async fn subscriptions_are_added_listed_and_removed_by_their_account_only() {
    let server = TestServer::start_with(|config| {
        enable(config);
        config.web_push.max_subscriptions = 2;
    })
    .await;
    let alice = server.user("alice").await;
    let bob = server.user("bob").await;
    let browser = Browser::new(1);
    let endpoint = "http://127.0.0.1:9/push/one";

    // Nobody signed in: nothing.
    let body = browser.subscription(endpoint);
    let path = "/push/web/subscriptions";
    assert_eq!(server.get(path, None).await.status(), 401);
    assert_eq!(post_json(&server, path, None, &body).await.status(), 401);
    assert_eq!(
        delete(&server, &format!("{path}/1"), None).await.status(),
        401
    );

    // Added, with a label from the browser's User-Agent.
    let response = server
        .http
        .post(server.url(path))
        .header("Cookie", &alice)
        .header(
            "User-Agent",
            "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0",
        )
        .json(&body)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 201);
    let added: Value = response.json().await.unwrap();
    let id = added["id"].as_i64().unwrap();
    assert_eq!(added["endpoint"], endpoint);
    assert_eq!(added["label"], "Firefox on Linux");
    assert_eq!(added["kinds"], json!(["message", "added", "reminder"]));
    assert!(added["created_at"].as_i64().unwrap() > 0);
    assert_eq!(added["last_success_at"], Value::Null);
    // The keys are never given back.
    assert!(added.get("keys").is_none() && added.get("p256dh").is_none());
    assert_eq!(
        subscriptions(&server, &alice).await,
        std::slice::from_ref(&added)
    );

    // Again from the same browser: the same row, changed.
    let mut changed = browser.subscription(endpoint);
    changed["label"] = json!("  Work laptop ");
    changed["kinds"] = json!(["reminder"]);
    let response = post_json(&server, path, Some(&alice), &changed).await;
    assert_eq!(response.status(), 200);
    let replaced: Value = response.json().await.unwrap();
    assert_eq!(replaced["id"], id);
    assert_eq!(replaced["label"], "Work laptop");
    assert_eq!(replaced["kinds"], json!(["reminder"]));
    assert_eq!(replaced["created_at"], added["created_at"]);

    // Bob sees and removes only his own.
    assert_eq!(subscriptions(&server, &bob).await, Vec::<Value>::new());
    let response = delete(&server, &format!("{path}/{id}"), Some(&bob)).await;
    assert_eq!(response.status(), 404);
    assert_eq!(subscriptions(&server, &alice).await.len(), 1);

    // A token needs the write scope to change, the read scope to look.
    let (read_token, _) = server.create_token(&alice, "reader", &["read"]).await;
    assert_eq!(server.get_bearer(path, &read_token).await.status(), 200);
    assert_eq!(
        server
            .get_bearer("/push/web/key", &read_token)
            .await
            .status(),
        200
    );
    let response = server
        .http
        .post(server.url(path))
        .bearer_auth(&read_token)
        .json(&body)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 403);
    let response = server
        .http
        .delete(server.url(&format!("{path}/{id}")))
        .bearer_auth(&read_token)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 403);

    // At most two per account; a known endpoint still goes through.
    let second = Browser::new(2).subscription("http://127.0.0.1:9/push/two");
    assert_eq!(
        post_json(&server, path, Some(&alice), &second)
            .await
            .status(),
        201
    );
    let third = Browser::new(3).subscription("http://127.0.0.1:9/push/three");
    let response = post_json(&server, path, Some(&alice), &third).await;
    assert_eq!(response.status(), 409);
    assert_eq!(
        post_json(&server, path, Some(&alice), &second)
            .await
            .status(),
        200
    );

    // A browser belongs to who signed in there last.
    let response = post_json(&server, path, Some(&bob), &body).await;
    assert_eq!(response.status(), 200);
    assert_eq!(response.json::<Value>().await.unwrap()["id"], id);
    assert_eq!(subscriptions(&server, &bob).await.len(), 1);
    let left = subscriptions(&server, &alice).await;
    assert_eq!(left.len(), 1);
    assert_eq!(left[0]["endpoint"], "http://127.0.0.1:9/push/two");

    // Removed.
    let other = left[0]["id"].as_i64().unwrap();
    let response = delete(&server, &format!("{path}/{other}"), Some(&alice)).await;
    assert_eq!(response.status(), 204);
    let response = delete(&server, &format!("{path}/{other}"), Some(&alice)).await;
    assert_eq!(response.status(), 404);
    let response = delete(&server, &format!("{path}/nonsense"), Some(&alice)).await;
    assert_eq!(response.status(), 404);
    assert!(subscriptions(&server, &alice).await.is_empty());

    // An account that is removed takes its subscriptions along.
    let state = server.app().state();
    state
        .auth
        .accounts()
        .remove_account(&user("bob"))
        .await
        .unwrap();
    let store = state.web_push.as_ref().unwrap().store();
    assert!(store.list("bob@example.com").await.unwrap().is_empty());
    server.shutdown().await;
}

#[tokio::test]
async fn bad_subscriptions_and_unsafe_endpoints_are_refused() {
    // Without the escape hatch, as on a real server.
    let server = TestServer::start_with(|config| {
        enable(config);
        config.web_push.allow_private_endpoints = false;
    })
    .await;
    let cookie = server.user("alice").await;
    let browser = Browser::new(1);
    let path = "/push/web/subscriptions";
    for endpoint in [
        "http://push.example.net/x",
        "https://127.0.0.1/x",
        "https://127.1/x",
        "https://[::1]/x",
        "https://10.1.2.3/x",
        "https://192.168.0.10:8443/x",
        "https://169.254.169.254/latest/meta-data/",
        "https://100.127.138.26/x",
        "https://localhost/x",
        "https://user:secret@8.8.8.8/x",
        "ftp://8.8.8.8/x",
        "not a url",
        "",
    ] {
        let body = browser.subscription(endpoint);
        let response = post_json(&server, path, Some(&cookie), &body).await;
        assert_eq!(response.status(), 400, "{endpoint}");
        let text = response.text().await.unwrap();
        assert!(text.contains("Endpoint refused"), "{endpoint}: {text}");
    }
    let good = "https://8.8.8.8/push/x";
    let mut body = browser.subscription(good);
    for (pointer, value) in [
        ("/keys/p256dh", json!("AAAA")),
        ("/keys/p256dh", json!(encode_base64url(&[4u8; 65]))),
        ("/keys/auth", json!(encode_base64url(&[1u8; 15]))),
        ("/keys/auth", json!("***")),
        ("/kinds", json!(["message", "weather"])),
        ("/endpoint", json!(7)),
    ] {
        let mut broken = body.clone();
        match pointer {
            "/kinds" => broken["kinds"] = value,
            _ => *broken.pointer_mut(pointer).unwrap() = value,
        }
        let response = post_json(&server, path, Some(&cookie), &broken).await;
        assert_eq!(response.status(), 400, "{pointer}");
    }
    let response = server
        .http
        .post(server.url(path))
        .header("Cookie", &cookie)
        .body("{")
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 400);
    assert!(subscriptions(&server, &cookie).await.is_empty());
    // A cross-site page cannot add one with the person's cookie.
    let response = server
        .http
        .post(server.url(path))
        .header("Cookie", &cookie)
        .header("Origin", "https://evil.example")
        .json(&body)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 403);
    // A public https endpoint is taken (padded base64 too). Nothing is
    // sent to it here: adding makes no request.
    body["keys"]["auth"] = json!(format!("{}==", encode_base64url(&browser.auth)));
    let response = post_json(&server, path, Some(&cookie), &body).await;
    assert_eq!(response.status(), 201);
    server.shutdown().await;
}

#[tokio::test]
async fn finished_messages_and_being_added_are_pushed_encrypted() {
    let service = FakePushService::start().await;
    let server = TestServer::start_with(enable).await;
    let alice_cookie = server.user("alice").await;
    let bob_cookie = server.user("bob").await;
    let carol_cookie = server.user("carol").await;
    let dave_cookie = server.user("dave").await;
    let erin_cookie = server.user("erin").await;
    let (alice, bob, carol, dave, erin) = (
        user("alice"),
        user("bob"),
        user("carol"),
        user("dave"),
        user("erin"),
    );
    let (alice_browser, bob_browser, bob_phone, carol_browser, dave_browser, erin_browser) = (
        Browser::new(1),
        Browser::new(2),
        Browser::new(3),
        Browser::new(4),
        Browser::new(5),
        Browser::new(6),
    );
    subscribe(
        &server,
        &alice_cookie,
        &alice_browser,
        &service.endpoint("alice"),
        None,
    )
    .await;
    let bob_id = subscribe(
        &server,
        &bob_cookie,
        &bob_browser,
        &service.endpoint("bob"),
        None,
    )
    .await;
    subscribe(
        &server,
        &bob_cookie,
        &bob_phone,
        &service.endpoint("bob-phone"),
        None,
    )
    .await;
    // Carol wants no message pushes, Dave no "added" ones.
    let only_added: &[&str] = &["added"];
    let only_messages: &[&str] = &["message"];
    subscribe(
        &server,
        &carol_cookie,
        &carol_browser,
        &service.endpoint("carol"),
        Some(only_added),
    )
    .await;
    subscribe(
        &server,
        &dave_cookie,
        &dave_browser,
        &service.endpoint("dave"),
        Some(only_messages),
    )
    .await;
    subscribe(
        &server,
        &erin_cookie,
        &erin_browser,
        &service.endpoint("erin"),
        None,
    )
    .await;
    let key: Value = server
        .get("/push/web/key", Some(&bob_cookie))
        .await
        .json()
        .await
        .unwrap();
    let key = key["public_key"].as_str().unwrap().to_owned();

    let waves = server.app().server().clone();
    let search = server.app().state().search.clone();
    let wave = create_wave(&waves, &alice, "w+one", &[&bob, &carol], "Plans").await;
    done_editing(&waves, &alice, &wave).await;
    search.flush().await;
    // Alice made the wave with Bob and Carol on it: they are told they
    // were added, Bob on both of his browsers.
    let first = service.await_pushed("bob", 1).await;
    assert_eq!(bob_browser.open(&first[0])["kind"], "added");
    service.await_pushed("bob-phone", 1).await;
    let first = service.await_pushed("carol", 1).await;
    assert_eq!(carol_browser.open(&first[0])["kind"], "added");

    // A reply is pushed when it is done, not while it is written.
    append_blip(
        &waves,
        &alice,
        &wave,
        "Lunch at noon? \u{0540}\u{0561}\u{0575}",
    )
    .await;
    search.flush().await;
    a_while().await;
    assert_eq!(service.pushed_to("bob").len(), 1);
    done_editing(&waves, &alice, &wave).await;
    let pushes = service.await_pushed("bob", 2).await;
    let push = &pushes[1];

    // The request is a Web Push request (RFC 8030, 8291, 8292).
    assert_eq!(header(push, "content-encoding"), "aes128gcm");
    assert_eq!(header(push, "content-type"), "application/octet-stream");
    assert_eq!(header(push, "ttl"), "86400");
    assert_eq!(header(push, "urgency"), "normal");
    let topic = header(push, "topic");
    assert_eq!(topic.len(), 32);
    let (token, sent_key) = parse_authorization(header(push, "authorization")).unwrap();
    assert_eq!(sent_key, key);
    let claims = verify_token(token, &key).expect("the token verifies with the served key");
    assert_eq!(claims["aud"], service.origin());
    assert_eq!(claims["sub"], SUBJECT);
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64;
    let exp = claims["exp"].as_i64().unwrap();
    assert!(exp > now && exp <= now + 24 * 3600, "{exp}");
    assert!(push.body.len() < 4096);

    // The body opens with the browser's key only, and says what happened.
    assert!(!String::from_utf8_lossy(&push.body).contains("Lunch"));
    let message = bob_browser.open(push);
    let blip = message["blipId"].as_str().unwrap().to_owned();
    assert!(blip.starts_with("b+"));
    assert_eq!(
        message,
        json!({
            "v": 1,
            "kind": "message",
            "title": "Plans",
            "snippet": "Lunch at noon? \u{0540}\u{0561}\u{0575}",
            "author": "alice@example.com",
            "authorName": "Alice",
            "waveId": "example.com/w+one",
            "waveletId": "example.com/conv+root",
            "blipId": blip,
            "itemId": null,
            "route": null,
            "tag": format!("example.com/w+one/{blip}"),
            "time": message["time"],
        })
    );
    assert!(message["time"].as_i64().unwrap() > 0);
    assert!(decrypt(&alice_browser.private, &alice_browser.auth, &push.body).is_err());
    // Bob's other browser got its own copy, sealed for it, on another
    // topic.
    let phone = service.await_pushed("bob-phone", 2).await;
    assert_eq!(bob_phone.open(&phone[1]), message);
    assert_ne!(phone[1].body, push.body);
    assert_ne!(header(&phone[1], "topic"), topic);
    // Not the author, and not who turned message pushes off.
    a_while().await;
    assert!(service.pushed_to("alice").is_empty());
    assert_eq!(service.pushed_to("carol").len(), 1);

    // The push service's yes is noted.
    eventually(|| server.app().state().web_push.as_ref().unwrap().stats().sent >= 4).await;
    let listed = subscriptions(&server, &bob_cookie).await;
    let noted = listed.iter().find(|s| s["id"] == bob_id).unwrap();
    assert!(noted["last_success_at"].as_i64().unwrap() > 0);

    // Being added is pushed to who wants that.
    let name = root_name(&wave);
    let snapshot = waves.get_snapshot(&name).await.unwrap().unwrap().snapshot;
    waves
        .submit_request_as(
            &bob,
            &name,
            delta(
                &bob,
                snapshot.hashed_version(),
                vec![add_participant(&bob, &dave), add_participant(&bob, &erin)],
            ),
        )
        .await
        .expect("add dave and erin");
    let added = service.await_pushed("erin", 1).await;
    let message = erin_browser.open(&added[0]);
    assert_eq!(message["kind"], "added");
    assert_eq!(message["author"], "bob@example.com");
    assert_eq!(message["authorName"], "Bob");
    assert_eq!(message["title"], "Plans");
    assert_eq!(message["blipId"], Value::Null);
    assert_eq!(message["tag"], "example.com/w+one/added");
    a_while().await;
    assert!(service.pushed_to("dave").is_empty());
    assert!(service.pushed_to("redirected").is_empty());
    server.shutdown().await;
    service.stop();
}

#[tokio::test]
async fn subscriptions_the_push_service_calls_gone_are_removed() {
    let service = FakePushService::start().await;
    let server = TestServer::start_with(enable).await;
    let alice_cookie = server.user("alice").await;
    let bob_cookie = server.user("bob").await;
    let (alice, bob) = (user("alice"), user("bob"));
    let (old, older, kept) = (Browser::new(1), Browser::new(2), Browser::new(3));
    let waves = server.app().server().clone();
    let push = server.app().state().web_push.clone().unwrap();
    let wave = create_wave(&waves, &alice, "w+gone", &[&bob], "Plans").await;
    done_editing(&waves, &alice, &wave).await;
    server.app().state().search.flush().await;
    a_while().await;
    assert!(service.pushed().is_empty());

    subscribe(&server, &bob_cookie, &old, &service.endpoint("old"), None).await;
    let _ = alice_cookie;
    service.answer_with(&[410]);
    append_blip(&waves, &alice, &wave, "One").await;
    done_editing(&waves, &alice, &wave).await;
    service.await_pushed("old", 1).await;
    eventually(|| push.stats().gone == 1).await;
    assert!(subscriptions(&server, &bob_cookie).await.is_empty());

    // 404 means the same; a subscription that works stays.
    subscribe(
        &server,
        &bob_cookie,
        &older,
        &service.endpoint("older"),
        None,
    )
    .await;
    service.answer_with(&[404]);
    append_blip(&waves, &alice, &wave, "Two").await;
    done_editing(&waves, &alice, &wave).await;
    service.await_pushed("older", 1).await;
    eventually(|| push.stats().gone == 2).await;
    assert!(subscriptions(&server, &bob_cookie).await.is_empty());

    subscribe(&server, &bob_cookie, &kept, &service.endpoint("kept"), None).await;
    append_blip(&waves, &alice, &wave, "Three").await;
    done_editing(&waves, &alice, &wave).await;
    let pushes = service.await_pushed("kept", 1).await;
    assert_eq!(kept.open(&pushes[0])["snippet"], "Three");
    eventually(|| push.stats().sent == 1).await;
    assert_eq!(subscriptions(&server, &bob_cookie).await.len(), 1);
    // Nothing more went to the ones that are gone.
    assert_eq!(service.pushed_to("old").len(), 1);
    assert_eq!(service.pushed_to("older").len(), 1);
    server.shutdown().await;
    service.stop();
}

/// A sender of its own on a fresh database, with short retry waits.
struct Sender {
    push: WebPush,
    worker: tokio::task::JoinHandle<()>,
    _db: TestDb,
}

impl Sender {
    fn start(configure: impl FnOnce(&mut WebPushSettings)) -> Self {
        let db = TestDb::new();
        let mut settings = WebPushSettings {
            subject: SUBJECT.to_owned(),
            max_subscriptions: 10,
            max_per_ten_minutes: 0,
            policy: EndpointPolicy {
                allow_private: true,
            },
            retry_delays: vec![Duration::from_millis(20), Duration::from_millis(40)],
            connect_timeout: Duration::from_secs(5),
            request_timeout: Duration::from_secs(5),
        };
        configure(&mut settings);
        let push = WebPush::new(
            VapidKey::generate().unwrap(),
            settings,
            &db.open(),
            Arc::new(SystemClock),
        )
        .unwrap();
        let worker = push.spawn_worker().expect("first worker");
        assert!(push.spawn_worker().is_none());
        Sender {
            push,
            worker,
            _db: db,
        }
    }

    async fn add(&self, browser: &Browser, address: &str, endpoint: &str, kinds: &str) {
        self.push
            .store()
            .put(browser.stored(address, endpoint, kinds), 10)
            .await
            .unwrap();
    }

    fn stop(self) {
        self.worker.abort();
    }
}

fn reminder(title: &str) -> Reminder {
    Reminder {
        title: title.to_owned(),
        body: "In 30 minutes".to_owned(),
        route: "/#/agenda/example.com/w+abc".to_owned(),
        tag: "reminder/example.com/w+abc".to_owned(),
        wave_id: None,
        item_id: None,
    }
}

#[tokio::test]
async fn reminders_reach_the_browsers_that_want_them() {
    let service = FakePushService::start().await;
    let sender = Sender::start(|_| {});
    let (laptop, phone, other) = (Browser::new(1), Browser::new(2), Browser::new(3));
    let bob = user("bob");
    sender
        .add(
            &laptop,
            bob.address(),
            &service.endpoint("laptop"),
            "message added reminder",
        )
        .await;
    sender
        .add(
            &phone,
            bob.address(),
            &service.endpoint("phone"),
            "message added",
        )
        .await;
    sender
        .add(
            &other,
            "carol@example.com",
            &service.endpoint("carol"),
            "reminder",
        )
        .await;
    sender
        .push
        .push_reminder(&bob, reminder("Dentist"))
        .unwrap();
    let pushes = service.await_pushed("laptop", 1).await;
    let message = laptop.open(&pushes[0]);
    assert_eq!(
        message,
        json!({
            "v": 1,
            "kind": "reminder",
            "title": "Dentist",
            "snippet": "In 30 minutes",
            "author": null,
            "authorName": null,
            "waveId": null,
            "waveletId": null,
            "blipId": null,
            "itemId": null,
            "route": "/#/agenda/example.com/w+abc",
            "tag": "reminder/example.com/w+abc",
            "time": message["time"],
        })
    );
    assert_eq!(header(&pushes[0], "urgency"), "high");
    assert_eq!(header(&pushes[0], "ttl"), "43200");
    // The same reminder again replaces the first at the push service:
    // the same topic.
    sender
        .push
        .push_reminder(&bob, reminder("Dentist"))
        .unwrap();
    let pushes = service.await_pushed("laptop", 2).await;
    assert_eq!(header(&pushes[0], "topic"), header(&pushes[1], "topic"));
    a_while().await;
    assert!(service.pushed_to("phone").is_empty());
    assert!(service.pushed_to("carol").is_empty());
    // Someone without subscriptions: nothing happens.
    sender
        .push
        .push_reminder(&user("nobody"), reminder("x"))
        .unwrap();
    // Reminders that cannot be shown are refused at once.
    for (route, tag, error) in [
        ("agenda", "t", PushError::BadRoute),
        ("https://evil.example/", "t", PushError::BadRoute),
        ("/ok", "", PushError::BadTag),
    ] {
        let bad = Reminder {
            route: route.to_owned(),
            tag: tag.to_owned(),
            ..reminder("x")
        };
        assert_eq!(sender.push.push_reminder(&bob, bad), Err(error));
    }
    let long = Reminder {
        route: format!("/{}", "a".repeat(600)),
        ..reminder("x")
    };
    assert_eq!(
        sender.push.push_reminder(&bob, long),
        Err(PushError::BadRoute)
    );
    // Long text is cut on a character boundary; the push stays small.
    let wordy = Reminder {
        title: "\u{0540}".repeat(2_000),
        body: "\u{1F600}".repeat(2_000),
        ..reminder("x")
    };
    sender.push.push_reminder(&bob, wordy).unwrap();
    let pushes = service.await_pushed("laptop", 3).await;
    assert!(pushes[2].body.len() < 2_300, "{}", pushes[2].body.len());
    let message = laptop.open(&pushes[2]);
    assert!(message["title"].as_str().unwrap().ends_with("..."));
    assert!(
        message["snippet"]
            .as_str()
            .unwrap()
            .ends_with("\u{1F600}...")
    );
    sender.stop();
    service.stop();
}

#[tokio::test]
async fn pushes_are_retried_with_waits_and_then_given_up() {
    let service = FakePushService::start().await;
    let sender = Sender::start(|_| {});
    let browser = Browser::new(1);
    let bob = user("bob");
    sender
        .add(&browser, bob.address(), &service.endpoint("b"), "reminder")
        .await;
    let stats = || sender.push.stats();

    // Busy, then asked to slow down, then taken.
    service.answer_with(&[503, 429, 201]);
    sender.push.push_reminder(&bob, reminder("one")).unwrap();
    eventually(|| stats().sent == 1).await;
    let pushes = service.pushed_to("b");
    assert_eq!(pushes.len(), 3);
    // The retries carry the same sealed message.
    assert_eq!(pushes[0].body, pushes[2].body);
    assert_eq!(stats().failed, 0);

    // Still failing after two retries: given up, the subscription stays.
    service.answer_with(&[500, 502, 504]);
    sender.push.push_reminder(&bob, reminder("two")).unwrap();
    eventually(|| stats().failed == 1).await;
    assert_eq!(service.pushed_to("b").len(), 6);

    // A refusal is not retried, and a redirect is not followed.
    for (status, failed) in [(400, 2), (403, 3), (413, 4), (307, 5), (301, 6)] {
        service.answer_with(&[status]);
        sender.push.push_reminder(&bob, reminder("three")).unwrap();
        eventually(|| stats().failed == failed).await;
    }
    a_while().await;
    assert_eq!(service.pushed_to("b").len(), 11);
    assert!(service.pushed_to("redirected").is_empty());
    assert_eq!(
        sender.push.store().list(bob.address()).await.unwrap().len(),
        1
    );
    assert_eq!(stats().gone, 0);

    // A push service that cannot be reached: tried three times.
    let unreachable = Browser::new(2);
    let carol = user("carol");
    sender
        .add(
            &unreachable,
            carol.address(),
            "http://127.0.0.1:9/push/x",
            "reminder",
        )
        .await;
    sender.push.push_reminder(&carol, reminder("four")).unwrap();
    eventually(|| stats().failed == 7).await;
    assert_eq!(
        sender
            .push
            .store()
            .list(carol.address())
            .await
            .unwrap()
            .len(),
        1
    );
    sender.stop();
    service.stop();
}

#[tokio::test]
async fn an_account_is_pushed_to_only_so_often() {
    let service = FakePushService::start().await;
    let sender = Sender::start(|settings| settings.max_per_ten_minutes = 2);
    let (bob_browser, carol_browser) = (Browser::new(1), Browser::new(2));
    let (bob, carol) = (user("bob"), user("carol"));
    sender
        .add(
            &bob_browser,
            bob.address(),
            &service.endpoint("bob"),
            "reminder",
        )
        .await;
    sender
        .add(
            &carol_browser,
            carol.address(),
            &service.endpoint("carol"),
            "reminder",
        )
        .await;
    for title in ["one", "two", "three", "four"] {
        sender.push.push_reminder(&bob, reminder(title)).unwrap();
    }
    sender.push.push_reminder(&carol, reminder("hers")).unwrap();
    service.await_pushed("carol", 1).await;
    eventually(|| sender.push.stats().dropped == 2).await;
    a_while().await;
    let pushes = service.pushed_to("bob");
    assert_eq!(pushes.len(), 2);
    assert_eq!(bob_browser.open(&pushes[1])["title"], "two");
    sender.stop();
    service.stop();
}

#[tokio::test]
async fn a_stored_endpoint_that_is_not_public_is_never_called() {
    // A real server's policy, with an endpoint that got into the table
    // some other way: it is checked again before every push.
    let service = FakePushService::start().await;
    let sender = Sender::start(|settings| settings.policy.allow_private = false);
    let browser = Browser::new(1);
    let bob = user("bob");
    sender
        .add(
            &browser,
            bob.address(),
            &service.endpoint("bob"),
            "reminder",
        )
        .await;
    let by_name = format!("http://localhost:{}/push/named", service.addr.port());
    sender
        .add(&Browser::new(2), bob.address(), &by_name, "reminder")
        .await;
    let https_by_name = format!("https://localhost:{}/push/named", service.addr.port());
    sender
        .add(&Browser::new(3), bob.address(), &https_by_name, "reminder")
        .await;
    sender.push.push_reminder(&bob, reminder("one")).unwrap();
    // Two refused before any request, one (https to a name that resolves
    // to this machine) refused by the resolver on each try.
    eventually(|| sender.push.stats().failed == 3).await;
    assert!(service.pushed().is_empty());
    sender.stop();
    service.stop();
}

//! End-to-end tests of the inbox address (`docs/inbox-address.md`): the
//! real server, posts over HTTP, and the items read back from their
//! waves with the node's own item reader.

mod common;
#[path = "common/net.rs"]
mod net;

use std::sync::Arc;

use base64::Engine;
use reqwest::multipart::{Form, Part};
use resonator_model::data::WaveletData;
use resonator_model::id::{ParticipantId, WaveId, WaveletId, WaveletName};
use resonator_model::proto::json::from_json;
use resonator_model::proto::search::SearchResponse;
use resonator_server::attachment::AttachmentId;
use resonator_server::clock::ManualClock;
use resonator_server::config::{Config, Mode};
use resonator_server::planner::item::{Item, read_item};
use resonator_server::storage::SecretKind;
use resonator_server::waveserver::WaveletProvider;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tempfile::TempDir;

use common::{DOMAIN, participant};
use net::TestServer;

/// Friday 2026-11-27, 10:00 UTC.
const NOW: i64 = 1_795_773_600_000;
const MINUTE: i64 = 60_000;

/// A picture of one pixel.
const PNG: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

fn png() -> Vec<u8> {
    base64::engine::general_purpose::STANDARD
        .decode(PNG)
        .unwrap()
}

fn user(name: &str) -> ParticipantId {
    participant(&format!("{name}@{DOMAIN}"))
}

fn inbox_on(config: &mut Config) {
    config.planner.inbox = true;
}

struct Rig {
    server: TestServer,
    clock: Arc<ManualClock>,
}

async fn start(configure: impl FnOnce(&mut Config)) -> Rig {
    start_in(tempfile::tempdir().unwrap(), configure).await
}

async fn start_in(dir: TempDir, configure: impl FnOnce(&mut Config)) -> Rig {
    let clock = Arc::new(ManualClock::new(NOW));
    let server = TestServer::start_in_with_clock(dir, clock.clone(), configure).await;
    Rig { server, clock }
}

async fn with_cookie(request: reqwest::RequestBuilder, cookie: Option<&str>) -> reqwest::Response {
    match cookie {
        Some(cookie) => request.header("Cookie", cookie),
        None => request,
    }
    .send()
    .await
    .unwrap()
}

/// Makes (or renews) the inbox address of `cookie`'s account; returns
/// its path.
async fn make_address(server: &TestServer, cookie: &str) -> String {
    let request = server.http.post(server.url("/inbox/address"));
    let response = with_cookie(request, Some(cookie)).await;
    assert_eq!(response.status(), 200);
    let body: Value = response.json().await.unwrap();
    body["path"].as_str().unwrap().to_owned()
}

/// Gives an account an inbox address with a token the test knows.
async fn give_address(server: &TestServer, account: &ParticipantId, token: &str) -> String {
    server
        .app()
        .server()
        .database()
        .planner_store()
        .set_secret_address(
            SecretKind::Inbox,
            account.address(),
            Sha256::digest(token.as_bytes()).to_vec(),
            NOW,
        )
        .await
        .unwrap();
    format!("/inbox/{token}")
}

async fn post_text(server: &TestServer, path: &str, text: &str) -> reqwest::Response {
    server
        .http
        .post(server.url(path))
        .header("Content-Type", "text/plain; charset=utf-8")
        .body(text.to_owned())
        .send()
        .await
        .unwrap()
}

/// The answer of a post that made an item: its title.
async fn made(response: reqwest::Response) -> String {
    let status = response.status();
    let body = response.text().await.unwrap();
    assert_eq!(status, 201, "{body}");
    let body: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(body["ok"], true);
    body["title"].as_str().unwrap().to_owned()
}

/// The waves a search for the planner's data document finds for the
/// account: what the client's `PlannerSync` lists items by.
async fn item_waves(server: &TestServer, cookie: &str) -> Vec<WaveId> {
    server.app().state().search.flush().await;
    let response = server
        .http
        .get(server.url("/search/"))
        .query(&[
            ("query", "doc:planator"),
            ("index", "0"),
            ("numResults", "100"),
        ])
        .header("Cookie", cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    let found: SearchResponse = from_json(&response.text().await.unwrap()).unwrap();
    found
        .digests
        .iter()
        .map(|digest| WaveId::deserialise(digest.wave_id.as_deref().unwrap()).unwrap())
        .collect()
}

async fn root(server: &TestServer, wave: &WaveId) -> WaveletData {
    let name = WaveletName::of(
        wave.clone(),
        WaveletId::of(wave.domain(), "conv+root").unwrap(),
    );
    server
        .app()
        .server()
        .get_snapshot(&name)
        .await
        .unwrap()
        .expect("the root wavelet")
        .snapshot
}

/// The one item wave the account has that is not in `known`, with the
/// item read from it. Adds it to `known`.
async fn new_item(
    server: &TestServer,
    cookie: &str,
    known: &mut Vec<WaveId>,
) -> (WaveletData, Item) {
    let waves = item_waves(server, cookie).await;
    let fresh: Vec<&WaveId> = waves.iter().filter(|wave| !known.contains(wave)).collect();
    assert_eq!(fresh.len(), 1, "one new item wave");
    let wave = fresh[0].clone();
    known.push(wave.clone());
    let data = root(server, &wave).await;
    let item = read_item(&data).expect("the wave is an item");
    (data, item)
}

fn xml(data: &WaveletData, document: &str) -> String {
    data.document(document)
        .unwrap_or_else(|| panic!("no document {document}"))
        .content()
        .to_xml_string()
}

/// The root blip of an item wave, without the mark of the title.
fn text_xml(data: &WaveletData) -> String {
    let blip = data
        .document_ids()
        .find(|id| id.starts_with("b+"))
        .expect("a blip")
        .to_owned();
    xml(data, &blip)
        .replace("<?a \"conv/title\"=\"\"?>", "")
        .replace("<?a \"conv/title\"?>", "")
}

#[tokio::test]
async fn off_means_no_routes() {
    let token = "A".repeat(43);
    for calendar in [false, true] {
        let server = TestServer::start_with(|config| config.planner.calendar = calendar).await;
        let cookie = server.user("alice").await;
        let path = give_address(&server, &user("alice"), &token).await;
        assert_eq!(
            server.get("/inbox/address", Some(&cookie)).await.status(),
            404
        );
        let request = server.http.post(server.url("/inbox/address"));
        assert_eq!(with_cookie(request, Some(&cookie)).await.status(), 404);
        assert_eq!(post_text(&server, &path, "Buy milk").await.status(), 404);
        assert!(item_waves(&server, &cookie).await.is_empty());
        // `/session` names the addresses that are on, and only those.
        let session: Value = server.get("/session", None).await.json().await.unwrap();
        assert!(session.get("inbox").is_none());
        assert_eq!(session.get("calendar").is_some(), calendar);
        server.shutdown().await;
    }
    // The inbox address needs no job, and does not start one.
    let on = start(inbox_on).await;
    assert!(on.server.app().state().planner.is_none());
    let session: Value = on.server.get("/session", None).await.json().await.unwrap();
    assert_eq!(session["inbox"], true);
    assert!(session.get("calendar").is_none());
    assert_eq!(on.server.get("/calendar/address", None).await.status(), 404);
    assert_eq!(on.server.get("/inbox/address", None).await.status(), 401);
    on.server.shutdown().await;
}

#[tokio::test]
async fn the_inbox_address_is_made_renewed_and_dropped() {
    let rig = start(inbox_on).await;
    let server = &rig.server;
    let alice_cookie = server.user("alice").await;
    let bob_cookie = server.user("bob").await;
    let address = || server.http.post(server.url("/inbox/address"));
    let drop_address = || server.http.delete(server.url("/inbox/address"));

    // Only for someone signed in, and changing needs the write scope.
    assert_eq!(server.get("/inbox/address", None).await.status(), 401);
    assert_eq!(with_cookie(address(), None).await.status(), 401);
    assert_eq!(with_cookie(drop_address(), None).await.status(), 401);
    let (read_only, _) = server.create_token(&alice_cookie, "look", &["read"]).await;
    let refused = address().bearer_auth(&read_only).send().await.unwrap();
    assert_eq!(refused.status(), 403);
    let status: Value = server
        .get_bearer("/inbox/address", &read_only)
        .await
        .json()
        .await
        .unwrap();
    assert_eq!(status, json!({"exists": false, "created_at": null}));
    let none = with_cookie(drop_address(), Some(&alice_cookie)).await;
    assert_eq!(none.status(), 404);
    // A page of another site cannot make one with the person's cookie.
    let cross = address()
        .header("Cookie", &alice_cookie)
        .header("Origin", "https://evil.example")
        .send()
        .await
        .unwrap();
    assert_eq!(cross.status(), 403);

    // Made: the path is told once, the token is long and not stored.
    let response = with_cookie(address(), Some(&alice_cookie)).await;
    assert_eq!(response.status(), 200);
    assert_eq!(response.headers()["cache-control"], "no-store");
    let body: Value = response.json().await.unwrap();
    assert_eq!(body["created_at"], NOW);
    let path = body["path"].as_str().unwrap().to_owned();
    let token = path.strip_prefix("/inbox/").expect("the path form");
    assert_eq!(token.len(), 43);
    let status: Value = server
        .get("/inbox/address", Some(&alice_cookie))
        .await
        .json()
        .await
        .unwrap();
    assert_eq!(status, json!({"exists": true, "created_at": NOW}));
    let store = server.app().server().database().planner_store();
    let stored = store
        .secret_address_by_hash(SecretKind::Inbox, Sha256::digest(token.as_bytes()).to_vec())
        .await
        .unwrap()
        .expect("stored by its hash");
    assert_eq!(stored.address, "alice@example.com");
    assert_ne!(stored.token_hash, token.as_bytes());
    // It is not a calendar address, and a calendar address is no inbox.
    let as_calendar = store
        .secret_address_by_hash(
            SecretKind::Calendar,
            Sha256::digest(token.as_bytes()).to_vec(),
        )
        .await
        .unwrap();
    assert!(as_calendar.is_none());

    assert_eq!(
        made(post_text(server, &path, "Buy milk").await).await,
        "Buy milk"
    );
    // The address only takes posts.
    assert_eq!(server.get(&path, None).await.status(), 405);

    // Bob's is another one, and what goes there is Bob's.
    let bobs = make_address(server, &bob_cookie).await;
    assert_ne!(bobs, path);
    made(post_text(server, &bobs, "For Bob").await).await;
    assert_eq!(item_waves(server, &alice_cookie).await.len(), 1);
    assert_eq!(item_waves(server, &bob_cookie).await.len(), 1);

    // Renewed: the old address is dead at once.
    rig.clock.advance(MINUTE);
    let renewed = make_address(server, &alice_cookie).await;
    assert_ne!(renewed, path);
    let dead = post_text(server, &path, "Too late").await;
    assert_eq!(dead.status(), 404);
    assert_eq!(dead.text().await.unwrap(), "");
    made(post_text(server, &renewed, "Second").await).await;

    // Dropped.
    let dropped = with_cookie(drop_address(), Some(&alice_cookie)).await;
    assert_eq!(dropped.status(), 204);
    assert_eq!(post_text(server, &renewed, "Gone").await.status(), 404);
    let status: Value = server
        .get("/inbox/address", Some(&alice_cookie))
        .await
        .json()
        .await
        .unwrap();
    assert_eq!(status, json!({"exists": false, "created_at": null}));
    assert_eq!(item_waves(server, &alice_cookie).await.len(), 2);

    // What is no address is not found, whatever it looks like, and the
    // answer is that of an address that was dropped.
    for wrong in [
        "/inbox/short".to_owned(),
        format!("/inbox/{}", "A".repeat(43)),
        format!("/inbox/{}", "A".repeat(44)),
        format!("/inbox/{}", "%2e".repeat(43)),
        format!("/inbox/{}.ics", "A".repeat(43)),
    ] {
        let response = post_text(server, &wrong, "x").await;
        assert_eq!(response.status(), 404, "{wrong}");
        assert_eq!(response.text().await.unwrap(), "", "{wrong}");
    }
    // An account that is removed loses its address.
    let accounts = server.app().state().auth.accounts().clone();
    accounts.remove_account(&user("bob")).await.unwrap();
    assert_eq!(post_text(server, &bobs, "x").await.status(), 404);
    rig.server.shutdown().await;
}

#[tokio::test]
async fn what_is_posted_becomes_an_item_the_reader_reads() {
    let rig = start(inbox_on).await;
    let server = &rig.server;
    let cookie = server.user("alice").await;
    let alice = user("alice");
    let path = make_address(server, &cookie).await;
    let url = server.url(&path);
    let mut known = Vec::new();

    // A text: the first line is the title, the rest the note.
    let title = made(post_text(server, &path, "Buy milk\r\nand bread\n").await).await;
    assert_eq!(title, "Buy milk");
    let (data, item) = new_item(server, &cookie, &mut known).await;
    assert_eq!(
        (item.title.as_str(), item.note.as_str()),
        ("Buy milk", "and bread")
    );
    assert_eq!(
        text_xml(&data),
        "<body><line/>Buy milk<line/>and bread</body>"
    );
    // The wave is the account's own, with nobody else on it, and it is
    // what the client writes for a new note: the id and nothing more.
    assert_eq!(data.creator(), &alice);
    assert_eq!(data.participants(), std::slice::from_ref(&alice));
    assert_eq!(
        xml(&data, "planator"),
        format!("<f j=\"&quot;{}&quot;\" k=\"id\"/>", item.id)
    );
    assert_eq!(item.id.len(), 13);
    assert!(item.id.starts_with("mwyt8hs0"), "{}", item.id);
    assert!(item.changed >= NOW);
    assert!(item.start.is_none() && item.reminders.is_empty());
    assert_eq!(
        resonator_model::conversation::Conversation::read(&data)
            .unwrap()
            .title(),
        "Buy milk"
    );
    // Its blip and the manifest, the fields, and nothing else: no info
    // line, no second blip.
    let mut documents: Vec<&str> = data.document_ids().collect();
    documents.sort_unstable();
    assert_eq!(documents.len(), 3, "{documents:?}");
    assert_eq!(
        documents.iter().filter(|id| id.starts_with("b+")).count(),
        1
    );

    // JSON: a title and a link.
    let response = server
        .http
        .post(&url)
        .json(&json!({"title": "A page", "url": "https://example.org/a?b=1&c=2", "x": 1}))
        .send()
        .await
        .unwrap();
    assert_eq!(made(response).await, "A page");
    let (data, item) = new_item(server, &cookie, &mut known).await;
    assert_eq!(item.title, "A page");
    assert_eq!(item.note, "https://example.org/a?b=1&c=2");
    assert_eq!(
        text_xml(&data),
        "<body><line/>A page<line/>https://example.org/a?b=1&amp;c=2</body>"
    );

    // A link alone is the text.
    let response = server
        .http
        .post(&url)
        .json(&json!({"url": "https://example.org/only"}))
        .send()
        .await
        .unwrap();
    made(response).await;
    let (_, item) = new_item(server, &cookie, &mut known).await;
    assert_eq!(
        (item.title.as_str(), item.note.as_str()),
        ("https://example.org/only", "")
    );

    // Form fields; the link that the text repeats is not added again.
    let response = server
        .http
        .post(&url)
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body("text=see+https%3A%2F%2Fexample.org%2Fa&url=https%3A%2F%2Fexample.org%2Fa&title=Look")
        .send()
        .await
        .unwrap();
    made(response).await;
    let (_, item) = new_item(server, &cookie, &mut known).await;
    assert_eq!(item.title, "Look");
    assert_eq!(item.note, "see https://example.org/a");

    // A form body that names none of the fields is the text (curl -d).
    let response = server
        .http
        .post(&url)
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body("call mum at 5")
        .send()
        .await
        .unwrap();
    made(response).await;
    let (_, item) = new_item(server, &cookie, &mut known).await;
    assert_eq!(item.title, "call mum at 5");

    // No content type: a text.
    let response = server.http.post(&url).body("bare").send().await.unwrap();
    made(response).await;
    let (_, item) = new_item(server, &cookie, &mut known).await;
    assert_eq!(item.title, "bare");

    // A page: its title.
    let response = server
        .http
        .post(&url)
        .header("Content-Type", "text/html")
        .body("<html><head><title>The page</title></head><body>much</body></html>")
        .send()
        .await
        .unwrap();
    assert_eq!(made(response).await, "The page");
    let (_, item) = new_item(server, &cookie, &mut known).await;
    assert_eq!((item.title.as_str(), item.note.as_str()), ("The page", ""));

    // A form of parts with texts only.
    let form = Form::new()
        .text("title", "From a form")
        .text("text", "with a note")
        .text("other", "ignored");
    let response = server.http.post(&url).multipart(form).send().await.unwrap();
    made(response).await;
    let (_, item) = new_item(server, &cookie, &mut known).await;
    assert_eq!(
        (item.title.as_str(), item.note.as_str()),
        ("From a form", "with a note")
    );

    // Nothing new was shared with anybody else.
    let bob_cookie = server.user("bob").await;
    assert!(item_waves(server, &bob_cookie).await.is_empty());
    rig.server.shutdown().await;
}

/// The attachment an item's text names, checked: it is in the store for
/// the item's wave, and its account can fetch it.
async fn attachment_of(
    server: &TestServer,
    cookie: &str,
    data: &WaveletData,
    name: &str,
    bytes: &[u8],
) -> String {
    let text = text_xml(data);
    let start = text.find("attachment=\"").expect("an image element") + "attachment=\"".len();
    let id = &text[start..start + text[start..].find('"').unwrap()];
    assert!(id.starts_with("example.com/"), "{id}");
    let attachments = &server.app().state().attachments;
    let metadata = attachments
        .metadata(&AttachmentId::deserialise(id).unwrap())
        .await
        .unwrap()
        .expect("the attachment");
    assert_eq!(metadata.file_name, name);
    assert_eq!(metadata.size, bytes.len() as u64);
    assert_eq!(metadata.creator, "alice@example.com");
    assert_eq!(metadata.wavelet_name(), Some(data.wavelet_name()));
    let listed = attachments
        .list_for_wavelet(&data.wavelet_name())
        .await
        .unwrap();
    assert_eq!(listed.len(), 1);
    let file = server.get(&format!("/attachment/{id}"), Some(cookie)).await;
    assert_eq!(file.status(), 200);
    assert_eq!(file.bytes().await.unwrap().as_ref(), bytes);
    // Nobody else can.
    let bob = server.user("bob").await;
    let refused = server.get(&format!("/attachment/{id}"), Some(&bob)).await;
    assert_eq!(refused.status(), 403);
    id.to_owned()
}

#[tokio::test]
async fn a_posted_file_becomes_an_attachment_of_the_item() {
    let rig = start(inbox_on).await;
    let server = &rig.server;
    let cookie = server.user("alice").await;
    let path = make_address(server, &cookie).await;
    let url = server.url(&path);
    let mut known = Vec::new();

    // A picture as the body, with no name: it is named by its type.
    let response = server
        .http
        .post(&url)
        .header("Content-Type", "image/png")
        .body(png())
        .send()
        .await
        .unwrap();
    assert_eq!(made(response).await, "Shared picture");
    let (data, item) = new_item(server, &cookie, &mut known).await;
    assert_eq!(item.title, "Shared picture");
    let id = attachment_of(server, &cookie, &data, "shared.png", &png()).await;
    // The element the editor writes for an upload.
    assert_eq!(
        text_xml(&data),
        format!(
            "<body><line/>Shared picture<line/><image attachment=\"{id}\">\
             <caption>shared.png</caption></image></body>"
        )
    );
    let attachments = &server.app().state().attachments;
    let metadata = attachments
        .metadata(&AttachmentId::deserialise(&id).unwrap())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(metadata.mime_type, "image/png");
    assert_eq!(
        metadata.image.map(|size| (size.width, size.height)),
        Some((1, 1))
    );

    // A file as the body, named in the query: its name is the text.
    let response = server
        .http
        .post(format!("{url}?name=notes%202026.pdf"))
        .header("Content-Type", "application/pdf")
        .body(b"%PDF-1.4 not really".to_vec())
        .send()
        .await
        .unwrap();
    assert_eq!(made(response).await, "notes 2026.pdf");
    let (data, item) = new_item(server, &cookie, &mut known).await;
    assert_eq!(item.title, "notes 2026.pdf");
    attachment_of(
        server,
        &cookie,
        &data,
        "notes 2026.pdf",
        b"%PDF-1.4 not really",
    )
    .await;

    // A form with a text and a file: the text is the title.
    let form = Form::new()
        .part(
            "file",
            Part::bytes(png())
                .file_name("IMG_0001.png")
                .mime_str("image/png")
                .unwrap(),
        )
        .text("text", "The whiteboard");
    let response = server.http.post(&url).multipart(form).send().await.unwrap();
    assert_eq!(made(response).await, "The whiteboard");
    let (data, item) = new_item(server, &cookie, &mut known).await;
    assert_eq!(item.title, "The whiteboard");
    let id = attachment_of(server, &cookie, &data, "IMG_0001.png", &png()).await;
    assert_eq!(
        text_xml(&data),
        format!(
            "<body><line/>The whiteboard<line/><image attachment=\"{id}\">\
             <caption>IMG_0001.png</caption></image></body>"
        )
    );

    // A form with a link and the page that was fetched for it: the page
    // adds nothing.
    let page = || {
        Part::bytes(b"<html><title>Fetched</title></html>".to_vec())
            .file_name("page.html")
            .mime_str("text/html")
            .unwrap()
    };
    let form = Form::new()
        .text("url", "https://example.org/a")
        .part("file", page());
    let response = server.http.post(&url).multipart(form).send().await.unwrap();
    made(response).await;
    let (data, item) = new_item(server, &cookie, &mut known).await;
    assert_eq!(item.title, "https://example.org/a");
    assert_eq!(text_xml(&data), "<body><line/>https://example.org/a</body>");
    // Alone, the page gives its title.
    let form = Form::new().part("file", page());
    let response = server.http.post(&url).multipart(form).send().await.unwrap();
    assert_eq!(made(response).await, "Fetched");
    let (data, _) = new_item(server, &cookie, &mut known).await;
    assert_eq!(text_xml(&data), "<body><line/>Fetched</body>");
    rig.server.shutdown().await;
}

#[tokio::test]
async fn posts_are_bounded() {
    let rig = start(|config| {
        inbox_on(config);
        config.planner.inbox_max_bytes = 2000;
        config.planner.inbox_posts_per_hour = 6;
        config.attachment_max_size = 500;
    })
    .await;
    let server = &rig.server;
    let cookie = server.user("alice").await;
    let path = make_address(server, &cookie).await;
    let url = server.url(&path);

    // Nothing in it.
    for empty in ["", "  \r\n "] {
        let response = post_text(server, &path, empty).await;
        assert_eq!(response.status(), 400);
        let body: Value = response.json().await.unwrap();
        assert_eq!(
            body,
            json!({"status": "FAILED", "message": "Nothing to add."})
        );
    }
    let response = server
        .http
        .post(&url)
        .json(&json!({"note": "x"}))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 400);
    let response = server
        .http
        .post(&url)
        .json(&json!(["x"]))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 400);
    // Too large, as a text and as a file; and a file over the
    // attachment limit.
    let response = post_text(server, &path, &"x".repeat(2001)).await;
    assert_eq!(response.status(), 413);
    let response = server
        .http
        .post(&url)
        .header("Content-Type", "application/zip")
        .body(vec![7u8; 600])
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 413);
    assert!(item_waves(server, &cookie).await.is_empty());
    // Nothing is left of what was refused.
    let attachments = &server.app().state().attachments;
    assert_eq!(attachments.usage_of(&user("alice")).await.unwrap(), 0);

    // Six posts were counted, the good and the bad: the hour is used up.
    let late = post_text(server, &path, "one too many").await;
    assert_eq!(late.status(), 429);
    let wait: u64 = late.headers()["retry-after"]
        .to_str()
        .unwrap()
        .parse()
        .unwrap();
    assert!((1..=3600).contains(&wait), "{wait}");
    // Another account's address has its own count.
    let bob_cookie = server.user("bob").await;
    let bobs = make_address(server, &bob_cookie).await;
    made(post_text(server, &bobs, "Bob's").await).await;
    // A wrong token is not counted against anyone's address.
    let wrong = format!("/inbox/{}", "B".repeat(43));
    assert_eq!(post_text(server, &wrong, "x").await.status(), 404);
    // After the hour it works again.
    rig.clock.advance(61 * MINUTE);
    made(post_text(server, &path, "at last").await).await;
    assert_eq!(item_waves(server, &cookie).await.len(), 1);
    rig.server.shutdown().await;
}

#[tokio::test]
async fn a_client_address_is_limited_whatever_the_token() {
    let rig = start(|config| {
        inbox_on(config);
        config.planner.inbox_posts_per_hour = 0;
    })
    .await;
    let server = &rig.server;
    let wrong = format!("/inbox/{}", "C".repeat(43));
    for _ in 0..120 {
        assert_eq!(post_text(server, &wrong, "x").await.status(), 404);
    }
    let limited = post_text(server, &wrong, "x").await;
    assert_eq!(limited.status(), 429);
    assert!(limited.headers().contains_key("retry-after"));
    // A right token is limited too.
    let cookie = server.user("alice").await;
    let path = make_address(server, &cookie).await;
    assert_eq!(post_text(server, &path, "x").await.status(), 429);
    rig.clock.advance(11 * MINUTE);
    made(post_text(server, &path, "x").await).await;
    rig.server.shutdown().await;
}

#[tokio::test]
async fn pages_of_other_sites_cannot_post() {
    let rig = start(inbox_on).await;
    let server = &rig.server;
    let cookie = server.user("alice").await;
    let path = make_address(server, &cookie).await;
    let wrong = format!("/inbox/{}", "D".repeat(43));
    // A browser on another site says where it is. The answer is the
    // same for a right and a wrong token, and names no allowed origin.
    for target in [&path, &wrong] {
        let response = server
            .http
            .post(server.url(target))
            .header("Origin", "https://other.example")
            .header("Content-Type", "text/plain")
            .body("from a page")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 403);
        assert!(
            !response
                .headers()
                .contains_key("access-control-allow-origin")
        );
        let preflight = server
            .http
            .request(reqwest::Method::OPTIONS, server.url(target))
            .header("Origin", "https://other.example")
            .header("Access-Control-Request-Method", "POST")
            .send()
            .await
            .unwrap();
        assert!(!preflight.status().is_success());
        assert!(
            !preflight
                .headers()
                .contains_key("access-control-allow-origin")
        );
    }
    assert!(item_waves(server, &cookie).await.is_empty());
    // The server's own pages can.
    let own = server
        .http
        .post(server.url(&path))
        .header("Origin", server.origin())
        .body("from the client")
        .send()
        .await
        .unwrap();
    made(own).await;
    rig.server.shutdown().await;
}

#[tokio::test]
async fn on_a_device_the_inbox_is_for_loopback_only() {
    // The test's requests come from loopback. With loopback as a trusted
    // proxy, a forwarded address makes one come from elsewhere.
    let token = "E".repeat(43);
    for allow_remote in [false, true] {
        let rig = start(|config| {
            config.mode = Mode::Device;
            config.device.allow_remote = allow_remote;
            config.trusted_proxies = vec!["127.0.0.1".to_owned()];
            inbox_on(config);
        })
        .await;
        let server = &rig.server;
        let me = server
            .app()
            .state()
            .config
            .device_address()
            .expect("the device's account");
        let path = give_address(server, &me, &token).await;
        made(post_text(server, &path, "from this machine").await).await;
        let remote = server
            .http
            .post(server.url(&path))
            .header("X-Forwarded-For", "203.0.113.9")
            .body("from elsewhere")
            .send()
            .await
            .unwrap();
        let expected = if allow_remote { 201 } else { 403 };
        assert_eq!(remote.status(), expected, "allow_remote = {allow_remote}");
        rig.server.shutdown().await;
    }
}

#[tokio::test]
async fn the_planner_job_follows_items_the_node_made() {
    // With the job on, an item from the inbox is followed like any
    // other: it is the account's item, and has no reminders.
    let rig = start(|config| {
        inbox_on(config);
        config.planner.reminders = true;
    })
    .await;
    let cookie = rig.server.user("alice").await;
    let path = make_address(&rig.server, &cookie).await;
    made(post_text(&rig.server, &path, "Buy milk").await).await;
    let mut known = Vec::new();
    let (data, item) = new_item(&rig.server, &cookie, &mut known).await;
    let wave = format!("{}/{}", data.wave_id().domain(), data.wave_id().id());
    let planner = rig.server.app().state().planner.clone().expect("the job");
    planner.flush().await;
    let alice = user("alice");
    let items = planner.store().items_of(alice.address()).await.unwrap();
    assert_eq!(items, vec![(wave.clone(), item.id.clone())]);
    assert!(
        planner
            .store()
            .reminders_of(alice.address())
            .await
            .unwrap()
            .is_empty()
    );
    assert_eq!(planner.fire_due().await, 0);
    rig.server.shutdown().await;

    // With the job off, the item is made all the same; the job finds it
    // when it is turned on.
    let rig = start(inbox_on).await;
    let cookie = rig.server.user("alice").await;
    let path = make_address(&rig.server, &cookie).await;
    made(post_text(&rig.server, &path, "Later").await).await;
    let store = rig.server.app().server().database().planner_store();
    assert!(store.items_of(alice.address()).await.unwrap().is_empty());
    let dir = rig.server.stop().await;
    let rig = start_in(dir, |config| {
        inbox_on(config);
        config.planner.calendar = true;
    })
    .await;
    let planner = rig.server.app().state().planner.clone().expect("the job");
    planner.flush().await;
    let items = planner.store().items_of(alice.address()).await.unwrap();
    assert_eq!(items.len(), 1);
    // The address outlived the restart.
    made(post_text(&rig.server, &path, "Again").await).await;
    planner.flush().await;
    assert_eq!(
        planner
            .store()
            .items_of(alice.address())
            .await
            .unwrap()
            .len(),
        2
    );
    rig.server.shutdown().await;
}

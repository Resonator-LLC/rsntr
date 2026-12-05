//! End-to-end tests of the WebDAV mount of Files: the tree, signing in
//! with an access token, reading files, and that nothing is written.

mod common;
#[path = "common/net.rs"]
mod net;
#[path = "common/waves.rs"]
mod waves;

use reqwest::Method;
use reqwest::multipart::{Form, Part};
use resonator_model::docop::{Attributes, DocOpBuilder};
use resonator_model::id::util::build_user_data_wavelet_id;
use resonator_model::id::{ParticipantId, WaveId, WaveletName};
use resonator_model::operation::WaveletOperation;
use resonator_model::version::HashedVersionFactory;
use resonator_server::planner::inbox::{Picture, item_document};
use resonator_server::waveserver::{WaveServer, WaveletProvider};

use common::{DOMAIN, add_participant, delta, participant};
use net::TestServer;
use waves::{add_label, create_wave, edit_root, root_name, wave_id};

fn user(name: &str) -> ParticipantId {
    participant(&format!("{name}@{DOMAIN}"))
}

async fn start() -> TestServer {
    TestServer::start_with(|config| {
        config.files.enabled = true;
        config.files.webdav = true;
    })
    .await
}

async fn upload(server: &TestServer, cookie: &str, wave: &str, id: &str, name: &str, bytes: &[u8]) {
    let form = Form::new()
        .text("attachmentId", id.to_owned())
        .text("waveRef", format!("{DOMAIN}/{wave}/~/conv+root"))
        .part(
            "uploadFormElement",
            Part::bytes(bytes.to_vec()).file_name(name.to_owned()),
        );
    let response = server
        .http
        .post(server.url("/attachment/upload"))
        .header("Cookie", cookie)
        .multipart(form)
        .send()
        .await
        .expect("upload");
    assert_eq!(response.status(), 201, "uploading {id}");
}

/// Appends a blip to a wave that shows the attachments.
async fn show(server: &TestServer, author: &ParticipantId, wave: &str, files: &[(&str, &str)]) {
    let pictures: Vec<Picture> = files
        .iter()
        .map(|(attachment, name)| Picture {
            attachment: (*attachment).to_owned(),
            name: (*name).to_owned(),
        })
        .collect();
    let content = item_document("See these", &pictures).expect("document");
    edit_root(
        server.app().server(),
        author,
        &wave_id(wave),
        |conversation| {
            conversation
                .append_blip_with_content("", Some(&content))
                .expect("blip");
        },
    )
    .await;
}

/// Writes a data document of empty elements into a wavelet, which is
/// made if it is not there.
async fn write_elements(
    waves: &WaveServer,
    author: &ParticipantId,
    name: &WaveletName,
    document: &str,
    elements: &[(&str, &[(&str, &str)])],
) {
    let mut builder = DocOpBuilder::new();
    for (tag, attributes) in elements {
        let attributes = Attributes::from_pairs(
            attributes
                .iter()
                .map(|(key, value)| (*key, (*value).to_owned())),
        )
        .expect("attributes");
        builder = builder.element_start(*tag, attributes).element_end();
    }
    let content = WaveletOperation::blip_content(
        common::context(author),
        document,
        builder.build().expect("document"),
    );
    let (version, ops) = match waves.get_snapshot(name).await.expect("snapshot") {
        Some(committed) => (committed.snapshot.hashed_version().clone(), vec![content]),
        None => (
            HashedVersionFactory::create_version_zero(name),
            vec![add_participant(author, author), content],
        ),
    };
    waves
        .submit_request(name, delta(author, &version, ops))
        .await
        .expect("submit");
}

fn own_wavelet(who: &ParticipantId, wave: &WaveId) -> WaveletName {
    WaveletName::of(wave.clone(), build_user_data_wavelet_id(who).unwrap())
}

/// A folder of `owner`: a wave whose item is marked folder, under
/// `parent` if one is given.
async fn folder(
    waves: &WaveServer,
    owner: &ParticipantId,
    wave: &str,
    id: &str,
    title: &str,
    parent: Option<&str>,
) {
    let wave_id = create_wave(waves, owner, wave, &[], title).await;
    write_elements(
        waves,
        owner,
        &root_name(&wave_id),
        "planator",
        &[
            ("f", &[("j", &format!("\"{id}\"")), ("k", "id")]),
            ("f", &[("j", "true"), ("k", "folder")]),
        ],
    )
    .await;
    if let Some(parent) = parent {
        write_elements(
            waves,
            owner,
            &own_wavelet(owner, &wave_id),
            "planator",
            &[("f", &[("j", &format!("\"{parent}\"")), ("k", "parent")])],
        )
        .await;
    }
}

struct Answer {
    status: u16,
    body: String,
    basic: bool,
}

async fn ask(
    server: &TestServer,
    method: &str,
    path: &str,
    sign_in: Option<(&str, &str)>,
    headers: &[(&str, &str)],
) -> Answer {
    let mut request = server.http.request(
        Method::from_bytes(method.as_bytes()).unwrap(),
        server.url(path),
    );
    if let Some((name, password)) = sign_in {
        request = request.basic_auth(name, Some(password));
    }
    for (name, value) in headers {
        request = request.header(*name, *value);
    }
    let response = request.send().await.expect("request");
    Answer {
        status: response.status().as_u16(),
        basic: response
            .headers()
            .get("www-authenticate")
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| value.starts_with("Basic ")),
        body: response.text().await.expect("body"),
    }
}

/// The paths a PROPFIND of depth 1 lists, without the folder itself.
async fn inside(server: &TestServer, path: &str, sign_in: (&str, &str)) -> Vec<String> {
    let answer = ask(server, "PROPFIND", path, Some(sign_in), &[("Depth", "1")]).await;
    assert_eq!(answer.status, 207, "PROPFIND {path}: {}", answer.body);
    let mut out: Vec<String> = answer
        .body
        .split("href>")
        .filter_map(|part| part.strip_suffix("</D:").or(part.strip_suffix("</")))
        .filter(|href| *href != path)
        .map(str::to_owned)
        .collect();
    out.sort();
    out
}

#[tokio::test]
async fn the_mount_is_absent_unless_it_is_on() {
    let server = TestServer::start_with(|config| config.files.enabled = true).await;
    assert_eq!(
        ask(&server, "PROPFIND", "/dav/", None, &[]).await.status,
        404
    );
    assert_eq!(
        ask(&server, "OPTIONS", "/dav/", None, &[]).await.status,
        404
    );
}

#[tokio::test]
async fn the_mount_shows_the_tree_and_serves_the_files() {
    let server = start().await;
    let alice = server.user("alice").await;
    let bob = server.user("bob").await;
    let waves = server.app().server();
    let me = user("alice");

    // A conversation with a file, one without.
    let docs = create_wave(waves, &me, "w+docs", &[], "Deals").await;
    create_wave(waves, &me, "w+talk", &[], "Just talk").await;
    upload(
        &server,
        &alice,
        "w+docs",
        "example.com/a1",
        "scan.pdf",
        b"%PDF-1",
    )
    .await;
    show(&server, &me, "w+docs", &[("example.com/a1", "Lease.pdf")]).await;
    // An ensemble that holds it.
    add_label(waves, &me, &docs, 100).await;
    let settings = WaveId::of(DOMAIN, &format!("settings+alice@{DOMAIN}")).unwrap();
    write_elements(
        waves,
        &me,
        &own_wavelet(&me, &settings),
        "ensembles",
        &[(
            "e",
            &[("c", "2"), ("i", "100"), ("n", "My clients"), ("q", "")],
        )],
    )
    .await;
    // Folders: Work, and Contracts in it with two files of one name.
    folder(waves, &me, "w+work", "work", "Work", None).await;
    folder(waves, &me, "w+sub", "sub", "Contracts", Some("work")).await;
    upload(
        &server,
        &alice,
        "w+sub",
        "example.com/s1",
        "notes.txt",
        b"hello",
    )
    .await;
    upload(
        &server,
        &alice,
        "w+sub",
        "example.com/s2",
        "other.txt",
        b"second",
    )
    .await;
    show(
        &server,
        &me,
        "w+sub",
        &[
            ("example.com/s1", "notes.txt"),
            ("example.com/s2", "notes.txt"),
        ],
    )
    .await;
    // A note with a file.
    let note = create_wave(waves, &me, "w+note", &[], "Recipe").await;
    write_elements(
        waves,
        &me,
        &root_name(&note),
        "planator",
        &[("f", &[("j", "\"note1\""), ("k", "id")])],
    )
    .await;
    upload(
        &server,
        &alice,
        "w+note",
        "example.com/n1",
        "soup.txt",
        b"salt",
    )
    .await;
    show(&server, &me, "w+note", &[("example.com/n1", "soup.txt")]).await;
    server.app().state().search.flush().await;

    let (token, _) = server.create_token(&alice, "mount", &["read"]).await;
    let address = format!("alice@{DOMAIN}");
    let me = (address.as_str(), token.as_str());

    // Not without signing in; a session cookie is not taken.
    let answer = ask(&server, "PROPFIND", "/dav/", None, &[("Depth", "0")]).await;
    assert_eq!(answer.status, 401);
    assert!(answer.basic);
    let answer = ask(&server, "PROPFIND", "/dav/", None, &[("Cookie", &alice)]).await;
    assert_eq!(answer.status, 401);
    let answer = ask(
        &server,
        "PROPFIND",
        "/dav/",
        Some((&address, "wn_pat_no")),
        &[],
    )
    .await;
    assert_eq!(answer.status, 401);
    let answer = ask(&server, "PROPFIND", "/dav/", Some(("bob", &token)), &[]).await;
    assert_eq!(answer.status, 401);
    // What the server can do is told to anyone.
    assert_eq!(
        ask(&server, "OPTIONS", "/dav/", None, &[]).await.status,
        200
    );

    // The tree.
    assert_eq!(
        inside(&server, "/dav/", me).await,
        [
            "/dav/Events/",
            "/dav/Inbox/",
            "/dav/My%20clients/",
            "/dav/Notes/",
            "/dav/Todos/",
            "/dav/Work/"
        ]
    );
    assert_eq!(inside(&server, "/dav/", ("alice", &token)).await.len(), 6);
    // A note with a file is under Notes, not in the inbox.
    assert_eq!(
        inside(&server, "/dav/Notes/", me).await,
        ["/dav/Notes/Recipe/"]
    );
    assert_eq!(
        inside(&server, "/dav/Notes/Recipe/", me).await,
        ["/dav/Notes/Recipe/soup.txt"]
    );
    assert!(inside(&server, "/dav/Todos/", me).await.is_empty());
    assert_eq!(
        inside(&server, "/dav/Inbox/", me).await,
        ["/dav/Inbox/Deals/"]
    );
    assert_eq!(
        inside(&server, "/dav/Inbox/Deals/", me).await,
        ["/dav/Inbox/Deals/Lease.pdf"]
    );
    assert_eq!(
        inside(&server, "/dav/My%20clients/", me).await,
        ["/dav/My%20clients/Deals/"]
    );
    assert_eq!(
        inside(&server, "/dav/Work/", me).await,
        ["/dav/Work/Contracts/"]
    );
    assert_eq!(
        inside(&server, "/dav/Work/Contracts/", me).await,
        [
            "/dav/Work/Contracts/notes%20%282%29.txt",
            "/dav/Work/Contracts/notes.txt"
        ]
    );
    let answer = ask(
        &server,
        "PROPFIND",
        "/dav/Inbox/Deals/Lease.pdf",
        Some(me),
        &[("Depth", "0")],
    )
    .await;
    assert_eq!(answer.status, 207);
    assert!(
        answer.body.contains("getcontentlength>6<"),
        "{}",
        answer.body
    );
    let answer = ask(&server, "PROPFIND", "/dav/Nothing/", Some(me), &[]).await;
    assert_eq!(answer.status, 404);

    // The files, whole and in part.
    let answer = ask(
        &server,
        "GET",
        "/dav/Work/Contracts/notes.txt",
        Some(me),
        &[],
    )
    .await;
    assert_eq!((answer.status, answer.body.as_str()), (200, "hello"));
    let answer = ask(
        &server,
        "GET",
        "/dav/Work/Contracts/notes%20%282%29.txt",
        Some(me),
        &[],
    )
    .await;
    assert_eq!((answer.status, answer.body.as_str()), (200, "second"));
    let answer = ask(
        &server,
        "GET",
        "/dav/Work/Contracts/notes.txt",
        Some(me),
        &[("Range", "bytes=1-3")],
    )
    .await;
    assert_eq!((answer.status, answer.body.as_str()), (206, "ell"));
    let answer = ask(&server, "HEAD", "/dav/Inbox/Deals/Lease.pdf", Some(me), &[]).await;
    assert_eq!(answer.status, 200);
    // A bearer token works as well.
    let response = server
        .get_bearer("/dav/Inbox/Deals/Lease.pdf", &token)
        .await;
    assert_eq!(response.status(), 200);
    assert_eq!(response.text().await.unwrap(), "%PDF-1");

    // Nothing is written.
    for (method, path) in [
        ("PUT", "/dav/Work/new.txt"),
        ("PUT", "/dav/Work/Contracts/notes.txt"),
        ("DELETE", "/dav/Work/Contracts/notes.txt"),
        ("MKCOL", "/dav/Work/New/"),
        ("PROPPATCH", "/dav/Work/"),
        ("LOCK", "/dav/Work/Contracts/notes.txt"),
    ] {
        let answer = ask(&server, method, path, Some(me), &[]).await;
        assert!(
            matches!(answer.status, 403 | 405),
            "{method} {path}: {}",
            answer.status
        );
    }
    let answer = ask(
        &server,
        "MOVE",
        "/dav/Work/Contracts/notes.txt",
        Some(me),
        &[("Destination", "/dav/Work/moved.txt")],
    )
    .await;
    assert!(
        matches!(answer.status, 403 | 405),
        "MOVE: {}",
        answer.status
    );
    let answer = ask(
        &server,
        "GET",
        "/dav/Work/Contracts/notes.txt",
        Some(me),
        &[],
    )
    .await;
    assert_eq!(answer.body, "hello");

    // Bob sees none of it.
    let (token, _) = server.create_token(&bob, "mount", &["read"]).await;
    let bob = ("bob", token.as_str());
    assert_eq!(
        inside(&server, "/dav/", bob).await,
        ["/dav/Events/", "/dav/Inbox/", "/dav/Notes/", "/dav/Todos/"]
    );
    assert!(inside(&server, "/dav/Inbox/", bob).await.is_empty());
    for path in [
        "/dav/Work/Contracts/notes.txt",
        "/dav/Inbox/Deals/Lease.pdf",
    ] {
        assert_eq!(ask(&server, "GET", path, Some(bob), &[]).await.status, 404);
    }
}

//! End-to-end tests of Files: listing the files of waves and deleting
//! attachments over HTTP against the real server.

mod common;
#[path = "common/net.rs"]
mod net;
#[path = "common/waves.rs"]
mod waves;

use reqwest::multipart::{Form, Part};
use resonator_model::id::ParticipantId;
use resonator_server::planner::inbox::{Picture, item_document};
use serde_json::Value;

use common::{DOMAIN, participant};
use net::TestServer;
use waves::{create_wave, edit_root, wave_id};

fn user(name: &str) -> ParticipantId {
    participant(&format!("{name}@{DOMAIN}"))
}

fn wave_ref(wave: &str) -> String {
    format!("{DOMAIN}/{wave}/~/conv+root")
}

async fn start() -> TestServer {
    TestServer::start_with(|config| config.files.enabled = true).await
}

async fn upload(server: &TestServer, cookie: &str, wave: &str, id: &str, name: &str, bytes: &[u8]) {
    let form = Form::new()
        .text("attachmentId", id.to_owned())
        .text("waveRef", wave_ref(wave))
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

/// Appends a blip to a wave that shows the attachments, each with a
/// caption. Returns the id of the blip.
async fn show(
    server: &TestServer,
    author: &ParticipantId,
    wave: &str,
    files: &[(&str, &str)],
) -> String {
    let pictures: Vec<Picture> = files
        .iter()
        .map(|(attachment, name)| Picture {
            attachment: (*attachment).to_owned(),
            name: (*name).to_owned(),
        })
        .collect();
    let content = item_document("See these", &pictures).expect("document");
    let mut blip = String::new();
    edit_root(
        server.app().server(),
        author,
        &wave_id(wave),
        |conversation| {
            blip = conversation
                .append_blip_with_content("", Some(&content))
                .expect("blip");
        },
    )
    .await;
    blip
}

async fn list(server: &TestServer, cookie: &str, query: &[(&str, &str)]) -> Value {
    server.app().state().search.flush().await;
    let response = server
        .http
        .get(server.url("/files/list"))
        .query(query)
        .header("Cookie", cookie)
        .send()
        .await
        .expect("list");
    assert_eq!(response.status(), 200);
    response.json().await.expect("json")
}

fn names(listing: &Value) -> Vec<(String, Vec<String>)> {
    let mut out: Vec<(String, Vec<String>)> = listing["waves"]
        .as_array()
        .expect("waves")
        .iter()
        .map(|wave| {
            (
                wave["title"].as_str().unwrap().to_owned(),
                wave["files"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|file| file["name"].as_str().unwrap().to_owned())
                    .collect(),
            )
        })
        .collect();
    out.sort();
    out
}

async fn delete(server: &TestServer, cookie: Option<&str>, id: &str) -> u16 {
    let mut request = server.http.delete(server.url(&format!("/attachment/{id}")));
    if let Some(cookie) = cookie {
        request = request.header("Cookie", cookie);
    }
    request.send().await.expect("delete").status().as_u16()
}

#[tokio::test]
async fn routes_are_absent_unless_files_is_on() {
    let server = TestServer::start().await;
    let alice = server.user("alice").await;
    let response = server.get("/files/list", Some(&alice)).await;
    assert_eq!(response.status(), 404);
    let session: Value = server
        .get("/session", Some(&alice))
        .await
        .json()
        .await
        .unwrap();
    assert!(session.get("files").is_none());

    let server = start().await;
    let alice = server.user("alice").await;
    let session: Value = server
        .get("/session", Some(&alice))
        .await
        .json()
        .await
        .unwrap();
    assert_eq!(session["files"], true);
    assert!(session.get("webdav").is_none());
    // Not signed in: nothing to list.
    assert_eq!(server.get("/files/list", None).await.status(), 401);
}

#[tokio::test]
async fn lists_the_waves_that_have_files() {
    let server = start().await;
    let alice = server.user("alice").await;
    let carol = server.user("carol").await;
    let waves = server.app().server();
    create_wave(
        waves,
        &user("alice"),
        "w+docs",
        &[&user("bob")],
        "Contracts",
    )
    .await;
    create_wave(waves, &user("alice"), "w+talk", &[], "Just talk").await;
    create_wave(waves, &user("alice"), "w+pics", &[], "Pictures").await;
    upload(
        &server,
        &alice,
        "w+docs",
        "example.com/a1",
        "scan-001.pdf",
        b"%PDF-1",
    )
    .await;
    upload(
        &server,
        &alice,
        "w+docs",
        "example.com/a2",
        "notes.txt",
        b"hello",
    )
    .await;
    upload(
        &server,
        &alice,
        "w+pics",
        "example.com/p1",
        "cat.txt",
        b"meow",
    )
    .await;
    // Uploaded and never shown in a blip: no file of the wave.
    upload(
        &server,
        &alice,
        "w+docs",
        "example.com/a3",
        "orphan.bin",
        b"x",
    )
    .await;
    show(
        &server,
        &user("alice"),
        "w+docs",
        &[("example.com/a1", "Lease.pdf"), ("example.com/a2", "")],
    )
    .await;
    show(
        &server,
        &user("alice"),
        "w+pics",
        &[("example.com/p1", "cat.txt")],
    )
    .await;
    // An element naming another wave's attachment is no file of this wave.
    show(
        &server,
        &user("alice"),
        "w+talk",
        &[("example.com/a1", "stolen.pdf")],
    )
    .await;

    let listing = list(&server, &alice, &[("query", "in:inbox")]).await;
    assert_eq!(
        names(&listing),
        [
            (
                "Contracts".to_owned(),
                vec!["Lease.pdf".to_owned(), "notes.txt".to_owned()]
            ),
            ("Pictures".to_owned(), vec!["cat.txt".to_owned()]),
        ]
    );
    assert_eq!(listing["next"], Value::Null);
    let docs = listing["waves"]
        .as_array()
        .unwrap()
        .iter()
        .find(|wave| wave["title"] == "Contracts")
        .unwrap();
    assert_eq!(docs["waveId"], "example.com/w+docs");
    assert_eq!(docs["files"][0]["id"], "example.com/a1");
    assert_eq!(docs["files"][0]["size"], 6);
    assert_eq!(docs["files"][0]["mimeType"], "application/pdf");
    assert_eq!(docs["files"][0]["image"], false);

    // The files of one wave, for whoever may read it.
    let of = |cookie: String, wave: &'static str| {
        let request = server
            .http
            .get(server.url("/files/of"))
            .query(&[("waveId", wave)])
            .header("Cookie", cookie);
        async move { request.send().await.expect("of") }
    };
    let response = of(alice.clone(), "example.com/w+docs").await;
    assert_eq!(response.status(), 200);
    let body: Value = response.json().await.unwrap();
    assert_eq!(body["files"], docs["files"]);
    assert_eq!(of(carol.clone(), "example.com/w+docs").await.status(), 403);
    assert_eq!(of(alice.clone(), "nonsense").await.status(), 400);

    // One wave at a time: `next` says where to go on.
    let first = list(
        &server,
        &alice,
        &[("query", "in:inbox"), ("numResults", "1")],
    )
    .await;
    assert_eq!(first["waves"].as_array().unwrap().len(), 1);
    let next = first["next"].as_u64().expect("next").to_string();
    let second = list(
        &server,
        &alice,
        &[("query", "in:inbox"), ("numResults", "1"), ("index", &next)],
    )
    .await;
    assert_eq!(second["waves"].as_array().unwrap().len(), 1);
    assert_ne!(first["waves"][0]["waveId"], second["waves"][0]["waveId"]);

    // Carol is on none of the waves.
    let listing = list(&server, &carol, &[("query", "in:inbox")]).await;
    assert!(names(&listing).is_empty());
}

#[tokio::test]
async fn deletes_an_attachment_nothing_shows() {
    let server = start().await;
    let alice = server.user("alice").await;
    let bob = server.user("bob").await;
    let carol = server.user("carol").await;
    let waves = server.app().server();
    create_wave(
        waves,
        &user("alice"),
        "w+docs",
        &[&user("bob")],
        "Contracts",
    )
    .await;
    upload(
        &server,
        &alice,
        "w+docs",
        "example.com/a1",
        "scan.pdf",
        b"%PDF-1",
    )
    .await;
    let blip = show(&server, &user("alice"), "w+docs", &[("example.com/a1", "")]).await;

    assert_eq!(delete(&server, None, "example.com/a1").await, 401);
    assert_eq!(delete(&server, Some(&carol), "example.com/a1").await, 403);
    assert_eq!(delete(&server, Some(&alice), "example.com/nope").await, 404);
    // Still shown in the wave.
    assert_eq!(delete(&server, Some(&alice), "example.com/a1").await, 409);
    let (read_only, _) = server.create_token(&alice, "reader", &["read"]).await;
    let response = server
        .http
        .delete(server.url("/attachment/example.com/a1"))
        .header("Authorization", format!("Bearer {read_only}"))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 403);

    edit_root(waves, &user("alice"), &wave_id("w+docs"), |conversation| {
        conversation.delete_blip(&blip).expect("delete blip");
    })
    .await;
    // Anyone on the wave may: Bob here.
    assert_eq!(delete(&server, Some(&bob), "example.com/a1").await, 204);
    let gone = server.get("/attachment/example.com/a1", Some(&alice)).await;
    assert_eq!(gone.status(), 404);
    assert_eq!(delete(&server, Some(&alice), "example.com/a1").await, 404);
}

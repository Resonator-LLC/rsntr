//! "Delete forever" (`POST /waves/delete`): the caller leaves the wave,
//! their state of it goes, and a wave nobody is left on is deleted from
//! storage with everything kept of it.

mod common;
#[path = "common/net.rs"]
mod net;
#[path = "common/waves.rs"]
mod waves;

use std::time::Duration;

use reqwest::multipart::{Form, Part};
use resonator_model::id::util::build_user_data_wavelet_id;
use resonator_model::id::{ParticipantId, WaveId, WaveletName};
use resonator_model::proto::json::from_json;
use resonator_model::proto::search::SearchResponse;
use resonator_server::storage::AppKvScope;
use resonator_server::waveserver::WaveletProvider;
use serde_json::json;

use common::{DOMAIN, delta, no_op, participant};
use net::{TIMEOUT, TestServer};
use waves::{add_label, archive, create_wave, root_name, wavelet};

fn user(name: &str) -> ParticipantId {
    participant(&format!("{name}@{DOMAIN}"))
}

async fn delete(server: &TestServer, cookie: Option<&str>, wave: &str) -> reqwest::Response {
    let mut request = server
        .http
        .post(server.url("/waves/delete"))
        .json(&json!({ "wave": wave }));
    if let Some(cookie) = cookie {
        request = request.header("Cookie", cookie);
    }
    request.send().await.expect("delete request")
}

async fn found(server: &TestServer, cookie: &str, query: &str) -> Vec<String> {
    let response = server
        .http
        .get(server.url("/search/"))
        .query(&[("query", query), ("index", "0"), ("numResults", "100")])
        .header("Cookie", cookie)
        .send()
        .await
        .expect("search");
    assert_eq!(response.status(), 200);
    let response: SearchResponse = from_json(&response.text().await.unwrap()).unwrap();
    response
        .digests
        .into_iter()
        .filter_map(|digest| digest.wave_id)
        .collect()
}

/// Waits until a search finds what is expected, in any order (waves
/// changed in the same millisecond are ordered by id; the order of
/// results has its own test in `search::query`). The index follows a
/// purge on its own time.
async fn found_eventually(server: &TestServer, cookie: &str, query: &str, expected: &[&str]) {
    let deadline = tokio::time::Instant::now() + TIMEOUT;
    let mut expected = expected.to_vec();
    expected.sort_unstable();
    loop {
        let mut found = found(server, cookie, query).await;
        found.sort_unstable();
        if found == expected {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "search '{query}' found {found:?}, expected {expected:?}"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// How many rows of the wave's every table are left.
fn rows(server: &TestServer, wave: &str) -> Vec<(&'static str, i64)> {
    let conn = rusqlite::Connection::open_with_flags(
        server.dir.path().join("resonator.db"),
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
    )
    .expect("database");
    let count = |sql: &str, arg: &str| -> i64 {
        conn.query_row(sql, [arg], |row| row.get(0))
            .unwrap_or_else(|e| panic!("{sql}: {e}"))
    };
    let like = format!("%{wave}%");
    vec![
        (
            "wavelets",
            count("SELECT COUNT(*) FROM wavelets WHERE wave_id = ?1", wave),
        ),
        (
            "deltas",
            count(
                "SELECT COUNT(*) FROM deltas d JOIN wavelets w ON w.id = d.wavelet \
                 WHERE w.wave_id = ?1",
                wave,
            ),
        ),
        (
            "search",
            count(
                "SELECT COUNT(*) FROM search_wavelets WHERE wave_id = ?1",
                wave,
            ),
        ),
        (
            "attachments",
            count(
                "SELECT COUNT(*) FROM attachments WHERE wave_ref LIKE ?1",
                &like,
            ),
        ),
        (
            "app_kv",
            count("SELECT COUNT(*) FROM app_kv WHERE wave LIKE ?1", &like),
        ),
    ]
}

/// The attachment files on disk (thumbnails included).
fn attachment_files(server: &TestServer) -> usize {
    fn count(dir: &std::path::Path) -> usize {
        std::fs::read_dir(dir).map_or(0, |entries| {
            entries
                .flatten()
                .map(|entry| {
                    let path = entry.path();
                    if path.is_dir() { count(&path) } else { 1 }
                })
                .sum()
        })
    }
    count(&server.dir.path().join("attachments").join("files"))
}

async fn upload(server: &TestServer, cookie: &str, wave: &str) {
    let form = Form::new()
        .text("attachmentId", format!("{DOMAIN}/att1"))
        .text("waveRef", format!("{DOMAIN}/{wave}/~/conv+root"))
        .part(
            "uploadFormElement",
            Part::bytes(b"hello".to_vec()).file_name("hello.txt"),
        );
    let response = server
        .http
        .post(server.url("/attachment/upload"))
        .header("Cookie", cookie)
        .multipart(form)
        .send()
        .await
        .expect("upload");
    assert_eq!(response.status(), 201, "upload");
}

async fn put_kv(server: &TestServer, account: &ParticipantId, wave: &WaveId) {
    server
        .app()
        .server()
        .database()
        .app_kv_store()
        .apply(
            &AppKvScope {
                account: account.address().to_owned(),
                wave: wave.to_string(),
                gadget: "g".to_owned(),
            },
            vec![("k".to_owned(), Some(b"v".to_vec()))],
        )
        .await
        .expect("kv");
}

#[tokio::test]
async fn delete_forever_leaves_the_wave_and_purges_it_with_the_last_one() {
    let server = TestServer::start().await;
    let (alice_cookie, bob_cookie) = (server.user("alice").await, server.user("bob").await);
    let (alice, bob) = (user("alice"), user("bob"));
    let waves = server.app().server();
    let one = create_wave(waves, &alice, "w+one", &[&bob], "First wave").await;
    let two = create_wave(waves, &alice, "w+two", &[&bob], "Second wave").await;
    archive(waves, &alice, &one).await;
    add_label(waves, &bob, &one, 100).await;
    upload(&server, &alice_cookie, "w+one").await;
    assert_eq!(attachment_files(&server), 1, "the uploaded file is stored");
    put_kv(&server, &alice, &one).await;
    put_kv(&server, &bob, &one).await;
    let root = root_name(&one);
    let bob_data = WaveletName::of(one.clone(), build_user_data_wavelet_id(&bob).unwrap());
    assert!(waves.get_snapshot(&bob_data).await.unwrap().is_some());

    // Signed in, with a valid wave id, and something of the wave.
    assert_eq!(
        delete(&server, None, "example.com/w+one").await.status(),
        403
    );
    assert_eq!(
        delete(&server, Some(&bob_cookie), "not a wave")
            .await
            .status(),
        400
    );
    assert_eq!(
        delete(&server, Some(&bob_cookie), "example.com/w+nothing")
            .await
            .status(),
        404
    );

    // Bob deletes it: he leaves, his state goes, Alice keeps the wave.
    assert_eq!(
        delete(&server, Some(&bob_cookie), "example.com/w+one")
            .await
            .status(),
        204
    );
    assert_eq!(
        wavelet(waves, &root).await.participants(),
        std::slice::from_ref(&alice)
    );
    assert!(waves.get_snapshot(&bob_data).await.unwrap().is_none());
    found_eventually(&server, &bob_cookie, "", &["example.com/w+two"]).await;
    found_eventually(&server, &bob_cookie, "label:100", &[]).await;
    // The change (Bob leaving) brings it back to Alice's inbox.
    found_eventually(
        &server,
        &alice_cookie,
        "in:inbox",
        &["example.com/w+one", "example.com/w+two"],
    )
    .await;
    let left = rows(&server, "w+one");
    assert_eq!(
        left,
        [
            ("wavelets", 2),
            ("deltas", left[1].1),
            ("search", 2),
            ("attachments", 1),
            ("app_kv", 1)
        ],
        "Alice's root and user data, her attachment and her kv"
    );
    assert_eq!(attachment_files(&server), 1, "Alice's file stays");
    // Gone for Bob: a second delete finds nothing of it.
    assert_eq!(
        delete(&server, Some(&bob_cookie), "example.com/w+one")
            .await
            .status(),
        404
    );

    // Alice deletes it too: nobody is left, nothing of it stays.
    assert_eq!(
        delete(&server, Some(&alice_cookie), "example.com/w+one")
            .await
            .status(),
        204
    );
    assert!(waves.get_snapshot(&root).await.unwrap().is_none());
    // Its attachment files go at once, not at the next sweep.
    assert_eq!(attachment_files(&server), 0);
    found_eventually(&server, &alice_cookie, "", &["example.com/w+two"]).await;
    // The search index removes its rows on its own time.
    let deadline = tokio::time::Instant::now() + TIMEOUT;
    while rows(&server, "w+one")[2].1 != 0 && tokio::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(
        rows(&server, "w+one"),
        [
            ("wavelets", 0),
            ("deltas", 0),
            ("search", 0),
            ("attachments", 0),
            ("app_kv", 0)
        ]
    );
    // The other wave is untouched.
    assert_eq!(
        wavelet(waves, &root_name(&two)).await.participants(),
        [alice.clone(), bob.clone()]
    );

    // It stays gone across a restart (nothing in storage brings it back).
    let dir = server.stop().await;
    let server = TestServer::start_in(dir, |_| {}).await;
    assert!(
        server
            .app()
            .server()
            .get_snapshot(&root)
            .await
            .unwrap()
            .is_none()
    );
    server.shutdown().await;
}

/// Writes racing a purge either land before it (and go with it) or fail;
/// none brings the wavelet back or leaves memory and storage apart.
#[tokio::test]
async fn writes_racing_a_purge_do_not_bring_the_wave_back() {
    let server = TestServer::start().await;
    let alice_cookie = server.user("alice").await;
    let alice = user("alice");
    let waves = server.app().server().clone();
    let one = create_wave(&waves, &alice, "w+one", &[], "Lonely wave").await;
    let root = root_name(&one);
    let start = wavelet(&waves, &root).await.hashed_version().clone();
    let writers: Vec<_> = (0..20)
        .map(|_| {
            let (waves, alice, root, start) =
                (waves.clone(), alice.clone(), root.clone(), start.clone());
            tokio::spawn(async move {
                // Against the start version: transformed onto the history,
                // or refused once the wavelet is gone.
                let _ = waves
                    .submit_request_as(&alice, &root, delta(&alice, &start, vec![no_op(&alice)]))
                    .await;
            })
        })
        .collect();
    assert_eq!(
        delete(&server, Some(&alice_cookie), "example.com/w+one")
            .await
            .status(),
        204
    );
    for writer in writers {
        writer.await.unwrap();
    }
    assert!(waves.get_snapshot(&root).await.unwrap().is_none());
    assert_eq!(
        rows(&server, "w+one")[..2],
        [("wavelets", 0), ("deltas", 0)]
    );
    drop(waves);
    let dir = server.stop().await;
    let server = TestServer::start_in(dir, |_| {}).await;
    assert!(
        server
            .app()
            .server()
            .get_snapshot(&root)
            .await
            .unwrap()
            .is_none()
    );
    server.shutdown().await;
}

async fn delete_account(
    server: &TestServer,
    cookie: Option<&str>,
    password: &str,
) -> reqwest::Response {
    let mut request = server
        .http
        .post(server.url("/auth/delete"))
        .json(&json!({ "password": password }));
    if let Some(cookie) = cookie {
        request = request.header("Cookie", cookie);
    }
    request.send().await.expect("delete account request")
}

/// `POST /auth/delete`: a person deletes their own account. Their own
/// waves are deleted, they leave the shared ones, and nobody can sign in
/// to the account any more.
#[tokio::test]
async fn an_account_is_deleted_with_its_waves() {
    let server = TestServer::start().await;
    let anna = server.user("anna").await;
    let bob = server.user("bob").await;
    let waves = server.app().server();
    let _alone = create_wave(waves, &user("anna"), "w+alone", &[], "Only mine").await;
    let shared = create_wave(waves, &user("anna"), "w+shared", &[&user("bob")], "Ours").await;
    upload(&server, &anna, "w+alone").await;
    found_eventually(
        &server,
        &anna,
        "in:inbox",
        &["example.com/w+shared", "example.com/w+alone"],
    )
    .await;

    // Not signed in, a wrong password, an access token: nothing goes.
    assert_eq!(
        delete_account(&server, None, "anna-password")
            .await
            .status(),
        401
    );
    let wrong = delete_account(&server, Some(&anna), "nope").await;
    assert_eq!(wrong.status(), 403);
    assert_eq!(
        wrong.json::<serde_json::Value>().await.unwrap()["message"],
        "The current password is not correct"
    );
    let (token, _) = server
        .create_token(&anna, "agent", &["read", "write"])
        .await;
    let by_token = server
        .http
        .post(server.url("/auth/delete"))
        .bearer_auth(&token)
        .json(&json!({ "password": "anna-password" }))
        .send()
        .await
        .unwrap();
    assert_eq!(by_token.status(), 403);
    assert!(rows(&server, "w+alone").iter().any(|(_, n)| *n > 0));

    let deleted = delete_account(&server, Some(&anna), "anna-password").await;
    assert_eq!(deleted.status(), 200);
    assert_eq!(
        deleted.json::<serde_json::Value>().await.unwrap(),
        json!({"status": "SUCCESS", "waves": 2, "waves_pending": 0})
    );

    // Her own wave is gone from storage with its file.
    let deadline = tokio::time::Instant::now() + TIMEOUT;
    loop {
        let left: Vec<_> = rows(&server, "w+alone")
            .into_iter()
            .filter(|(_, n)| *n > 0)
            .collect();
        if left.is_empty() {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "left of the wave: {left:?}"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    // The shared wave stays with Bob, without her on it.
    found_eventually(&server, &bob, "in:inbox", &["example.com/w+shared"]).await;
    let data = wavelet(waves, &root_name(&shared)).await;
    assert_eq!(data.participants().to_vec(), vec![user("bob")]);
    // Her session and her token are dead, and the password signs nobody in.
    assert_eq!(server.get("/auth/tokens", Some(&anna)).await.status(), 401);
    let with_token = server
        .http
        .get(server.url("/search/?query=in:inbox&index=0&numResults=1"))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap();
    assert_eq!(with_token.status(), 401);
    assert_ne!(
        server
            .sign_in_response("anna", "anna-password")
            .await
            .status(),
        200
    );
    // Her address is retired: nobody gets it again, and with it what
    // stays under it.
    let again = server.register("anna", "another-password").await;
    assert_ne!(again.status(), 200);
    let accounts = server.app().state().auth.accounts();
    assert!(accounts.is_retired(&user("anna")).await.unwrap());
    assert!(accounts.get_account(&user("anna")).await.unwrap().is_none());
    assert!(accounts.account_cleanups(None).await.unwrap().is_empty());
    server.shutdown().await;
}

/// A wave of a deleted account that was not deleted when the account
/// went (the server stopped, or it failed) is deleted after a restart.
#[tokio::test]
async fn waves_of_a_deleted_account_are_cleaned_up_after_a_restart() {
    let server = TestServer::start().await;
    let _anna = server.user("anna").await;
    let bob = server.user("bob").await;
    let waves = server.app().server();
    create_wave(waves, &user("anna"), "w+alone", &[], "Only mine").await;
    let shared = create_wave(waves, &user("anna"), "w+shared", &[&user("bob")], "Ours").await;
    waves.flush().await.unwrap();
    // The account goes with its waves written down, and nothing more
    // happens before the stop.
    let accounts = server.app().state().auth.accounts();
    accounts
        .retire_account(
            &user("anna"),
            1,
            vec![
                "example.com/w+alone".to_owned(),
                "example.com/w+shared".to_owned(),
            ],
        )
        .await
        .unwrap();
    // A failed try keeps the row, with the error.
    accounts
        .finish_cleanup(
            "anna@example.com",
            "example.com/w+alone",
            Some("busy".to_owned()),
        )
        .await
        .unwrap();
    assert_eq!(accounts.account_cleanups(None).await.unwrap().len(), 2);
    let dir = server.stop().await;

    let server = TestServer::start_in(dir, |_| {}).await;
    let accounts = server.app().state().auth.accounts();
    let deadline = tokio::time::Instant::now() + TIMEOUT;
    while !accounts.account_cleanups(None).await.unwrap().is_empty() {
        assert!(
            tokio::time::Instant::now() < deadline,
            "cleanups still wait"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(rows(&server, "w+alone").iter().all(|(_, n)| *n == 0));
    let data = wavelet(server.app().server(), &root_name(&shared)).await;
    assert_eq!(data.participants().to_vec(), vec![user("bob")]);
    let _ = bob;
    // The address stays retired over the restart.
    assert_ne!(
        server.register("anna", "another-password").await.status(),
        200
    );
    server.shutdown().await;
}

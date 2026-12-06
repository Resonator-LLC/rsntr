//! Emoji reactions (`POST /reactions`): set and removed by the caller for
//! themselves, kept in the reactions wavelet beside the conversation,
//! which they do not change.

mod common;
#[path = "common/net.rs"]
mod net;
#[path = "common/waves.rs"]
mod waves;

use std::collections::BTreeMap;
use std::time::Duration;

use resonator_model::conversation::Conversation;
use resonator_model::id::{ParticipantId, WaveId, WaveletName};
use resonator_model::wavelet::OpBasedWavelet;
use resonator_server::reactions::{person_doc, react_wavelet};
use resonator_server::waveserver::WaveletProvider;
use serde_json::json;

use common::{DOMAIN, participant};
use net::{TIMEOUT, TestServer};
use waves::{append_blip, create_wave, edit_root, now, root_name, wavelet};

const THUMB: &str = "\u{1F44D}";
const PARTY: &str = "\u{1F389}";

fn user(name: &str) -> ParticipantId {
    participant(&format!("{name}@{DOMAIN}"))
}

async fn react(
    server: &TestServer,
    cookie: Option<&str>,
    wave: &WaveId,
    blip: &str,
    emoji: &str,
    on: bool,
) -> u16 {
    // The conversation named as the web client does, as rsntr does, or not at all.
    let mut body = json!({
        "wave": format!("{}/{}", wave.domain(), wave.id()), "blip": blip, "emoji": emoji, "on": on
    });
    match emoji {
        THUMB => body["wavelet"] = json!(format!("{DOMAIN}/conv+root")),
        PARTY => body["wavelet"] = json!(format!("{DOMAIN}!conv+root")),
        _ => {}
    }
    let mut request = server.http.post(server.url("/reactions")).json(&body);
    if let Some(cookie) = cookie {
        request = request.header("Cookie", cookie);
    }
    request
        .send()
        .await
        .expect("reaction request")
        .status()
        .as_u16()
}

/// The reactions as `who` sees them: `blip -> ["emoji:name,name"]`.
async fn seen(
    server: &TestServer,
    who: &ParticipantId,
    wave: &WaveId,
) -> BTreeMap<String, Vec<String>> {
    server
        .app()
        .state()
        .reactions
        .of(who, &root_name(wave))
        .await
        .into_iter()
        .map(|(blip, list)| {
            let list = list
                .iter()
                .map(|r| {
                    let names: Vec<&str> =
                        r.by.iter().map(|a| a.split('@').next().unwrap()).collect();
                    format!("{}:{}", r.emoji, names.join(","))
                })
                .collect();
            (blip, list)
        })
        .collect()
}

async fn blips(server: &TestServer, wave: &WaveId) -> Vec<String> {
    let data = wavelet(server.app().server(), &root_name(wave)).await;
    Conversation::read(&data)
        .unwrap()
        .blips_breadth_first()
        .iter()
        .map(|b| b.id().to_owned())
        .collect()
}

async fn people(server: &TestServer, name: &WaveletName) -> Vec<String> {
    let mut people: Vec<String> = wavelet(server.app().server(), name)
        .await
        .participants()
        .iter()
        .map(|p| p.address().split('@').next().unwrap().to_owned())
        .collect();
    people.sort();
    people
}

async fn wait_until<F, Fut>(what: &str, mut condition: F)
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = bool>,
{
    let deadline = tokio::time::Instant::now() + TIMEOUT;
    while !condition().await {
        assert!(tokio::time::Instant::now() < deadline, "timed out: {what}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test]
async fn people_set_and_remove_their_own_reactions() {
    let server = TestServer::start().await;
    let (alice_cookie, bob_cookie) = (server.user("alice").await, server.user("bob").await);
    let mallory_cookie = server.user("mallory").await;
    let (alice, bob, mallory) = (user("alice"), user("bob"), user("mallory"));
    let waves = server.app().server();
    let wave = create_wave(waves, &alice, "w+one", &[&bob], "Lunch on Friday?").await;
    append_blip(waves, &bob, &wave, "Yes!").await;
    let ids = blips(&server, &wave).await;
    let (first, second) = (ids[0].as_str(), ids[1].as_str());
    let root = root_name(&wave);
    let react_name = react_wavelet(&root).unwrap();
    let version = wavelet(waves, &root).await.version();
    assert!(waves.get_snapshot(&react_name).await.unwrap().is_none());

    // Refusals.
    assert_eq!(react(&server, None, &wave, first, THUMB, true).await, 403);
    assert_eq!(
        react(&server, Some(&mallory_cookie), &wave, first, THUMB, true).await,
        403
    );
    assert_eq!(
        react(&server, Some(&alice_cookie), &wave, first, "+1", true).await,
        400
    );
    assert_eq!(
        react(
            &server,
            Some(&alice_cookie),
            &wave,
            first,
            "\u{1F44D}\u{1F44D}",
            true
        )
        .await,
        400
    );
    assert_eq!(
        react(&server, Some(&alice_cookie), &wave, "b+none", THUMB, true).await,
        404
    );
    let elsewhere = WaveId::of(DOMAIN, "w+none").unwrap();
    assert_eq!(
        react(&server, Some(&alice_cookie), &elsewhere, first, THUMB, true).await,
        404
    );
    // Taking away what is not there is fine and makes nothing.
    assert_eq!(
        react(&server, Some(&alice_cookie), &wave, first, THUMB, false).await,
        204
    );
    assert!(seen(&server, &alice, &wave).await.is_empty());

    // Any number of different emoji, each once a person.
    for (cookie, blip, emoji) in [
        (&alice_cookie, first, THUMB),
        (&bob_cookie, first, THUMB),
        (&alice_cookie, first, THUMB),
        (&alice_cookie, first, PARTY),
        (
            &bob_cookie,
            second,
            "\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}",
        ),
    ] {
        assert_eq!(
            react(&server, Some(cookie), &wave, blip, emoji, true).await,
            204
        );
    }
    let expected = BTreeMap::from([
        (
            first.to_owned(),
            vec![format!("{THUMB}:alice,bob"), format!("{PARTY}:alice")],
        ),
        (
            second.to_owned(),
            vec!["\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}:bob".to_owned()],
        ),
    ]);
    assert_eq!(seen(&server, &alice, &wave).await, expected);
    assert_eq!(seen(&server, &bob, &wave).await, expected);
    // Not for those who are not on the conversation.
    assert!(seen(&server, &mallory, &wave).await.is_empty());
    assert_eq!(people(&server, &react_name).await, ["alice", "bob"]);

    assert_eq!(
        react(&server, Some(&bob_cookie), &wave, first, THUMB, false).await,
        204
    );
    assert_eq!(
        react(&server, Some(&bob_cookie), &wave, first, THUMB, false).await,
        204
    );
    assert_eq!(
        seen(&server, &alice, &wave).await[first],
        [format!("{THUMB}:alice"), format!("{PARTY}:alice")]
    );

    // The conversation is as it was.
    assert_eq!(wavelet(waves, &root).await.version(), version);

    // Bob cannot write Alice's reactions, whatever way he submits.
    let data = wavelet(waves, &react_name).await;
    let mut edited = OpBasedWavelet::new(data, bob.clone(), now());
    edited
        .edit_document(&person_doc(&alice), |doc| {
            let first = doc.view().child_elements(doc.view().root()).next().unwrap();
            doc.delete_node(first)
        })
        .unwrap();
    let refused = waves
        .submit_delta(&react_name, &edited.take_delta().unwrap())
        .await
        .unwrap_err();
    assert!(
        refused.to_string().contains("their own reactions"),
        "{refused}"
    );
    assert_eq!(seen(&server, &alice, &wave).await[first].len(), 2);
    server.shutdown().await;
}

#[tokio::test]
async fn the_reactions_wavelet_follows_the_conversation() {
    let server = TestServer::start().await;
    let (alice_cookie, bob_cookie) = (server.user("alice").await, server.user("bob").await);
    let carol_cookie = server.user("carol").await;
    let (alice, bob, carol) = (user("alice"), user("bob"), user("carol"));
    let waves = server.app().server();
    let wave = create_wave(waves, &alice, "w+two", &[&bob], "Plans").await;
    append_blip(waves, &bob, &wave, "Mine").await;
    let ids = blips(&server, &wave).await;
    let (first, second) = (ids[0].clone(), ids[1].clone());
    let root = root_name(&wave);
    let react_name = react_wavelet(&root).unwrap();
    assert_eq!(
        react(&server, Some(&alice_cookie), &wave, &first, THUMB, true).await,
        204
    );
    assert_eq!(
        react(&server, Some(&alice_cookie), &wave, &second, THUMB, true).await,
        204
    );
    assert_eq!(
        react(&server, Some(&bob_cookie), &wave, &second, PARTY, true).await,
        204
    );

    // Carol joins later: she is let onto the reactions without anyone reacting.
    assert_eq!(
        react(&server, Some(&carol_cookie), &wave, &first, PARTY, true).await,
        403
    );
    edit_root(waves, &alice, &wave, |c| c.add_participant(&carol).unwrap()).await;
    wait_until("carol is on the reactions wavelet", || async {
        people(&server, &react_name).await == ["alice", "bob", "carol"]
    })
    .await;
    assert_eq!(seen(&server, &carol, &wave).await.len(), 2);
    assert_eq!(
        react(&server, Some(&carol_cookie), &wave, &first, PARTY, true).await,
        204
    );

    // Bob leaves: off the reactions too, and what he set stays.
    edit_root(waves, &alice, &wave, |c| {
        c.remove_participant(&bob).unwrap()
    })
    .await;
    wait_until("bob is off the reactions wavelet", || async {
        people(&server, &react_name).await == ["alice", "carol"]
    })
    .await;
    assert_eq!(
        react(&server, Some(&bob_cookie), &wave, &first, THUMB, true).await,
        403
    );
    assert!(seen(&server, &bob, &wave).await.is_empty());
    assert_eq!(
        seen(&server, &alice, &wave).await[&second],
        [format!("{THUMB}:alice"), format!("{PARTY}:bob")]
    );

    // A deleted message has no reactions; the next change of a person
    // takes theirs to it out of the data.
    edit_root(waves, &alice, &wave, |c| c.delete_blip(&second).unwrap()).await;
    assert_eq!(
        seen(&server, &alice, &wave)
            .await
            .keys()
            .collect::<Vec<_>>(),
        [&first]
    );
    assert_eq!(
        react(&server, Some(&alice_cookie), &wave, &second, THUMB, true).await,
        404
    );
    assert_eq!(
        react(&server, Some(&alice_cookie), &wave, &first, PARTY, true).await,
        204
    );
    let data = wavelet(waves, &react_name).await;
    let alices = data
        .document(&person_doc(&alice))
        .unwrap()
        .content()
        .to_xml_string();
    assert!(!alices.contains(&second), "{alices}");
    assert_eq!(alices.matches("<r ").count(), 2, "{alices}");

    // Deleted for good with the wave.
    for cookie in [&alice_cookie, &carol_cookie] {
        let response = server
            .http
            .post(server.url("/waves/delete"))
            .header("Cookie", cookie.as_str())
            .json(&json!({ "wave": format!("{}/{}", wave.domain(), wave.id()) }))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 204);
    }
    assert!(waves.get_snapshot(&root).await.unwrap().is_none());
    assert!(waves.get_snapshot(&react_name).await.unwrap().is_none());
    server.shutdown().await;
}

/// Deletes a wavelet's rows, as if it had never been made.
fn forget(dir: &std::path::Path, wavelet_id: &str) {
    let conn = rusqlite::Connection::open(dir.join("resonator.db")).expect("database");
    for sql in [
        "DELETE FROM deltas WHERE wavelet IN (SELECT id FROM wavelets WHERE wavelet_id = ?1)",
        "DELETE FROM snapshots WHERE wavelet IN (SELECT id FROM wavelets WHERE wavelet_id = ?1)",
        "DELETE FROM search_wavelets WHERE wavelet_id = ?1",
        "DELETE FROM wavelets WHERE wavelet_id = ?1",
    ] {
        conn.execute(sql, [wavelet_id])
            .unwrap_or_else(|e| panic!("{sql}: {e}"));
    }
}

#[tokio::test]
async fn the_host_makes_the_wavelet_for_people_of_other_servers() {
    let server = TestServer::start().await;
    let _ = server.user("alice").await;
    let alice = user("alice");
    let far = participant("bob@far.example");
    let waves = server.app().server();
    // Only the server's own people: nothing until one of them reacts.
    let local = create_wave(waves, &alice, "w+local", &[&user("carol")], "Here").await;
    // Someone of another server cannot make the wavelet, so it is made now.
    let wave = create_wave(waves, &alice, "w+far", &[&far], "Far").await;
    let react_name = react_wavelet(&root_name(&wave)).unwrap();
    wait_until("the reactions wavelet is made", || async {
        waves.get_snapshot(&react_name).await.unwrap().is_some()
    })
    .await;
    assert_eq!(people(&server, &react_name).await, ["alice", "bob"]);
    assert!(
        waves
            .get_snapshot(&react_wavelet(&root_name(&local)).unwrap())
            .await
            .unwrap()
            .is_none()
    );

    // A conversation from before the server knew reactions gets its
    // wavelet at the start.
    let dir = server.stop().await;
    forget(dir.path(), "react+root");
    let server = TestServer::start_in(dir, |_| {}).await;
    let waves = server.app().server();
    wait_until("the reactions wavelet is made at the start", || async {
        waves.get_snapshot(&react_name).await.unwrap().is_some()
    })
    .await;
    assert_eq!(people(&server, &react_name).await, ["alice", "bob"]);
    assert!(
        waves
            .get_snapshot(&react_wavelet(&root_name(&local)).unwrap())
            .await
            .unwrap()
            .is_none()
    );
    server.shutdown().await;
}

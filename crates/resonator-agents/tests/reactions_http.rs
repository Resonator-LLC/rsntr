//! Reactions over HTTP: webhook robots, registration, the event stream
//! and the Data API, against a real server.

mod common;

use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router;
use axum::body::Bytes;
use axum::http::HeaderMap;
use axum::routing::{get, post};
use common::*;
use futures_util::StreamExt;
use resonator_agents::robots::sign;
use serde_json::{Value, json};

const ALICE: &str = "alice@example.com";

/// A webhook robot that asks for reactions to blips that mention "ship"
/// and answers each reaction bundle by reacting with 👀 to the blip.
struct FakeRobot {
    deliveries: Mutex<Vec<(HeaderMap, Bytes)>>,
}

async fn start_fake_robot() -> (String, Arc<FakeRobot>, tokio::task::JoinHandle<()>) {
    let robot = Arc::new(FakeRobot {
        deliveries: Mutex::new(Vec::new()),
    });
    let capabilities = "<w:robot xmlns:w=\"http://wave.google.com/extensions/robots/1.0\">\
        <w:version>1</w:version><w:protocolversion>0.22</w:protocolversion><w:capabilities>\
        <w:capability name=\"BLIP_REACTIONS_CHANGED\" context=\"SELF\" filter=\"ship\"/>\
        </w:capabilities></w:robot>";
    let state = Arc::clone(&robot);
    let app = Router::new()
        .route(
            "/bot/_wave/capabilities.xml",
            get(move || async move { capabilities }),
        )
        .route(
            "/bot/_wave/robot/jsonrpc",
            post(move |headers: HeaderMap, body: Bytes| {
                let state = Arc::clone(&state);
                async move {
                    let bundle: Value = serde_json::from_slice(&body).unwrap_or_default();
                    state.deliveries.lock().unwrap().push((headers, body));
                    let wave = bundle["wavelet"]["waveId"].clone();
                    let wavelet = bundle["wavelet"]["waveletId"].clone();
                    let operations: Vec<Value> = bundle["events"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter(|event| event["type"] == "BLIP_REACTIONS_CHANGED")
                        .map(|event| {
                            json!({"id": "op", "method": "blip.setReaction", "params": {
                                "waveId": wave, "waveletId": wavelet,
                                "blipId": event["properties"]["blipId"], "emoji": "👀"}})
                        })
                        .collect();
                    Value::Array(operations).to_string()
                }
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/bot", listener.local_addr().unwrap());
    let task = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (url, robot, task)
}

async fn reactions_of(server: &Server, token: &str, wave: &str, wavelet: &str) -> Value {
    let (status, body) = server
        .data_api(
            token,
            json!([{"id": "f", "method": "robot.fetchWave", "params": {
                "waveId": wave, "waveletId": wavelet, "returnReactions": true}}]),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    body[0]["data"]["reactions"].clone()
}

fn set_reaction(wave: &str, wavelet: &str, blip: &str, emoji: &str, remove: bool) -> Value {
    json!([{"id": "r", "method": "blip.setReaction", "params": {
        "waveId": wave, "waveletId": wavelet, "blipId": blip, "emoji": emoji, "remove": remove}}])
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_webhook_robot_hears_of_reactions_through_its_filter_and_reacts() {
    let (url, robot, task) = start_fake_robot().await;
    let server =
        Server::start_with(|c| c.robot_allowed_addresses = vec!["127.0.0.1".to_owned()]).await;
    let alice = server.token("alice", &["read", "write"]).await;
    let (status, created) = server
        .post_json(
            "/robot/register",
            &alice,
            &json!({"name": "hook", "url": url}),
        )
        .await;
    assert_eq!(status, 201, "{created}");
    assert!(created.get("capabilities_error").is_none(), "{created}");
    let events = created["events"].as_array().unwrap();
    assert!(
        events.contains(&json!("BLIP_REACTIONS_CHANGED")),
        "{created}"
    );
    let secret = created["webhook_secret"].as_str().unwrap().to_owned();
    let (wave, wavelet, root) = server
        .create_wave(&alice, &[ALICE, "hook@example.com"], "Shall we ship it?")
        .await;
    let (status, body) = server
        .data_api(
            &alice,
            json!([continue_thread("c", &wave, &wavelet, &root, "Lunch first")]),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    let lunch = body[0]["data"]["newBlipId"].as_str().unwrap().to_owned();
    tokio::time::sleep(Duration::from_millis(300)).await;
    let before = robot.deliveries.lock().unwrap().len();
    // Not matching the filter: nothing.
    let (status, body) = server
        .data_api(&alice, set_reaction(&wave, &wavelet, &lunch, "🍕", false))
        .await;
    assert_eq!(status, 200, "{body}");
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(robot.deliveries.lock().unwrap().len(), before);
    // Matching: delivered, signed, and the robot's reaction applied.
    let (status, body) = server
        .data_api(&alice, set_reaction(&wave, &wavelet, &root, "🚀", false))
        .await;
    assert_eq!(status, 200, "{body}");
    server
        .wait_until("the robot reacts", || async {
            reactions_of(&server, &alice, &wave, &wavelet).await[&root]
                == json!([
                    {"emoji": "🚀", "by": [ALICE]},
                    {"emoji": "👀", "by": ["hook@example.com"]},
                ])
        })
        .await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    let deliveries = robot.deliveries.lock().unwrap().clone();
    // One bundle: the robot is not told of its own reaction.
    assert_eq!(deliveries.len(), before + 1, "{deliveries:?}");
    let (headers, body) = deliveries.last().unwrap();
    let bundle: Value = serde_json::from_slice(body).unwrap();
    let event = &bundle["events"][0];
    assert_eq!(event["type"], "BLIP_REACTIONS_CHANGED", "{bundle}");
    assert_eq!(event["modifiedBy"], ALICE);
    assert_eq!(event["properties"]["blipId"], json!(root));
    assert_eq!(event["properties"]["reactionsAdded"], json!(["🚀"]));
    assert_eq!(bundle["wavelet"]["waveletId"], json!(wavelet));
    assert!(bundle["blips"][&root].is_object(), "{bundle}");
    let timestamp: i64 = headers[sign::TIMESTAMP_HEADER]
        .to_str()
        .unwrap()
        .parse()
        .unwrap();
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64;
    let signature = headers[sign::SIGNATURE_HEADER].to_str().unwrap();
    assert!(sign::verify(&secret, timestamp, body, signature, now, 300));
    // Removing it is told too.
    let (status, _) = server
        .data_api(&alice, set_reaction(&wave, &wavelet, &root, "🚀", true))
        .await;
    assert_eq!(status, 200);
    server
        .wait_until("the removal is told", || async {
            robot.deliveries.lock().unwrap().len() > before + 1
        })
        .await;
    let deliveries = robot.deliveries.lock().unwrap().clone();
    let bundle: Value = serde_json::from_slice(&deliveries.last().unwrap().1).unwrap();
    assert_eq!(
        bundle["events"][0]["properties"]["reactionsRemoved"],
        json!(["🚀"]),
        "{bundle}"
    );
    server.stop().await;
    task.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn registration_takes_the_new_event_and_refuses_unknown_ones() {
    let server = Server::start().await;
    let alice = server.token("alice", &["read", "write"]).await;
    let (status, body) = server
        .post_json(
            "/robot/register",
            &alice,
            &json!({"name": "bad", "events": ["BLIP_REACTIONS_CHANGED", "NO_SUCH_EVENT"]}),
        )
        .await;
    assert_eq!(status, 400, "{body}");
    let (status, created) = server
        .post_json(
            "/robot/register",
            &alice,
            &json!({"name": "listener", "events": ["WAVELET_SELF_ADDED"]}),
        )
        .await;
    assert_eq!(status, 201, "{created}");
    let response = server
        .http
        .put(server.url("/robot/register/listener@example.com"))
        .bearer_auth(&alice)
        .json(&json!({"events": ["BLIP_REACTIONS_CHANGED", "WAVELET_SELF_ADDED"]}))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    let response = server
        .http
        .put(server.url("/robot/register/listener@example.com"))
        .bearer_auth(&alice)
        .json(&json!({"events": ["REACTIONS"]}))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 400);
    let robot: Value = server
        .http
        .get(server.url("/robot/register/listener@example.com"))
        .bearer_auth(&alice)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(
        robot["events"]
            .as_array()
            .unwrap()
            .contains(&json!("BLIP_REACTIONS_CHANGED")),
        "{robot}"
    );
    server.stop().await;
}

/// Reads the next bundle event from an event stream.
async fn next_bundle(
    stream: &mut (impl futures_util::Stream<Item = reqwest::Result<Bytes>> + Unpin),
) -> Value {
    let mut text = String::new();
    let deadline = tokio::time::Instant::now() + TIMEOUT;
    loop {
        if let Some(end) = text.find("\n\n") {
            let frame = text[..end].to_owned();
            text = text[end + 2..].to_owned();
            if frame.contains("event: bundle") {
                let data = frame
                    .lines()
                    .find_map(|line| line.strip_prefix("data: "))
                    .unwrap();
                return serde_json::from_str(data).unwrap();
            }
            continue;
        }
        let chunk = tokio::time::timeout_at(deadline, stream.next())
            .await
            .expect("an event in time")
            .expect("stream open")
            .unwrap();
        text.push_str(&String::from_utf8_lossy(&chunk));
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_event_stream_tells_reactions_after_a_reconnect() {
    let server = Server::start().await;
    let alice = server.token("alice", &["read", "write"]).await;
    let (status, created) = server
        .post_json(
            "/robot/register",
            &alice,
            &json!({"name": "listener", "events": ["BLIP_REACTIONS_CHANGED"]}),
        )
        .await;
    assert_eq!(status, 201, "{created}");
    let robot = created["token"].as_str().unwrap().to_owned();
    let open = || async {
        let response = server
            .http
            .get(server.url("/robot/events"))
            .bearer_auth(&robot)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 200);
        response.bytes_stream()
    };
    let (wave, wavelet, root) = server
        .create_wave(&alice, &[ALICE, "listener@example.com"], "hello")
        .await;
    let mut stream = open().await;
    let (status, _) = server
        .data_api(&alice, set_reaction(&wave, &wavelet, &root, "👍", false))
        .await;
    assert_eq!(status, 200);
    let bundle = next_bundle(&mut stream).await;
    assert_eq!(bundle["events"][0]["type"], "BLIP_REACTIONS_CHANGED");
    drop(stream);
    tokio::time::sleep(Duration::from_millis(200)).await;
    let mut stream = open().await;
    let (status, _) = server
        .data_api(&alice, set_reaction(&wave, &wavelet, &root, "🎉", false))
        .await;
    assert_eq!(status, 200);
    let bundle = next_bundle(&mut stream).await;
    assert_eq!(
        bundle["events"][0]["properties"]["reactionsAdded"],
        json!(["🎉"]),
        "{bundle}"
    );
    server.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn people_use_the_reaction_operations_only_on_their_waves() {
    let server = Server::start().await;
    let alice = server.token("alice", &["read", "write"]).await;
    let bob = server.token("bob", &["read", "write"]).await;
    let reader = server
        .token_for(&server.user("alice").await, &["read"])
        .await;
    let (wave, wavelet, root) = server.create_wave(&alice, &[ALICE], "Private").await;
    let (status, body) = server
        .data_api(&bob, set_reaction(&wave, &wavelet, &root, "👍", false))
        .await;
    assert!(
        status != 200 || body[0].get("error").is_some(),
        "{status} {body}"
    );
    let (status, body) = server
        .data_api(
            &bob,
            json!([{"id": "f", "method": "robot.fetchWave", "params": {
                "waveId": wave, "waveletId": wavelet, "returnReactions": true}}]),
        )
        .await;
    assert!(
        status != 200 || body[0].get("error").is_some(),
        "{status} {body}"
    );
    let (status, body) = server
        .data_api(&reader, set_reaction(&wave, &wavelet, &root, "👍", false))
        .await;
    assert!(
        status != 200 || body[0].get("error").is_some(),
        "{status} {body}"
    );
    for (emoji, blip) in [("nope", root.as_str()), ("👍", "b+missing")] {
        let (status, body) = server
            .data_api(&alice, set_reaction(&wave, &wavelet, blip, emoji, false))
            .await;
        assert_eq!(status, 200);
        assert!(body[0].get("error").is_some(), "{body}");
    }
    assert_eq!(
        reactions_of(&server, &alice, &wave, &wavelet).await,
        json!({})
    );
    server.stop().await;
}

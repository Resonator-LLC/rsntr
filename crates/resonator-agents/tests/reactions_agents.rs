//! The built-in agents and emoji reactions, the hard cases: an agent woken
//! by reactions while it is busy, across restarts, with limits and the
//! ledger, next to other agents, and its tools for reactions.

mod common;

use std::time::Duration;

use common::fake_provider::{FakeProvider, Reply};
use common::*;
use resonator_server::config::{
    AgentTools, AiAgentConfig, AiProviderConfig, Config, LedgerAgentPrice,
};
use resonator_server::ledger::Ledger;
use serde_json::{Value, json};

const HELPER: &str = "helper@example.com";
const CRITIC: &str = "critic@example.com";
const ALICE: &str = "alice@example.com";
const BOB: &str = "bob@example.com";
const CAROL: &str = "carol@example.com";

/// An agent that answers reactions.
fn agent(name: &str, tools: AgentTools) -> AiAgentConfig {
    AiAgentConfig {
        name: name.to_owned(),
        provider: "fake".to_owned(),
        model: "fake-model".to_owned(),
        tools,
        system_prompt: "Be brief.".to_owned(),
        reactions: true,
        ..AiAgentConfig::default()
    }
}

fn with_agents(
    fake: &FakeProvider,
    agents: Vec<AiAgentConfig>,
) -> impl FnOnce(&mut Config) + use<> {
    let base_url = fake.base_url();
    move |config: &mut Config| {
        config.ai.providers.insert(
            "fake".to_owned(),
            AiProviderConfig {
                base_url,
                max_retries: 0,
                first_byte_timeout_secs: 5,
                idle_timeout_secs: 5,
                ..AiProviderConfig::default()
            },
        );
        config.ai.agents = agents;
        config.ai.reply_debounce_ms = 300;
        config.ai.stream_batch_ms = 40;
    }
}

async fn start(fake: &FakeProvider, agents: Vec<AiAgentConfig>) -> Server {
    Server::start_with(with_agents(fake, agents)).await
}

async fn start_with(
    fake: &FakeProvider,
    agents: Vec<AiAgentConfig>,
    more: impl FnOnce(&mut Config),
) -> Server {
    let configure = with_agents(fake, agents);
    Server::start_with(move |config: &mut Config| {
        configure(config);
        more(config);
    })
    .await
}

async fn run(server: &Server, token: &str, ops: Value) -> Value {
    let (status, body) = server.data_api(token, ops).await;
    assert_eq!(status, 200, "{body}");
    for response in body.as_array().unwrap() {
        assert!(response.get("error").is_none(), "{body}");
    }
    body
}

fn set_reaction(id: &str, wave: &str, wavelet: &str, blip: &str, emoji: &str) -> Value {
    json!({"id": id, "method": "blip.setReaction", "params": {
        "waveId": wave, "waveletId": wavelet, "blipId": blip, "emoji": emoji
    }})
}

async fn react(server: &Server, token: &str, wave: &str, wavelet: &str, blip: &str, emoji: &str) {
    run(
        server,
        token,
        json!([set_reaction("r", wave, wavelet, blip, emoji)]),
    )
    .await;
}

/// The blips written by `who`: (id, content).
async fn blips_of(
    server: &Server,
    token: &str,
    wave: &str,
    wavelet: &str,
    who: &str,
) -> Vec<(String, String)> {
    server
        .blips(token, wave, wavelet)
        .await
        .into_iter()
        .filter(|b| b.1 == who)
        .map(|b| (b.0, b.2))
        .collect()
}

/// Waits until a blip of `who` contains `text`; returns its id.
async fn wait_for_text(
    server: &Server,
    token: &str,
    wave: &str,
    wavelet: &str,
    who: &str,
    text: &str,
) -> String {
    let found = std::sync::Mutex::new(String::new());
    server
        .wait_until(&format!("{who} writes '{text}'"), || async {
            match blips_of(server, token, wave, wavelet, who)
                .await
                .into_iter()
                .find(|b| b.1.contains(text))
            {
                Some((id, _)) => {
                    *found.lock().unwrap() = id;
                    true
                }
                None => false,
            }
        })
        .await;
    found.into_inner().unwrap()
}

/// The text of the `user` message of a recorded request.
fn user_message(body: &Value) -> String {
    body["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["role"] == "user")
        .and_then(|m| m["content"].as_str())
        .unwrap_or_default()
        .to_owned()
}

/// The user messages of all requests so far.
fn asked(fake: &FakeProvider) -> Vec<String> {
    fake.requests()
        .iter()
        .map(|r| user_message(&r.body))
        .collect()
}

/// A wave of `people` (the first creates it) with the helper added and
/// its greeting "Hello." written: (wave, wavelet, greeting).
async fn greeted(
    server: &Server,
    fake: &FakeProvider,
    token: &str,
    people: &[&str],
) -> (String, String, String) {
    fake.push(Reply::text(&["Hello."]));
    let (wave, wavelet, _) = server.create_wave(token, people, "Questions").await;
    run(
        server,
        token,
        json!([add_participant("a", &wave, &wavelet, HELPER)]),
    )
    .await;
    let greeting = wait_for_text(server, token, &wave, &wavelet, HELPER, "Hello.").await;
    (wave, wavelet, greeting)
}

/// Makes the helper busy in the wave: a reply to `blip` that it answers
/// slowly. Returns when the model has been asked.
async fn keep_busy(
    server: &Server,
    fake: &FakeProvider,
    token: &str,
    (wave, wavelet): (&str, &str),
    blip: &str,
    reply: Reply,
) -> String {
    let before = fake.request_count();
    fake.push(reply);
    let created = run(
        server,
        token,
        json!([continue_thread(
            "q",
            wave,
            wavelet,
            blip,
            "A slow question?"
        )]),
    )
    .await;
    assert!(fake.wait_for_requests(before + 1, TIMEOUT).await);
    created[0]["data"]["newBlipId"].as_str().unwrap().to_owned()
}

fn slow(text: &str) -> Reply {
    Reply::Text {
        pieces: text.split(' ').map(|p| format!("{p} ")).collect(),
        delay: Duration::from_millis(400),
    }
}

// ---- Queueing ----

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn reactions_and_replies_while_busy_are_all_answered() {
    // While the agent writes one answer, two people react to its greeting
    // and someone asks something else. None of them may be dropped: an
    // answer to one is not an answer to the others.
    let fake = FakeProvider::start().await;
    let server = start(&fake, vec![agent("helper", AgentTools::None)]).await;
    let alice = server.token("alice", &["read", "write"]).await;
    let bob = server.token("bob", &["read", "write"]).await;
    let carol = server.token("carol", &["read", "write"]).await;
    let (wave, wavelet, greeting) = greeted(&server, &fake, &alice, &[ALICE, BOB, CAROL]).await;
    keep_busy(
        &server,
        &fake,
        &alice,
        (&wave, &wavelet),
        &greeting,
        slow("Slow answer done."),
    )
    .await;
    react(&server, &bob, &wave, &wavelet, &greeting, "👍").await;
    react(&server, &carol, &wave, &wavelet, &greeting, "👎").await;
    run(
        &server,
        &alice,
        json!([continue_thread(
            "q2",
            &wave,
            &wavelet,
            &greeting,
            "And another question?"
        )]),
    )
    .await;
    // Greeting, slow answer, two reactions and the second question.
    assert!(
        fake.wait_for_requests(5, Duration::from_secs(20)).await,
        "asked: {:#?}",
        asked(&fake)
    );
    tokio::time::sleep(Duration::from_millis(800)).await;
    let asked = asked(&fake);
    assert_eq!(asked.len(), 5, "{asked:#?}");
    let has = |text: &str| asked.iter().filter(|m| m.contains(text)).count();
    assert_eq!(has("bob@example.com reacted with 👍"), 1, "{asked:#?}");
    assert_eq!(has("carol@example.com reacted with 👎"), 1, "{asked:#?}");
    assert!(has("And another question?") >= 1, "{asked:#?}");
    server.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn several_emoji_at_once_are_each_answered_once() {
    // One person, several emoji in one batch (ZWJ sequences, a flag, a
    // skin tone): each is answered once and the prompt names it exactly.
    let fake = FakeProvider::start().await;
    let server = start(&fake, vec![agent("helper", AgentTools::None)]).await;
    let alice = server.token("alice", &["read", "write"]).await;
    let (wave, wavelet, greeting) = greeted(&server, &fake, &alice, &[ALICE]).await;
    let emoji = ["👩‍💻", "🇦🇲", "👍🏽"];
    run(
        &server,
        &alice,
        json!(
            emoji
                .iter()
                .enumerate()
                .map(|(n, e)| set_reaction(&format!("r{n}"), &wave, &wavelet, &greeting, e))
                .collect::<Vec<_>>()
        ),
    )
    .await;
    assert!(
        fake.wait_for_requests(4, Duration::from_secs(15)).await,
        "asked: {:#?}",
        asked(&fake)
    );
    tokio::time::sleep(Duration::from_millis(800)).await;
    let asked = asked(&fake);
    assert_eq!(asked.len(), 4, "{asked:#?}");
    for e in emoji {
        let wanted = format!("alice@example.com reacted with {e} to your blip [{greeting}]");
        assert_eq!(
            asked.iter().filter(|m| m.contains(&wanted)).count(),
            1,
            "{e}: {asked:#?}"
        );
    }
    server.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_reacted_blip_deleted_before_its_turn_is_not_answered() {
    let fake = FakeProvider::start().await;
    let server = start(&fake, vec![agent("helper", AgentTools::None)]).await;
    let alice = server.token("alice", &["read", "write"]).await;
    let bob = server.token("bob", &["read", "write"]).await;
    let (wave, wavelet, greeting) = greeted(&server, &fake, &alice, &[ALICE, BOB]).await;
    // A second blip of the agent, then it is kept busy.
    fake.push(Reply::text(&["Second."]));
    run(
        &server,
        &alice,
        json!([continue_thread(
            "q",
            &wave,
            &wavelet,
            &greeting,
            "Tell me more?"
        )]),
    )
    .await;
    let second = wait_for_text(&server, &alice, &wave, &wavelet, HELPER, "Second.").await;
    keep_busy(
        &server,
        &fake,
        &alice,
        (&wave, &wavelet),
        &greeting,
        slow("Slow answer done."),
    )
    .await;
    react(&server, &bob, &wave, &wavelet, &second, "👎").await;
    run(
        &server,
        &alice,
        json!([{"id": "d", "method": "blip.delete", "params": {
            "waveId": wave, "waveletId": wavelet, "blipId": second}}]),
    )
    .await;
    wait_for_text(
        &server,
        &alice,
        &wave,
        &wavelet,
        HELPER,
        "Slow answer done.",
    )
    .await;
    tokio::time::sleep(Duration::from_millis(1000)).await;
    assert_eq!(fake.request_count(), 3, "{:#?}", asked(&fake));
    server.stop().await;
}

// ---- Who reacts ----

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn agents_that_react_to_each_other_do_not_loop() {
    // Two agents that both answer reactions; the helper reacts to the
    // critic's blip and to its own. Neither answers a reaction by an agent.
    let fake = FakeProvider::start().await;
    let server = start(
        &fake,
        vec![
            agent("helper", AgentTools::Wave),
            agent("critic", AgentTools::Wave),
        ],
    )
    .await;
    let alice = server.token("alice", &["read", "write"]).await;
    let (wave, wavelet, greeting) = greeted(&server, &fake, &alice, &[ALICE]).await;
    fake.push(Reply::text(&["Critic here."]));
    run(
        &server,
        &alice,
        json!([add_participant("a", &wave, &wavelet, CRITIC)]),
    )
    .await;
    let critic_blip = wait_for_text(&server, &alice, &wave, &wavelet, CRITIC, "Critic here.").await;
    assert_eq!(fake.request_count(), 2);
    fake.push(Reply::ToolCalls(vec![
        (
            "c1".into(),
            "react".into(),
            json!({"blip_id": critic_blip, "emoji": "👍"}),
        ),
        (
            "c2".into(),
            "react".into(),
            json!({"blip_id": greeting, "emoji": "🎉"}),
        ),
    ]));
    fake.push(Reply::text(&["Thanks for the feedback."]));
    react(&server, &alice, &wave, &wavelet, &greeting, "😀").await;
    wait_for_text(
        &server,
        &alice,
        &wave,
        &wavelet,
        HELPER,
        "Thanks for the feedback.",
    )
    .await;
    tokio::time::sleep(Duration::from_millis(1500)).await;
    let asked = asked(&fake);
    assert_eq!(asked.len(), 4, "{asked:#?}");
    // The tool calls worked.
    let tools: Vec<String> = fake.requests()[3].body["messages"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|m| m["role"] == "tool")
        .map(|m| m["content"].as_str().unwrap_or_default().to_owned())
        .collect();
    assert_eq!(tools.len(), 2, "{tools:?}");
    assert!(tools.iter().all(|t| t.contains("reacted")), "{tools:?}");
    server.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_robot_reacting_is_not_answered() {
    let fake = FakeProvider::start().await;
    let server = start(&fake, vec![agent("helper", AgentTools::None)]).await;
    let alice = server.token("alice", &["read", "write"]).await;
    let (status, created) = server
        .post_json(
            "/robot/register",
            &alice,
            &json!({"name": "clapper", "events": ["WAVELET_SELF_ADDED"]}),
        )
        .await;
    assert_eq!(status, 201, "{created}");
    let robot = created["token"].as_str().unwrap().to_owned();
    let (wave, wavelet, greeting) =
        greeted(&server, &fake, &alice, &[ALICE, "clapper@example.com"]).await;
    let (status, body) = server
        .post_json(
            "/robot/rpc",
            &robot,
            &json!([set_reaction("r", &wave, &wavelet, &greeting, "👏")]),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    assert!(body[0].get("error").is_none(), "{body}");
    tokio::time::sleep(Duration::from_millis(1000)).await;
    assert_eq!(fake.request_count(), 1, "{:#?}", asked(&fake));
    server.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn editing_the_reacted_blip_does_not_answer_again() {
    // With redoing answers on, an edit of the blip reacted to (or of the
    // answer) is not a new reaction, and neither is setting it again.
    let fake = FakeProvider::start().await;
    let server = start_with(&fake, vec![agent("helper", AgentTools::None)], |config| {
        config.ai.max_reanswers = 3;
    })
    .await;
    let alice = server.token("alice", &["read", "write"]).await;
    let (wave, wavelet, greeting) = greeted(&server, &fake, &alice, &[ALICE]).await;
    fake.push(Reply::text(&["What was wrong?"]));
    react(&server, &alice, &wave, &wavelet, &greeting, "👎").await;
    let answer = wait_for_text(&server, &alice, &wave, &wavelet, HELPER, "What was wrong?").await;
    for blip in [&greeting, &answer] {
        run(
            &server,
            &alice,
            json!([modify_append(
                "m",
                &wave,
                &wavelet,
                blip,
                " Edited by alice."
            )]),
        )
        .await;
    }
    server.no_op(ALICE, &wave, &wavelet).await;
    run(
        &server,
        &alice,
        json!([
            {"id": "x", "method": "blip.setReaction", "params": {
                "waveId": wave, "waveletId": wavelet, "blipId": greeting,
                "emoji": "👎", "remove": true}},
            set_reaction("y", &wave, &wavelet, &greeting, "👎"),
        ]),
    )
    .await;
    tokio::time::sleep(Duration::from_millis(1500)).await;
    assert_eq!(fake.request_count(), 2, "{:#?}", asked(&fake));
    server.stop().await;
}

// ---- Limits and the ledger ----

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn limits_count_for_whoever_reacted() {
    // One answer a day per person. Alice's adding used hers; Bob's
    // reaction is his first. His second, and Alice's, are over the limit:
    // refused without a note (limit_notice is on), as nobody asked
    // anything. Alice's question over the limit does get the note.
    let fake = FakeProvider::start().await;
    let server = start_with(&fake, vec![agent("helper", AgentTools::None)], |config| {
        config.ai.user_daily_requests = 1;
        config.ai.limit_notice = true;
    })
    .await;
    let alice = server.token("alice", &["read", "write"]).await;
    let bob = server.token("bob", &["read", "write"]).await;
    let (wave, wavelet, greeting) = greeted(&server, &fake, &alice, &[ALICE, BOB]).await;
    fake.push(Reply::text(&["Why the thumbs up?"]));
    react(&server, &bob, &wave, &wavelet, &greeting, "👍").await;
    wait_for_text(
        &server,
        &alice,
        &wave,
        &wavelet,
        HELPER,
        "Why the thumbs up?",
    )
    .await;
    react(&server, &bob, &wave, &wavelet, &greeting, "🎉").await;
    react(&server, &alice, &wave, &wavelet, &greeting, "😮").await;
    tokio::time::sleep(Duration::from_millis(800)).await;
    assert_eq!(
        blips_of(&server, &alice, &wave, &wavelet, HELPER)
            .await
            .len(),
        2
    );
    run(
        &server,
        &alice,
        json!([continue_thread(
            "q",
            &wave,
            &wavelet,
            &greeting,
            "One more?"
        )]),
    )
    .await;
    wait_for_text(&server, &alice, &wave, &wavelet, HELPER, "daily limit").await;
    assert_eq!(fake.request_count(), 2, "{:#?}", asked(&fake));
    server.stop().await;
}

fn ledger(server: &Server) -> &Ledger {
    &server.app.as_ref().unwrap().state().ledger
}

async fn credit(server: &Server, account: &str, amount: i64) {
    let ledger = ledger(server);
    let here = ledger.here("test");
    ledger
        .credit(
            "operator",
            account,
            amount,
            here,
            &format!("grant-{account}-{amount}"),
            "",
        )
        .await
        .unwrap();
}

async fn amounts(server: &Server, account: &str) -> Vec<i64> {
    let mut entries = ledger(server).entries(account, None, 100).await.unwrap();
    entries.reverse();
    entries.iter().map(|entry| entry.amount).collect()
}

fn priced(config: &mut Config) {
    config.ledger.enabled = true;
    config.ledger.agents.insert(
        "helper".to_owned(),
        LedgerAgentPrice {
            price: 4,
            ..LedgerAgentPrice::default()
        },
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn with_the_ledger_the_person_who_reacted_pays_or_is_refused_quietly() {
    let fake = FakeProvider::start().await;
    let server = start_with(&fake, vec![agent("helper", AgentTools::None)], priced).await;
    let alice = server.token("alice", &["read", "write"]).await;
    let bob = server.token("bob", &["read", "write"]).await;
    let carol = server.token("carol", &["read", "write"]).await;
    credit(&server, ALICE, 10).await;
    credit(&server, BOB, 10).await;
    let (wave, wavelet, greeting) = greeted(&server, &fake, &alice, &[ALICE, BOB, CAROL]).await;
    fake.push(Reply::text(&["Glad you like it."]));
    react(&server, &bob, &wave, &wavelet, &greeting, "👍").await;
    wait_for_text(
        &server,
        &alice,
        &wave,
        &wavelet,
        HELPER,
        "Glad you like it.",
    )
    .await;
    server
        .wait_until("bob paid", || async {
            amounts(&server, BOB).await == [10, -4]
        })
        .await;
    assert_eq!(amounts(&server, ALICE).await, [10, -4]);
    // Carol has nothing: no model call, and no note in reply to an emoji.
    react(&server, &carol, &wave, &wavelet, &greeting, "👎").await;
    tokio::time::sleep(Duration::from_millis(800)).await;
    assert_eq!(fake.request_count(), 2, "{:#?}", asked(&fake));
    assert_eq!(
        blips_of(&server, &alice, &wave, &wavelet, HELPER)
            .await
            .len(),
        2
    );
    assert_eq!(amounts(&server, BOB).await, [10, -4]);
    server.stop().await;
}

// ---- Restarts ----

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_reaction_waiting_at_a_restart_is_answered_after_it() {
    let fake = FakeProvider::start().await;
    let agents = vec![agent("helper", AgentTools::None)];
    let server = start(&fake, agents.clone()).await;
    let alice = server.token("alice", &["read", "write"]).await;
    let bob = server.token("bob", &["read", "write"]).await;
    let (wave, wavelet, greeting) = greeted(&server, &fake, &alice, &[ALICE, BOB]).await;
    keep_busy(
        &server,
        &fake,
        &alice,
        (&wave, &wavelet),
        &greeting,
        Reply::Hang,
    )
    .await;
    react(&server, &bob, &wave, &wavelet, &greeting, "🤔").await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    let dir = server.stop().await;

    fake.push(Reply::text(&["You look puzzled."]));
    let server = Server::start_in(dir, with_agents(&fake, agents)).await;
    let alice = server.token("alice", &["read", "write"]).await;
    wait_for_text(
        &server,
        &alice,
        &wave,
        &wavelet,
        HELPER,
        "You look puzzled.",
    )
    .await;
    wait_for_text(&server, &alice, &wave, &wavelet, HELPER, "interrupted").await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    let asked = asked(&fake);
    assert_eq!(asked.len(), 3, "{asked:#?}");
    assert!(
        asked[2].contains(&format!(
            "bob@example.com reacted with 🤔 to your blip [{greeting}]"
        )),
        "{asked:#?}"
    );
    server.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_answer_to_a_reaction_cut_by_a_restart_is_noted_and_refunded() {
    let fake = FakeProvider::start().await;
    let agents = vec![agent("helper", AgentTools::None)];
    let configure = with_agents(&fake, agents.clone());
    let server = Server::start_with(move |config: &mut Config| {
        configure(config);
        priced(config);
    })
    .await;
    let alice = server.token("alice", &["read", "write"]).await;
    let bob = server.token("bob", &["read", "write"]).await;
    credit(&server, ALICE, 10).await;
    credit(&server, BOB, 10).await;
    let (wave, wavelet, greeting) = greeted(&server, &fake, &alice, &[ALICE, BOB]).await;
    fake.push(Reply::Hang);
    react(&server, &bob, &wave, &wavelet, &greeting, "👀").await;
    assert!(fake.wait_for_requests(2, TIMEOUT).await);
    server
        .wait_until("bob paid", || async {
            amounts(&server, BOB).await == [10, -4]
        })
        .await;
    let dir = server.stop().await;

    let configure = with_agents(&fake, agents);
    let server = Server::start_in(dir, move |config: &mut Config| {
        configure(config);
        priced(config);
    })
    .await;
    let alice = server.token("alice", &["read", "write"]).await;
    wait_for_text(&server, &alice, &wave, &wavelet, HELPER, "interrupted").await;
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert_eq!(amounts(&server, BOB).await, [10, -4, 4]);
    assert_eq!(amounts(&server, ALICE).await, [10, -4]);
    assert_eq!(fake.request_count(), 2);
    server.stop().await;
}

// ---- Tools ----

/// The tool results of the last request.
fn tool_results(fake: &FakeProvider) -> Vec<(String, String)> {
    let requests = fake.requests();
    requests.last().unwrap().body["messages"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|m| m["role"] == "tool")
        .map(|m| {
            (
                m["tool_call_id"].as_str().unwrap_or_default().to_owned(),
                m["content"].as_str().unwrap_or_default().to_owned(),
            )
        })
        .collect()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_react_tool_reports_its_errors_and_read_wave_shows_reactions() {
    let fake = FakeProvider::start().await;
    let mut helper = agent("helper", AgentTools::Wave);
    helper.reactions = false;
    let server = start(&fake, vec![helper]).await;
    let alice = server.token("alice", &["read", "write"]).await;
    let (other_wave, _, other_root) = server.create_wave(&alice, &[ALICE], "Elsewhere").await;
    let (wave, wavelet, root) = server.create_wave(&alice, &[ALICE], "Ship it?").await;
    let created = run(
        &server,
        &alice,
        json!([continue_thread("q", &wave, &wavelet, &root, "In a thread")]),
    )
    .await;
    let second = created[0]["data"]["newBlipId"].as_str().unwrap().to_owned();
    react(&server, &alice, &wave, &wavelet, &root, "👍").await;
    react(&server, &alice, &wave, &wavelet, &second, "🎉").await;
    fake.push(Reply::ToolCalls(vec![
        ("c1".into(), "read_wave".into(), json!({"blip_id": root})),
        ("c2".into(), "read_wave".into(), json!({})),
        (
            "c3".into(),
            "react".into(),
            json!({"blip_id": root, "emoji": "yes"}),
        ),
        (
            "c4".into(),
            "react".into(),
            json!({"blip_id": "b+gone", "emoji": "👍"}),
        ),
        (
            "c5".into(),
            "react".into(),
            json!({"blip_id": other_root, "emoji": "👍"}),
        ),
        (
            "c6".into(),
            "react".into(),
            json!({"blip_id": root, "emoji": "👍"}),
        ),
        (
            "c7".into(),
            "react".into(),
            json!({"blip_id": root, "emoji": "👍", "remove": true}),
        ),
        (
            "c8".into(),
            "react".into(),
            json!({"blip_id": root, "emoji": " 🚀 "}),
        ),
        ("c9".into(), "react".into(), json!({"blip_id": root})),
        (
            "c10".into(),
            "read_wave".into(),
            json!({"wave_id": other_wave}),
        ),
    ]));
    fake.push(Reply::text(&["Done."]));
    run(
        &server,
        &alice,
        json!([add_participant("a", &wave, &wavelet, HELPER)]),
    )
    .await;
    wait_for_text(&server, &alice, &wave, &wavelet, HELPER, "Done.").await;
    let results: std::collections::HashMap<_, _> = tool_results(&fake).into_iter().collect();
    assert!(
        results["c1"].contains("Reactions: 👍 alice@example.com"),
        "{results:#?}"
    );
    assert!(
        results["c2"].contains("Reactions: 👍 alice@example.com")
            && results["c2"].contains("Reactions: 🎉 alice@example.com"),
        "{results:#?}"
    );
    assert!(results["c3"].contains("not an emoji"), "{results:#?}");
    assert!(results["c4"].starts_with("Error:"), "{results:#?}");
    assert!(results["c5"].starts_with("Error:"), "{results:#?}");
    assert!(results["c6"].contains("reacted"), "{results:#?}");
    assert!(results["c7"].contains("removed"), "{results:#?}");
    assert!(results["c8"].contains("🚀"), "{results:#?}");
    assert!(results["c9"].starts_with("Error:"), "{results:#?}");
    assert!(results["c10"].starts_with("Error:"), "{results:#?}");
    let fetched = run(
        &server,
        &alice,
        json!([{"id": "f", "method": "robot.fetchWave", "params": {
            "waveId": wave, "waveletId": wavelet, "returnReactions": true}}]),
    )
    .await;
    assert_eq!(
        fetched[0]["data"]["reactions"][&root],
        json!([
            {"emoji": "👍", "by": [ALICE]},
            {"emoji": "🚀", "by": [HELPER]},
        ])
    );
    server.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn read_wave_with_a_small_budget_still_reads() {
    // A budget too small for the whole wave: the outline is cut, and the
    // reactions of what is shown are there.
    let fake = FakeProvider::start().await;
    let mut helper = agent("helper", AgentTools::Wave);
    helper.reactions = false;
    helper.context_chars = 1000;
    let server = start(&fake, vec![helper]).await;
    let alice = server.token("alice", &["read", "write"]).await;
    let long = "word ".repeat(1500);
    let (wave, wavelet, root) = server.create_wave(&alice, &[ALICE], &long).await;
    react(&server, &alice, &wave, &wavelet, &root, "🔥").await;
    fake.push(Reply::ToolCalls(vec![
        ("c1".into(), "read_wave".into(), json!({})),
        ("c2".into(), "read_wave".into(), json!({"blip_id": root})),
    ]));
    fake.push(Reply::text(&["Read."]));
    run(
        &server,
        &alice,
        json!([add_participant("a", &wave, &wavelet, HELPER)]),
    )
    .await;
    wait_for_text(&server, &alice, &wave, &wavelet, HELPER, "Read.").await;
    let results = tool_results(&fake);
    assert_eq!(results.len(), 2, "{results:#?}");
    for (_, text) in &results {
        assert!(!text.starts_with("Error:"), "{text}");
    }
    server.stop().await;
}

// ---- Ids ----

/// Appends a blip with `text` to the thread `thread` as `author`, with a
/// blip id made from `seed` (`b+<seed><counter>`), as a client that picks
/// its own ids can. Returns the blip id.
async fn append_with_seed(
    server: &Server,
    author: &str,
    (wave, wavelet): (&str, &str),
    thread: &str,
    seed: &str,
    text: &str,
) -> String {
    use resonator_model::conversation::WaveletBasedConversation;
    use resonator_model::docop::{Attributes, DocOpBuilder};
    use resonator_model::id::{
        DualIdSerialiser, IdGeneratorImpl, IdSerialiser, ParticipantId, WaveletName,
    };
    use resonator_model::wavelet::OpBasedWavelet;
    use resonator_server::waveserver::WaveletProvider;
    let name = WaveletName::of(
        DualIdSerialiser::MODERN.deserialise_wave_id(wave).unwrap(),
        DualIdSerialiser::MODERN
            .deserialise_wavelet_id(wavelet)
            .unwrap(),
    );
    let wave_server = server.app.as_ref().unwrap().server();
    let data = wave_server
        .get_snapshot(&name)
        .await
        .unwrap()
        .unwrap()
        .snapshot;
    let seed = seed.to_owned();
    let mut ids = IdGeneratorImpl::new(DOMAIN, move || seed.clone());
    let author = ParticipantId::of(author).unwrap();
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;
    let mut root = OpBasedWavelet::new(data, author, now);
    let content = DocOpBuilder::new()
        .element_start("body", Attributes::new())
        .element_start("line", Attributes::new())
        .element_end()
        .characters(text)
        .element_end()
        .build_initialization()
        .unwrap();
    let blip = {
        let mut conversation = WaveletBasedConversation::new(&mut root, &mut ids).unwrap();
        conversation
            .append_blip_with_content(thread, Some(&content))
            .unwrap()
    };
    let delta = root.take_delta().unwrap();
    wave_server.submit_delta(&name, &delta).await.unwrap();
    blip
}

/// The thread a blip is in.
async fn thread_of(server: &Server, token: &str, wave: &str, wavelet: &str, blip: &str) -> String {
    let fetched = server.fetch(token, wave, wavelet).await;
    fetched["data"]["threads"]
        .as_object()
        .unwrap()
        .iter()
        .find(|(_, thread)| {
            thread["blipIds"]
                .as_array()
                .unwrap()
                .iter()
                .any(|b| b == blip)
        })
        .map(|(id, _)| id.clone())
        .unwrap_or_default()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_reply_whose_id_looks_like_a_reaction_is_not_taken_for_one() {
    // Blip ids are chosen by clients and may hold the separator of a
    // reaction trigger. Alice's reply with such an id must not pass for a
    // reaction by Bob (whom it would charge after a restart): a reply with
    // such an id is not answered at all, a reply with a plain id is.
    let fake = FakeProvider::start().await;
    let server = start(&fake, vec![agent("helper", AgentTools::None)]).await;
    let alice = server.token("alice", &["read", "write"]).await;
    let (wave, wavelet, greeting) = greeted(&server, &fake, &alice, &[ALICE, BOB]).await;
    let thread = thread_of(&server, &alice, &wave, &wavelet, &greeting).await;
    assert!(!thread.is_empty());
    fake.push(Reply::text(&["Plain answer."]));
    let plain = append_with_seed(
        &server,
        ALICE,
        (&wave, &wavelet),
        &thread,
        "plain",
        "A plain question?",
    )
    .await;
    let answer = wait_for_text(&server, &alice, &wave, &wavelet, HELPER, "Plain answer.").await;
    assert!(
        asked(&fake)[1].contains(&format!("Write your reply to blip [{plain}]")),
        "{:#?}",
        asked(&fake)
    );
    // Next in the thread after the agent's answer: a direct reply to it.
    assert_eq!(
        thread_of(&server, &alice, &wave, &wavelet, &answer).await,
        thread
    );
    let seed = format!("{answer}|bob@example.com|");
    let seed = seed.strip_prefix("b+").unwrap();
    let reply = append_with_seed(
        &server,
        ALICE,
        (&wave, &wavelet),
        &thread,
        seed,
        "Is this a reaction?",
    )
    .await;
    assert!(reply.contains('|'), "{reply}");
    tokio::time::sleep(Duration::from_millis(1200)).await;
    assert_eq!(fake.request_count(), 2, "{:#?}", asked(&fake));
    server.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_waiting_reaction_is_dropped_when_reactions_are_switched_off() {
    let fake = FakeProvider::start().await;
    let server = start(&fake, vec![agent("helper", AgentTools::None)]).await;
    let alice = server.token("alice", &["read", "write"]).await;
    let bob = server.token("bob", &["read", "write"]).await;
    let (wave, wavelet, greeting) = greeted(&server, &fake, &alice, &[ALICE, BOB]).await;
    keep_busy(
        &server,
        &fake,
        &alice,
        (&wave, &wavelet),
        &greeting,
        Reply::Hang,
    )
    .await;
    react(&server, &bob, &wave, &wavelet, &greeting, "🤔").await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    let dir = server.stop().await;

    let mut off = agent("helper", AgentTools::None);
    off.reactions = false;
    let server = Server::start_in(dir, with_agents(&fake, vec![off])).await;
    let alice = server.token("alice", &["read", "write"]).await;
    wait_for_text(&server, &alice, &wave, &wavelet, HELPER, "interrupted").await;
    tokio::time::sleep(Duration::from_millis(800)).await;
    assert_eq!(fake.request_count(), 2, "{:#?}", asked(&fake));
    server.stop().await;
}

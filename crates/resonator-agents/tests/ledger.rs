//! The built-in agents with the ledger: an answer is paid from the
//! asker's balance, and with the ledger off agents are as before.

mod common;

use std::time::Duration;

use common::fake_provider::{FakeProvider, Reply};
use common::*;
use resonator_server::config::{
    AgentTools, AiAgentConfig, AiProviderConfig, Config, LedgerAgentPrice,
};
use resonator_server::ledger::Ledger;
use resonator_server::storage::{EntryKind, LedgerEntry};
use serde_json::json;

const HELPER: &str = "helper@example.com";
const ALICE: &str = "alice@example.com";

fn with_agent(fake: &FakeProvider) -> impl FnOnce(&mut Config) + use<> {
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
        config.ai.agents = vec![AiAgentConfig {
            name: "helper".to_owned(),
            provider: "fake".to_owned(),
            model: "fake-model".to_owned(),
            tools: AgentTools::None,
            ..AiAgentConfig::default()
        }];
        config.ai.reply_debounce_ms = 200;
        config.ai.stream_batch_ms = 40;
    }
}

/// A server whose agent `helper` has `price`, with the ledger on.
async fn start_priced(fake: &FakeProvider, price: LedgerAgentPrice) -> Server {
    let configure = with_agent(fake);
    Server::start_with(move |config: &mut Config| {
        configure(config);
        config.ledger.enabled = true;
        config.ledger.agents.insert("helper".to_owned(), price);
    })
    .await
}

fn fixed(price: u64) -> LedgerAgentPrice {
    LedgerAgentPrice {
        price,
        ..LedgerAgentPrice::default()
    }
}

fn by_tokens(prompt: u64, completion: u64, hold: u64) -> LedgerAgentPrice {
    LedgerAgentPrice {
        prompt_price_per_million: prompt,
        completion_price_per_million: completion,
        hold,
        ..LedgerAgentPrice::default()
    }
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
            &format!("grant-{amount}"),
            "",
        )
        .await
        .unwrap();
}

/// The entries of an account, oldest first.
async fn entries(server: &Server, account: &str) -> Vec<LedgerEntry> {
    let mut entries = ledger(server).entries(account, None, 100).await.unwrap();
    entries.reverse();
    entries
}

async fn amounts(server: &Server, account: &str) -> Vec<i64> {
    entries(server, account)
        .await
        .iter()
        .map(|entry| entry.amount)
        .collect()
}

/// Alice asks in a new wave by adding the agent to it. Returns the wave.
async fn ask(server: &Server, token: &str, question: &str) -> (String, String) {
    let (wave, wavelet, _) = server.create_wave(token, &[ALICE], question).await;
    let (status, body) = server
        .data_api(
            token,
            json!([add_participant("a", &wave, &wavelet, HELPER)]),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    (wave, wavelet)
}

/// What the agent wrote in a wave, all of its blips together.
async fn said(server: &Server, token: &str, wave: &(String, String)) -> String {
    server
        .blips(token, &wave.0, &wave.1)
        .await
        .into_iter()
        .filter(|blip| blip.1 == HELPER)
        .map(|blip| blip.2)
        .collect::<Vec<_>>()
        .join("|")
}

async fn wait_said(server: &Server, token: &str, wave: &(String, String), text: &str) {
    server
        .wait_until(&format!("the agent writes '{text}'"), || async {
            said(server, token, wave).await.contains(text)
        })
        .await;
}

async fn wait_balance(server: &Server, account: &str, balance: i64) {
    server
        .wait_until(
            &format!("the balance of {account} is {balance}"),
            || async { ledger(server).balance(account).await.unwrap() == balance },
        )
        .await;
}

async fn assert_sound(server: &Server) {
    let audit = ledger(server).audit().await.unwrap();
    assert!(audit.problems.is_empty(), "{:?}", audit.problems);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_fixed_price_is_taken_per_answer_until_the_balance_is_too_low() {
    let fake = FakeProvider::start().await;
    let server = start_priced(&fake, fixed(4)).await;
    let token = server.token("alice", &["read", "write"]).await;
    credit(&server, ALICE, 10).await;

    fake.push(Reply::text(&["First ", "answer."]));
    let first = ask(&server, &token, "One?").await;
    wait_said(&server, &token, &first, "First answer.").await;
    wait_balance(&server, ALICE, 6).await;
    let debit = &entries(&server, ALICE).await[1];
    assert_eq!(debit.kind, EntryKind::Debit);
    assert_eq!(debit.amount, -4);
    assert_eq!(debit.caller, "node");
    assert_eq!(debit.counterparty_account, HELPER);
    assert_eq!(debit.counterparty_server, "example.com");
    assert!(debit.reference.starts_with("answer:"));

    fake.push(Reply::text(&["Second answer."]));
    let second = ask(&server, &token, "Two?").await;
    wait_said(&server, &token, &second, "Second answer.").await;
    wait_balance(&server, ALICE, 2).await;
    assert_eq!(fake.request_count(), 2);

    // Two left, the price is four: the agent says so and asks no model.
    let third = ask(&server, &token, "Three?").await;
    wait_said(&server, &token, &third, "your balance is too low").await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(fake.request_count(), 2);
    assert_eq!(amounts(&server, ALICE).await, [10, -4, -4]);

    // Credited again, the next question is answered.
    credit(&server, ALICE, 2).await;
    fake.push(Reply::text(&["Fourth answer."]));
    let fourth = ask(&server, &token, "Four?").await;
    wait_said(&server, &token, &fourth, "Fourth answer.").await;
    wait_balance(&server, ALICE, 0).await;
    assert_sound(&server).await;
    server.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn without_a_balance_there_is_no_answer() {
    let fake = FakeProvider::start().await;
    let server = start_priced(&fake, fixed(1)).await;
    let token = server.token("alice", &["read", "write"]).await;
    let wave = ask(&server, &token, "Anything?").await;
    wait_said(&server, &token, &wave, "your balance is too low").await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(fake.request_count(), 0);
    assert!(entries(&server, ALICE).await.is_empty());
    server.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_failed_answer_is_given_back() {
    let fake = FakeProvider::start().await;
    let server = start_priced(&fake, fixed(4)).await;
    let token = server.token("alice", &["read", "write"]).await;
    credit(&server, ALICE, 10).await;
    fake.push(Reply::Status {
        status: 500,
        retry_after: None,
        message: "down".into(),
    });
    let wave = ask(&server, &token, "Hello?").await;
    wait_said(&server, &token, &wave, "could not be finished").await;
    wait_balance(&server, ALICE, 10).await;
    let entries = entries(&server, ALICE).await;
    assert_eq!(
        entries.iter().map(|e| e.amount).collect::<Vec<_>>(),
        [10, -4, 4]
    );
    assert_eq!(entries[2].kind, EntryKind::Credit);
    assert_eq!(
        entries[2].reference,
        format!("{}:refund", entries[1].reference)
    );
    assert_eq!(entries[2].counterparty_account, HELPER);
    assert_sound(&server).await;
    server.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn prices_by_tokens_are_settled_against_the_hold() {
    // The fake reports 10 prompt and 5 completion tokens per request:
    // 10 * 1 + 5 * 2 = 20.
    let fake = FakeProvider::start().await;
    let server = start_priced(&fake, by_tokens(1_000_000, 2_000_000, 50)).await;
    let token = server.token("alice", &["read", "write"]).await;
    credit(&server, ALICE, 100).await;
    fake.push(Reply::text(&["Counted."]));
    let wave = ask(&server, &token, "How much?").await;
    wait_said(&server, &token, &wave, "Counted.").await;
    wait_balance(&server, ALICE, 80).await;
    let entries = entries(&server, ALICE).await;
    assert_eq!(
        entries.iter().map(|e| e.amount).collect::<Vec<_>>(),
        [100, -50, 30]
    );
    assert_eq!(
        entries[2].reference,
        format!("{}:settle", entries[1].reference)
    );
    assert_sound(&server).await;
    server.stop().await;

    // A hold below the price: the rest is taken afterwards.
    let server = start_priced(&fake, by_tokens(1_000_000, 2_000_000, 5)).await;
    let token = server.token("alice", &["read", "write"]).await;
    credit(&server, ALICE, 100).await;
    fake.push(Reply::text(&["Counted again."]));
    let wave = ask(&server, &token, "How much?").await;
    wait_said(&server, &token, &wave, "Counted again.").await;
    wait_balance(&server, ALICE, 80).await;
    assert_eq!(amounts(&server, ALICE).await, [100, -5, -15]);
    assert_sound(&server).await;
    server.stop().await;

    // The balance covers the hold but not the price: what is there is
    // taken, never more.
    let server = start_priced(&fake, by_tokens(1_000_000, 2_000_000, 5)).await;
    let token = server.token("alice", &["read", "write"]).await;
    credit(&server, ALICE, 12).await;
    fake.push(Reply::text(&["Counted once more."]));
    let wave = ask(&server, &token, "How much?").await;
    wait_said(&server, &token, &wave, "Counted once more.").await;
    wait_balance(&server, ALICE, 0).await;
    assert_eq!(amounts(&server, ALICE).await, [12, -5, -7]);
    // And then the hold is not covered any more.
    let wave = ask(&server, &token, "And now?").await;
    wait_said(&server, &token, &wave, "your balance is too low").await;
    assert_sound(&server).await;
    server.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_failed_answer_by_tokens_gives_the_hold_back() {
    let fake = FakeProvider::start().await;
    let server = start_priced(&fake, by_tokens(1_000_000, 2_000_000, 50)).await;
    let token = server.token("alice", &["read", "write"]).await;
    credit(&server, ALICE, 60).await;
    fake.push(Reply::Status {
        status: 500,
        retry_after: None,
        message: "down".into(),
    });
    let wave = ask(&server, &token, "Hello?").await;
    wait_said(&server, &token, &wave, "could not be finished").await;
    wait_balance(&server, ALICE, 60).await;
    assert_eq!(amounts(&server, ALICE).await, [60, -50, 50]);
    server.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn questions_at_the_same_time_cannot_spend_the_balance_twice() {
    let fake = FakeProvider::start().await;
    let server = start_priced(&fake, fixed(4)).await;
    let token = server.token("alice", &["read", "write"]).await;
    // Enough for one answer, and five questions at once.
    credit(&server, ALICE, 5).await;
    for _ in 0..5 {
        fake.push(Reply::Text {
            pieces: vec!["Slow ".to_owned(), "answer.".to_owned()],
            delay: Duration::from_millis(150),
        });
    }
    let mut waves = Vec::new();
    for n in 0..5 {
        waves.push(ask(&server, &token, &format!("Question {n}?")).await);
    }
    server
        .wait_until("every question has an answer or a note", || async {
            for wave in &waves {
                let text = said(&server, &token, wave).await;
                if !text.contains("Slow answer.") && !text.contains("I cannot answer") {
                    return false;
                }
            }
            true
        })
        .await;
    let mut answered = 0;
    for wave in &waves {
        if said(&server, &token, wave).await.contains("Slow answer.") {
            answered += 1;
        }
    }
    assert_eq!(answered, 1);
    assert_eq!(fake.request_count(), 1);
    assert_eq!(ledger(&server).balance(ALICE).await.unwrap(), 1);
    assert_eq!(amounts(&server, ALICE).await, [5, -4]);
    assert_sound(&server).await;
    server.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_answer_cut_by_a_shutdown_is_given_back_once() {
    let fake = FakeProvider::start().await;
    let server = start_priced(&fake, fixed(4)).await;
    let token = server.token("alice", &["read", "write"]).await;
    credit(&server, ALICE, 10).await;
    fake.push(Reply::Hang);
    ask(&server, &token, "Will you finish?").await;
    assert!(fake.wait_for_requests(1, TIMEOUT).await);
    wait_balance(&server, ALICE, 6).await;
    let dir = server.stop().await;

    // The next start notes the interrupted answer; the refund is not
    // made a second time.
    let configure = with_agent(&fake);
    let server = Server::start_in(dir, move |config: &mut Config| {
        configure(config);
        config.ledger.enabled = true;
        config.ledger.agents.insert("helper".to_owned(), fixed(4));
    })
    .await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(amounts(&server, ALICE).await, [10, -4, 4]);
    assert_eq!(fake.request_count(), 1);
    assert_sound(&server).await;
    server.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_settlement_the_ledger_refuses_is_made_once_after_a_restart() {
    use resonator_model::id::ParticipantId;
    // The fake reports 10 prompt and 5 completion tokens: a price of 20.
    let price = || by_tokens(1_000_000, 2_000_000, 50);
    let fake = FakeProvider::start().await;
    let server = start_priced(&fake, price()).await;
    let token = server.token("alice", &["read", "write"]).await;
    credit(&server, ALICE, 100).await;
    fake.push(Reply::Text {
        pieces: vec!["Slow ".into(), "answer ".into(), "done.".into()],
        delay: Duration::from_millis(400),
    });
    let wave = ask(&server, &token, "How much?").await;
    wait_balance(&server, ALICE, 50).await;
    // While the answer is written the asker's account goes: the ledger
    // refuses to give the rest of the hold back.
    let db = server
        .app
        .as_ref()
        .unwrap()
        .state()
        .server
        .database()
        .clone();
    let alice = ParticipantId::of(ALICE).unwrap();
    let account = db
        .account_store()
        .get_account(&alice)
        .await
        .unwrap()
        .unwrap();
    db.account_store().remove_account(&alice).await.unwrap();
    server
        .wait_until("the settlement is on record", || async {
            db.robot_store().settlements().await.unwrap().len() == 1
        })
        .await;
    // The trigger is answered all the same: the settlement waits.
    let helper = ParticipantId::of(HELPER).unwrap();
    server
        .wait_until("the trigger is answered", || async {
            db.robot_store()
                .unfinished_triggers(&helper)
                .await
                .unwrap()
                .is_empty()
        })
        .await;
    let waiting = db.robot_store().settlements().await.unwrap();
    assert_eq!(waiting[0].owner, ALICE);
    assert_eq!(waiting[0].amount, 30);
    assert_eq!(
        (waiting[0].prompt_tokens, waiting[0].completion_tokens),
        (10, 5)
    );
    db.account_store().create_account(account).await.unwrap();
    assert_eq!(amounts(&server, ALICE).await, [100, -50]);
    drop(db);
    let mut dir = server.stop().await;

    // Two restarts: the first settles, the second finds nothing to do.
    // The answer is neither given back in full nor asked for again.
    for _ in 0..2 {
        let configure = with_agent(&fake);
        let server = Server::start_in(dir, move |config: &mut Config| {
            configure(config);
            config.ledger.enabled = true;
            config.ledger.agents.insert("helper".to_owned(), price());
        })
        .await;
        wait_balance(&server, ALICE, 80).await;
        tokio::time::sleep(Duration::from_millis(300)).await;
        let entries = entries(&server, ALICE).await;
        assert_eq!(
            entries.iter().map(|e| e.amount).collect::<Vec<_>>(),
            [100, -50, 30]
        );
        assert_eq!(
            entries[2].reference,
            format!("{}:settle", entries[1].reference)
        );
        let db = server
            .app
            .as_ref()
            .unwrap()
            .state()
            .server
            .database()
            .clone();
        assert!(db.robot_store().settlements().await.unwrap().is_empty());
        drop(db);
        let token = server.token("alice", &["read", "write"]).await;
        let text = said(&server, &token, &wave).await;
        assert!(text.contains("Slow answer done."), "{text}");
        assert!(!text.contains("interrupted"), "{text}");
        assert_eq!(fake.request_count(), 1);
        assert_sound(&server).await;
        dir = server.stop().await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_ledger_replaces_the_daily_budgets() {
    // One answer a day per user, and a fixed price.
    let fake = FakeProvider::start().await;
    let configure = with_agent(&fake);
    let server = Server::start_with(move |config: &mut Config| {
        configure(config);
        config.ai.user_daily_requests = 1;
        config.ledger.enabled = true;
        config.ledger.agents.insert("helper".to_owned(), fixed(1));
    })
    .await;
    let token = server.token("alice", &["read", "write"]).await;
    credit(&server, ALICE, 3).await;
    for n in 1..=3 {
        fake.push(Reply::text(&[&format!("Answer {n}.")]));
        let wave = ask(&server, &token, "Again?").await;
        wait_said(&server, &token, &wave, &format!("Answer {n}.")).await;
    }
    wait_balance(&server, ALICE, 0).await;
    assert_eq!(fake.request_count(), 3);
    server.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn with_the_ledger_off_agents_are_as_before() {
    // The same budget without the ledger: prices are set but mean
    // nothing, answers cost nothing, and the daily budget holds.
    let fake = FakeProvider::start().await;
    let configure = with_agent(&fake);
    let server = Server::start_with(move |config: &mut Config| {
        configure(config);
        config.ai.user_daily_requests = 1;
        config.ledger.agents.insert("helper".to_owned(), fixed(1));
    })
    .await;
    let token = server.token("alice", &["read", "write"]).await;
    fake.push(Reply::text(&["Free answer."]));
    let wave = ask(&server, &token, "Hello?").await;
    wait_said(&server, &token, &wave, "Free answer.").await;
    let wave = ask(&server, &token, "Again?").await;
    wait_said(&server, &token, &wave, "daily limit").await;
    assert_eq!(fake.request_count(), 1);
    // Nothing was written to the ledger, and no route shows it.
    let audit = ledger(&server).audit().await.unwrap();
    assert_eq!((audit.accounts, audit.entries), (0, 0));
    let response = server
        .http
        .get(server.url("/ledger/balance"))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 404);
    server.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_agent_needs_a_price_when_the_ledger_is_on() {
    let fake = FakeProvider::start().await;
    let dir = tempfile::tempdir().unwrap();
    let mut config = base_config(&dir);
    with_agent(&fake)(&mut config);
    config.ledger.enabled = true;
    let error = config.validate().unwrap_err().to_string();
    assert!(error.contains("ledger.agents.helper"), "{error}");
    config.ledger.agents.insert("helper".to_owned(), fixed(1));
    config.validate().unwrap();
}

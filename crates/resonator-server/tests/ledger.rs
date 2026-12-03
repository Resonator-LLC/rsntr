//! The ledger over HTTP, on the real server: who may read what, that only
//! trusted services change balances, and that with the ledger off nothing
//! of it is there.

mod common;
#[path = "common/net.rs"]
mod net;

use net::TestServer;
use resonator_server::app::App;
use resonator_server::config::{Config, LedgerScope, LedgerServiceConfig, Mode};
use serde_json::{Value, json};
use tempfile::TempDir;

const ALICE: &str = "alice@example.com";
const BOB: &str = "bob@example.com";

/// The token of the service `payments`, which may do everything.
const PAYMENTS: &str = "payments-token-0123456789abcdef0123456789";
/// The token of the service `reader`, which may only read.
const READER: &str = "reader-token-0123456789abcdef0123456789ab";
/// The token of the service `shop`, which may only debit.
const SHOP: &str = "shop-token-0123456789abcdef0123456789abcd";

fn with_ledger(dir: &TempDir) -> impl FnOnce(&mut Config) + use<> {
    let mut services = Vec::new();
    for (name, token, scopes) in [
        (
            "payments",
            PAYMENTS,
            vec![
                LedgerScope::Read,
                LedgerScope::Credit,
                LedgerScope::Debit,
                LedgerScope::Transfer,
            ],
        ),
        ("reader", READER, vec![LedgerScope::Read]),
        ("shop", SHOP, vec![LedgerScope::Debit]),
    ] {
        let token_file = dir.path().join(format!("{name}.token"));
        std::fs::write(&token_file, format!("{token}\n")).unwrap();
        services.push(LedgerServiceConfig {
            name: name.to_owned(),
            token_file,
            scopes,
        });
    }
    move |config: &mut Config| {
        config.ledger.enabled = true;
        config.ledger.unit_name = "Credits".to_owned();
        config.ledger.unit_decimals = 2;
        config.ledger.services = services;
    }
}

async fn start_with_ledger() -> TestServer {
    let dir = tempfile::tempdir().unwrap();
    let configure = with_ledger(&dir);
    TestServer::start_in(dir, configure).await
}

async fn post(server: &TestServer, path: &str, token: &str, body: Value) -> (u16, Value) {
    let response = server
        .http
        .post(server.url(path))
        .bearer_auth(token)
        .json(&body)
        .send()
        .await
        .unwrap();
    let status = response.status().as_u16();
    let text = response.text().await.unwrap();
    (status, serde_json::from_str(&text).unwrap_or(Value::Null))
}

async fn get_json(response: reqwest::Response) -> (u16, Value) {
    let status = response.status().as_u16();
    let text = response.text().await.unwrap();
    (status, serde_json::from_str(&text).unwrap_or(Value::Null))
}

async fn credit(server: &TestServer, account: &str, amount: i64, reference: &str) {
    let (status, body) = post(
        server,
        "/ledger/service/credit",
        PAYMENTS,
        json!({"account": account, "amount": amount, "reference": reference}),
    )
    .await;
    assert_eq!(status, 200, "{body}");
}

async fn balance_of(server: &TestServer, account: &str) -> i64 {
    let (status, body) = get_json(
        server
            .get_bearer(
                &format!("/ledger/service/balance?account={account}"),
                READER,
            )
            .await,
    )
    .await;
    assert_eq!(status, 200, "{body}");
    body["balance"].as_i64().unwrap()
}

/// Every ledger route, with the method it takes.
const ROUTES: [(&str, &str); 8] = [
    ("GET", "/ledger/balance"),
    ("GET", "/ledger/entries"),
    ("GET", "/ledger/settings"),
    ("GET", "/ledger/service/balance?account=alice"),
    ("GET", "/ledger/service/entries?account=alice"),
    ("POST", "/ledger/service/credit"),
    ("POST", "/ledger/service/debit"),
    ("POST", "/ledger/service/transfer"),
];

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn with_the_ledger_off_there_are_no_routes() {
    // Services are configured, but the ledger is off: their token files
    // are not even read (they do not exist).
    let server = TestServer::start_with(|config| {
        config.ledger.services = vec![LedgerServiceConfig {
            name: "payments".to_owned(),
            token_file: "/nonexistent/payments.token".into(),
            scopes: vec![LedgerScope::Credit],
        }];
    })
    .await;
    let cookie = server.user("alice").await;
    for (method, path) in ROUTES {
        let request = server
            .http
            .request(method.parse().unwrap(), server.url(path))
            .header("Cookie", &cookie)
            .header("Origin", server.origin());
        assert_eq!(request.send().await.unwrap().status(), 404, "{path}");
    }
    // A bearer token there is an access token like anywhere else: an
    // unknown one is refused before any route is looked for.
    let (status, _) = post(
        &server,
        "/ledger/service/credit",
        PAYMENTS,
        json!({"account": ALICE, "amount": 5, "reference": "r"}),
    )
    .await;
    assert_eq!(status, 401);
    let (_, session) = get_json(server.get("/session", Some(&cookie)).await).await;
    assert!(session.get("ledger").is_none(), "{session}");
    let audit = server.app().state().ledger.audit().await.unwrap();
    assert_eq!((audit.accounts, audit.entries), (0, 0));
    server.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_account_reads_its_own_balance_and_entries_only() {
    let server = start_with_ledger().await;
    let alice = server.user("alice").await;
    let bob = server.user("bob").await;
    credit(&server, ALICE, 1250, "top-up-1").await;
    credit(&server, BOB, 7, "top-up-2").await;

    let (status, body) = get_json(server.get("/ledger/balance", Some(&alice)).await).await;
    assert_eq!(status, 200);
    assert_eq!(
        body,
        json!({
            "account": ALICE,
            "server": "example.com",
            "balance": 1250,
            "unit": {"name": "Credits", "decimals": 2},
            "display": "12.50 Credits",
        })
    );
    let (_, body) = get_json(server.get("/ledger/balance", Some(&bob)).await).await;
    assert_eq!(body["balance"], 7);
    let (_, session) = get_json(server.get("/session", Some(&alice)).await).await;
    assert_eq!(session["ledger"], true);

    let (status, body) = get_json(server.get("/ledger/entries", Some(&alice)).await).await;
    assert_eq!(status, 200);
    let entries = body["entries"].as_array().unwrap();
    assert_eq!(entries.len(), 1);
    let entry = &entries[0];
    assert_eq!(entry["account"], ALICE);
    assert_eq!(entry["amount"], 1250);
    assert_eq!(entry["balance_after"], 1250);
    assert_eq!(entry["kind"], "credit");
    assert_eq!(
        entry["counterparty"],
        json!({"account": "payments", "server": "example.com"})
    );
    assert_eq!(entry["caller"], "service:payments");
    assert_eq!(entry["reference"], "top-up-1");
    assert!(entry["time"].as_i64().unwrap() > 0);
    assert_eq!(body["next_before"], Value::Null);

    // Nobody else's: there is no way to name another account.
    let response = server
        .get(&format!("/ledger/entries?account={BOB}"), Some(&alice))
        .await;
    assert_eq!(response.status(), 400);
    let (_, body) = get_json(
        server
            .get(&format!("/ledger/balance?account={BOB}"), Some(&alice))
            .await,
    )
    .await;
    assert_eq!(body["account"], ALICE);

    // Not signed in.
    for path in ["/ledger/balance", "/ledger/entries"] {
        assert_eq!(server.get(path, None).await.status(), 403, "{path}");
    }
    // A personal access token reads with the read scope only.
    let (read, _) = server.create_token(&alice, "r", &["read"]).await;
    let (write, _) = server.create_token(&alice, "w", &["write"]).await;
    let (status, body) = get_json(server.get_bearer("/ledger/balance", &read).await).await;
    assert_eq!((status, body["balance"].as_i64()), (200, Some(1250)));
    assert_eq!(
        server.get_bearer("/ledger/balance", &write).await.status(),
        403
    );
    // A server has no switch.
    assert_eq!(
        server.get("/ledger/settings", Some(&alice)).await.status(),
        404
    );
    server.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn entries_come_in_pages() {
    let server = start_with_ledger().await;
    let alice = server.user("alice").await;
    for n in 0..7 {
        credit(&server, ALICE, 1, &format!("c{n}")).await;
    }
    let mut seen = Vec::new();
    let mut path = "/ledger/entries?limit=3".to_owned();
    loop {
        let (status, body) = get_json(server.get(&path, Some(&alice)).await).await;
        assert_eq!(status, 200);
        for entry in body["entries"].as_array().unwrap() {
            seen.push(entry["balance_after"].as_i64().unwrap());
        }
        match body["next_before"].as_i64() {
            Some(before) => path = format!("/ledger/entries?limit=3&before={before}"),
            None => break,
        }
    }
    assert_eq!(seen, [7, 6, 5, 4, 3, 2, 1]);
    server.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_session_cannot_change_a_balance() {
    let server = start_with_ledger().await;
    let alice = server.user("alice").await;
    server.user("bob").await;
    credit(&server, ALICE, 10, "c").await;
    let (access_token, _) = server.create_token(&alice, "all", &["read", "write"]).await;
    let bodies = [
        (
            "/ledger/service/credit",
            json!({"account": ALICE, "amount": 100, "reference": "x1"}),
        ),
        (
            "/ledger/service/debit",
            json!({"account": BOB, "amount": 1, "reference": "x2"}),
        ),
        (
            "/ledger/service/transfer",
            json!({"from": ALICE, "to": BOB, "amount": 1, "reference": "x3"}),
        ),
    ];
    for (path, body) in &bodies {
        // By cookie, from the server's own pages.
        let response = server
            .http
            .post(server.url(path))
            .header("Cookie", &alice)
            .header("Origin", server.origin())
            .json(body)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 401, "{path}");
        // By a personal access token, which is not a service token.
        let (status, _) = post(&server, path, &access_token, body.clone()).await;
        assert_eq!(status, 401, "{path}");
    }
    // Nor can it read others through the service routes.
    for path in [
        "/ledger/service/balance?account=bob",
        "/ledger/service/entries?account=bob",
    ] {
        assert_eq!(server.get(path, Some(&alice)).await.status(), 401);
        assert_eq!(server.get_bearer(path, &access_token).await.status(), 401);
    }
    // The reading routes take nothing but GET.
    for path in ["/ledger/balance", "/ledger/entries"] {
        for method in ["POST", "PUT", "DELETE"] {
            let response = server
                .http
                .request(method.parse().unwrap(), server.url(path))
                .header("Cookie", &alice)
                .header("Origin", server.origin())
                .json(&json!({"balance": 1000, "amount": 1000}))
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), 405, "{method} {path}");
        }
    }
    // The switch is a device's.
    let response = server
        .http
        .put(server.url("/ledger/settings"))
        .header("Cookie", &alice)
        .header("Origin", server.origin())
        .json(&json!({"enabled": false}))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 404);
    assert_eq!(balance_of(&server, ALICE).await, 10);
    assert_eq!(balance_of(&server, BOB).await, 0);
    server.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn service_tokens_are_checked_and_scoped() {
    let server = start_with_ledger().await;
    server.user("alice").await;
    server.user("bob").await;
    credit(&server, ALICE, 10, "c").await;
    let change = json!({"account": ALICE, "amount": 1, "reference": "s1"});
    let transfer = json!({"from": ALICE, "to": BOB, "amount": 1, "reference": "s2"});
    // No token, a wrong one, one that is almost right.
    let almost = format!("{}x", &PAYMENTS[..PAYMENTS.len() - 1]);
    for token in ["", "nonsense", &almost] {
        for (path, body) in [
            ("/ledger/service/credit", &change),
            ("/ledger/service/debit", &change),
            ("/ledger/service/transfer", &transfer),
        ] {
            let (status, _) = post(&server, path, token, body.clone()).await;
            assert_eq!(status, 401, "{path} with '{token}'");
        }
        for path in [
            "/ledger/service/balance?account=alice",
            "/ledger/service/entries?account=alice",
        ] {
            assert_eq!(server.get_bearer(path, token).await.status(), 401);
        }
    }
    let response = server
        .http
        .post(server.url("/ledger/service/credit"))
        .json(&change)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 401);
    assert_eq!(response.headers()["www-authenticate"], "Bearer");
    // The reader reads and nothing else.
    for (path, body) in [
        ("/ledger/service/credit", &change),
        ("/ledger/service/debit", &change),
        ("/ledger/service/transfer", &transfer),
    ] {
        let (status, answer) = post(&server, path, READER, body.clone()).await;
        assert_eq!(status, 403, "{path}");
        assert_eq!(answer["error"], "missing_scope");
    }
    // The shop debits and nothing else.
    for path in [
        "/ledger/service/balance?account=alice",
        "/ledger/service/entries?account=alice",
    ] {
        assert_eq!(server.get_bearer(path, SHOP).await.status(), 403);
    }
    let (status, _) = post(&server, "/ledger/service/credit", SHOP, change.clone()).await;
    assert_eq!(status, 403);
    let (status, _) = post(&server, "/ledger/service/transfer", SHOP, transfer).await;
    assert_eq!(status, 403);
    let (status, body) = post(&server, "/ledger/service/debit", SHOP, change).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["entries"][0]["caller"], "service:shop");
    assert_eq!(balance_of(&server, ALICE).await, 9);
    assert_eq!(balance_of(&server, BOB).await, 0);
    // A service token is no sign-in: the rest of the server refuses it.
    assert_eq!(server.get_bearer("/session", PAYMENTS).await.status(), 401);
    server.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_service_credits_debits_and_transfers() {
    let server = start_with_ledger().await;
    let alice = server.user("alice").await;
    server.user("bob").await;

    // A credit that names where it came from.
    let request = json!({
        "account": "alice", "amount": 500, "reference": "pay-1", "note": "card payment",
        "counterparty": {"account": "alice@bank.example", "server": "bank.example"},
    });
    let (status, first) = post(&server, "/ledger/service/credit", PAYMENTS, request.clone()).await;
    assert_eq!(status, 200, "{first}");
    assert_eq!(first["replayed"], false);
    let entry = &first["entries"][0];
    assert_eq!(entry["account"], ALICE);
    assert_eq!(entry["amount"], 500);
    assert_eq!(entry["note"], "card payment");
    assert_eq!(
        entry["counterparty"],
        json!({"account": "alice@bank.example", "server": "bank.example"})
    );
    // Sent again: nothing changes, and the answer is the first one.
    let (status, second) = post(&server, "/ledger/service/credit", PAYMENTS, request).await;
    assert_eq!(status, 200);
    assert_eq!(second["replayed"], true);
    assert_eq!(second["entries"], first["entries"]);
    assert_eq!(balance_of(&server, ALICE).await, 500);
    // The same reference for something else.
    let (status, body) = post(
        &server,
        "/ledger/service/credit",
        PAYMENTS,
        json!({"account": ALICE, "amount": 501, "reference": "pay-1"}),
    )
    .await;
    assert_eq!(
        (status, body["error"].as_str()),
        (409, Some("reference_reused"))
    );

    // A debit, and one that is too large.
    let (status, body) = post(
        &server,
        "/ledger/service/debit",
        PAYMENTS,
        json!({"account": ALICE, "amount": 120, "reference": "use-1"}),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["entries"][0]["amount"], -120);
    assert_eq!(body["entries"][0]["balance_after"], 380);
    assert_eq!(body["entries"][0]["kind"], "debit");
    let (status, body) = post(
        &server,
        "/ledger/service/debit",
        PAYMENTS,
        json!({"account": ALICE, "amount": 381, "reference": "use-2"}),
    )
    .await;
    assert_eq!(status, 409);
    assert_eq!(body["error"], "insufficient_balance");
    assert_eq!(body["balance"], 380);

    // A transfer: two entries.
    let request = json!({"from": ALICE, "to": BOB, "amount": 80, "reference": "task-1"});
    let (status, body) = post(
        &server,
        "/ledger/service/transfer",
        PAYMENTS,
        request.clone(),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    let entries = body["entries"].as_array().unwrap();
    assert_eq!(entries.len(), 2);
    assert_eq!(
        (
            &entries[0]["account"],
            &entries[0]["amount"],
            &entries[0]["balance_after"]
        ),
        (&json!(ALICE), &json!(-80), &json!(300))
    );
    assert_eq!(
        (
            &entries[1]["account"],
            &entries[1]["amount"],
            &entries[1]["balance_after"]
        ),
        (&json!(BOB), &json!(80), &json!(80))
    );
    assert_eq!(
        entries[0]["counterparty"],
        json!({"account": BOB, "server": "example.com"})
    );
    assert_eq!(
        entries[1]["counterparty"],
        json!({"account": ALICE, "server": "example.com"})
    );
    let (_, again) = post(&server, "/ledger/service/transfer", PAYMENTS, request).await;
    assert_eq!(again["replayed"], true);
    assert_eq!(balance_of(&server, ALICE).await, 300);
    assert_eq!(balance_of(&server, BOB).await, 80);
    // Too much, to oneself, to nobody: nothing moves.
    for (request, status, error) in [
        (
            json!({"from": ALICE, "to": BOB, "amount": 301, "reference": "t2"}),
            409,
            "insufficient_balance",
        ),
        (
            json!({"from": ALICE, "to": ALICE, "amount": 1, "reference": "t3"}),
            400,
            "invalid_request",
        ),
        (
            json!({"from": ALICE, "to": "nobody", "amount": 1, "reference": "t4"}),
            404,
            "unknown_account",
        ),
        (
            json!({"from": ALICE, "to": "carol@elsewhere.example", "amount": 1, "reference": "t5"}),
            404,
            "unknown_account",
        ),
    ] {
        let (got, body) = post(&server, "/ledger/service/transfer", PAYMENTS, request).await;
        assert_eq!((got, body["error"].as_str()), (status, Some(error)));
    }
    // Requests that make no sense.
    for request in [
        json!({"account": ALICE, "amount": 0, "reference": "b1"}),
        json!({"account": ALICE, "amount": -5, "reference": "b2"}),
        json!({"account": ALICE, "amount": 1.5, "reference": "b3"}),
        json!({"account": ALICE, "amount": "5", "reference": "b4"}),
        json!({"account": ALICE, "amount": 5}),
        json!({"account": ALICE, "amount": 5, "reference": ""}),
        json!({"account": "", "amount": 5, "reference": "b5"}),
        json!({"account": ALICE, "amount": 5, "reference": "b6", "balance": 1000}),
        json!({"account": ALICE, "amount": 5, "reference": "x".repeat(201)}),
    ] {
        for path in ["/ledger/service/credit", "/ledger/service/debit"] {
            let (status, body) = post(&server, path, PAYMENTS, request.clone()).await;
            assert_eq!(status, 400, "{request} -> {body}");
        }
    }
    let (status, body) = post(
        &server,
        "/ledger/service/credit",
        PAYMENTS,
        json!({"account": "nobody", "amount": 5, "reference": "n1"}),
    )
    .await;
    assert_eq!(
        (status, body["error"].as_str()),
        (404, Some("unknown_account"))
    );

    // What the account sees, and what the service reads.
    let (_, body) = get_json(server.get("/ledger/entries", Some(&alice)).await).await;
    let amounts: Vec<i64> = body["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["amount"].as_i64().unwrap())
        .collect();
    assert_eq!(amounts, [-80, -120, 500]);
    let (status, body) = get_json(
        server
            .get_bearer("/ledger/service/entries?account=bob&limit=1", READER)
            .await,
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(body["entries"][0]["amount"], 80);
    assert_eq!(body["account"], BOB);
    assert_eq!(
        server
            .get_bearer("/ledger/service/balance", READER)
            .await
            .status(),
        400
    );
    let audit = server.app().state().ledger.audit().await.unwrap();
    assert!(audit.problems.is_empty(), "{:?}", audit.problems);
    assert_eq!((audit.accounts, audit.entries), (2, 4));
    server.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn debits_at_the_same_time_cannot_overdraw() {
    let server = start_with_ledger().await;
    server.user("alice").await;
    server.user("bob").await;
    credit(&server, ALICE, 100, "c").await;
    let mut requests = Vec::new();
    for n in 0..40 {
        let http = server.http.clone();
        let (path, body) = if n % 2 == 0 {
            (
                "/ledger/service/debit",
                json!({"account": ALICE, "amount": 9, "reference": format!("d{n}")}),
            )
        } else {
            (
                "/ledger/service/transfer",
                json!({"from": ALICE, "to": BOB, "amount": 9, "reference": format!("d{n}")}),
            )
        };
        let url = server.url(path);
        requests.push(tokio::spawn(async move {
            // Each request is sent twice at once: the repeat must not
            // spend again.
            let send = || http.post(&url).bearer_auth(PAYMENTS).json(&body).send();
            let (first, second) = tokio::join!(send(), send());
            let (first, second) = (first.unwrap().status(), second.unwrap().status());
            assert_eq!(first, second);
            first.as_u16()
        }));
    }
    let mut done = 0;
    for request in requests {
        match request.await.unwrap() {
            200 => done += 1,
            409 => {}
            other => panic!("status {other}"),
        }
    }
    // 100 / 9: eleven fit.
    assert_eq!(done, 11);
    assert_eq!(balance_of(&server, ALICE).await, 1);
    let audit = server.app().state().ledger.audit().await.unwrap();
    assert!(audit.problems.is_empty(), "{:?}", audit.problems);
    assert_eq!(
        audit.entries,
        1 + 11 + balance_of(&server, BOB).await as u64 / 9
    );
    server.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_missing_token_file_stops_the_start() {
    let dir = tempfile::tempdir().unwrap();
    let mut config = TestServer::config_in(&dir);
    config.ledger.enabled = true;
    config.ledger.services = vec![LedgerServiceConfig {
        name: "payments".to_owned(),
        token_file: dir.path().join("missing.token"),
        scopes: vec![LedgerScope::Credit],
    }];
    let error = match App::start(&config).await {
        Ok(_) => panic!("started without the token file"),
        Err(error) => error.to_string(),
    };
    assert!(error.contains("ledger.services.payments"), "{error}");
}

/// Signs the device's account in with the loopback token.
async fn device_cookie(server: &TestServer) -> String {
    let url = server.app().device_url().expect("device mode");
    let response = server.http.get(url).send().await.unwrap();
    net::session_cookie(&response).expect("session cookie")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_device_owner_switches_the_ledger_on_and_off() {
    let device = |config: &mut Config| config.mode = Mode::Device;
    let server = TestServer::start_with(device).await;
    let me = device_cookie(&server).await;
    let put = |enabled: Value, cookie: Option<String>| {
        let mut request = server
            .http
            .put(server.url("/ledger/settings"))
            .header("Origin", server.origin())
            .json(&enabled);
        if let Some(cookie) = cookie {
            request = request.header("Cookie", cookie);
        }
        async move { get_json(request.send().await.unwrap()).await }
    };
    // Off at first: the switch is there, the rest is not.
    let (status, body) = get_json(server.get("/ledger/settings", Some(&me)).await).await;
    assert_eq!(status, 200);
    assert_eq!(body["enabled"], false);
    assert_eq!(server.get("/ledger/balance", Some(&me)).await.status(), 404);
    assert_eq!(server.get("/ledger/entries", Some(&me)).await.status(), 404);
    let (_, session) = get_json(server.get("/session", Some(&me)).await).await;
    assert!(session.get("ledger").is_none());
    // Only the signed-in owner switches.
    assert_eq!(server.get("/ledger/settings", None).await.status(), 403);
    assert_eq!(put(json!({"enabled": true}), None).await.0, 403);
    assert_eq!(put(json!({"on": true}), Some(me.clone())).await.0, 400);
    assert_eq!(server.get("/ledger/balance", Some(&me)).await.status(), 404);
    // On.
    let (status, body) = put(json!({"enabled": true}), Some(me.clone())).await;
    assert_eq!((status, &body["enabled"]), (200, &json!(true)));
    let (status, body) = get_json(server.get("/ledger/balance", Some(&me)).await).await;
    assert_eq!(status, 200);
    assert_eq!(body["balance"], 0);
    assert_eq!(body["account"], "me@example.com");
    let (_, session) = get_json(server.get("/session", Some(&me)).await).await;
    assert_eq!(session["ledger"], true);
    // Node code credits; the owner sees it.
    let ledger = &server.app().state().ledger;
    let here = ledger.here("test");
    ledger
        .credit("node", "me@example.com", 5, here, "gift", "")
        .await
        .unwrap();
    let (_, body) = get_json(server.get("/ledger/balance", Some(&me)).await).await;
    assert_eq!(body["balance"], 5);

    // The switch survives a restart.
    let dir = server.stop().await;
    let server = TestServer::start_in(dir, device).await;
    let me = device_cookie(&server).await;
    let (_, body) = get_json(server.get("/ledger/balance", Some(&me)).await).await;
    assert_eq!(body["balance"], 5);
    // Off again: the balance is kept but nothing shows it.
    let response = server
        .http
        .put(server.url("/ledger/settings"))
        .header("Origin", server.origin())
        .header("Cookie", &me)
        .json(&json!({"enabled": false}))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    assert_eq!(server.get("/ledger/balance", Some(&me)).await.status(), 404);
    server.shutdown().await;
}

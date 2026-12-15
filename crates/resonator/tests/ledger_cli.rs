//! The operator's `resonator ledger` commands, run as the real binary on
//! a database of its own.

use std::path::Path;
use std::process::{Command, Output};

use resonator_model::id::ParticipantId;
use resonator_server::account::HumanAccountData;
use resonator_server::storage::{Database, DatabaseOptions};

fn resonator(config: &Path, args: &[&str]) -> Output {
    let mut command = Command::new(env!("CARGO_BIN_EXE_resonator"));
    // The tests must not pick up settings of the environment they run in.
    for (key, _) in std::env::vars() {
        if key.starts_with("RESONATOR_") {
            command.env_remove(key);
        }
    }
    command
        .arg("--config")
        .arg(config)
        .args(args)
        .output()
        .expect("run resonator")
}

fn ok(config: &Path, args: &[&str]) -> String {
    let output = resonator(config, args);
    assert!(
        output.status.success(),
        "{args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap()
}

fn fails(config: &Path, args: &[&str]) -> String {
    let output = resonator(config, args);
    assert!(!output.status.success(), "{args:?} should fail");
    String::from_utf8(output.stderr).unwrap()
}

/// A database with the account `alice@example.com`, and a config file
/// for it with `ledger` as its `[ledger]` section. Returns the config's
/// path.
fn set_up(dir: &Path, ledger: &str) -> std::path::PathBuf {
    let database = dir.join("resonator.db");
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async {
        let db = Database::open(&database, DatabaseOptions::default()).unwrap();
        let alice = ParticipantId::of("alice@example.com").unwrap();
        db.account_store()
            .create_account(HumanAccountData::new(alice).into())
            .await
            .unwrap();
        db.close().await;
    });
    let config = dir.join("server.toml");
    std::fs::write(
        &config,
        format!(
            "domain = \"example.com\"\ndatabase_path = {:?}\n\n[ledger]\n{ledger}\n",
            database.display().to_string()
        ),
    )
    .unwrap();
    config
}

#[test]
fn the_operator_credits_an_account_and_verifies_the_ledger() {
    let dir = tempfile::tempdir().unwrap();
    let config = set_up(
        dir.path(),
        "enabled = true\nunit_name = \"Credits\"\nunit_decimals = 2",
    );
    assert_eq!(
        ok(&config, &["ledger", "verify"]),
        "the ledger is sound: 0 accounts, 0 entries\n"
    );
    assert_eq!(
        ok(&config, &["ledger", "balance", "alice"]),
        "alice@example.com: 0.00 Credits\n"
    );
    let out = ok(
        &config,
        &[
            "ledger",
            "credit",
            "alice",
            "1250",
            "--reference",
            "grant-1",
            "--note",
            "launch grant",
        ],
    );
    assert_eq!(
        out,
        "credited 12.50 Credits (reference 'grant-1')\nalice@example.com: 12.50 Credits\n"
    );
    // The same command again changes nothing.
    let out = ok(
        &config,
        &[
            "ledger",
            "credit",
            "alice@example.com",
            "1250",
            "--reference",
            "grant-1",
        ],
    );
    assert!(out.starts_with("nothing changed"), "{out}");
    assert!(out.ends_with("alice@example.com: 12.50 Credits\n"), "{out}");
    // Without a reference each run is a credit of its own.
    let out = ok(&config, &["ledger", "credit", "alice", "50"]);
    assert!(out.ends_with("alice@example.com: 13.00 Credits\n"), "{out}");
    assert_eq!(
        ok(&config, &["ledger", "verify"]),
        "the ledger is sound: 1 accounts, 2 entries\n"
    );
    // What cannot be done.
    assert!(fails(&config, &["ledger", "credit", "nobody", "5"]).contains("no account"),);
    assert!(fails(&config, &["ledger", "credit", "alice", "0"]).contains("more than zero"));
    fails(&config, &["ledger", "credit", "alice", "-5"]);
    fails(&config, &["ledger", "credit", "alice", "1.5"]);
    assert!(
        fails(
            &config,
            &["ledger", "credit", "alice", "9", "--reference", "grant-1"]
        )
        .contains("different request")
    );
    assert_eq!(
        ok(&config, &["ledger", "balance", "alice"]),
        "alice@example.com: 13.00 Credits\n"
    );

    // Somebody changes a balance behind the ledger's back: verify fails
    // and says where.
    // (The storage layer has no way to do this.)
    let conn = rusqlite::Connection::open(dir.path().join("resonator.db")).unwrap();
    conn.execute("UPDATE balances SET balance = 999999", [])
        .unwrap();
    drop(conn);
    let error = fails(&config, &["ledger", "verify"]);
    assert!(error.contains("NOT sound"), "{error}");
    assert!(error.contains("alice@example.com"), "{error}");
    assert!(error.contains("1300"), "{error}");
}

#[test]
fn with_the_ledger_off_nothing_is_credited() {
    let dir = tempfile::tempdir().unwrap();
    let config = set_up(dir.path(), "enabled = false");
    let error = fails(&config, &["ledger", "credit", "alice", "5"]);
    assert!(error.contains("the ledger is off"), "{error}");
    let error = fails(&config, &["ledger", "balance", "alice"]);
    assert!(error.contains("the ledger is off"), "{error}");
    // The books can be checked all the same.
    assert_eq!(
        ok(&config, &["ledger", "verify"]),
        "the ledger is sound: 0 accounts, 0 entries\n"
    );
}

#[test]
fn the_operator_lists_and_drops_outstanding_settlements() {
    use resonator_server::storage::{AgentSettlement, SettlementEnding};
    let dir = tempfile::tempdir().unwrap();
    let config = set_up(
        dir.path(),
        "enabled = true\nunit_name = \"Credits\"\nunit_decimals = 2",
    );
    assert_eq!(
        ok(&config, &["ledger", "settlements"]),
        "no settlements are outstanding\n"
    );
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async {
        let db =
            Database::open(dir.path().join("resonator.db"), DatabaseOptions::default()).unwrap();
        let store = db.robot_store();
        for (reference, amount) in [("answer:aa:1", 250), ("answer:bb:1", -40)] {
            store
                .put_settlement(AgentSettlement {
                    reference: reference.to_owned(),
                    agent: "helper@example.com".to_owned(),
                    owner: "gone@example.com".to_owned(),
                    ending: SettlementEnding::Finished,
                    prompt_tokens: 10,
                    completion_tokens: 20,
                    amount,
                    created_at: 1,
                    attempts: 0,
                    last_error: None,
                })
                .await
                .unwrap();
        }
        store
            .fail_settlement("answer:aa:1", "no account gone@example.com")
            .await
            .unwrap();
        db.close().await;
    });
    let out = ok(&config, &["ledger", "settlements"]);
    assert!(out.starts_with("2 outstanding:\n"), "{out}");
    assert!(
        out.contains("answer:aa:1\n  owner gone@example.com"),
        "{out}"
    );
    assert!(out.contains("give back 2.50 Credits"), "{out}");
    assert!(out.contains("1 failed attempts"), "{out}");
    assert!(
        out.contains("last error: no account gone@example.com"),
        "{out}"
    );
    assert!(out.contains("take 0.40 Credits"), "{out}");

    assert!(
        fails(&config, &["ledger", "drop-settlement", "answer:cc:1"])
            .contains("no outstanding settlement")
    );
    assert!(ok(&config, &["ledger", "drop-settlement", "answer:aa:1"]).contains("dropped"));
    let out = ok(&config, &["ledger", "settlements"]);
    assert!(out.starts_with("1 outstanding:\n"), "{out}");
    assert!(!out.contains("answer:aa:1"), "{out}");
    // Dropping makes no entry.
    assert_eq!(
        ok(&config, &["ledger", "verify"]),
        "the ledger is sound: 0 accounts, 0 entries\n"
    );
}

//! Regression checks for persistence, pending answers, and wave cleanup.
mod common;
#[path = "common/waves.rs"]
mod waves;

use common::{DOMAIN, add_participant, delta, participant};
use std::sync::Arc;
use std::time::Duration;
use waves::{create_wave, root_name};

fn user(name: &str) -> resonator_model::id::ParticipantId {
    participant(&format!("{name}@{DOMAIN}"))
}

#[tokio::test]
async fn review_cancelled_submission() {
    use resonator_server::account::HumanAccountData;
    use resonator_server::storage::{Database, DatabaseOptions};
    let tmp = common::TestDb::new();
    let db = Database::open(
        &tmp.path,
        DatabaseOptions {
            write_queue_depth: 1,
            ..Default::default()
        },
    )
    .unwrap();
    let (waves, _) = common::server(db.clone());
    let alice = user("alice");
    let id = create_wave(&waves, &alice, "w+review", &[], "First").await;
    waves.flush().await.unwrap();
    let name = root_name(&id);
    let before = waves.current_version(&name).await.unwrap();
    let lock = rusqlite::Connection::open(&tmp.path).unwrap();
    lock.execute_batch("BEGIN IMMEDIATE").unwrap();
    let accounts = db.account_store();
    let writer = tokio::spawn(async move {
        accounts
            .create_account(HumanAccountData::new(user("test")).into())
            .await
            .unwrap()
    });
    tokio::time::timeout(Duration::from_secs(1), async {
        while db.write_queue_depth() == 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    let op = delta(&alice, &before, vec![add_participant(&alice, &user("bob"))]);
    let outcome = tokio::time::timeout(
        Duration::from_millis(50),
        waves.submit_request_durably(&name, op),
    )
    .await;
    assert!(outcome.is_err());
    lock.execute_batch("COMMIT").unwrap();
    writer.await.unwrap();
    waves.flush().await.unwrap();
    let after = waves.current_version(&name).await.unwrap();
    let (reopened, _) = common::server(db.clone());
    let persisted = reopened.current_version(&name).await.unwrap();
    assert_eq!(
        after.version(),
        persisted.version(),
        "initial version {}",
        before.version()
    );
    drop(reopened);
    // The wavelet takes the next edit, commits it, and a reload has it.
    let op = delta(&alice, &after, vec![add_participant(&alice, &user("bob"))]);
    let result = tokio::time::timeout(
        Duration::from_secs(5),
        waves.submit_request_durably(&name, op),
    )
    .await
    .expect("the commit is announced")
    .unwrap();
    let edited = result.hashed_version_after_application.version();
    assert_eq!(edited, after.version() + 1);
    let (reopened, _) = common::server(db.clone());
    let persisted = reopened.current_version(&name).await.unwrap();
    assert_eq!(persisted.version(), edited);
}

/// A remote host that cannot be reached at first, then answers: with a
/// result, or with a refusal.
mod host {
    use futures_util::future::BoxFuture;
    use resonator_model::id::WaveletName;
    use resonator_model::proto::federation::ProtocolSignedDelta;
    use resonator_model::version::HashedVersionFactory;
    use resonator_server::waveserver::{RemoteHost, SubmitError, SubmitResult};
    use std::sync::atomic::{AtomicBool, Ordering};

    pub struct Host {
        pub online: AtomicBool,
        pub refuses: bool,
    }

    impl RemoteHost for Host {
        fn submit(
            &self,
            name: WaveletName,
            _: ProtocolSignedDelta,
            _: Option<String>,
        ) -> BoxFuture<'static, Result<SubmitResult, SubmitError>> {
            let online = self.online.swap(true, Ordering::SeqCst);
            let refuses = self.refuses;
            Box::pin(async move {
                if !online {
                    return Err(SubmitError::Unreachable {
                        domain: "peer.example".into(),
                        message: "offline".into(),
                    });
                }
                if refuses {
                    return Err(SubmitError::Refused("not allowed".into()));
                }
                Ok(SubmitResult {
                    operations_applied: 0,
                    hashed_version_after_application: HashedVersionFactory::create_version_zero(
                        &name,
                    ),
                    application_timestamp: 1000,
                    pending: None,
                })
            })
        }
    }
}

/// A submission to a host that is away, queued: the server and its seq.
async fn queued(
    tmp: &common::TestDb,
    refuses: bool,
) -> (resonator_server::waveserver::WaveServer, i64) {
    use resonator_model::id::WaveletName;
    let (waves, _) = common::server(tmp.open());
    assert!(waves.set_remote_host(Arc::new(host::Host {
        online: std::sync::atomic::AtomicBool::new(false),
        refuses,
    })));
    let n = WaveletName::of_parts("peer.example", "w+test", "peer.example", "conv+root").unwrap();
    let alice = user("alice");
    let op = delta(&alice, &waves.version_zero(&n), vec![common::no_op(&alice)]);
    let seq = waves
        .submit_request_durably(&n, op)
        .await
        .unwrap()
        .pending
        .unwrap();
    (waves, seq)
}

#[tokio::test]
async fn review_reply_before_subscription() {
    let tmp = common::TestDb::new();
    let (waves, seq) = queued(&tmp, false).await;
    assert_eq!(waves.drain_pending().await, 1);
    let response = tokio::time::timeout(Duration::from_secs(1), waves.wait_pending(seq))
        .await
        .unwrap();
    assert!(response.is_ok(), "{response:?}");
    // The answer is read once.
    assert!(waves.wait_pending(seq).await.is_err());
}

#[tokio::test]
async fn review_subscription_before_reply() {
    let tmp = common::TestDb::new();
    let (waves, seq) = queued(&tmp, false).await;
    let waiter = {
        let waves = waves.clone();
        tokio::spawn(async move { waves.wait_pending(seq).await })
    };
    tokio::task::yield_now().await;
    assert_eq!(waves.drain_pending().await, 1);
    let response = tokio::time::timeout(Duration::from_secs(1), waiter)
        .await
        .unwrap()
        .unwrap();
    assert!(response.is_ok(), "{response:?}");
}

#[tokio::test]
async fn review_refusal_reaches_a_late_waiter() {
    let tmp = common::TestDb::new();
    let (waves, seq) = queued(&tmp, true).await;
    assert_eq!(waves.drain_pending().await, 1);
    let response = tokio::time::timeout(Duration::from_secs(1), waves.wait_pending(seq))
        .await
        .unwrap();
    assert!(response.is_err(), "{response:?}");
    assert_eq!(waves.pending_count().await, 0);
}

/// After a restart nobody waits for the old submissions: asking fails at
/// once, and they are still sent.
#[tokio::test]
async fn review_pending_after_restart() {
    let tmp = common::TestDb::new();
    let (waves, seq) = queued(&tmp, false).await;
    drop(waves);
    let (waves, _) = common::server(tmp.open());
    assert!(waves.set_remote_host(Arc::new(host::Host {
        online: std::sync::atomic::AtomicBool::new(true),
        refuses: false,
    })));
    let response = tokio::time::timeout(Duration::from_secs(1), waves.wait_pending(seq))
        .await
        .unwrap();
    assert!(response.is_err());
    assert_eq!(waves.drain_pending().await, 1);
    assert_eq!(waves.pending_count().await, 0);
}

#[cfg(feature = "apps")]
#[tokio::test]
async fn review_app_wavelet_on_last_delete() {
    let tmp = common::TestDb::new();
    let db = tmp.open();
    let (waves, _) = common::server(db.clone());
    let alice = user("alice");
    let id = create_wave(&waves, &alice, "w+app", &[], "Example").await;
    let app = resonator_server::apps::app_wavelet(&id, "gadget").unwrap();
    let op = delta(
        &alice,
        &waves.version_zero(&app),
        vec![
            add_participant(&alice, &alice),
            common::insert(&alice, "msg+example", 0, 0, "hello"),
        ],
    );
    waves.submit_request_durably(&app, op).await.unwrap();
    waves.delete_wave_for(&alice, &id).await.unwrap();
    let remaining = db.delta_store().lookup(&id).await.unwrap();
    assert!(remaining.is_empty(), "{remaining:?}");
}

/// One of two people deleting a shared wave leaves the app's messages
/// with the other; the last one takes them along.
#[cfg(feature = "apps")]
#[tokio::test]
async fn review_app_wavelet_stays_while_the_wave_is_shared() {
    let tmp = common::TestDb::new();
    let db = tmp.open();
    let (waves, _) = common::server(db.clone());
    let (alice, bob) = (user("alice"), user("bob"));
    let id = create_wave(&waves, &alice, "w+app", &[&bob], "Example").await;
    let app = resonator_server::apps::app_wavelet(&id, "gadget").unwrap();
    let op = delta(
        &alice,
        &waves.version_zero(&app),
        vec![
            add_participant(&alice, &alice),
            add_participant(&alice, &bob),
            common::insert(&alice, "msg+example", 0, 0, "hello"),
        ],
    );
    waves.submit_request_durably(&app, op).await.unwrap();
    waves.delete_wave_for(&alice, &id).await.unwrap();
    let remaining = db.delta_store().lookup(&id).await.unwrap();
    assert!(remaining.contains(&app.wavelet_id), "{remaining:?}");
    assert!(remaining.contains(&root_name(&id).wavelet_id));
    waves.delete_wave_for(&bob, &id).await.unwrap();
    let remaining = db.delta_store().lookup(&id).await.unwrap();
    assert!(remaining.is_empty(), "{remaining:?}");
}

/// Someone who left a wave before asking to delete it, and has no state
/// of it: the wave they abandoned still goes.
#[tokio::test]
async fn review_delete_after_leaving_without_read_state() {
    let tmp = common::TestDb::new();
    let db = tmp.open();
    let (waves, _) = common::server(db.clone());
    let (alice, bob) = (user("alice"), user("bob"));
    let id = create_wave(&waves, &alice, "w+left", &[], "Folder").await;
    let name = root_name(&id);
    let version = waves.current_version(&name).await.unwrap();
    let op = delta(
        &alice,
        &version,
        vec![common::remove_participant(&alice, &alice)],
    );
    waves.submit_request_durably(&name, op).await.unwrap();
    let outcome = waves.delete_wave_for(&alice, &id).await.unwrap();
    assert!(outcome.left.is_empty());
    assert_eq!(outcome.purged, [name]);
    assert!(db.delta_store().lookup(&id).await.unwrap().is_empty());
    // Nothing of it is left: now there is no such wave.
    assert!(waves.delete_wave_for(&alice, &id).await.is_err());

    // A wave other people are on is not touched by someone who is not.
    let shared = create_wave(&waves, &bob, "w+theirs", &[], "Theirs").await;
    assert!(waves.delete_wave_for(&alice, &shared).await.is_err());
    waves.flush().await.unwrap();
    assert!(!db.delta_store().lookup(&shared).await.unwrap().is_empty());
}

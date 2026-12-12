//! Reading mail from a real mail server. Not run by default: it needs
//! one, for example GreenMail (see the README, "Tests"):
//!
//! ```sh
//! MAILBOT_TEST_MAIL=127.0.0.1 cargo test -p resonator-mailbot --test imap -- --ignored
//! ```
//!
//! with IMAP on port 3143, SMTP on 3025, no encryption, and the user
//! `alice` (password `secret`, address `alice@mail.test`).

use std::sync::{Arc, Mutex};
use std::time::Duration;

use resonator_mailbot::config::{Imap, Mailbox, Mode, Smtp, Tls};
use resonator_mailbot::draft::Draft;
use resonator_mailbot::store::Store;
use resonator_mailbot::{imap, mime, smtp};

type Got = Arc<Mutex<Vec<mime::Incoming>>>;

fn watch(mailbox: &Mailbox, store: &Arc<Store>) -> (Got, tokio::task::JoinHandle<()>) {
    let got: Got = Arc::default();
    let kept = got.clone();
    let task = tokio::spawn(imap::watch(
        mailbox.clone(),
        store.clone(),
        move |raw: Vec<u8>| {
            let kept = kept.clone();
            async move {
                kept.lock().unwrap().push(mime::parse(&raw)?);
                Ok(())
            }
        },
    ));
    (got, task)
}

async fn wait_for(got: &Got, count: usize) {
    for _ in 0..200 {
        if got.lock().unwrap().len() >= count {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("no mail in time: {:?}", got.lock().unwrap());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs a mail server (MAILBOT_TEST_MAIL)"]
async fn new_mail_is_read_once_and_sent_mail_is_kept() {
    let host = std::env::var("MAILBOT_TEST_MAIL").expect("MAILBOT_TEST_MAIL");
    let dir = tempfile::tempdir().unwrap();
    let password = dir.path().join("password");
    std::fs::write(&password, "secret\n").unwrap();
    let mailbox = Mailbox {
        owner: "alice@example.com".to_owned(),
        address: "alice@mail.test".to_owned(),
        name: String::new(),
        mode: Mode::WavePerThread,
        imap: Some(Imap {
            host: host.clone(),
            port: 3143,
            tls: Tls::None,
            user: "alice".to_owned(),
            password_file: password,
            poll_seconds: 2,
        }),
        smtp: Smtp {
            host,
            port: 3025,
            tls: Tls::None,
            user: String::new(),
            password_file: None,
        },
        inbox_folder: "INBOX".to_owned(),
        sent_folder: "Sent".to_owned(),
        save_sent: true,
        backfill_days: 0,
    };
    let subject = format!("Test {}", mime::new_message_id("x@y"));
    let send = |body: &str| {
        let draft = Draft {
            to: vec!["alice@mail.test".to_owned()],
            subject: subject.clone(),
            body: body.to_owned(),
            ..Draft::default()
        };
        mime::build("Carol", "carol@x.test", &draft, vec![], &[]).unwrap()
    };
    // Mail from before the first look is not brought.
    let before = send("before");
    smtp::send(&mailbox.smtp, &before.message).await.unwrap();
    imap::save_sent(&mailbox, &before.message.formatted())
        .await
        .unwrap();
    let store = Arc::new(Store::open(&dir.path().join("mailbot.db")).unwrap());
    let (got, task) = watch(&mailbox, &store);
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert!(store.cursor("alice@mail.test", "INBOX").unwrap().is_some());
    // New mail is, and so is what is put into the folder of sent mail.
    let first = send("first");
    smtp::send(&mailbox.smtp, &first.message).await.unwrap();
    wait_for(&got, 1).await;
    let own = send("my own");
    imap::save_sent(&mailbox, &own.message.formatted())
        .await
        .unwrap();
    wait_for(&got, 2).await;
    {
        let got = got.lock().unwrap();
        assert_eq!(got[0].message_id, first.message_id);
        assert_eq!(got[0].body, "first");
        assert_eq!(got[0].from, "Carol <carol@x.test>");
        assert_eq!(got[1].message_id, own.message_id);
    }
    // After a restart only what came meanwhile is brought.
    task.abort();
    let second = send("second");
    smtp::send(&mailbox.smtp, &second.message).await.unwrap();
    let (got, task) = watch(&mailbox, &store);
    wait_for(&got, 1).await;
    tokio::time::sleep(Duration::from_secs(3)).await;
    let got = got.lock().unwrap();
    assert_eq!(got.len(), 1, "{got:?}");
    assert_eq!(got[0].message_id, second.message_id);
    task.abort();
}

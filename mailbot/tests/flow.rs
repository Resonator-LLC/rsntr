//! Mail in, an answer out: the robot against a real server and a mail
//! server that keeps what it is sent.

mod common;

use std::time::Duration;

use common::{MAILBOX, MailServer, OWNER, Robot, Server, mail, wait_until};
use resonator_mailbot::config::Mode;
use resonator_mailbot::mime;

const WITH_FILES: &str = "From: Carol Jones <carol@x.org>\r\n\
    To: alice@mail.example.org\r\n\
    Cc: dave@y.org\r\n\
    Subject: Lunch?\r\n\
    Message-ID: <m1@x.org>\r\n\
    MIME-Version: 1.0\r\n\
    Content-Type: multipart/mixed; boundary=\"b\"\r\n\
    \r\n\
    --b\r\n\
    Content-Type: text/plain; charset=utf-8\r\n\
    \r\n\
    At one?\r\n\
    --b\r\n\
    Content-Type: text/plain; name=\"menu.txt\"\r\n\
    Content-Disposition: attachment; filename=\"menu.txt\"\r\n\
    \r\n\
    soup\r\n\
    --b\r\n\
    Content-Type: application/octet-stream; name=\"big.bin\"\r\n\
    Content-Disposition: attachment; filename=\"big.bin\"\r\n\
    Content-Transfer-Encoding: base64\r\n\
    \r\n\
    BIG\r\n\
    --b--\r\n";

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_wave_per_thread() {
    let server = Server::start().await;
    let alice = server.token("alice").await;
    let bob = server.token("bob").await;
    let smtp = MailServer::start().await;
    let robot = Robot::start(&server, &alice, &smtp, Mode::WavePerThread).await;

    // A mail arrives: a wave of its own, with its file. A file over the
    // limit (1 KiB here) is named only.
    let big = {
        let mut encoded = String::new();
        for _ in 0..40 {
            encoded
                .push_str("QUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFB\r\n");
        }
        WITH_FILES.replace("BIG\r\n", &encoded)
    };
    robot.bridge.deliver(big.as_bytes()).await.unwrap();
    // Twice is once.
    robot.bridge.deliver(big.as_bytes()).await.unwrap();
    let first = robot.store.mail(MAILBOX, "m1@x.org").unwrap().unwrap();
    let wave = first.wave.clone();
    let fetched = server.fetch(&alice, &wave).await;
    assert_eq!(fetched["blips"].as_object().unwrap().len(), 1, "{fetched}");
    assert_eq!(fetched["waveletData"]["title"], "Lunch?", "{fetched}");
    let text = server.text(&alice, &wave, &first.blip).await;
    assert!(
        text.starts_with("\nLunch?\nFrom: Carol Jones <carol@x.org>\n"),
        "{text}"
    );
    assert!(text.contains("\n\nAt one?"), "{text}");
    assert!(
        text.contains("[Not attached, too large: big.bin]"),
        "{text}"
    );
    let elements = fetched["blips"][&first.blip]["elements"].to_string();
    assert!(elements.contains("menu.txt"), "{elements}");
    assert!(!elements.contains("big.bin"), "{elements}");

    // Alice replies under it: the robot puts the header block on top.
    let draft = server
        .reply(&alice, &wave, &first.blip, "Yes, at one.")
        .await;
    wait_until("the header block", || async {
        server
            .text(&alice, &wave, &draft)
            .await
            .contains("SUBJECT:")
    })
    .await;
    assert_eq!(
        server.text(&alice, &wave, &draft).await,
        "\nTO: carol@x.org\nCC: dave@y.org\nBCC: \nSUBJECT: Re: Lunch?\n\nYes, at one.\n\n\
         Carol Jones <carol@x.org> wrote:\n> At one?"
    );
    // The labels are bold, in the mail and in the draft, and nothing else.
    assert_eq!(
        server.bold(&alice, &wave, &first.blip).await,
        ["From:", "To:", "Cc:", "Subject:"]
    );
    assert_eq!(
        server.bold(&alice, &wave, &draft).await,
        ["TO:", "CC:", "BCC:", "SUBJECT:"]
    );
    // She changes it and adds a file. Nothing is sent meanwhile.
    server
        .edit(&alice, &wave, &draft, "at one.", "at noon.")
        .await;
    server
        .edit(&alice, &wave, &draft, "BCC: ", "BCC: boss@x.org")
        .await;
    server
        .attach(&alice, &wave, &draft, "map.txt", b"here")
        .await;
    // Somebody else's thumbs-up, or another emoji of hers, sends nothing.
    server
        .data_api(
            &alice,
            serde_json::json!([{"id": "p", "method": "wavelet.addParticipant", "params": {
                "waveId": wave, "waveletId": common::WAVELET, "participantId": "bob@example.com"}}]),
        )
        .await;
    wait_until("bob can react", || async {
        let response = server
            .http
            .post(server.url("/reactions"))
            .bearer_auth(&bob)
            .json(&serde_json::json!({"wave": wave, "blip": draft, "emoji": "👍", "on": true}))
            .send()
            .await
            .unwrap();
        response.status() == 204
    })
    .await;
    server.react(&alice, &wave, &draft, "🎉", true).await;
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert!(smtp.sent().is_empty());

    // Her thumbs-up sends it.
    server.react(&alice, &wave, &draft, "👍🏽", true).await;
    wait_until("the mail", || async { !smtp.sent().is_empty() }).await;
    wait_until("the note", || async {
        server
            .replies(&alice, &wave, &draft)
            .await
            .iter()
            .any(|text| text.starts_with("\nSent to carol@x.org, dave@y.org, boss@x.org"))
    })
    .await;
    let sent = smtp.sent();
    assert_eq!(sent.len(), 1);
    assert_eq!(
        sent[0].recipients,
        ["carol@x.org", "dave@y.org", "boss@x.org"]
    );
    let out = mime::parse(&sent[0].raw).unwrap();
    assert_eq!(out.from, "Alice <alice@mail.example.org>");
    assert_eq!(out.to, ["carol@x.org"]);
    assert_eq!(out.cc, ["dave@y.org"]);
    assert_eq!(out.subject, "Re: Lunch?");
    assert_eq!(out.references, ["m1@x.org"]);
    // The mail it answers is quoted under her text.
    assert_eq!(
        out.body,
        "Yes, at noon.\n\nCarol Jones <carol@x.org> wrote:\n> At one?"
    );
    assert_eq!(out.files.len(), 1, "{:?}", out.files);
    assert_eq!(out.files[0].name, "map.txt");
    assert_eq!(out.files[0].bytes, b"here");
    assert!(!String::from_utf8_lossy(&sent[0].raw).contains("boss@x.org"));
    // The robot marks the draft.
    wait_until("the mark", || async {
        server.fetch(&alice, &wave).await["reactions"][&draft]
            .to_string()
            .contains("mail@example.com")
    })
    .await;

    // A second thumbs-up does not send it again, and a change after the
    // sending is answered once.
    server.react(&alice, &wave, &draft, "👍🏽", false).await;
    server.react(&alice, &wave, &draft, "👍", true).await;
    server
        .edit(&alice, &wave, &draft, "at noon.", "at two.")
        .await;
    wait_until("the note of the change", || async {
        server
            .replies(&alice, &wave, &draft)
            .await
            .iter()
            .any(|text| text.contains("sent already"))
    })
    .await;
    server
        .edit(&alice, &wave, &draft, "at two.", "at three.")
        .await;
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert_eq!(smtp.sent().len(), 1);
    assert_eq!(server.replies(&alice, &wave, &draft).await.len(), 2);
    // What she writes under the robot's note is talk, not a draft.
    let note = {
        let fetched = server.fetch(&alice, &wave).await;
        let blips = fetched["blips"].as_object().unwrap();
        let (id, _) = blips
            .iter()
            .find(|(_, b)| b["content"].as_str().unwrap().starts_with("\nSent to"))
            .unwrap();
        id.clone()
    };
    let talk = server.reply(&alice, &wave, &note, "thanks").await;

    // Carol answers: it comes into the same wave, at the root. The copy
    // of the sent mail from the Sent folder is known already.
    robot.bridge.deliver(&sent[0].raw).await.unwrap();
    let answer = mail(
        "carol@x.org",
        "m3@x.org",
        Some(&out.message_id),
        "Re: Lunch?",
        "Fine.",
    );
    robot.bridge.deliver(&answer).await.unwrap();
    let third = robot.store.mail(MAILBOX, "m3@x.org").unwrap().unwrap();
    assert_eq!(third.wave, wave);
    assert_eq!(third.thread_key, "m1@x.org");
    let fetched = server.fetch(&alice, &wave).await;
    assert!(
        fetched["blips"][&third.blip]["parentBlipId"].is_null(),
        "{fetched}"
    );
    assert_eq!(server.text(&alice, &wave, &talk).await, "\nthanks");

    // A message of hers at the root answers the mail before it.
    let second = server.append(&alice, &wave, "See you.").await;
    wait_until("the second header block", || async {
        server
            .text(&alice, &wave, &second)
            .await
            .contains("SUBJECT:")
    })
    .await;
    server.react(&alice, &wave, &second, "👍", true).await;
    wait_until("the second mail", || async { smtp.sent().len() == 2 }).await;
    let out = mime::parse(&smtp.sent()[1].raw).unwrap();
    assert_eq!(
        out.body,
        "See you.\n\nOn Wed, 9 Dec 2026 10:00:00 +0000, carol@x.org wrote:\n> Fine."
    );
    assert_eq!(out.references.last().unwrap(), "m3@x.org");
    assert_eq!(out.references[0], "m1@x.org");

    // A reply under her own sent mail answers that mail, and a reply
    // under that draft, not sent yet, answers it too.
    let third = server
        .reply(&alice, &wave, &second, "One more thing.")
        .await;
    wait_until("the header block under a sent mail", || async {
        server
            .text(&alice, &wave, &third)
            .await
            .contains("SUBJECT:")
    })
    .await;
    let fourth = server.reply(&alice, &wave, &third, "And another.").await;
    wait_until("the header block under a draft", || async {
        server
            .text(&alice, &wave, &fourth)
            .await
            .contains("SUBJECT:")
    })
    .await;
    for (blip, words) in [(&third, "One more thing."), (&fourth, "And another.")] {
        let text = server.text(&alice, &wave, blip).await;
        assert!(
            text.starts_with("\nTO: carol@x.org\nCC: dave@y.org\nBCC: \nSUBJECT: Re: Lunch?\n\n"),
            "{text}"
        );
        assert!(text.contains(&format!("{words}\n\nOn ")), "{text}");
        assert!(
            text.contains(", Alice <alice@mail.example.org> wrote:\n> See you."),
            "{text}"
        );
    }
    server.react(&alice, &wave, &fourth, "👍", true).await;
    wait_until("the third mail", || async { smtp.sent().len() == 3 }).await;
    let out = mime::parse(&smtp.sent()[2].raw).unwrap();
    assert!(out.body.starts_with("And another.\n\nOn "), "{}", out.body);
    assert_eq!(out.references[0], "m1@x.org");
    assert_eq!(out.references.len(), 4);

    robot.listener.abort();
    server.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn one_wave_for_the_mailbox() {
    let server = Server::start().await;
    let alice = server.token("alice").await;
    let smtp = MailServer::start().await;
    let robot = Robot::start(&server, &alice, &smtp, Mode::SingleWave).await;

    let deliver = |raw: Vec<u8>| {
        let bridge = robot.bridge.clone();
        async move { bridge.deliver(&raw).await.unwrap() }
    };
    deliver(mail("carol@x.org", "a1@x.org", None, "Lunch?", "At one?")).await;
    deliver(mail("erin@z.org", "b1@z.org", None, "Invoice", "Attached.")).await;
    deliver(mail(
        "carol@x.org",
        "a2@x.org",
        Some("a1@x.org"),
        "Re: Lunch?",
        "Or two?",
    ))
    .await;
    deliver(mail(
        "carol@x.org",
        "a3@x.org",
        Some("a2@x.org"),
        "Re: Lunch?",
        "Or three?",
    ))
    .await;
    let at = |id: &str| robot.store.mail(MAILBOX, id).unwrap().unwrap();
    let (a1, b1, a2, a3) = (
        at("a1@x.org"),
        at("b1@z.org"),
        at("a2@x.org"),
        at("a3@x.org"),
    );
    let wave = a1.wave.clone();
    assert!([&b1, &a2, &a3].iter().all(|m| m.wave == wave));
    let fetched = server.fetch(&alice, &wave).await;
    assert_eq!(fetched["waveletData"]["title"], format!("Mail: {MAILBOX}"));
    assert!(
        fetched["waveletData"]["participants"]
            .to_string()
            .contains(OWNER),
        "{fetched}"
    );
    // The first mail of each thread is at the root, the rest under it.
    let parent = |blip: &str| fetched["blips"][blip]["parentBlipId"].clone();
    assert!(parent(&a1.blip).is_null(), "{fetched}");
    assert!(parent(&b1.blip).is_null());
    assert_eq!(parent(&a2.blip), a1.blip.as_str());
    assert_eq!(parent(&a3.blip), a1.blip.as_str());
    assert_eq!(
        fetched["blips"][&a2.blip]["threadId"],
        fetched["blips"][&a3.blip]["threadId"]
    );

    assert_eq!(
        server.bold(&alice, &wave, &a2.blip).await,
        ["From:", "To:", "Cc:", "Date:", "Subject:"]
    );
    // An answer in the thread goes to the last mail of it.
    let draft = server
        .reply(&alice, &wave, &a1.blip, "Three is fine.")
        .await;
    wait_until("the header block", || async {
        server
            .text(&alice, &wave, &draft)
            .await
            .contains("SUBJECT:")
    })
    .await;
    server.react(&alice, &wave, &draft, "👍", true).await;
    wait_until("the mail", || async { smtp.sent().len() == 1 }).await;
    let out = mime::parse(&smtp.sent()[0].raw).unwrap();
    assert_eq!(out.subject, "Re: Lunch?");
    assert_eq!(out.references.last().unwrap(), "a1@x.org");

    // A message at the root is a new mail. Without anybody to send it
    // to it is not sent, and says so; with somebody, a new thumbs-up
    // sends it.
    let new = server.append(&alice, &wave, "Hello Frank").await;
    wait_until("the empty header block", || async {
        server.text(&alice, &wave, &new).await == "\nTO: \nCC: \nBCC: \nSUBJECT: \n\nHello Frank"
    })
    .await;
    server.react(&alice, &wave, &new, "👍", true).await;
    wait_until("the refusal", || async {
        server
            .replies(&alice, &wave, &new)
            .await
            .iter()
            .any(|text| {
                text.contains("- There is nobody to send it to.")
                    && text.contains("- There is no subject.")
            })
    })
    .await;
    assert_eq!(smtp.sent().len(), 1);
    server
        .edit(&alice, &wave, &new, "TO: ", "TO: Frank <frank@w.org>")
        .await;
    server
        .edit(&alice, &wave, &new, "SUBJECT: ", "SUBJECT: Hello")
        .await;
    server.react(&alice, &wave, &new, "👍", false).await;
    server.react(&alice, &wave, &new, "👍", true).await;
    wait_until("the new mail", || async { smtp.sent().len() == 2 }).await;
    let sent = smtp.sent();
    assert_eq!(sent[1].recipients, ["frank@w.org"]);
    let out = mime::parse(&sent[1].raw).unwrap();
    assert_eq!(out.subject, "Hello");
    assert_eq!(out.to, ["Frank <frank@w.org>"]);
    assert!(out.references.is_empty());
    assert_eq!(out.body, "Hello Frank");
    // Frank's answer comes under it.
    deliver(mail(
        "frank@w.org",
        "f1@w.org",
        Some(&out.message_id),
        "Re: Hello",
        "Hi!",
    ))
    .await;
    let fetched = server.fetch(&alice, &wave).await;
    assert_eq!(
        fetched["blips"][&at("f1@w.org").blip]["parentBlipId"],
        new.as_str()
    );

    robot.listener.abort();
    server.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_new_mail_from_a_wave_of_ones_own_and_catching_up() {
    use resonator_mailbot::store::DraftState;
    let server = Server::start().await;
    let alice = server.token("alice").await;
    let smtp = MailServer::start().await;
    let robot = Robot::start(&server, &alice, &smtp, Mode::WavePerThread).await;

    // Alice makes a wave and puts the robot on it: the robot says what
    // to do, and her next message is a new mail.
    let created = server
        .data_api(
            &alice,
            serde_json::json!([{"id": "c", "method": "robot.createWavelet", "params": {
                "waveletData": {"waveId": "example.com/TBD_wave",
                    "waveletId": common::WAVELET, "rootBlipId": "TBD_blip",
                    "participants": [OWNER, "mail@example.com"]}}}]),
        )
        .await;
    let wave = created["waveId"].as_str().unwrap().to_owned();
    wait_until("the robot's words", || async {
        server.fetch(&alice, &wave).await["blips"]
            .to_string()
            .contains("to start a mail from alice@mail.example.org")
    })
    .await;
    let new = server.append(&alice, &wave, "Hi Gina").await;
    wait_until("the header block", || async {
        server.text(&alice, &wave, &new).await.contains("SUBJECT:")
    })
    .await;
    server
        .edit(&alice, &wave, &new, "TO: ", "TO: gina@v.org")
        .await;
    server
        .edit(&alice, &wave, &new, "SUBJECT: ", "SUBJECT: Hi")
        .await;
    server.react(&alice, &wave, &new, "👍", true).await;
    wait_until("the mail", || async { smtp.sent().len() == 1 }).await;
    let out = mime::parse(&smtp.sent()[0].raw).unwrap();
    assert_eq!(out.to, ["gina@v.org"]);
    // Gina's answer comes into that wave.
    let answer = mail(
        "gina@v.org",
        "g1@v.org",
        Some(&out.message_id),
        "Re:",
        "Hi!",
    );
    robot.bridge.deliver(&answer).await.unwrap();
    let answer = robot.store.mail(MAILBOX, "g1@v.org").unwrap().unwrap();
    assert_eq!(answer.wave, wave);

    // A thumbs-up set while the robot does not listen is found when it
    // listens again. Without the event there is no approved version.
    let draft = server.reply(&alice, &wave, &answer.blip, "Bye").await;
    wait_until("the draft", || async {
        robot.store.draft(&wave, &draft).unwrap().is_some()
    })
    .await;
    robot.listener.abort();
    tokio::time::sleep(Duration::from_millis(200)).await;
    server.react(&alice, &wave, &draft, "👍", true).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(smtp.sent().len(), 1);
    robot.bridge.catch_up().await.unwrap();
    assert_eq!(smtp.sent().len(), 1);
    assert_eq!(
        robot.store.draft(&wave, &draft).unwrap().unwrap().state,
        DraftState::Failed
    );
    assert!(
        server
            .replies(&alice, &wave, &draft)
            .await
            .iter()
            .any(|text| text.contains("cannot verify"))
    );
    let resumed = robot.listen().await;
    server.react(&alice, &wave, &draft, "👍", false).await;
    server.react(&alice, &wave, &draft, "👍", true).await;
    wait_until("sent after review", || async {
        robot.store.draft(&wave, &draft).unwrap().unwrap().state == DraftState::Sent
    })
    .await;
    assert_eq!(mime::parse(&smtp.sent()[1].raw).unwrap().to, ["gina@v.org"]);
    resumed.abort();

    // A wave of hers the robot was put on while it did not listen is
    // taken up with her first message in it.
    let created = server
        .data_api(
            &alice,
            serde_json::json!([{"id": "c", "method": "robot.createWavelet", "params": {
                "waveletData": {"waveId": "example.com/TBD_wave",
                    "waveletId": common::WAVELET, "rootBlipId": "TBD_blip",
                    "participants": [OWNER, "mail@example.com"]}}}]),
        )
        .await;
    let missed = created["waveId"].as_str().unwrap().to_owned();
    tokio::time::sleep(Duration::from_millis(200)).await;
    let again = robot.listen().await;
    let late = server.append(&alice, &missed, "Hi Hal").await;
    wait_until("the header block in the missed wave", || async {
        server
            .text(&alice, &missed, &late)
            .await
            .contains("SUBJECT:")
    })
    .await;
    again.abort();

    // A draft the robot was stopped in the middle of sending is not sent
    // again by itself: it says so and waits for a new thumbs-up.
    robot
        .store
        .set_draft_state(&wave, &draft, DraftState::Sending)
        .unwrap();
    robot.bridge.catch_up().await.unwrap();
    assert_eq!(
        robot.store.draft(&wave, &draft).unwrap().unwrap().state,
        DraftState::Failed
    );
    assert!(
        server
            .replies(&alice, &wave, &draft)
            .await
            .iter()
            .any(|text| text.contains("cannot tell whether it went out"))
    );
    robot.bridge.catch_up().await.unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(smtp.sent().len(), 2);
    server.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_broken_draft_is_put_right_or_spoken_of() {
    let server = Server::start().await;
    let alice = server.token("alice").await;
    let smtp = MailServer::start().await;
    let robot = Robot::start(&server, &alice, &smtp, Mode::WavePerThread).await;
    let raw = mail("carol@x.org", "m1@x.org", None, "Lunch?", "At one?");
    robot.bridge.deliver(&raw).await.unwrap();
    let first = robot.store.mail(MAILBOX, "m1@x.org").unwrap().unwrap();
    let wave = first.wave.clone();
    let draft = server.reply(&alice, &wave, &first.blip, "Yes.").await;
    wait_until("the header block", || async {
        server
            .text(&alice, &wave, &draft)
            .await
            .contains("SUBJECT:")
    })
    .await;
    let whole = server.text(&alice, &wave, &draft).await;

    // She deletes lines of the block: they come back, in bold.
    server
        .edit(&alice, &wave, &draft, "BCC: \nSUBJECT: Re: Lunch?\n", "")
        .await;
    assert!(!server.text(&alice, &wave, &draft).await.contains("SUBJECT"));
    wait_until("the lines again", || async {
        server.text(&alice, &wave, &draft).await == whole
    })
    .await;
    let bold = server.bold(&alice, &wave, &draft).await;
    for label in ["TO:", "CC:", "BCC:", "SUBJECT:"] {
        assert!(bold.iter().any(|b| b == label), "{label} in {bold:?}");
    }
    // The whole block is gone: it is written again without the old CC.
    let block = whole.split("Yes.").next().unwrap().trim_start().to_owned();
    server.edit(&alice, &wave, &draft, &block, "").await;
    let whole = whole.replace("CC: dave@y.org", "CC: ");
    wait_until("the block again", || async {
        server.text(&alice, &wave, &draft).await == whole
    })
    .await;

    // What the robot cannot put right it says under the draft.
    server
        .edit(&alice, &wave, &draft, "TO: carol@x.org", "TO: carol, erin@")
        .await;
    server.react(&alice, &wave, &draft, "👍", true).await;
    wait_until("the note of what is wrong", || async {
        server
            .replies(&alice, &wave, &draft)
            .await
            .iter()
            .any(|text| text.contains("Not sent:"))
    })
    .await;
    let note = server.replies(&alice, &wave, &draft).await.join("\n");
    assert!(
        note.contains("- \"carol\" after TO: is not a mail address"),
        "{note}"
    );
    assert!(
        note.contains("- \"erin@\" after TO: is not a mail address"),
        "{note}"
    );
    assert!(smtp.sent().is_empty());

    // Review the repaired colon before approving the new version.
    server
        .edit(&alice, &wave, &draft, "TO: carol, erin@", "TO carol@x.org")
        .await;
    wait_until("the colon again", || async {
        server
            .text(&alice, &wave, &draft)
            .await
            .contains("TO: carol@x.org")
    })
    .await;
    server.react(&alice, &wave, &draft, "👍", false).await;
    server.react(&alice, &wave, &draft, "👍", true).await;
    wait_until("the mail", || async { smtp.sent().len() == 1 }).await;
    let out = mime::parse(&smtp.sent()[0].raw).unwrap();
    assert_eq!(out.to, ["carol@x.org"]);
    assert_eq!(out.subject, "Re: Lunch?");
    assert!(out.body.starts_with("Yes.\n\nOn "), "{}", out.body);

    robot.listener.abort();
    server.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn editing_an_approved_draft_requires_a_new_reaction() {
    let server = Server::start().await;
    let alice = server.token("alice").await;
    let smtp = MailServer::start().await;
    let robot = Robot::with_undo(
        &server,
        &alice,
        &smtp,
        Mode::WavePerThread,
        Duration::from_millis(500),
    )
    .await;
    let raw = mail("carol@x.org", "m1@x.org", None, "Lunch?", "At one?");
    robot.bridge.deliver(&raw).await.unwrap();
    let first = robot.store.mail(MAILBOX, "m1@x.org").unwrap().unwrap();
    let wave = &first.wave;
    let draft = server.reply(&alice, wave, &first.blip, "Yes.").await;
    wait_until("draft ready", || async {
        robot.store.draft(wave, &draft).unwrap().is_some()
    })
    .await;
    server.react(&alice, wave, &draft, "👍", true).await;
    server
        .edit(&alice, wave, &draft, "TO: carol@x.org", "TO: new@x.org")
        .await;
    wait_until("asked for review", || async {
        server
            .replies(&alice, wave, &draft)
            .await
            .iter()
            .any(|note| note.contains("cannot verify"))
    })
    .await;
    assert!(smtp.sent().is_empty());
    server.react(&alice, wave, &draft, "👍", false).await;
    server.react(&alice, wave, &draft, "👍", true).await;
    wait_until("approved again", || async { smtp.sent().len() == 1 }).await;
    assert_eq!(mime::parse(&smtp.sent()[0].raw).unwrap().to, ["new@x.org"]);
    robot.listener.abort();
    server.stop().await;
}

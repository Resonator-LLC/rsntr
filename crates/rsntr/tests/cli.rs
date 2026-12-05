//! `rsntr` against a real server: sign in, start a wave, list, read,
//! reply, rename, attach and save files, and the errors people see.

use std::io::Write;
use std::path::Path;
use std::process::{Command, Output, Stdio};

use resonator_agents::Integrations;
use resonator_server::app::App;
use resonator_server::config::Config;
use serde_json::{Value, json};

fn rsntr(config: &Path, args: &[&str], stdin: Option<&str>) -> Output {
    let mut child = Command::new(env!("CARGO_BIN_EXE_rsntr"))
        .args(args)
        .env("RSNTR_CONFIG", config)
        .env_remove("RSNTR_SERVER")
        .env_remove("RSNTR_TOKEN")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("run rsntr");
    let mut input = child.stdin.take().unwrap();
    if let Some(text) = stdin {
        input.write_all(text.as_bytes()).unwrap();
    }
    drop(input);
    child.wait_with_output().unwrap()
}

fn ok(output: &Output) -> String {
    assert!(
        output.status.success(),
        "rsntr failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout.clone()).unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_person_uses_waves_from_the_terminal() {
    let dir = tempfile::tempdir().unwrap();
    let config = Config {
        domain: "example.com".to_owned(),
        listen: vec!["127.0.0.1:0".to_owned()],
        database_path: dir.path().join("resonator.db"),
        register_max_per_hour: 0,
        ..Config::default()
    };
    let mut prepared = App::prepare(&config).await.unwrap();
    let (integrations, routes) = Integrations::mount(&mut prepared).await.unwrap();
    let app = prepared.serve(routes).await.unwrap();
    let server = format!("http://{}", app.local_addrs()[0]);
    let http = reqwest::Client::new();
    for name in ["alice", "bob"] {
        let response = http
            .post(format!("{server}/auth/register"))
            .json(&json!({"address": name, "password": format!("{name}-password-long")}))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 200);
    }
    let file = dir.path().join("rsntr").join("config.toml");

    let bob_file = dir.path().join("bob").join("config.toml");
    let run_as = |file: &Path, args: Vec<String>, stdin: Option<String>| {
        let file = file.to_owned();
        tokio::task::spawn_blocking(move || {
            let args: Vec<&str> = args.iter().map(String::as_str).collect();
            rsntr(&file, &args, stdin.as_deref())
        })
    };
    let run = |args: Vec<String>, stdin: Option<String>| {
        let file = file.clone();
        tokio::task::spawn_blocking(move || {
            let args: Vec<&str> = args.iter().map(String::as_str).collect();
            rsntr(&file, &args, stdin.as_deref())
        })
    };
    let args = |list: &[&str]| list.iter().map(|s| (*s).to_owned()).collect::<Vec<_>>();

    // Not signed in yet.
    let output = run(args(&["inbox"]), None).await.unwrap();
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("rsntr login"));

    // A wrong password, then the right one.
    let login = args(&[
        "login",
        "alice@example.com",
        "--server",
        &server,
        "--password-stdin",
    ]);
    let output = run(login.clone(), Some("nope\n".into())).await.unwrap();
    assert!(String::from_utf8_lossy(&output.stderr).contains("wrong address or password"));
    let out = ok(&run(login, Some("alice-password-long\n".into()))
        .await
        .unwrap());
    assert!(out.contains("Signed in"), "{out}");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&file).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
    }
    assert_eq!(
        ok(&run(args(&["whoami"]), None).await.unwrap()).trim(),
        format!("alice@example.com on {server}")
    );

    // A new wave with bob, its text from stdin.
    let out = ok(&run(
        args(&["--json", "new", "Plans", "--with", "bob@example.com"]),
        Some("Shall we meet?\n".into()),
    )
    .await
    .unwrap());
    let created: Value = serde_json::from_str(&out).unwrap();
    let wave = created["wave_id"].as_str().unwrap().to_owned();
    let root = created["root_blip_id"].as_str().unwrap().to_owned();
    let short = wave.split("/w+").nth(1).unwrap().to_owned();

    let out = ok(&run(args(&["inbox"]), None).await.unwrap());
    assert!(out.contains(&wave), "{out}");
    let out = ok(&run(args(&["search", "with:bob@example.com"]), None)
        .await
        .unwrap());
    assert!(out.contains(&wave), "{out}");

    // Replies by short ids, at the end and to the first blip.
    ok(&run(args(&["reply", &short, "-m", "At noon."]), None)
        .await
        .unwrap());
    let root_short = root.strip_prefix("b+").unwrap();
    ok(
        &run(args(&["reply", &short, root_short, "-m", "Yes!"]), None)
            .await
            .unwrap(),
    );
    ok(&run(args(&["title", &short, "Lunch"]), None).await.unwrap());
    let out = ok(&run(args(&["read", &short, "--mark-read"]), None)
        .await
        .unwrap());
    for text in [
        "Title: Lunch",
        "Shall we meet?",
        "At noon.",
        "Yes!",
        "bob@example.com",
    ] {
        assert!(out.contains(text), "{text} in {out}");
    }

    // Bob writes; Alice sees it (new) until she reads it without
    // --keep-unread.
    let bob_login = args(&[
        "login",
        "bob@example.com",
        "--server",
        &server,
        "--password-stdin",
    ]);
    ok(
        &run_as(&bob_file, bob_login, Some("bob-password-long\n".into()))
            .await
            .unwrap(),
    );
    ok(
        &run_as(&bob_file, args(&["reply", &wave, "-m", "From Bob."]), None)
            .await
            .unwrap(),
    );
    let unread_lists = |listed: bool| {
        let run = &run;
        let wave = wave.clone();
        async move {
            for _ in 0..100 {
                let out = ok(&run(args(&["unread"]), None).await.unwrap());
                if out.contains(&wave) == listed {
                    return;
                }
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            }
            panic!("unread should list {wave}: {listed}");
        }
    };
    unread_lists(true).await;
    let out = ok(&run(args(&["read", &short, "--keep-unread"]), None)
        .await
        .unwrap());
    let new_line = out
        .lines()
        .find(|line| line.contains("bob@example.com, ") && line.ends_with(" (new)"));
    assert!(new_line.is_some() && out.contains("New: "), "{out}");
    unread_lists(true).await;
    let out = ok(&run(args(&["read", &short]), None).await.unwrap());
    assert!(out.contains("(new)"), "{out}");
    unread_lists(false).await;
    let out = ok(&run(args(&["read", &short, "--keep-unread"]), None)
        .await
        .unwrap());
    assert!(!out.contains("(new)"), "{out}");

    // One blip; and the other ways to write.
    let out = ok(&run(args(&["read", &short, "--blip", root_short]), None)
        .await
        .unwrap());
    assert!(
        out.contains("Shall we meet?") && !out.contains("At noon."),
        "{out}"
    );
    let reply = |list: &[&str]| {
        let mut list = list.to_vec();
        list.insert(0, "--json");
        let run = &run;
        let list = args(&list);
        async move {
            let out = ok(&run(list, None).await.unwrap());
            let value: Value = serde_json::from_str(&out).unwrap();
            value["blip_id"].as_str().unwrap().to_owned()
        }
    };
    let later = reply(&["reply", &short, root_short, "--continue", "-m", "Or later."]).await;
    reply(&[
        "reply", &short, root_short, "--after", "meet", "-m", "Where?",
    ])
    .await;
    let out = ok(&run(
        args(&[
            "edit",
            &short,
            &later,
            "--find",
            "later",
            "--replace",
            "at one",
        ]),
        None,
    )
    .await
    .unwrap());
    assert!(out.contains("replaced: 1"), "{out}");
    ok(
        &run(args(&["edit", &short, &later, "--append", " Maybe."]), None)
            .await
            .unwrap(),
    );
    let out = ok(&run(args(&["read", &short]), None).await.unwrap());
    assert!(
        out.contains("Or at one. Maybe.") && out.contains("Where?"),
        "{out}"
    );
    let output = run(args(&["edit", &short, &later]), None).await.unwrap();
    assert!(!output.status.success());
    let out = ok(&run(args(&["delete", &short, &later]), None).await.unwrap());
    assert!(out.contains("deleted"), "{out}");
    let out = ok(&run(args(&["mark-read", &short, root_short]), None)
        .await
        .unwrap());
    assert_eq!(out, "Done.\n");
    let out = ok(&run(args(&["read", &short]), None).await.unwrap());
    assert!(!out.contains("Or at one."), "{out}");

    // Files: two attached together go into one new blip, after its text.
    let notes = dir.path().join("notes.txt");
    std::fs::write(&notes, "Remember the milk.\n").unwrap();
    let picture = dir.path().join("dot.bin");
    let picture_bytes: Vec<u8> = (0..=255u8).cycle().take(5000).collect();
    std::fs::write(&picture, &picture_bytes).unwrap();
    let out = ok(&run(
        args(&[
            "attach",
            &short,
            notes.to_str().unwrap(),
            picture.to_str().unwrap(),
            "-m",
            "Two files:",
        ]),
        None,
    )
    .await
    .unwrap());
    let lines: Vec<&str> = out.lines().collect();
    assert_eq!(lines.len(), 2, "{out}");
    assert!(lines[0].starts_with("Attached notes.txt to b+"), "{out}");
    assert!(lines[1].starts_with("Attached dot.bin to b+"), "{out}");
    let id_of = |line: &str| {
        line.rsplit("(id ")
            .next()
            .unwrap()
            .trim_end_matches(')')
            .to_owned()
    };
    let (notes_id, picture_id) = (id_of(lines[0]), id_of(lines[1]));
    assert!(notes_id.starts_with("example.com/"), "{out}");
    // Reading lists them under the text, with the ids that fetch them.
    let out = ok(&run(args(&["read", &short]), None).await.unwrap());
    assert!(
        out.contains(&format!(
            "  Two files:\n  (attachment: notes.txt, text/plain, 19 bytes, id {notes_id})\n  \
             (attachment: dot.bin, application/octet-stream, 4.9 KB, id {picture_id})\n"
        )),
        "{out}"
    );
    // One more into a blip there is.
    let out = ok(&run(
        args(&[
            "attach",
            &short,
            notes.to_str().unwrap(),
            "--to",
            root_short,
        ]),
        None,
    )
    .await
    .unwrap());
    assert!(
        out.starts_with(&format!("Attached notes.txt to {root} ")),
        "{out}"
    );
    // Saving one: under a name given, and not over a file that is there.
    let saved = dir.path().join("saved.bin");
    let out = ok(&run(
        args(&["download", &picture_id, "-o", saved.to_str().unwrap()]),
        None,
    )
    .await
    .unwrap());
    assert!(out.contains("(5000 bytes)"), "{out}");
    assert_eq!(std::fs::read(&saved).unwrap(), picture_bytes);
    let again = args(&["download", &notes_id, "-o", saved.to_str().unwrap()]);
    let output = run(again.clone(), None).await.unwrap();
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("--force"));
    assert_eq!(std::fs::read(&saved).unwrap(), picture_bytes);
    let mut forced = again;
    forced.push("--force".to_owned());
    ok(&run(forced, None).await.unwrap());
    assert_eq!(std::fs::read(&saved).unwrap(), b"Remember the milk.\n");
    // What cannot be: a file that is not there, an id that is not there.
    let output = run(args(&["attach", &short, "/nonexistent/file.txt"]), None)
        .await
        .unwrap();
    assert!(String::from_utf8_lossy(&output.stderr).contains("cannot read"));
    let output = run(args(&["download", "example.com/nothere"]), None)
        .await
        .unwrap();
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("there is no attachment"));

    // Errors of the tools reach people, with a failing exit code.
    let output = run(args(&["read", "example.com/w+nothere"]), None)
        .await
        .unwrap();
    assert!(!output.status.success());
    let output = run(
        args(&["tool", "read_wave", "{\"wave_id\": \"nope\"}"]),
        None,
    )
    .await
    .unwrap();
    assert!(String::from_utf8_lossy(&output.stderr).contains("not a wave id"));

    // Logging out forgets the token.
    ok(&run(args(&["logout"]), None).await.unwrap());
    assert!(!file.exists());

    integrations.shutdown().await;
    app.shutdown().await;
}

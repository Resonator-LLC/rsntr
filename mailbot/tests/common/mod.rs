//! A real server on a temporary database, a mail server that keeps what
//! it is sent, and the robot between them.
#![allow(dead_code)]

use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use resonator_agents::Integrations;
use resonator_mailbot::bridge::Bridge;
use resonator_mailbot::config::{Mailbox, Mode, Smtp, Tls};
use resonator_mailbot::node::{self, Node};
use resonator_mailbot::store::Store;
use resonator_server::app::App;
use resonator_server::config::Config;
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

pub const DOMAIN: &str = "example.com";
pub const WAVELET: &str = "example.com/conv+root";
pub const TIMEOUT: Duration = Duration::from_secs(10);

pub struct Server {
    pub app: Option<App>,
    pub integrations: Option<Integrations>,
    pub addr: SocketAddr,
    pub http: reqwest::Client,
    pub dir: TempDir,
}

impl Server {
    pub async fn start() -> Self {
        let dir = tempfile::tempdir().expect("temp dir");
        let config = Config {
            domain: DOMAIN.to_owned(),
            listen: vec!["127.0.0.1:0".to_owned()],
            database_path: dir.path().join("resonator.db"),
            register_max_per_hour: 0,
            ..Config::default()
        };
        let mut prepared = App::prepare(&config).await.expect("prepare");
        let (integrations, routes) = Integrations::mount(&mut prepared).await.expect("mount");
        let app = prepared.serve(routes).await.expect("serve");
        let addr = app.local_addrs()[0];
        Server {
            app: Some(app),
            integrations: Some(integrations),
            addr,
            http: reqwest::Client::new(),
            dir,
        }
    }

    pub async fn stop(mut self) {
        if let Some(integrations) = self.integrations.take() {
            integrations.shutdown().await;
        }
        if let Some(app) = self.app.take() {
            app.shutdown().await;
        }
    }

    pub fn url(&self, path: &str) -> String {
        format!("http://{}{path}", self.addr)
    }

    /// A personal access token of a new person.
    pub async fn token(&self, name: &str) -> String {
        let password = format!("{name}-password-long");
        let body = json!({"address": name, "password": password});
        self.http
            .post(self.url("/auth/register"))
            .json(&body)
            .send()
            .await
            .unwrap();
        let response = self
            .http
            .post(self.url("/auth/signin"))
            .json(&body)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 200, "sign in {name}");
        let cookie = response.headers()["set-cookie"]
            .to_str()
            .unwrap()
            .to_owned();
        let cookie = cookie.split(';').next().unwrap().to_owned();
        let response = self
            .http
            .post(self.url("/auth/tokens"))
            .header("Cookie", cookie)
            .header("Origin", format!("http://{}", self.addr))
            .json(&json!({"name": "test", "scopes": ["read", "write"]}))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 201);
        let body: Value = response.json().await.unwrap();
        body["token"].as_str().unwrap().to_owned()
    }

    /// Runs Data API operations as a person; the data of the first.
    pub async fn data_api(&self, token: &str, operations: Value) -> Value {
        let response = self
            .http
            .post(self.url("/robot/dataapi"))
            .bearer_auth(token)
            .json(&operations)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 200);
        let body: Value = response.json().await.unwrap();
        for answer in body.as_array().unwrap() {
            assert!(answer.get("error").is_none(), "{body}");
        }
        body[0]["data"].clone()
    }

    /// The wave as a person sees it, reactions included.
    pub async fn fetch(&self, token: &str, wave: &str) -> Value {
        self.data_api(
            token,
            json!([{"id": "f", "method": "robot.fetchWave", "params": {
                "waveId": wave, "waveletId": WAVELET, "returnReactions": true}}]),
        )
        .await
    }

    /// The text of a message.
    pub async fn text(&self, token: &str, wave: &str, blip: &str) -> String {
        let wave = self.fetch(token, wave).await;
        wave["blips"][blip]["content"]
            .as_str()
            .unwrap_or_default()
            .to_owned()
    }

    /// The stretches of a message's text that are bold.
    pub async fn bold(&self, token: &str, wave: &str, blip: &str) -> Vec<String> {
        let wave = self.fetch(token, wave).await;
        let blip = &wave["blips"][blip];
        let text: Vec<u16> = blip["content"].as_str().unwrap().encode_utf16().collect();
        blip["annotations"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|a| a["name"] == "style/fontWeight" && a["value"] == "bold")
            .map(|a| {
                let start = a["range"]["start"].as_u64().unwrap() as usize;
                let end = a["range"]["end"].as_u64().unwrap() as usize;
                String::from_utf16_lossy(&text[start..end])
            })
            .collect()
    }

    /// The texts of the replies under a message.
    pub async fn replies(&self, token: &str, wave: &str, blip: &str) -> Vec<String> {
        let wave = self.fetch(token, wave).await;
        wave["blips"]
            .as_object()
            .unwrap()
            .values()
            .filter(|b| b["parentBlipId"] == blip)
            .map(|b| b["content"].as_str().unwrap_or_default().to_owned())
            .collect()
    }

    /// A reply of a person under a message; its id.
    pub async fn reply(&self, token: &str, wave: &str, blip: &str, text: &str) -> String {
        let data = self
            .data_api(
                token,
                json!([{"id": "r", "method": "blip.createChild", "params": {
                    "waveId": wave, "waveletId": WAVELET, "blipId": blip,
                    "blipData": {"waveId": wave, "waveletId": WAVELET, "blipId": "TBD_r",
                                 "content": format!("\n{text}")}}}]),
            )
            .await;
        data["newBlipId"].as_str().unwrap().to_owned()
    }

    /// A new message of a person at the end of the wave; its id.
    pub async fn append(&self, token: &str, wave: &str, text: &str) -> String {
        let data = self
            .data_api(
                token,
                json!([{"id": "a", "method": "wavelet.appendBlip", "params": {
                    "waveId": wave, "waveletId": WAVELET,
                    "blipData": {"waveId": wave, "waveletId": WAVELET, "blipId": "TBD_a",
                                 "content": format!("\n{text}")}}}]),
            )
            .await;
        data["newBlipId"].as_str().unwrap().to_owned()
    }

    /// Replaces a text in a message, as its author editing it.
    pub async fn edit(&self, token: &str, wave: &str, blip: &str, find: &str, with: &str) {
        self.data_api(
            token,
            json!([{"id": "e", "method": "document.modify", "params": {
                "waveId": wave, "waveletId": WAVELET, "blipId": blip,
                "modifyQuery": {"textMatch": find, "maxRes": 1},
                "modifyAction": {"modifyHow": "REPLACE", "values": [with]}}}]),
        )
        .await;
    }

    /// Uploads a file as a person and puts it into a message.
    pub async fn attach(&self, token: &str, wave: &str, blip: &str, name: &str, bytes: &[u8]) {
        let id = format!("{DOMAIN}/test{}", name.len());
        let form = reqwest::multipart::Form::new()
            .text("attachmentId", id.clone())
            .text("waveRef", wave.to_owned())
            .part(
                "uploadFormElement",
                reqwest::multipart::Part::bytes(bytes.to_vec()).file_name(name.to_owned()),
            );
        let response = self
            .http
            .post(self.url("/attachment"))
            .bearer_auth(token)
            .multipart(form)
            .send()
            .await
            .unwrap();
        assert!(response.status().is_success(), "{}", response.status());
        self.data_api(
            token,
            json!([{"id": "f", "method": "document.modify", "params": {
                "waveId": wave, "waveletId": WAVELET, "blipId": blip,
                "modifyAction": {"modifyHow": "INSERT_AFTER", "elements": [
                    {"type": "ATTACHMENT", "properties": {"attachmentId": id, "caption": name}}]}}}]),
        )
        .await;
    }

    /// Sets or removes a person's reaction, as the web client does.
    pub async fn react(&self, token: &str, wave: &str, blip: &str, emoji: &str, on: bool) {
        // The server timestamps edits and reactions in milliseconds. An
        // approval in the same millisecond is deliberately ambiguous.
        tokio::time::sleep(Duration::from_millis(2)).await;
        let response = self
            .http
            .post(self.url("/reactions"))
            .bearer_auth(token)
            .json(
                &json!({"wave": wave, "wavelet": WAVELET, "blip": blip, "emoji": emoji, "on": on}),
            )
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 204);
    }
}

pub async fn wait_until<F, Fut>(what: &str, mut condition: F)
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = bool>,
{
    let deadline = tokio::time::Instant::now() + TIMEOUT;
    loop {
        if condition().await {
            return;
        }
        assert!(tokio::time::Instant::now() < deadline, "timed out: {what}");
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
}

/// A mail the mail server was given: who for, and the mail.
#[derive(Debug, Clone)]
pub struct Sent {
    pub recipients: Vec<String>,
    pub raw: Vec<u8>,
}

/// A mail server (SMTP, no encryption) that keeps what it is sent.
pub struct MailServer {
    pub port: u16,
    pub sent: Arc<Mutex<Vec<Sent>>>,
}

impl MailServer {
    pub async fn start() -> MailServer {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let sent: Arc<Mutex<Vec<Sent>>> = Arc::default();
        let kept = sent.clone();
        tokio::spawn(async move {
            while let Ok((socket, _)) = listener.accept().await {
                let kept = kept.clone();
                tokio::spawn(async move {
                    let (read, mut write) = socket.into_split();
                    let mut lines = BufReader::new(read).lines();
                    write.write_all(b"220 test ESMTP\r\n").await.ok();
                    let mut recipients = Vec::new();
                    while let Ok(Some(line)) = lines.next_line().await {
                        let upper = line.to_ascii_uppercase();
                        if upper.starts_with("EHLO") || upper.starts_with("HELO") {
                            write.write_all(b"250 test\r\n").await.ok();
                        } else if upper.starts_with("RCPT TO:") {
                            recipients.push(line[8..].trim().trim_matches(['<', '>']).to_owned());
                            write.write_all(b"250 ok\r\n").await.ok();
                        } else if upper.starts_with("DATA") {
                            write.write_all(b"354 go on\r\n").await.ok();
                            let mut raw = Vec::new();
                            while let Ok(Some(line)) = lines.next_line().await {
                                if line == "." {
                                    break;
                                }
                                raw.extend_from_slice(
                                    line.strip_prefix('.').unwrap_or(&line).as_bytes(),
                                );
                                raw.extend_from_slice(b"\r\n");
                            }
                            kept.lock().unwrap().push(Sent {
                                recipients: std::mem::take(&mut recipients),
                                raw,
                            });
                            write.write_all(b"250 kept\r\n").await.ok();
                        } else if upper.starts_with("QUIT") {
                            write.write_all(b"221 bye\r\n").await.ok();
                            break;
                        } else {
                            write.write_all(b"250 ok\r\n").await.ok();
                        }
                    }
                });
            }
        });
        MailServer { port, sent }
    }

    pub fn sent(&self) -> Vec<Sent> {
        self.sent.lock().unwrap().clone()
    }
}

pub const MAILBOX: &str = "alice@mail.example.org";
pub const OWNER: &str = "alice@example.com";

/// The robot, running against the server, for one mailbox of alice's.
pub struct Robot {
    pub bridge: Arc<Bridge>,
    pub store: Arc<Store>,
    pub node: Node,
    pub listener: tokio::task::JoinHandle<()>,
}

impl Robot {
    pub async fn start(server: &Server, alice: &str, mail: &MailServer, mode: Mode) -> Robot {
        Self::with_undo(server, alice, mail, mode, Duration::ZERO).await
    }

    pub async fn with_undo(
        server: &Server,
        alice: &str,
        mail: &MailServer,
        mode: Mode,
        undo: Duration,
    ) -> Robot {
        let (address, token) = node::register(&server.url(""), alice, "mail")
            .await
            .unwrap();
        assert_eq!(address, "mail@example.com");
        let node = Node::new(&server.url(""), &address, &token).unwrap();
        let store = Arc::new(Store::in_memory().unwrap());
        let mailbox = Mailbox {
            owner: OWNER.to_owned(),
            address: MAILBOX.to_owned(),
            name: "Alice".to_owned(),
            mode,
            imap: None,
            smtp: Smtp {
                host: "127.0.0.1".to_owned(),
                port: mail.port,
                tls: Tls::None,
                user: String::new(),
                password_file: None,
            },
            inbox_folder: "INBOX".to_owned(),
            sent_folder: "Sent".to_owned(),
            save_sent: true,
            backfill_days: 0,
        };
        let bridge = Bridge::new(
            node.clone(),
            store.clone(),
            mailbox,
            undo,
            Duration::from_millis(300),
            1024,
        );
        let listener = listen(&bridge, &node).await;
        Robot {
            bridge,
            store,
            node,
            listener,
        }
    }

    /// Listens (again), after the listener was stopped.
    pub async fn listen(&self) -> tokio::task::JoinHandle<()> {
        listen(&self.bridge, &self.node).await
    }
}

/// Starts the robot's listening; returns when the event stream is open.
async fn listen(bridge: &Arc<Bridge>, node: &Node) -> tokio::task::JoinHandle<()> {
    let (heard, mut hears) = tokio::sync::mpsc::channel(64);
    let listening = bridge.clone();
    let node = node.clone();
    let (connected, is_connected) = tokio::sync::oneshot::channel();
    let listener = tokio::spawn(async move {
        let stream = tokio::spawn(async move { node.listen(heard).await });
        let mut connected = Some(connected);
        while let Some(heard) = hears.recv().await {
            let first = matches!(heard, node::Heard::Connected);
            listening.heard(heard).await;
            if first && let Some(connected) = connected.take() {
                connected.send(()).ok();
            }
        }
        stream.abort();
    });
    // What happens before the robot listens, it does not hear of.
    is_connected.await.expect("the event stream");
    listener
}

/// A plain mail.
pub fn mail(from: &str, id: &str, answers: Option<&str>, subject: &str, body: &str) -> Vec<u8> {
    let mut text = format!(
        "From: {from}\r\nTo: {MAILBOX}\r\nCc: dave@y.org\r\nSubject: {subject}\r\n\
         Message-ID: <{id}>\r\nDate: Wed, 9 Dec 2026 10:00:00 +0000\r\n"
    );
    if let Some(answers) = answers {
        text.push_str(&format!(
            "In-Reply-To: <{answers}>\r\nReferences: <{answers}>\r\n"
        ));
    }
    text.push_str(&format!("\r\n{body}\r\n"));
    text.into_bytes()
}

//! The MCP endpoint against a real server.

mod common;

use common::*;
use serde_json::{Value, json};

const MODERN: &str = "2026-07-28";

struct Mcp<'a> {
    server: &'a Server,
    token: String,
}

impl Mcp<'_> {
    /// A legacy-style request (no `_meta` version).
    async fn legacy(&self, method: &str, params: Value) -> (u16, Value) {
        self.raw(
            &json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}),
            &[],
        )
        .await
    }

    /// A modern request with the right headers.
    async fn call(&self, method: &str, mut params: Value) -> (u16, Value) {
        params["_meta"] = json!({
            "io.modelcontextprotocol/protocolVersion": MODERN,
            "io.modelcontextprotocol/clientCapabilities": {},
            "io.modelcontextprotocol/clientInfo": {"name": "test", "version": "1"}
        });
        let name = params["name"].as_str().unwrap_or("").to_owned();
        let mut headers = vec![
            ("MCP-Protocol-Version", MODERN.to_owned()),
            ("Mcp-Method", method.to_owned()),
        ];
        if method == "tools/call" {
            headers.push(("Mcp-Name", name));
        }
        self.raw(
            &json!({"jsonrpc": "2.0", "id": 7, "method": method, "params": params}),
            &headers,
        )
        .await
    }

    async fn raw(&self, body: &Value, headers: &[(&str, String)]) -> (u16, Value) {
        let mut request = self
            .server
            .http
            .post(self.server.url("/mcp"))
            .header("Accept", "application/json, text/event-stream")
            .json(body);
        if !self.token.is_empty() {
            request = request.bearer_auth(&self.token);
        }
        for (name, value) in headers {
            request = request.header(*name, value);
        }
        let response = request.send().await.unwrap();
        let status = response.status().as_u16();
        let text = response.text().await.unwrap();
        (
            status,
            serde_json::from_str(&text).unwrap_or(Value::String(text)),
        )
    }

    /// Calls a tool; returns (is_error, text).
    async fn tool(&self, name: &str, arguments: Value) -> (bool, String) {
        let (status, body) = self
            .call("tools/call", json!({"name": name, "arguments": arguments}))
            .await;
        assert_eq!(status, 200, "{body}");
        let result = &body["result"];
        assert_eq!(result["resultType"], "complete", "{body}");
        (
            result["isError"].as_bool().unwrap(),
            result["content"][0]["text"].as_str().unwrap().to_owned(),
        )
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn protocol_conformance() {
    let server = Server::start().await;
    let token = server.token("alice", &["read", "write"]).await;
    let anonymous = Mcp {
        server: &server,
        token: String::new(),
    };
    let (status, _) = anonymous.legacy("ping", json!({})).await;
    assert_eq!(status, 401);
    let mcp = Mcp {
        server: &server,
        token,
    };

    // Legacy: initialize negotiates, ping answers, notifications get 202.
    let (status, body) = mcp
        .legacy(
            "initialize",
            json!({"protocolVersion": "2025-06-18", "capabilities": {},
                                     "clientInfo": {"name": "t", "version": "1"}}),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["result"]["protocolVersion"], "2025-06-18");
    assert_eq!(
        body["result"]["capabilities"]["tools"]["listChanged"],
        false
    );
    assert_eq!(body["result"]["serverInfo"]["name"], "resonator");
    let (_, body) = mcp
        .legacy("initialize", json!({"protocolVersion": "1999-01-01"}))
        .await;
    assert_eq!(body["result"]["protocolVersion"], "2025-11-25");
    let (status, body) = mcp.legacy("ping", json!({})).await;
    assert_eq!((status, &body["result"]), (200, &json!({})));
    let (status, _) = mcp
        .raw(
            &json!({"jsonrpc": "2.0", "method": "notifications/initialized"}),
            &[],
        )
        .await;
    assert_eq!(status, 202);
    let (status, body) = mcp.legacy("tools/list", json!({})).await;
    assert_eq!(status, 200);
    assert_eq!(body["result"]["tools"].as_array().unwrap().len(), 15);
    assert!(body["result"].get("resultType").is_none());

    // Modern: discover, list, header checks, versions, unknown methods.
    let (status, body) = mcp.call("server/discover", json!({})).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["result"]["supportedVersions"][0], MODERN);
    assert_eq!(body["result"]["resultType"], "complete");
    assert_eq!(
        body["result"]["_meta"]["io.modelcontextprotocol/serverInfo"]["name"],
        "resonator"
    );
    let (status, body) = mcp.call("tools/list", json!({})).await;
    assert_eq!(status, 200);
    assert_eq!(body["result"]["cacheScope"], "private");
    let request = json!({"jsonrpc": "2.0", "id": 3, "method": "tools/list", "params": {
        "_meta": {"io.modelcontextprotocol/protocolVersion": MODERN}}});
    let (status, body) = mcp.raw(&request, &[]).await;
    assert_eq!(
        (status, body["error"]["code"].as_i64()),
        (400, Some(-32020)),
        "{body}"
    );
    let (status, body) = mcp
        .raw(
            &request,
            &[
                ("MCP-Protocol-Version", MODERN.into()),
                ("Mcp-Method", "tools/call".into()),
            ],
        )
        .await;
    assert_eq!(
        (status, body["error"]["code"].as_i64()),
        (400, Some(-32020)),
        "{body}"
    );
    let old = json!({"jsonrpc": "2.0", "id": 3, "method": "tools/list", "params": {
        "_meta": {"io.modelcontextprotocol/protocolVersion": "2030-01-01"}}});
    let (status, body) = mcp
        .raw(
            &old,
            &[
                ("MCP-Protocol-Version", "2030-01-01".into()),
                ("Mcp-Method", "tools/list".into()),
            ],
        )
        .await;
    assert_eq!(
        (status, body["error"]["code"].as_i64()),
        (400, Some(-32022)),
        "{body}"
    );
    assert_eq!(body["error"]["data"]["requested"], "2030-01-01");
    let (status, body) = mcp.call("resources/list", json!({})).await;
    assert_eq!(
        (status, body["error"]["code"].as_i64()),
        (404, Some(-32601)),
        "{body}"
    );
    let (status, _) = mcp.call("ping", json!({})).await;
    assert_eq!(status, 404);
    let (status, body) = mcp.call("tools/call", json!({"name": "nope"})).await;
    assert_eq!(body["error"]["code"], -32602, "{status} {body}");

    // GET and DELETE, foreign origins, batches.
    let get = server.http.get(server.url("/mcp")).send().await.unwrap();
    assert_eq!(get.status(), 405);
    let delete = server.http.delete(server.url("/mcp")).send().await.unwrap();
    assert_eq!(delete.status(), 405);
    let (status, _) = mcp
        .raw(
            &json!({"jsonrpc": "2.0", "id": 1, "method": "ping"}),
            &[("Origin", "https://evil.example".into())],
        )
        .await;
    assert_eq!(status, 403);
    let (status, _) = mcp
        .raw(
            &json!({"jsonrpc": "2.0", "id": 1, "method": "ping"}),
            &[("Origin", format!("http://{}", server.addr))],
        )
        .await;
    assert_eq!(status, 200);
    let (status, _) = mcp
        .raw(&json!([{"jsonrpc": "2.0", "id": 1, "method": "ping"}]), &[])
        .await;
    assert_eq!(status, 400);
    server.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn search_read_reply_and_edit_with_a_bearer_token() {
    let server = Server::start().await;
    let token = server.token("alice", &["read", "write"]).await;
    let mcp = Mcp {
        server: &server,
        token: token.clone(),
    };
    let (is_error, text) = mcp
        .tool(
            "create_wave",
            json!({"title": "Garden plans", "text": "Plant tomatoes in May.", "participants": ["bob@example.com"]}),
        )
        .await;
    assert!(!is_error, "{text}");
    let created: Value = serde_json::from_str(&text).unwrap();
    let wave = created["wave_id"].as_str().unwrap().to_owned();
    let root = created["root_blip_id"].as_str().unwrap().to_owned();

    // Search finds it (the index may lag a moment).
    server
        .wait_until("search finds the wave", || async {
            let (_, text) = mcp.tool("search_waves", json!({"query": "tomatoes"})).await;
            text.contains(&wave)
        })
        .await;
    // The digest has the title, so the inbox does not say "(untitled)".
    let (_, text) = mcp.tool("search_waves", json!({"query": "tomatoes"})).await;
    assert!(text.contains(r#""title": "Garden plans""#), "{text}");
    let (_, text) = mcp.tool("read_wave", json!({"wave_id": wave})).await;
    assert!(text.contains("Title: Garden plans"), "{text}");
    assert!(
        text.contains(&format!("[{root}] alice@example.com"))
            && text.contains("Plant tomatoes in May."),
        "{text}"
    );

    let (is_error, text) = mcp
        .tool(
            "reply_to_blip",
            json!({"wave_id": wave, "blip_id": root, "text": "And basil."}),
        )
        .await;
    assert!(!is_error, "{text}");
    let reply: Value = serde_json::from_str(&text).unwrap();
    let reply_id = reply["blip_id"].as_str().unwrap().to_owned();
    let (is_error, text) = mcp
        .tool(
            "edit_blip",
            json!({"wave_id": wave, "blip_id": reply_id, "find": "basil", "replace_with": "mint"}),
        )
        .await;
    assert!(!is_error, "{text}");
    let (is_error, text) = mcp
        .tool(
            "edit_blip",
            json!({"wave_id": wave, "blip_id": reply_id, "find": "parsley", "replace_with": "x"}),
        )
        .await;
    assert!(is_error && text.contains("does not occur"), "{text}");
    let (is_error, text) = mcp
        .tool("inline_reply", json!({"wave_id": wave, "blip_id": root, "after_text": "tomatoes", "text": "Which kind?"}))
        .await;
    assert!(!is_error, "{text}");
    let (is_error, _) = mcp
        .tool("set_title", json!({"wave_id": wave, "title": "Garden"}))
        .await;
    assert!(!is_error);
    let (is_error, text) = mcp.tool("mark_read", json!({"wave_id": wave})).await;
    assert!(!is_error, "{text}");
    let (is_error, text) = mcp.tool("list_unread", json!({})).await;
    assert!(!is_error, "{text}");

    // Bob sees what he has not read, marked (new), until he marks it read.
    let bob = Mcp {
        server: &server,
        token: server.token("bob", &["read", "write"]).await,
    };
    let (_, text) = bob.tool("read_wave", json!({"wave_id": wave})).await;
    assert!(
        text.contains("New: ") && text.contains(&format!("[{root}] alice@example.com, ")),
        "{text}"
    );
    assert!(
        text.lines()
            .any(|line| line.contains(&root) && line.ends_with(" (new)")),
        "{text}"
    );
    server
        .wait_until("bob's unread lists the wave", || async {
            bob.tool("list_unread", json!({})).await.1.contains(&wave)
        })
        .await;
    let (is_error, text) = bob.tool("mark_read", json!({"wave_id": wave})).await;
    assert!(!is_error, "{text}");
    let (_, text) = bob.tool("read_wave", json!({"wave_id": wave})).await;
    assert!(!text.contains("(new)") && !text.contains("New: "), "{text}");
    server
        .wait_until("bob's unread no longer lists the wave", || async {
            !bob.tool("list_unread", json!({})).await.1.contains(&wave)
        })
        .await;

    let (_, text) = mcp
        .tool("read_wave", json!({"wave_id": wave, "blip_id": reply_id}))
        .await;
    assert!(
        text.contains("And mint.") && !text.contains("Plant tomatoes"),
        "{text}"
    );
    let (_, text) = mcp.tool("read_wave", json!({"wave_id": wave})).await;
    assert!(
        text.contains("Which kind?") && text.contains("Title: Garden"),
        "{text}"
    );

    // Someone else's wave is out of reach.
    let bob_alone = server.token("carol", &["read", "write"]).await;
    let (other, _, _) = server
        .create_wave(&bob_alone, &["carol@example.com"], "private")
        .await;
    let (is_error, text) = mcp.tool("read_wave", json!({"wave_id": other})).await;
    assert!(is_error && text.contains("cannot read wave"), "{text}");
    let (is_error, text) = mcp.tool("read_wave", json!({"wave_id": "garbage"})).await;
    assert!(is_error && text.contains("not a wave id"), "{text}");
    server.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_read_only_token_cannot_write() {
    let server = Server::start().await;
    let cookie = server.user("dave").await;
    let writer = server.token_for(&cookie, &["read", "write"]).await;
    let reader = server.token_for(&cookie, &["read"]).await;
    let (wave, _, root) = server
        .create_wave(&writer, &["dave@example.com"], "Read me")
        .await;
    let mcp = Mcp {
        server: &server,
        token: reader,
    };
    let (_, body) = mcp.call("tools/list", json!({})).await;
    let names: Vec<&str> = body["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap())
        .collect();
    assert_eq!(names, ["search_waves", "read_wave", "list_unread"]);
    let (is_error, text) = mcp.tool("read_wave", json!({"wave_id": wave})).await;
    assert!(!is_error && text.contains("Read me"), "{text}");
    let (is_error, text) = mcp
        .tool(
            "reply_to_blip",
            json!({"wave_id": wave, "blip_id": root, "text": "sneaky"}),
        )
        .await;
    assert!(is_error && text.contains("read scope"), "{text}");
    let blips = server
        .blips(&writer, &wave, &format!("{DOMAIN}/conv+root"))
        .await;
    assert_eq!(blips.len(), 1);
    server.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn line_breaks_stay_and_a_long_wave_can_be_read_whole() {
    let server = Server::start().await;
    let token = server.token("alice", &["read", "write"]).await;
    let mcp = Mcp {
        server: &server,
        token,
    };
    let (is_error, text) = mcp
        .tool(
            "create_wave",
            json!({"title": "Posts", "text": "The first post."}),
        )
        .await;
    assert!(!is_error, "{text}");
    let created: Value = serde_json::from_str(&text).unwrap();
    let wave = created["wave_id"].as_str().unwrap().to_owned();

    // A new blip keeps its line breaks.
    let (is_error, text) = mcp
        .tool(
            "append_blip",
            json!({"wave_id": wave, "text": "Line one\nLine two\r\n\nLine four"}),
        )
        .await;
    assert!(!is_error, "{text}");
    let appended: Value = serde_json::from_str(&text).unwrap();
    let blip = appended["blip_id"].as_str().unwrap().to_owned();
    let (_, text) = mcp
        .tool("read_wave", json!({"wave_id": wave, "blip_id": blip}))
        .await;
    assert!(
        text.contains("Line one\n") && text.contains("Line two\n") && text.contains("Line four"),
        "{text}"
    );
    assert!(!text.contains("Line one Line two"), "{text}");

    // 30 posts of 1000 characters: more than the server's 20000 for a
    // tool result.
    for i in 0..30 {
        let post = format!("Post {i:02} {}", "x".repeat(1000));
        let (is_error, text) = mcp
            .tool("append_blip", json!({"wave_id": wave, "text": post}))
            .await;
        assert!(!is_error, "{text}");
    }
    let (_, cut) = mcp.tool("read_wave", json!({"wave_id": wave})).await;
    assert!(cut.chars().count() < 21_000, "{}", cut.len());
    // The start and the latest posts are shown, older ones in the middle not.
    assert!(
        cut.contains("The first post.") && cut.contains("Post 29 ") && !cut.contains("Post 05 "),
        "{cut}"
    );
    assert!(cut.contains("blips not shown"), "{cut}");
    let (is_error, whole) = mcp
        .tool(
            "read_wave",
            json!({"wave_id": wave, "max_chars": 1_000_000}),
        )
        .await;
    assert!(!is_error, "{whole}");
    for i in 0..30 {
        assert!(whole.contains(&format!("Post {i:02} ")), "post {i} missing");
    }
    assert!(whole.contains("The first post.") && !whole.contains("not shown"));
}

/// A `multipart/form-data` body as the web client posts an upload.
fn upload_form(id: &str, wave_ref: &str, name: &str, bytes: &[u8]) -> (String, Vec<u8>) {
    let boundary = "----resonator-test-boundary";
    let mut body = Vec::new();
    for (field, value) in [("attachmentId", id), ("waveRef", wave_ref)] {
        body.extend_from_slice(
            format!("--{boundary}\r\nContent-Disposition: form-data; name=\"{field}\"\r\n\r\n{value}\r\n")
                .as_bytes(),
        );
    }
    body.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"uploadFormElement\"; \
             filename=\"{name}\"\r\nContent-Type: application/octet-stream\r\n\r\n"
        )
        .as_bytes(),
    );
    body.extend_from_slice(bytes);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    (format!("multipart/form-data; boundary={boundary}"), body)
}

async fn upload(
    server: &Server,
    token: &str,
    id: &str,
    wave: &str,
    name: &str,
    bytes: &[u8],
) -> u16 {
    let (content_type, body) = upload_form(id, wave, name, bytes);
    server
        .http
        .post(server.url("/attachment/upload"))
        .bearer_auth(token)
        .header("Content-Type", content_type)
        .body(body)
        .send()
        .await
        .unwrap()
        .status()
        .as_u16()
}

/// The XML of a blip, as it is stored.
async fn blip_xml(server: &Server, wave: &str, blip: &str) -> String {
    use resonator_model::id::{WaveId, WaveletId, WaveletName};
    use resonator_server::waveserver::WaveletProvider;
    let (domain, id) = wave.split_once('/').unwrap();
    let name = WaveletName::of(
        WaveId::of(domain, id).unwrap(),
        WaveletId::of(domain, "conv+root").unwrap(),
    );
    let data = server
        .app
        .as_ref()
        .unwrap()
        .server()
        .get_snapshot(&name)
        .await
        .unwrap()
        .expect("the root wavelet")
        .snapshot;
    data.document(blip)
        .unwrap_or_else(|| panic!("no blip {blip}"))
        .content()
        .to_xml_string()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn files_are_attached_read_and_fetched_with_a_bearer_token() {
    let server = Server::start().await;
    let token = server.token("alice", &["read", "write"]).await;
    let mcp = Mcp {
        server: &server,
        token: token.clone(),
    };
    let tools = &mcp;
    let new_wave = |title: &'static str| async move {
        let (is_error, text) = tools
            .tool("create_wave", json!({"title": title, "text": "First."}))
            .await;
        assert!(!is_error, "{text}");
        let created: Value = serde_json::from_str(&text).unwrap();
        (
            created["wave_id"].as_str().unwrap().to_owned(),
            created["root_blip_id"].as_str().unwrap().to_owned(),
        )
    };
    let (wave, root) = new_wave("Papers").await;
    let (other, _) = new_wave("Elsewhere").await;

    // The bytes go over HTTP, with the same token.
    let notes = b"Remember the milk.\n".to_vec();
    assert_eq!(
        upload(
            &server,
            &token,
            "example.com/notes1",
            &wave,
            "notes.txt",
            &notes
        )
        .await,
        201
    );
    assert_eq!(
        upload(
            &server,
            &token,
            "example.com/plan1",
            &wave,
            "plan.pdf",
            &vec![7u8; 3000]
        )
        .await,
        201
    );

    // Into a new blip at the end of the wave, after some text.
    let (is_error, text) = mcp
        .tool(
            "attach_file",
            json!({"wave_id": wave, "attachment_id": "example.com/notes1", "text": "The notes:"}),
        )
        .await;
    assert!(!is_error, "{text}");
    let attached: Value = serde_json::from_str(&text).unwrap();
    let blip = attached["blip_id"].as_str().unwrap().to_owned();
    assert_eq!(attached["file_name"], "notes.txt");
    // The element the web client writes for an upload.
    assert_eq!(
        blip_xml(&server, &wave, &blip).await,
        "<body><line/>The notes:<line/><image attachment=\"example.com/notes1\">\
         <caption>notes.txt</caption></image></body>"
    );

    // At the end of a blip there is, with a caption of its own.
    let (is_error, text) = mcp
        .tool(
            "attach_file",
            json!({"wave_id": wave, "attachment_id": "example.com/plan1", "blip_id": root,
                   "caption": "The plan"}),
        )
        .await;
    assert!(!is_error, "{text}");
    assert!(
        blip_xml(&server, &wave, &root).await.ends_with(
            "<line/><image attachment=\"example.com/plan1\"><caption>The plan</caption></image></body>"
        ),
        "{}",
        blip_xml(&server, &wave, &root).await
    );

    // Reading shows them, with what the server stores of each.
    let (_, text) = mcp.tool("read_wave", json!({"wave_id": wave})).await;
    assert!(
        text.contains(
            "  The notes:\n  (attachment: notes.txt, text/plain, 19 bytes, id example.com/notes1)\n"
        ),
        "{text}"
    );
    assert!(
        text.contains("  (attachment: plan.pdf, application/pdf, 2.9 KB, id example.com/plan1)\n"),
        "{text}"
    );

    // The id fetches the file.
    let fetched = server
        .http
        .get(server.url("/attachment/example.com/notes1"))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap();
    assert_eq!(fetched.status(), 200);
    assert_eq!(fetched.bytes().await.unwrap().to_vec(), notes);

    // Refused: an id that was never uploaded, and a file of another wave.
    let (is_error, text) = mcp
        .tool(
            "attach_file",
            json!({"wave_id": wave, "attachment_id": "example.com/nothing"}),
        )
        .await;
    assert!(is_error && text.contains("upload the file first"), "{text}");
    let (is_error, text) = mcp
        .tool(
            "attach_file",
            json!({"wave_id": other, "attachment_id": "example.com/notes1"}),
        )
        .await;
    assert!(
        is_error && text.contains("there is no attachment"),
        "{text}"
    );

    // A read-only token reads them but cannot attach.
    let cookie = server.user("alice").await;
    let reader = Mcp {
        server: &server,
        token: server.token_for(&cookie, &["read"]).await,
    };
    let (is_error, text) = reader.tool("read_wave", json!({"wave_id": wave})).await;
    assert!(!is_error && text.contains("id example.com/plan1"), "{text}");
    let (is_error, text) = reader
        .tool(
            "attach_file",
            json!({"wave_id": wave, "attachment_id": "example.com/plan1"}),
        )
        .await;
    assert!(is_error && text.contains("read scope"), "{text}");
    server.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn reactions_are_set_removed_and_read() {
    let server = Server::start().await;
    let alice = Mcp {
        server: &server,
        token: server.token("alice", &["read", "write"]).await,
    };
    let bob = Mcp {
        server: &server,
        token: server.token("bob", &["read", "write"]).await,
    };
    let reader = Mcp {
        server: &server,
        token: server.token("alice", &["read"]).await,
    };
    let (is_error, text) = alice
        .tool(
            "create_wave",
            json!({"title": "Lunch", "text": "Friday?", "participants": ["bob@example.com"]}),
        )
        .await;
    assert!(!is_error, "{text}");
    let created: Value = serde_json::from_str(&text).unwrap();
    let wave = created["wave_id"].as_str().unwrap().to_owned();
    let root = created["root_blip_id"].as_str().unwrap().to_owned();

    let thumb = "\u{1F44D}";
    for (who, emoji) in [(&alice, thumb), (&bob, thumb), (&bob, "\u{1F389}")] {
        let (is_error, text) = who
            .tool(
                "react",
                json!({"wave_id": wave, "blip_id": root, "emoji": emoji}),
            )
            .await;
        assert!(!is_error, "{text}");
        assert!(text.contains("reacted"), "{text}");
    }
    let (_, text) = bob.tool("read_wave", json!({"wave_id": wave})).await;
    assert!(
        text.contains(&format!(
            "Reactions: {thumb} alice@example.com, bob@example.com; \u{1F389} bob@example.com"
        )),
        "{text}"
    );

    let (is_error, text) = bob
        .tool(
            "react",
            json!({"wave_id": wave, "blip_id": root, "emoji": thumb, "remove": true}),
        )
        .await;
    assert!(!is_error, "{text}");
    let (_, text) = alice.tool("read_wave", json!({"wave_id": wave})).await;
    assert!(
        text.contains(&format!(
            "Reactions: {thumb} alice@example.com; \u{1F389} bob@example.com"
        )),
        "{text}"
    );

    // What is not an emoji, a blip that is not there, a token that cannot write.
    let (is_error, text) = alice
        .tool(
            "react",
            json!({"wave_id": wave, "blip_id": root, "emoji": "+1"}),
        )
        .await;
    assert!(is_error && text.contains("not an emoji"), "{text}");
    let (is_error, text) = alice
        .tool(
            "react",
            json!({"wave_id": wave, "blip_id": "b+none", "emoji": thumb}),
        )
        .await;
    assert!(is_error && text.contains("no longer there"), "{text}");
    let (status, body) = reader
        .call(
            "tools/call",
            json!({"name": "react", "arguments": {"wave_id": wave, "blip_id": root, "emoji": thumb}}),
        )
        .await;
    assert!(
        status != 200 || body["result"]["isError"] == true || body.get("error").is_some(),
        "{body}"
    );
    let (_, text) = alice.tool("read_wave", json!({"wave_id": wave})).await;
    assert!(
        text.contains(&format!("Reactions: {thumb} alice@example.com;")),
        "{text}"
    );
    server.stop().await;
}

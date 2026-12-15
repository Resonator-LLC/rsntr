//! End-to-end tests of public waves: who makes a wave public, what
//! anyone then reads at `/p/...`, and what never shows there.

mod common;
#[path = "common/net.rs"]
mod net;
#[path = "common/waves.rs"]
mod waves;

use reqwest::multipart::{Form, Part};
use resonator_model::docop::{AnnotationBoundaryMap, Attributes, DocInitialization, DocOpBuilder};
use resonator_model::id::ParticipantId;
use serde_json::{Value, json};

use common::{DOMAIN, doc_xml, participant};
use net::TestServer;
use waves::{
    append_blip, create_private_wavelet, create_wave, edit_root, root_name, wave_id, wavelet,
};

fn user(name: &str) -> ParticipantId {
    participant(&format!("{name}@{DOMAIN}"))
}

fn wave_text(wave: &str) -> String {
    format!("{DOMAIN}/{wave}")
}

fn page_path(wave: &str) -> String {
    format!("/p/{DOMAIN}/{wave}")
}

async fn start(indexing: bool) -> TestServer {
    TestServer::start_with(|config| {
        config.public_waves.enabled = true;
        config.public_waves.indexing = indexing;
    })
    .await
}

async fn set_mode(
    server: &TestServer,
    credential: Credential<'_>,
    wave: &str,
    mode: &str,
) -> reqwest::Response {
    let request = server
        .http
        .post(server.url("/waves/public"))
        .json(&json!({ "wave": wave_text(wave), "mode": mode }));
    let request = match credential {
        Credential::Cookie(cookie) => request.header("Cookie", cookie),
        Credential::Bearer(token) => request.bearer_auth(token),
        Credential::None => request,
    };
    request.send().await.expect("set public")
}

#[derive(Clone, Copy)]
enum Credential<'a> {
    Cookie(&'a str),
    Bearer(&'a str),
    None,
}

async fn mode_of(server: &TestServer, cookie: &str, wave: &str) -> Value {
    let response = status_of(server, cookie, wave).await;
    assert_eq!(response.status(), 200);
    response.json().await.expect("json")
}

async fn status_of(server: &TestServer, cookie: &str, wave: &str) -> reqwest::Response {
    server
        .http
        .get(server.url("/waves/public"))
        .query(&[("wave", wave_text(wave))])
        .header("Cookie", cookie)
        .send()
        .await
        .expect("public state")
}

async fn text_of(server: &TestServer, path: &str) -> (u16, String) {
    let response = server.get(path, None).await;
    let status = response.status().as_u16();
    (status, response.text().await.expect("text"))
}

/// How many messages of the wave the user has not read, as the inbox says.
async fn unread(server: &TestServer, cookie: &str, wave: &str) -> Option<i32> {
    let text = server
        .http
        .get(server.url("/search/"))
        .query(&[("query", "in:inbox"), ("index", "0"), ("numResults", "10")])
        .header("Cookie", cookie)
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    let found: resonator_model::proto::search::SearchResponse =
        resonator_model::proto::json::from_json(&text).unwrap();
    found
        .digests
        .iter()
        .find(|digest| digest.wave_id.as_deref() == Some(wave_text(wave).as_str()))
        .and_then(|digest| digest.unread_count)
}

async fn upload(server: &TestServer, cookie: &str, wave: &str, id: &str, name: &str, bytes: &[u8]) {
    let form = Form::new()
        .text("attachmentId", id.to_owned())
        .text("waveRef", format!("{DOMAIN}/{wave}/~/conv+root"))
        .part(
            "uploadFormElement",
            Part::bytes(bytes.to_vec()).file_name(name.to_owned()),
        );
    let response = server
        .http
        .post(server.url("/attachment/upload"))
        .header("Cookie", cookie)
        .multipart(form)
        .send()
        .await
        .expect("upload");
    assert_eq!(response.status(), 201, "uploading {id}");
}

fn starts(key: &str, value: &str) -> AnnotationBoundaryMap {
    AnnotationBoundaryMap::changes_only([(key, None, Some(value))]).unwrap()
}

fn ends(key: &str) -> AnnotationBoundaryMap {
    AnnotationBoundaryMap::ends([key]).unwrap()
}

/// A message with markup a reader could be hurt by, a mention, links
/// and a file.
fn rich(file: &str) -> DocInitialization {
    let line = |builder: DocOpBuilder| {
        builder
            .element_start("line", Attributes::new())
            .element_end()
    };
    let builder = DocOpBuilder::new().element_start("body", Attributes::new());
    let builder = line(builder)
        .characters("<script>alert(1)</script> & ")
        .annotation_boundary(starts("style/fontWeight", "bold"))
        .characters("loud")
        .annotation_boundary(ends("style/fontWeight"))
        .characters(" ")
        .annotation_boundary(starts("link/manual", "https://example.org/a?b=1&c=2"))
        .characters("a site")
        .annotation_boundary(ends("link/manual"))
        .characters(" ")
        .annotation_boundary(starts("link/manual", "javascript:alert(2)"))
        .characters("a trap")
        .annotation_boundary(ends("link/manual"))
        .characters(" ")
        .annotation_boundary(starts("link/wave", "example.com/w+secret"))
        .characters("another wave")
        .annotation_boundary(ends("link/wave"))
        .characters(" ")
        .annotation_boundary(starts("mention/user", "ben@example.com"))
        .characters("@ben@example.com")
        .annotation_boundary(ends("mention/user"))
        .characters(" bye");
    line(builder)
        .element_start(
            "image",
            Attributes::from_pairs([("attachment", file)]).unwrap(),
        )
        .element_start("caption", Attributes::new())
        .characters("Holiday")
        .element_end()
        .element_end()
        .element_end()
        .build_initialization()
        .expect("document")
}

fn png() -> Vec<u8> {
    let image = image::RgbaImage::from_fn(8, 8, |x, y| {
        image::Rgba([x as u8 * 30, y as u8 * 30, 0, 255])
    });
    let mut bytes = Vec::new();
    image::DynamicImage::ImageRgba8(image)
        .write_to(
            &mut std::io::Cursor::new(&mut bytes),
            image::ImageFormat::Png,
        )
        .expect("png");
    bytes
}

#[tokio::test]
async fn off_unless_configured() {
    let server = TestServer::start().await;
    let anna = server.user("anna").await;
    create_wave(server.app().server(), &user("anna"), "w+1", &[], "Hello").await;
    let session: Value = server
        .get("/session", Some(&anna))
        .await
        .json()
        .await
        .unwrap();
    assert!(session.get("public_waves").is_none());
    assert_eq!(
        set_mode(&server, Credential::Cookie(&anna), "w+1", "link")
            .await
            .status(),
        404
    );
    for path in [
        page_path("w+1"),
        format!("{}.md", page_path("w+1")),
        format!("{}/v", page_path("w+1")),
        "/p/page.css".to_owned(),
        "/robots.txt".to_owned(),
        "/sitemap.xml".to_owned(),
        "/llms.txt".to_owned(),
    ] {
        assert_eq!(text_of(&server, &path).await.0, 404, "{path}");
    }
    server.shutdown().await;
}

#[tokio::test]
async fn only_a_participant_makes_a_wave_public() {
    let server = start(false).await;
    let anna = server.user("anna").await;
    let ben = server.user("ben").await;
    let eve = server.user("eve").await;
    create_wave(
        server.app().server(),
        &user("anna"),
        "w+1",
        &[&user("ben")],
        "Hello",
    )
    .await;

    let session: Value = server
        .get("/session", Some(&anna))
        .await
        .json()
        .await
        .unwrap();
    assert_eq!(session["public_waves"], json!(true));
    assert!(session.get("public_indexing").is_none());

    waves::mark_read(server.app().server(), &user("ben"), &wave_id("w+1")).await;
    let before = unread(&server, &ben, "w+1").await;
    assert_eq!(before, Some(0));

    // Private to begin with.
    assert_eq!(text_of(&server, &page_path("w+1")).await.0, 404);
    assert_eq!(
        mode_of(&server, &anna, "w+1").await,
        json!({"mode": "off", "path": page_path("w+1"), "indexing": false})
    );

    // Not for who is not signed in, not on the wave, or cannot write.
    assert_eq!(
        set_mode(&server, Credential::None, "w+1", "link")
            .await
            .status(),
        401
    );
    assert_eq!(
        set_mode(&server, Credential::Cookie(&eve), "w+1", "link")
            .await
            .status(),
        403
    );
    let (reader, _) = server.create_token(&anna, "reader", &["read"]).await;
    assert_eq!(
        set_mode(&server, Credential::Bearer(&reader), "w+1", "link")
            .await
            .status(),
        403
    );
    assert_eq!(
        set_mode(&server, Credential::Cookie(&anna), "w+none", "link")
            .await
            .status(),
        404
    );
    assert_eq!(
        set_mode(&server, Credential::Cookie(&anna), "w+1", "loud")
            .await
            .status(),
        400
    );
    // Not offered to search engines where the server does not allow it.
    assert_eq!(
        set_mode(&server, Credential::Cookie(&anna), "w+1", "indexed")
            .await
            .status(),
        409
    );
    assert_eq!(text_of(&server, &page_path("w+1")).await.0, 404);
    // Who is not on the wave learns nothing of it.
    assert_eq!(status_of(&server, &eve, "w+1").await.status(), 404);

    // Any participant can, not only who started the wave.
    let response = set_mode(&server, Credential::Cookie(&ben), "w+1", "link").await;
    assert_eq!(response.status(), 200);
    let body: Value = response.json().await.unwrap();
    assert_eq!(
        body,
        json!({"mode": "link", "path": page_path("w+1"), "indexing": false})
    );
    assert_eq!(mode_of(&server, &anna, "w+1").await["mode"], json!("link"));
    assert_eq!(text_of(&server, &page_path("w+1")).await.0, 200);

    // The wave says so, for every participant's client.
    let root = wavelet(server.app().server(), &root_name(&wave_id("w+1"))).await;
    assert_eq!(
        doc_xml(&root, "public"),
        format!("<public at=\"{DOMAIN}\" mode=\"link\"/>")
    );

    // Saying so is no message: nothing is unread for the other.
    assert_eq!(unread(&server, &ben, "w+1").await, before);

    // And private again, by the other.
    assert_eq!(
        set_mode(&server, Credential::Cookie(&anna), "w+1", "off")
            .await
            .status(),
        200
    );
    assert_eq!(text_of(&server, &page_path("w+1")).await.0, 404);
    assert_eq!(
        text_of(&server, &format!("{}/v", page_path("w+1"))).await.0,
        404
    );
    let root = wavelet(server.app().server(), &root_name(&wave_id("w+1"))).await;
    assert_eq!(doc_xml(&root, "public"), "");
    server.shutdown().await;
}

#[tokio::test]
async fn the_page_shows_names_and_no_addresses() {
    let server = start(false).await;
    let anna = server.user("anna").await;
    let _ben = server.user("ben").await;
    let wave = create_wave(
        server.app().server(),
        &user("anna"),
        "w+1",
        &[&user("ben"), &participant("carla.rossi@other.example")],
        "Trip plans",
    )
    .await;
    upload(
        &server,
        &anna,
        "w+1",
        &format!("{DOMAIN}/pic1"),
        "beach.png",
        &png(),
    )
    .await;
    // A file of another wave, named in this one: not shown here.
    create_wave(server.app().server(), &user("anna"), "w+2", &[], "Other").await;
    upload(
        &server,
        &anna,
        "w+2",
        &format!("{DOMAIN}/pic2"),
        "secret.png",
        &png(),
    )
    .await;
    let mut reply_to = String::new();
    edit_root(server.app().server(), &user("ben"), &wave, |conversation| {
        reply_to = conversation
            .append_blip_with_content("", Some(&rich(&format!("{DOMAIN}/pic1"))))
            .expect("blip");
        conversation
            .append_blip_with_content("", Some(&rich(&format!("{DOMAIN}/pic2"))))
            .expect("blip");
    })
    .await;
    edit_root(
        server.app().server(),
        &user("anna"),
        &wave,
        |conversation| {
            let thread = conversation.add_reply_thread(&reply_to).expect("thread");
            conversation
                .append_blip_with_content(&thread, Some(&waves::blip_content("An answer")))
                .expect("reply");
        },
    )
    .await;
    // A private reply: another wavelet of the same wave.
    create_private_wavelet(
        server.app().server(),
        &user("anna"),
        &wave,
        "conv+priv",
        &[&user("ben")],
        "Between us only",
    )
    .await;
    server
        .app()
        .state()
        .reactions
        .set(
            &user("ben"),
            &root_name(&wave),
            &reply_to,
            "\u{1F44D}",
            true,
        )
        .await
        .expect("reaction");

    assert_eq!(
        set_mode(&server, Credential::Cookie(&anna), "w+1", "link")
            .await
            .status(),
        200
    );
    let response = server.get(&page_path("w+1"), None).await;
    assert_eq!(response.status(), 200);
    let headers = response.headers().clone();
    assert_eq!(headers["content-type"], "text/html; charset=utf-8");
    assert_eq!(headers["x-robots-tag"], "noindex, nofollow");
    assert!(
        headers["content-security-policy"]
            .to_str()
            .unwrap()
            .starts_with("default-src 'none'")
    );
    assert!(headers.get("set-cookie").is_none());
    let page = response.text().await.unwrap();

    // Names, never addresses: not in text, not in attributes.
    assert!(!page.contains("@example.com"), "{page}");
    assert_eq!(
        page.matches('@').count(),
        2,
        "the two mentions by name: {page}"
    );
    assert!(!page.contains("other.example"), "{page}");
    assert!(
        page.contains("<p class=\"people\">Anna, Ben, Carla Rossi</p>"),
        "{page}"
    );
    assert!(page.contains("<span class=\"author\">Ben</span>"), "{page}");
    assert!(
        page.contains("<span class=\"mention\">@Ben</span>"),
        "{page}"
    );
    assert!(page.contains("<title>Trip plans</title>"), "{page}");
    assert!(
        page.contains("<meta name=\"robots\" content=\"noindex, nofollow\">"),
        "{page}"
    );

    // What was typed is text.
    assert!(
        page.contains("&lt;script&gt;alert(1)&lt;/script&gt; &amp; <b>loud</b>"),
        "{page}"
    );
    assert!(!page.contains("<script>alert"), "{page}");
    // A web link is one; a trap and a link to another wave are text.
    assert!(
        page.contains(
            "<a href=\"https://example.org/a?b=1&amp;c=2\" rel=\"nofollow ugc noopener\">a site</a>"
        ),
        "{page}"
    );
    assert!(!page.contains("javascript:"), "{page}");
    assert!(page.contains(" a trap another wave "), "{page}");
    assert!(!page.contains("w+secret"), "{page}");

    // The file of this wave by its place; the other wave's by nothing.
    assert!(
        page.contains(&format!(
            "<a class=\"picture\" href=\"{0}/a/0\"><img src=\"{0}/a/0\" alt=\"Holiday\"",
            page_path("w+1")
        )),
        "{page}"
    );
    assert!(!page.contains("/a/1"), "{page}");
    assert!(page.contains("class=\"media-info\" download"));
    assert!(
        headers["content-security-policy"]
            .to_str()
            .unwrap()
            .contains("media-src 'self'")
    );
    assert!(!page.contains("pic1") && !page.contains("pic2"), "{page}");
    assert!(
        page.contains("<span class=\"note\">Holiday</span>"),
        "{page}"
    );

    // The reply under what it answers, the reaction as a number.
    assert!(page.contains("An answer"), "{page}");
    assert!(page.contains("<span>\u{1F44D} 1</span>"), "{page}");
    // The private reply is nowhere.
    assert!(!page.contains("Between us only"), "{page}");

    // The same as Markdown.
    let (status, markdown) = text_of(&server, &format!("{}.md", page_path("w+1"))).await;
    assert_eq!(status, 200);
    assert!(
        markdown.starts_with("# Trip plans\n\nParticipants: Anna, Ben, Carla Rossi\n"),
        "{markdown}"
    );
    assert!(markdown.contains("**loud**"), "{markdown}");
    assert!(
        markdown.contains("[a site](<https://example.org/a?b=1&c=2>)"),
        "{markdown}"
    );
    assert!(markdown.contains("@Ben"), "{markdown}");
    assert!(
        markdown.contains("> **Anna**"),
        "a reply is quoted: {markdown}"
    );
    assert!(markdown.contains("> An answer"), "{markdown}");
    assert!(
        !markdown.contains("@example.com") && !markdown.contains("other.example"),
        "{markdown}"
    );
    assert!(
        !markdown.contains("Between us only") && !markdown.contains("javascript:"),
        "{markdown}"
    );

    // The file and its thumbnail, to anyone; nothing else by number or id.
    let file = server.get(&format!("{}/a/0", page_path("w+1")), None).await;
    assert_eq!(file.status(), 200);
    assert_eq!(file.headers()["content-type"], "image/png");
    assert_eq!(file.headers()["x-robots-tag"], "noindex");
    assert_eq!(file.bytes().await.unwrap().as_ref(), png().as_slice());
    assert_eq!(
        server
            .get(&format!("{}/t/0", page_path("w+1")), None)
            .await
            .status(),
        200
    );
    for path in ["/a/1", "/t/1", "/a/x", "/a/-1"] {
        assert_eq!(
            text_of(&server, &format!("{}{path}", page_path("w+1")))
                .await
                .0,
            404,
            "{path}"
        );
    }
    assert_eq!(
        server
            .get(&format!("/attachment/{DOMAIN}/pic1"), None)
            .await
            .status(),
        403,
        "the attachment route stays closed"
    );
    // The other wave is not public.
    assert_eq!(text_of(&server, &page_path("w+2")).await.0, 404);
    assert_eq!(
        text_of(&server, &format!("{}/a/0", page_path("w+2")))
            .await
            .0,
        404
    );
    server.shutdown().await;
}

#[tokio::test]
async fn the_version_changes_with_the_wave() {
    let server = start(false).await;
    let anna = server.user("anna").await;
    let wave = create_wave(server.app().server(), &user("anna"), "w+1", &[], "Hello").await;
    assert_eq!(
        set_mode(&server, Credential::Cookie(&anna), "w+1", "link")
            .await
            .status(),
        200
    );
    let version_path = format!("{}/v", page_path("w+1"));
    let (status, before) = text_of(&server, &version_path).await;
    assert_eq!(status, 200);
    let response = server.get(&page_path("w+1"), None).await;
    let etag = response.headers()["etag"].to_str().unwrap().to_owned();
    let page = response.text().await.unwrap();
    assert!(
        page.contains(&format!("data-version=\"{before}\"")),
        "{page}"
    );
    assert!(!page.contains("More news"));

    // Nothing changed: the page is not sent again.
    let again = server
        .http
        .get(server.url(&page_path("w+1")))
        .header("If-None-Match", &etag)
        .send()
        .await
        .unwrap();
    assert_eq!(again.status(), 304);

    append_blip(server.app().server(), &user("anna"), &wave, "More news").await;
    let (_, after) = text_of(&server, &version_path).await;
    assert_ne!(before, after);
    let again = server
        .http
        .get(server.url(&page_path("w+1")))
        .header("If-None-Match", &etag)
        .send()
        .await
        .unwrap();
    assert_eq!(again.status(), 200);
    assert!(again.text().await.unwrap().contains("More news"));
    server.shutdown().await;
}

#[tokio::test]
async fn indexed_waves_are_offered_and_the_others_are_not() {
    let server = start(true).await;
    let anna = server.user("anna").await;
    create_wave(
        server.app().server(),
        &user("anna"),
        "w+1",
        &[],
        "Open notes",
    )
    .await;
    create_wave(
        server.app().server(),
        &user("anna"),
        "w+2",
        &[],
        "Quiet notes",
    )
    .await;
    let session: Value = server
        .get("/session", Some(&anna))
        .await
        .json()
        .await
        .unwrap();
    assert_eq!(session["public_indexing"], json!(true));

    let response = set_mode(&server, Credential::Cookie(&anna), "w+1", "indexed").await;
    assert_eq!(response.status(), 200);
    assert_eq!(
        response.json::<Value>().await.unwrap()["mode"],
        json!("indexed")
    );
    assert_eq!(
        set_mode(&server, Credential::Cookie(&anna), "w+2", "link")
            .await
            .status(),
        200
    );

    let (_, robots) = text_of(&server, "/robots.txt").await;
    assert!(
        robots.starts_with("User-agent: *\nAllow: /p/\nDisallow: /\n"),
        "{robots}"
    );
    assert!(robots.contains("/sitemap.xml"), "{robots}");
    let (status, sitemap) = text_of(&server, "/sitemap.xml").await;
    assert_eq!(status, 200);
    assert!(
        sitemap.contains(&format!("{}</loc>", page_path("w+1"))),
        "{sitemap}"
    );
    assert!(!sitemap.contains("w+2"), "{sitemap}");
    let (status, llms) = text_of(&server, "/llms.txt").await;
    assert_eq!(status, 200);
    assert!(
        llms.contains(&format!(
            "- [Open notes]({}{}.md)",
            server.origin(),
            page_path("w+1")
        )),
        "{llms}"
    );
    assert!(!llms.contains("Quiet notes"), "{llms}");

    let indexed = server.get(&page_path("w+1"), None).await;
    assert!(indexed.headers().get("x-robots-tag").is_none());
    let page = indexed.text().await.unwrap();
    assert!(!page.contains("noindex"), "{page}");
    assert!(
        page.contains(&format!(
            "<link rel=\"canonical\" href=\"{}{}\">",
            server.origin(),
            page_path("w+1")
        )),
        "{page}"
    );
    let unlisted = server.get(&page_path("w+2"), None).await;
    assert_eq!(unlisted.headers()["x-robots-tag"], "noindex, nofollow");

    // Back to the link only: out of the lists at once.
    assert_eq!(
        set_mode(&server, Credential::Cookie(&anna), "w+1", "link")
            .await
            .status(),
        200
    );
    assert!(!text_of(&server, "/sitemap.xml").await.1.contains("w+1"));
    assert!(!text_of(&server, "/llms.txt").await.1.contains("Open notes"));
    server.shutdown().await;
}

#[tokio::test]
async fn robots_are_sent_away_where_indexing_is_off() {
    let server = start(false).await;
    let (status, robots) = text_of(&server, "/robots.txt").await;
    assert_eq!(status, 200);
    assert_eq!(robots, "User-agent: *\nDisallow: /\n");
    assert_eq!(text_of(&server, "/sitemap.xml").await.0, 404);
    assert_eq!(text_of(&server, "/llms.txt").await.0, 404);
    assert_eq!(text_of(&server, "/p/page.css").await.0, 200);
    assert_eq!(text_of(&server, "/p/page.js").await.0, 200);
    server.shutdown().await;
}

#[tokio::test]
async fn a_deleted_wave_is_public_no_more() {
    let server = start(false).await;
    let anna = server.user("anna").await;
    create_wave(server.app().server(), &user("anna"), "w+1", &[], "Hello").await;
    assert_eq!(
        set_mode(&server, Credential::Cookie(&anna), "w+1", "link")
            .await
            .status(),
        200
    );
    assert_eq!(text_of(&server, &page_path("w+1")).await.0, 200);
    let deleted = server
        .http
        .post(server.url("/waves/delete"))
        .header("Cookie", &anna)
        .json(&json!({ "wave": wave_text("w+1") }))
        .send()
        .await
        .unwrap();
    assert_eq!(deleted.status(), 204);
    assert_eq!(text_of(&server, &page_path("w+1")).await.0, 404);
    assert_eq!(
        text_of(&server, &format!("{}.md", page_path("w+1")))
            .await
            .0,
        404
    );
    server.shutdown().await;
}

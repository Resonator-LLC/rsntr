use resonator_model::docop::{AnnotationBoundaryMap, Attributes, DocOpBuilder};

use super::*;

fn attrs(pairs: &[(&str, &str)]) -> Attributes {
    Attributes::from_pairs(pairs.iter().copied()).unwrap()
}

fn start(key: &str, value: &str) -> AnnotationBoundaryMap {
    AnnotationBoundaryMap::changes_only([(key, None, Some(value))]).unwrap()
}

fn end(key: &str) -> AnnotationBoundaryMap {
    AnnotationBoundaryMap::ends([key]).unwrap()
}

fn document(build: impl FnOnce(DocOpBuilder) -> DocOpBuilder) -> BootstrapDocument {
    let op = build(DocOpBuilder::new().element_start("body", Attributes::new()))
        .element_end()
        .build_initialization()
        .unwrap();
    let mut doc = BootstrapDocument::new();
    doc.consume(op.as_op()).unwrap();
    doc
}

fn line(builder: DocOpBuilder, pairs: &[(&str, &str)]) -> DocOpBuilder {
    builder.element_start("line", attrs(pairs)).element_end()
}

fn text(text: &str) -> Inline {
    Inline::Text {
        text: text.to_owned(),
        style: Style::default(),
    }
}

#[test]
fn lines_have_their_kind_and_their_text() {
    let doc = document(|b| {
        let b = line(b, &[("t", "h1")]).characters("Title");
        let b = line(b, &[]).characters("Plain");
        let b = line(b, &[("t", "li"), ("i", "1")]).characters("Point");
        line(b, &[("t", "li"), ("listyle", "decimal")]).characters("First")
    });
    let lines = lines_of(&doc);
    let kinds: Vec<(LineKind, u8)> = lines.iter().map(|l| (l.kind, l.indent)).collect();
    assert_eq!(
        kinds,
        [
            (LineKind::Heading(1), 0),
            (LineKind::Plain, 0),
            (LineKind::Bullet, 1),
            (LineKind::Numbered, 0),
        ]
    );
    assert_eq!(lines[0].inlines, [text("Title")]);
    assert_eq!(lines[3].inlines, [text("First")]);
}

#[test]
fn styles_links_and_mentions_are_read_from_the_annotations() {
    let doc = document(|b| {
        line(b, &[])
            .characters("a ")
            .annotation_boundary(start("style/fontWeight", "bold"))
            .characters("bold")
            .annotation_boundary(end("style/fontWeight"))
            .characters(" ")
            .annotation_boundary(start("link/manual", "https://example.org/x"))
            .characters("site")
            .annotation_boundary(end("link/manual"))
            .characters(" ")
            .annotation_boundary(start("link/wave", "example.com/w+other"))
            .characters("wave")
            .annotation_boundary(end("link/wave"))
            .characters(" ")
            .annotation_boundary(start("link/manual", "javascript:alert(1)"))
            .characters("bad")
            .annotation_boundary(end("link/manual"))
            .characters(" ")
            .annotation_boundary(start("mention/user", "ben@example.com"))
            .characters("@ben@example.com")
            .annotation_boundary(end("mention/user"))
    });
    let lines = lines_of(&doc);
    let styles: Vec<(String, Style)> = lines[0]
        .inlines
        .iter()
        .map(|inline| match inline {
            Inline::Text { text, style } => (text.clone(), style.clone()),
            other => panic!("{other:?}"),
        })
        .collect();
    assert_eq!(styles[0], ("a ".to_owned(), Style::default()));
    assert!(styles[1].1.bold);
    assert_eq!(styles[3].1.link.as_deref(), Some("https://example.org/x"));
    // A link to a wave and a link that is no web address are text.
    assert_eq!(styles[4], (" wave bad ".to_owned(), Style::default()));
    assert_eq!(styles[5].1.mention.as_deref(), Some("ben@example.com"));
    assert_eq!(styles.len(), 6);
}

#[test]
fn only_web_addresses_are_links() {
    assert_eq!(
        web_link("https://a.example/x").as_deref(),
        Some("https://a.example/x")
    );
    assert_eq!(
        web_link("HTTP://a.example").as_deref(),
        Some("HTTP://a.example")
    );
    assert_eq!(
        web_link("a.example/x").as_deref(),
        Some("http://a.example/x")
    );
    for not in [
        "",
        "javascript:alert(1)",
        "data:text/html,x",
        "mailto:a@example.com",
        "/notes/#x",
        "//evil.example",
        "wave://example.com/w+1",
        "example.com/w+1 x",
        "word",
    ] {
        assert_eq!(web_link(not), None, "{not}");
    }
}

#[test]
fn images_replies_and_what_is_not_shown() {
    let doc = document(|b| {
        line(b, &[])
            .characters("See")
            .element_start("image", attrs(&[("attachment", "example.com/a1")]))
            .element_start("caption", Attributes::new())
            .characters("photo.png")
            .element_end()
            .element_end()
            .element_start("reply", attrs(&[("id", "t+1")]))
            .element_end()
            .element_start(
                "gadget",
                attrs(&[("title", "Poll"), ("author", "anna@example.com")]),
            )
            .element_start(
                "state",
                attrs(&[("name", "voter"), ("value", "ben@example.com")]),
            )
            .element_end()
            .element_end()
            .element_start("input", attrs(&[("name", "secret")]))
            .characters("typed by ben@example.com")
            .element_end()
            .characters(" end")
    });
    let lines = lines_of(&doc);
    assert_eq!(
        lines[0].inlines,
        [
            text("See"),
            Inline::Image {
                attachment: "example.com/a1".to_owned(),
                caption: "photo.png".to_owned(),
            },
            Inline::Reply("t+1".to_owned()),
            Inline::Note("App: Poll".to_owned()),
            Inline::Note("Not shown here".to_owned()),
            text(" end"),
        ]
    );
}

#[test]
fn text_is_escaped() {
    assert_eq!(
        escape("<a href=\"x\" onclick='y'>&"),
        "&lt;a href=&quot;x&quot; onclick=&#39;y&#39;&gt;&amp;"
    );
    assert_eq!(
        md_escape("*a* [b](c) <d> # e"),
        "\\*a\\* \\[b\\](c) \\<d\\> \\# e"
    );
}

#[test]
fn times_are_utc() {
    assert_eq!(times(0), None);
    assert_eq!(
        times(1_700_000_000_000),
        Some((
            "2023-11-14 22:13 UTC".to_owned(),
            "2023-11-14T22:13:20Z".to_owned()
        ))
    );
}

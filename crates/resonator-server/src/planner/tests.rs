//! The shared test files: `testdata/planner/items.json` holds stored
//! items and what must be read from them. The same file is read by
//! `client/src/planner/fixtures.test.ts`, which checks the TypeScript the
//! code here mirrors. So the two stay in step.

use std::collections::BTreeMap;

use resonator_model::docop::{Attributes, BootstrapDocument, DocOpBuilder};
use serde::Deserialize;

use resonator_model::doc::{DocumentSink, StandaloneDocument, XmlFragment};

use super::ics::{Event, calendar};
use super::inbox::{Picture, item_document, item_fields};
use super::item::{Item, read_item_from};

/// A node of a document: text, or an element.
#[derive(Deserialize)]
#[serde(untagged)]
enum Node {
    Text(String),
    Element {
        tag: String,
        #[serde(default)]
        attrs: BTreeMap<String, String>,
        #[serde(default)]
        children: Vec<Node>,
    },
}

#[derive(Deserialize)]
struct Due {
    id: String,
    at: Option<i64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Expected {
    id: String,
    title: String,
    note: String,
    start: Option<String>,
    tz: Option<String>,
    duration: Option<f64>,
    location: Option<String>,
    start_instant: Option<i64>,
    reminders: Vec<Due>,
    line: String,
    changed: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Case {
    name: String,
    #[allow(dead_code)]
    about: Option<String>,
    wave_id: String,
    /// The zone of items that name none.
    zone: String,
    /// The `planator` document of the root wavelet; null if there is none.
    fields: Option<Vec<Node>>,
    /// The root blip; null if there is none.
    text: Option<Vec<Node>>,
    text_time: i64,
    /// What is read; null if this is not an item.
    expect: Option<Expected>,
    /// Set if the node writes this item itself, for a post to an inbox
    /// address: what it writes it from.
    inbox: Option<Posted>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Posted {
    id: String,
    text: String,
    files: Vec<PostedFile>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PostedFile {
    attachment: String,
    name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Calendar {
    name: String,
    calendar_name: String,
    now: i64,
    origin: String,
    /// Names of cases, in any order.
    cases: Vec<String>,
    ics: String,
}

/// The tag of a reminder's notification.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Tag {
    name: String,
    #[allow(dead_code)]
    about: String,
    wave_id: String,
    at: i64,
    tag: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Fixtures {
    #[allow(dead_code)]
    about: Vec<String>,
    cases: Vec<Case>,
    calendars: Vec<Calendar>,
    tags: Vec<Tag>,
}

fn fixtures() -> Fixtures {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/testdata/planner/items.json");
    let text = std::fs::read_to_string(path).expect("the shared test file");
    serde_json::from_str(&text).expect("the shared test file as JSON")
}

fn add(builder: DocOpBuilder, nodes: &[Node]) -> DocOpBuilder {
    nodes.iter().fold(builder, |builder, node| match node {
        Node::Text(text) => builder.characters(text),
        Node::Element {
            tag,
            attrs,
            children,
        } => {
            let attributes = Attributes::from_pairs(attrs.iter()).expect("attributes");
            add(builder.element_start(tag, attributes), children).element_end()
        }
    })
}

fn document(nodes: &[Node]) -> BootstrapDocument {
    let mut document = BootstrapDocument::new();
    if !nodes.is_empty() {
        let content = add(DocOpBuilder::new(), nodes)
            .build_initialization()
            .expect("a document");
        document.consume(content.as_op()).expect("content");
    }
    document
}

fn read(case: &Case) -> Option<Item> {
    let fields = case.fields.as_deref().map(document);
    let text = case.text.as_deref().map(document);
    read_item_from(fields.as_ref(), text.as_ref(), case.text_time)
}

#[test]
fn items_are_read_as_the_client_reads_them() {
    let fixtures = fixtures();
    assert!(fixtures.cases.len() >= 20, "the test file lost its cases");
    for case in &fixtures.cases {
        let name = &case.name;
        let item = read(case);
        let Some(expected) = &case.expect else {
            assert_eq!(item, None, "{name}: not an item");
            continue;
        };
        let item = item.unwrap_or_else(|| panic!("{name}: an item"));
        assert_eq!(item.id, expected.id, "{name}: id");
        assert_eq!(item.title, expected.title, "{name}: title");
        assert_eq!(item.note, expected.note, "{name}: note");
        assert_eq!(item.start, expected.start, "{name}: start");
        assert_eq!(item.tz, expected.tz, "{name}: tz");
        assert_eq!(item.duration, expected.duration, "{name}: duration");
        assert_eq!(item.location, expected.location, "{name}: location");
        assert_eq!(item.changed, expected.changed, "{name}: changed");
        assert_eq!(
            item.start_instant(&case.zone),
            expected.start_instant,
            "{name}: start instant"
        );
        let due: Vec<(String, i64)> = item
            .due(&case.zone)
            .into_iter()
            .map(|due| (due.id, due.at))
            .collect();
        let wanted: Vec<(String, i64)> = expected
            .reminders
            .iter()
            .filter_map(|due| Some((due.id.clone(), due.at?)))
            .collect();
        assert_eq!(due, wanted, "{name}: reminders");
        assert_eq!(item.when_line(), expected.line, "{name}: line");
    }
}

/// The cases marked `inbox` are items as the node writes them. The
/// client's test of the same file reads them, so what is written here is
/// what the client reads.
#[test]
fn the_inbox_writes_items_the_client_reads() {
    let fixtures = fixtures();
    let mut seen = 0;
    for case in &fixtures.cases {
        let Some(posted) = &case.inbox else {
            continue;
        };
        seen += 1;
        let name = &case.name;
        let files: Vec<Picture> = posted
            .files
            .iter()
            .map(|file| Picture {
                attachment: file.attachment.clone(),
                name: file.name.clone(),
            })
            .collect();
        let content = item_document(&posted.text, &files).expect("the text");
        let mut text = BootstrapDocument::new();
        text.consume(content.as_op()).expect("content");
        // The elements and the text; the fixtures hold no annotations.
        assert_eq!(
            XmlFragment::from_initialization(&content),
            XmlFragment::from_initialization(
                &document(case.text.as_deref().expect("text")).as_operation()
            ),
            "{name}: text"
        );
        let mut fields = StandaloneDocument::default();
        fields
            .mutable()
            .append_xml(&item_fields(&posted.id).expect("the fields"))
            .expect("fields");
        assert_eq!(
            fields.document().to_xml_string(),
            document(case.fields.as_deref().expect("fields")).to_xml_string(),
            "{name}: fields"
        );
        // And the node reads back what it wrote.
        let item = read_item_from(Some(fields.document()), Some(&text), case.text_time)
            .unwrap_or_else(|| panic!("{name}: an item"));
        let expected = case.expect.as_ref().expect("an item");
        assert_eq!(item.id, posted.id, "{name}: id");
        assert_eq!(item.title, expected.title, "{name}: title");
        assert_eq!(item.note, expected.note, "{name}: note");
        assert!(item.reminders.is_empty() && item.start.is_none(), "{name}");
        // The first line is marked as the wave's title.
        assert_eq!(
            resonator_model::conversation::title::extract_title(&text),
            expected.title,
            "{name}: wave title"
        );
    }
    assert!(seen >= 3, "the test file lost its inbox cases");
}

#[test]
fn calendar_files_are_the_bytes_the_client_writes() {
    let fixtures = fixtures();
    assert!(!fixtures.calendars.is_empty());
    for wanted in &fixtures.calendars {
        let events: Vec<Event> = wanted
            .cases
            .iter()
            .filter_map(|name| {
                let case = fixtures
                    .cases
                    .iter()
                    .find(|case| case.name == *name)
                    .unwrap_or_else(|| panic!("no case {name}"));
                let url = format!("{}/waveref/{}", wanted.origin, case.wave_id);
                Event::of(&read(case)?, &case.zone, Some(url))
            })
            .collect();
        assert_eq!(
            calendar(&wanted.calendar_name, &events, wanted.now),
            wanted.ics,
            "{}",
            wanted.name
        );
    }
}

/// The client makes the same tags (`reminderTag`), so that its own ring
/// and the node's notice and push of one reminder show as one.
#[test]
fn reminder_tags_are_those_of_the_shared_file() {
    let fixtures = fixtures();
    assert!(fixtures.tags.len() >= 6);
    for case in &fixtures.tags {
        let tag = super::job::tag(&case.wave_id, case.at);
        assert_eq!(tag, case.tag, "{}", case.name);
        assert!(tag.len() <= crate::web_push::MAX_TAG_BYTES, "{}", case.name);
    }
    // Both kinds are in the file: kept as it is, and with a hash.
    let kept = |case: &&Tag| case.tag.starts_with(&case.wave_id);
    assert!(fixtures.tags.iter().any(|case| kept(&case)));
    assert!(fixtures.tags.iter().any(|case| !kept(&case)));
}

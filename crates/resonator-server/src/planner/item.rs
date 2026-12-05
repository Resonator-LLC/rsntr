//! Reading a planner item out of its wave. Mirrors, for what reminders and
//! the calendar file need, `client/src/planner/sync/fields.ts`,
//! `sync/read.ts`, `model/doc.ts` and `model/item.ts`.
//!
//! An item is a wave. Its text is the root blip: the first line is the
//! title, the rest the note. Its fields are in the document `planator` of
//! the root wavelet, one `<f k="name" j="json value" t="ms"/>` element
//! each. All of this is shared by everyone on the wave. What an account
//! keeps for itself (the place in the notes tree, in its user-data
//! wavelet) is not read here: neither reminders nor the calendar need it.

use std::collections::HashMap;

use resonator_model::conversation::{Conversation, blips};
use resonator_model::data::WaveletData;
use resonator_model::doc::DocView;
use resonator_model::docop::BootstrapDocument;
use serde_json::Value;

use super::dates;

/// The id of the document that holds an item's fields.
pub const FIELDS_DOC: &str = "planator";

/// Between the parts of a summary line: a middle dot with a space on each
/// side.
pub const SEPARATOR: &str = " \u{b7} ";

/// The fields everyone on the wave shares (`SHARED` in `fields.ts`).
const SHARED: [&str; 8] = [
    "folder",
    "start",
    "tz",
    "duration",
    "location",
    "todo",
    "reminders",
    "participants",
];

/// A reminder as the item stores it.
#[derive(Debug, Clone, PartialEq)]
pub enum Reminder {
    /// Minutes before the start; negative is after it.
    Before(f64),
    /// A wall-clock time of its own.
    At(String),
}

impl Reminder {
    /// A name for the reminder that stays the same while its value does:
    /// `m30` for 30 minutes before, `w2026-11-27T09:00` for a time.
    pub fn id(&self) -> String {
        match self {
            Reminder::Before(minutes) => format!("m{}", dates::number(*minutes)),
            Reminder::At(wall) => format!("w{wall}"),
        }
    }
}

/// When a reminder rings.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Due {
    /// [`Reminder::id`].
    pub id: String,
    /// Milliseconds since the epoch.
    pub at: i64,
}

/// What the node reads of an item.
#[derive(Debug, Clone, PartialEq)]
pub struct Item {
    pub id: String,
    pub title: String,
    pub note: String,
    /// A wall-clock time. A stored start that is not one reads as none.
    pub start: Option<String>,
    /// The zone the start and the wall-clock reminders are written in.
    pub tz: Option<String>,
    /// Minutes.
    pub duration: Option<f64>,
    /// The text of the place.
    pub location: Option<String>,
    /// Marked as something to do.
    pub todo: bool,
    /// A folder of the Files projection: its attachments are its files.
    pub folder: bool,
    pub reminders: Vec<Reminder>,
    /// When the item last changed, ms: the latest of when it was made,
    /// when its text changed and when a shared field was written.
    pub changed: i64,
}

struct Field {
    time: f64,
    value: Value,
}

struct Stored {
    id: Option<String>,
    fields: HashMap<&'static str, Field>,
}

/// A `t` attribute as a number; anything else is 0.
fn time(text: Option<&str>) -> f64 {
    text.and_then(|text| text.trim().parse::<f64>().ok())
        .filter(|time| time.is_finite())
        .unwrap_or(0.0)
}

/// The fields of the `planator` document (`readFields`). Of two elements
/// for one field the later one counts. Elements that are not fields, or
/// whose value is not JSON, are skipped.
fn read_fields(doc: Option<&BootstrapDocument>) -> Stored {
    let mut out = Stored {
        id: None,
        fields: HashMap::new(),
    };
    let Some(doc) = doc else {
        return out;
    };
    let view = DocView::new(doc);
    for node in view.child_elements(view.root()) {
        if !view.has_tag(node, "f") {
            continue;
        }
        let Ok(value) = serde_json::from_str::<Value>(view.attribute(node, "j").unwrap_or("null"))
        else {
            continue;
        };
        let Some(key) = view.attribute(node, "k") else {
            continue;
        };
        if key == "id" {
            if let Value::String(id) = value {
                out.id = Some(id);
            }
        } else if let Some(known) = SHARED.iter().find(|known| **known == key) {
            out.fields.insert(
                known,
                Field {
                    time: time(view.attribute(node, "t")),
                    value,
                },
            );
        }
    }
    out
}

/// The title and the note of an item's text (`readDoc`): the lines of
/// the body, the first being the title. Empty lines at the end are
/// dropped.
pub fn read_text(doc: &BootstrapDocument) -> (String, String) {
    let view = DocView::new(doc);
    let mut lines: Vec<String> = Vec::new();
    if let Some(body) = blips::body(&view) {
        for node in view.children(body) {
            if view.is_element(*node) && view.has_tag(*node, "line") {
                lines.push(String::new());
            } else if let Some(text) = view.text(*node) {
                match lines.last_mut() {
                    Some(line) => line.push_str(text),
                    None => lines.push(text.to_owned()),
                }
            }
        }
    }
    while lines.len() > 1 && lines.last().is_some_and(|line| line.trim().is_empty()) {
        lines.pop();
    }
    let mut lines = lines.into_iter();
    let title = lines.next().unwrap_or_default();
    (title, lines.collect::<Vec<_>>().join("\n"))
}

/// When an item was made, from its id (`idTime`): the first eight
/// characters are the time in base 36. 0 if they are not.
fn id_time(id: &str) -> i64 {
    let mut time: i64 = 0;
    for digit in id.chars().take(8).map_while(|c| c.to_digit(36)) {
        time = time * 36 + i64::from(digit);
    }
    time
}

fn text(value: Option<&Value>) -> Option<String> {
    match value {
        Some(Value::String(text)) if !text.is_empty() => Some(text.clone()),
        _ => None,
    }
}

fn reminders(value: Option<&Value>) -> Vec<Reminder> {
    let Some(Value::Array(list)) = value else {
        return Vec::new();
    };
    list.iter()
        .filter_map(|entry| match entry {
            Value::String(wall) => Some(Reminder::At(wall.clone())),
            Value::Number(number) => number.as_f64().map(Reminder::Before),
            _ => None,
        })
        .collect()
}

/// An item from its two documents (`readItem`): the `planator` document
/// of the root wavelet and the root blip with the time it last changed.
/// `None` if this is not an item: no id in the fields, or no root blip.
pub fn read_item_from(
    fields: Option<&BootstrapDocument>,
    text_doc: Option<&BootstrapDocument>,
    text_time: i64,
) -> Option<Item> {
    let stored = read_fields(fields);
    let id = stored.id.filter(|id| !id.is_empty())?;
    let (title, note) = read_text(text_doc?);
    let value = |key: &str| stored.fields.get(key).map(|field| &field.value);
    let mut changed = id_time(&id).max(text_time.max(0));
    for field in stored.fields.values() {
        if field.time > 0.0 {
            changed = changed.max(field.time as i64);
        }
    }
    let location = match value("location") {
        Some(Value::Object(place)) => match place.get("text") {
            Some(Value::String(text)) if !text.is_empty() => Some(text.clone()),
            _ => None,
        },
        _ => None,
    };
    Some(Item {
        id,
        title,
        note,
        start: text(value("start")).filter(|start| dates::valid_wall(start)),
        tz: text(value("tz")),
        duration: value("duration").and_then(Value::as_f64),
        location,
        todo: value("todo") == Some(&Value::Bool(true)),
        folder: value("folder") == Some(&Value::Bool(true)),
        reminders: reminders(value("reminders")),
        changed,
    })
}

/// The item a root wavelet is, if it is one.
pub fn read_item(root: &WaveletData) -> Option<Item> {
    let conversation = Conversation::read(root)?;
    let blip = root.document(conversation.root_thread().first_blip()?.id())?;
    read_item_from(
        root.document(FIELDS_DOC).map(|doc| doc.content()),
        Some(blip.content()),
        blip.last_modified_time(),
    )
}

impl Item {
    /// The zone the item's times are in: its own, or `fallback` for an
    /// item that names none.
    fn zone<'a>(&'a self, fallback: &'a str) -> &'a str {
        self.tz.as_deref().unwrap_or(fallback)
    }

    /// The moment the item starts (`startInstant`).
    pub fn start_instant(&self, fallback_zone: &str) -> Option<i64> {
        dates::instant(self.start.as_deref()?, self.zone(fallback_zone))
    }

    /// When the item's reminders ring (`reminderInstants`), in the order
    /// they are stored. A reminder with nothing to count from, or whose
    /// time is not a wall-clock time, is left out; so is the second of
    /// two with the same id.
    pub fn due(&self, fallback_zone: &str) -> Vec<Due> {
        let mut out: Vec<Due> = Vec::new();
        for reminder in &self.reminders {
            let at = match reminder {
                Reminder::At(wall) => dates::instant(wall, self.zone(fallback_zone)),
                Reminder::Before(minutes) => self
                    .start_instant(fallback_zone)
                    .map(|start| start as f64 - minutes * 60_000.0)
                    .filter(|at| at.is_finite() && at.abs() < 8.64e15)
                    .map(|at| at.round() as i64),
            };
            let id = reminder.id();
            if let Some(at) = at
                && !out.iter().any(|due| due.id == id)
            {
                out.push(Due { id, at });
            }
        }
        out
    }

    /// The line a reminder shows under the title: when and where, such
    /// as `Fri 2026-11-27 18:00, 1 h (Asia/Yerevan) . Cafe X` with a
    /// middle dot. It is the client's summary line without "To do" and
    /// without the people. Empty for an item with no date and no place.
    pub fn when_line(&self) -> String {
        let mut parts = Vec::new();
        if let Some(start) = &self.start
            && let Some(mut when) = dates::format_when(start, self.duration)
        {
            if !dates::is_all_day(start)
                && let Some(tz) = &self.tz
            {
                when.push_str(&format!(" ({tz})"));
            }
            parts.push(when);
        }
        if let Some(location) = &self.location {
            parts.push(location.clone());
        }
        parts.join(SEPARATOR)
    }
}

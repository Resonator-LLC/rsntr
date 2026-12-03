//! Dated items as an iCalendar file (RFC 5545), for calendars that
//! subscribe to an address. Mirrors `client/src/planner/model/ics.ts`:
//! the same events give the same bytes.

use super::dates;
use super::item::Item;

/// One entry of the calendar file.
#[derive(Debug, Clone, PartialEq)]
pub struct Event {
    /// The same for an item as long as it lives, so a calendar updates it
    /// in place.
    pub uid: String,
    pub title: String,
    pub note: String,
    /// A wall-clock time; an event whose start is not one is left out.
    pub start: String,
    pub tz: Option<String>,
    /// Minutes.
    pub duration: Option<f64>,
    pub location: Option<String>,
    /// Where the item opens.
    pub url: Option<String>,
    /// When it last changed, ms.
    pub changed: i64,
}

impl Event {
    /// The event of a dated item; `None` for an item with no date. An
    /// item that names no zone is taken to be in `fallback_zone`.
    pub fn of(item: &Item, fallback_zone: &str, url: Option<String>) -> Option<Event> {
        Some(Event {
            uid: item.id.clone(),
            title: item.title.clone(),
            note: item.note.clone(),
            start: item.start.clone()?,
            tz: Some(item.tz.clone().unwrap_or_else(|| fallback_zone.to_owned())),
            duration: item.duration,
            location: item.location.clone(),
            url,
            changed: item.changed,
        })
    }
}

/// A timed item with no length takes this much room in a calendar,
/// minutes.
const DEFAULT_LENGTH: f64 = 30.0;

/// Text as a value of the format (RFC 5545, 3.3.11): backslash,
/// semicolon, comma and line end are escaped.
fn text(value: &str) -> String {
    value
        .replace('\\', "\\\\")
        .replace(';', "\\;")
        .replace(',', "\\,")
        .replace("\r\n", "\\n")
        .replace('\n', "\\n")
}

/// No line longer than 75 bytes: the rest goes on lines that start with
/// a space. Never cuts inside a character.
fn fold(line: &str, out: &mut Vec<String>) {
    let first = out.len();
    let mut part = String::new();
    for character in line.chars() {
        let limit = if out.len() == first { 75 } else { 74 };
        if part.len() + character.len_utf8() > limit {
            let done = std::mem::take(&mut part);
            out.push(if out.len() == first {
                done
            } else {
                format!(" {done}")
            });
        }
        part.push(character);
    }
    out.push(if out.len() == first {
        part
    } else {
        format!(" {part}")
    });
}

/// The calendar file of `events`, named `name`, stamped `now` (ms).
/// Events are in the order of their starts.
pub fn calendar(name: &str, events: &[Event], now: i64) -> String {
    let mut lines: Vec<String> = [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:-//Resonator//Planator//EN",
        "CALSCALE:GREGORIAN",
        "METHOD:PUBLISH",
    ]
    .map(str::to_owned)
    .to_vec();
    lines.push(format!("X-WR-CALNAME:{}", text(name)));
    let mut sorted: Vec<&Event> = events.iter().collect();
    sorted
        .sort_by(|a, b| utf16_order(&a.start, &b.start).then_with(|| utf16_order(&a.uid, &b.uid)));
    for event in sorted {
        let times = if dates::is_all_day(&event.start) {
            // A whole day, the same day wherever it is looked at.
            let day = dates::day_of(&event.start);
            let Some(next) = dates::add_days(day, 1) else {
                continue;
            };
            [
                format!("DTSTART;VALUE=DATE:{}", day.replace('-', "")),
                format!("DTEND;VALUE=DATE:{}", next.replace('-', "")),
            ]
        } else {
            // A moment: written in UTC, every calendar shows it in its
            // own zone.
            let Some(at) = dates::instant(&event.start, event.tz.as_deref().unwrap_or("UTC"))
            else {
                continue;
            };
            let length = event.duration.unwrap_or(DEFAULT_LENGTH) * 60_000.0;
            let end = (at as f64 + length).floor() as i64;
            [
                format!("DTSTART:{}", dates::utc_stamp(at)),
                format!("DTEND:{}", dates::utc_stamp(end)),
            ]
        };
        lines.push("BEGIN:VEVENT".to_owned());
        lines.push(format!("UID:{}@planator", text(&event.uid)));
        lines.push(format!("DTSTAMP:{}", dates::utc_stamp(now)));
        lines.push(format!("LAST-MODIFIED:{}", dates::utc_stamp(event.changed)));
        lines.extend(times);
        let title = if event.title.is_empty() {
            "Untitled"
        } else {
            &event.title
        };
        lines.push(format!("SUMMARY:{}", text(title)));
        let about = [Some(&event.note), event.url.as_ref()]
            .into_iter()
            .flatten()
            .filter(|part| !part.is_empty())
            .map(String::as_str)
            .collect::<Vec<_>>()
            .join("\n\n");
        if !about.is_empty() {
            lines.push(format!("DESCRIPTION:{}", text(&about)));
        }
        if let Some(location) = event.location.as_ref().filter(|l| !l.is_empty()) {
            lines.push(format!("LOCATION:{}", text(location)));
        }
        if let Some(url) = event.url.as_ref().filter(|url| !url.is_empty()) {
            lines.push(format!("URL:{url}"));
        }
        lines.push("END:VEVENT".to_owned());
    }
    lines.push("END:VCALENDAR".to_owned());
    let mut folded = Vec::new();
    for line in &lines {
        fold(line, &mut folded);
    }
    folded.join("\r\n") + "\r\n"
}

/// The order of two strings by UTF-16 code units. The client sorts with
/// `localeCompare`; for the ASCII that starts and ids are, this is the
/// same order.
fn utf16_order(a: &str, b: &str) -> std::cmp::Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event() -> Event {
        Event {
            uid: "item1".to_owned(),
            title: "Dinner".to_owned(),
            note: String::new(),
            start: "2026-11-27T18:00".to_owned(),
            tz: Some("Asia/Yerevan".to_owned()),
            duration: None,
            location: None,
            url: None,
            changed: 1_795_161_600_000,
        }
    }

    const NOW: i64 = 1_795_773_600_000;

    #[test]
    fn a_timed_item_is_a_moment_in_utc() {
        let ics = calendar(
            "Planator",
            &[Event {
                duration: Some(90.0),
                location: Some("Cafe X".to_owned()),
                ..event()
            }],
            NOW,
        );
        assert_eq!(
            ics.split("\r\n").collect::<Vec<_>>(),
            [
                "BEGIN:VCALENDAR",
                "VERSION:2.0",
                "PRODID:-//Resonator//Planator//EN",
                "CALSCALE:GREGORIAN",
                "METHOD:PUBLISH",
                "X-WR-CALNAME:Planator",
                "BEGIN:VEVENT",
                "UID:item1@planator",
                "DTSTAMP:20261127T100000Z",
                "LAST-MODIFIED:20261120T080000Z",
                "DTSTART:20261127T140000Z",
                "DTEND:20261127T153000Z",
                "SUMMARY:Dinner",
                "LOCATION:Cafe X",
                "END:VEVENT",
                "END:VCALENDAR",
                "",
            ]
        );
    }

    #[test]
    fn a_whole_day_ends_the_next_day_and_no_length_is_half_an_hour() {
        let ics = calendar("P", &[event()], NOW);
        assert!(ics.contains("DTSTART:20261127T140000Z\r\nDTEND:20261127T143000Z"));
        let day = Event {
            start: "2026-12-31".to_owned(),
            ..event()
        };
        let ics = calendar("P", &[day], NOW);
        assert!(ics.contains("DTSTART;VALUE=DATE:20261231\r\nDTEND;VALUE=DATE:20270101"));
    }

    #[test]
    fn text_is_escaped_and_long_lines_are_folded() {
        let wordy = Event {
            title: "Wine; bread, cheese \\ more".to_owned(),
            note: "line one\nline two\r\nline three".to_owned(),
            url: Some("https://example.com/waveref/example.com/w+x".to_owned()),
            ..event()
        };
        let ics = calendar("P", &[wordy], NOW);
        assert!(ics.contains("SUMMARY:Wine\\; bread\\, cheese \\\\ more\r\n"));
        assert!(ics.replace("\r\n ", "").contains(
            "DESCRIPTION:line one\\nline two\\nline three\\n\\nhttps://example.com/waveref/example.com/w+x\r\n"
        ));
        assert!(ics.contains("URL:https://example.com/waveref/example.com/w+x\r\n"));
        let long = Event {
            note: "\u{535}\u{580}\u{565}\u{56f}\u{578}\u{575}\u{561}\u{576} ".repeat(12),
            ..event()
        };
        let ics = calendar("P", &[long], NOW);
        for line in ics.split("\r\n") {
            assert!(line.len() <= 75, "{line}");
        }
        let unfolded = ics.replace("\r\n ", "");
        assert!(
            unfolded
                .contains(&"\u{535}\u{580}\u{565}\u{56f}\u{578}\u{575}\u{561}\u{576} ".repeat(12))
        );
    }

    #[test]
    fn events_are_in_the_order_of_their_starts_and_bad_starts_are_left_out() {
        let events = [
            Event {
                uid: "b".to_owned(),
                start: "2026-12-01".to_owned(),
                ..event()
            },
            Event {
                uid: "a".to_owned(),
                start: "2026-12-01".to_owned(),
                ..event()
            },
            Event {
                uid: "c".to_owned(),
                start: "2026-11-01T09:00".to_owned(),
                ..event()
            },
            Event {
                uid: "bad".to_owned(),
                start: "some day".to_owned(),
                ..event()
            },
        ];
        let ics = calendar("P", &events, NOW);
        let uids: Vec<&str> = ics
            .split("\r\n")
            .filter_map(|line| line.strip_prefix("UID:"))
            .collect();
        assert_eq!(uids, ["c@planator", "a@planator", "b@planator"]);
    }
}

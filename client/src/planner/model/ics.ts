// Dated items as an iCalendar file (RFC 5545), for calendars that subscribe
// to an address, Google Calendar among them.
import { addDays, dayOf, instant, isAllDay } from "./dates";

export interface Event {
  // the same for an item as long as it lives, so a calendar updates it in place
  uid: string;
  title: string;
  note: string;
  start: string;
  tz?: string;
  // minutes
  duration?: number;
  location?: string;
  // where the item opens
  url?: string;
  // when it last changed, ms
  changed: number;
}

// a timed item with no length takes this much room in a calendar, minutes
const DEFAULT_LENGTH = 30;

const pad = (n: number) => String(n).padStart(2, "0");

function utc(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
}

const text = (s: string) =>
  s.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");

// no line longer than 75 bytes: the rest goes on lines that start with a space
function fold(line: string): string[] {
  const out: string[] = [];
  let part = "";
  let size = 0;
  for (const ch of line) {
    const n = new TextEncoder().encode(ch).length;
    if (size + n > (out.length === 0 ? 75 : 74)) {
      out.push(out.length === 0 ? part : ` ${part}`);
      part = "";
      size = 0;
    }
    part += ch;
    size += n;
  }
  out.push(out.length === 0 ? part : ` ${part}`);
  return out;
}

export function calendar(name: string, events: Event[], now = Date.now()): string {
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Resonator//Planator//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    `X-WR-CALNAME:${text(name)}`,
  ];
  for (const e of [...events].sort(
    (a, b) => a.start.localeCompare(b.start) || a.uid.localeCompare(b.uid),
  )) {
    lines.push(
      "BEGIN:VEVENT",
      `UID:${text(e.uid)}@planator`,
      `DTSTAMP:${utc(now)}`,
      `LAST-MODIFIED:${utc(e.changed)}`,
    );
    if (isAllDay(e.start)) {
      // a whole day, the same day wherever it is looked at
      const day = dayOf(e.start);
      lines.push(
        `DTSTART;VALUE=DATE:${day.replace(/-/g, "")}`,
        `DTEND;VALUE=DATE:${addDays(day, 1).replace(/-/g, "")}`,
      );
    } else {
      // a moment: written in UTC, every calendar shows it in its own zone
      const at = instant(e.start, e.tz ?? "UTC");
      lines.push(`DTSTART:${utc(at)}`, `DTEND:${utc(at + (e.duration ?? DEFAULT_LENGTH) * 60000)}`);
    }
    lines.push(`SUMMARY:${text(e.title || "Untitled")}`);
    const about = [e.note, e.url].filter(Boolean).join("\n\n");
    if (about) lines.push(`DESCRIPTION:${text(about)}`);
    if (e.location) lines.push(`LOCATION:${text(e.location)}`);
    if (e.url) lines.push(`URL:${e.url}`);
    lines.push("END:VEVENT");
  }
  lines.push("END:VCALENDAR");
  return lines.flatMap(fold).join("\r\n") + "\r\n";
}

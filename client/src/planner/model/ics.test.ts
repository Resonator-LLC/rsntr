import { describe, expect, it } from "vitest";
import { calendar, type Event } from "./ics";

const event = (over: Partial<Event> = {}): Event => ({
  uid: "item1",
  title: "Dinner",
  note: "",
  start: "2026-11-27T18:00",
  tz: "Asia/Yerevan",
  changed: Date.UTC(2026, 10, 20, 8, 0),
  ...over,
});
const NOW = Date.UTC(2026, 10, 27, 10, 0);

describe("the calendar file", () => {
  it("writes a timed item as a moment, in UTC", () => {
    const ics = calendar("Planator", [event({ duration: 90, location: "Cafe X" })], NOW);
    expect(ics.split("\r\n")).toEqual([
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
    ]);
  });

  it("gives a timed item with no length half an hour", () => {
    expect(calendar("P", [event()], NOW)).toContain(
      "DTSTART:20261127T140000Z\r\nDTEND:20261127T143000Z",
    );
  });

  it("writes a whole day as a date, ending the next day", () => {
    const ics = calendar("P", [event({ start: "2026-12-31" })], NOW);
    expect(ics).toContain("DTSTART;VALUE=DATE:20261231\r\nDTEND;VALUE=DATE:20270101");
  });

  it("escapes what the format reserves, and carries the note and the link", () => {
    const ics = calendar(
      "P",
      [
        event({
          title: "Wine; bread, cheese",
          note: "line one\nline two",
          location: "Abovyan 1; back room \\ yard",
          url: "https://rsntr.net/planator/#wave=x",
        }),
      ],
      NOW,
    );
    expect(ics).toContain("SUMMARY:Wine\\; bread\\, cheese\r\n");
    expect(ics).toContain("LOCATION:Abovyan 1\\; back room \\\\ yard\r\n");
    expect(ics).toContain(
      "DESCRIPTION:line one\\nline two\\n\\nhttps://rsntr.net/planator/#wave=x",
    );
    expect(ics).toContain("URL:https://rsntr.net/planator/#wave=x");
  });

  it("folds long lines at 75 bytes, never inside a character", () => {
    const ics = calendar(
      "P",
      [
        event({
          note: "Երեկոյան ընթրիք Աննայի հետ, բերել գինի և հաց, հանդիպում կայարանում ժամը վեցին",
        }),
      ],
      NOW,
    );
    const lines = ics.split("\r\n");
    for (const line of lines) expect(new TextEncoder().encode(line).length).toBeLessThanOrEqual(75);
    const joined = lines.join("\n").replace(/\n /g, "");
    expect(joined).toContain(
      "DESCRIPTION:Երեկոյան ընթրիք Աննայի հետ\\, բերել գինի և հաց\\, հանդիպում կայարանում ժամը վեցին",
    );
  });

  it("lists items in order of their start", () => {
    const ics = calendar(
      "P",
      [
        event({ uid: "b", title: "Second", start: "2026-12-02" }),
        event({ uid: "a", title: "First", start: "2026-12-01T09:00" }),
      ],
      NOW,
    );
    expect(ics.indexOf("SUMMARY:First")).toBeLessThan(ics.indexOf("SUMMARY:Second"));
    expect(calendar("P", [], NOW)).toBe(
      "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Resonator//Planator//EN\r\nCALSCALE:GREGORIAN\r\nMETHOD:PUBLISH\r\nX-WR-CALNAME:P\r\nEND:VCALENDAR\r\n",
    );
  });
});

import { describe, expect, it } from "vitest";
import {
  addDays,
  addMonths,
  daysFrom,
  formatDuration,
  monthDays,
  weekStart,
  formatStamp,
  formatWhen,
  instant,
  monthGrid,
  parseTime,
  quickDate,
  shownStart,
  storedWall,
  validWall,
  wallIn,
} from "./dates";
import {
  changedAt,
  idTime,
  matches,
  newId,
  newItem,
  person,
  reminderInstants,
  setField,
  summary,
} from "./item";

describe("dates", () => {
  it("finds the moment of a wall-clock time in a zone", () => {
    expect(instant("2026-11-27T18:00", "Asia/Yerevan")).toBe(Date.UTC(2026, 10, 27, 14, 0));
    expect(instant("2026-07-01T09:30", "Europe/Berlin")).toBe(Date.UTC(2026, 6, 1, 7, 30));
    expect(instant("2026-01-01T09:30", "Europe/Berlin")).toBe(Date.UTC(2026, 0, 1, 8, 30));
    expect(instant("2026-11-27", "UTC")).toBe(Date.UTC(2026, 10, 27));
  });

  it("is right on both sides of a clock change", () => {
    // Berlin goes back an hour on 2026-10-25 at 03:00
    expect(instant("2026-10-25T01:30", "Europe/Berlin")).toBe(Date.UTC(2026, 9, 24, 23, 30));
    expect(instant("2026-10-25T04:00", "Europe/Berlin")).toBe(Date.UTC(2026, 9, 25, 3, 0));
  });

  it("goes back from a moment to wall-clock time", () => {
    expect(wallIn(Date.UTC(2026, 10, 27, 14, 0), "Asia/Yerevan")).toBe("2026-11-27T18:00");
    expect(shownStart("2026-11-27T18:00", "Asia/Yerevan", "Europe/Berlin")).toBe(
      "2026-11-27T15:00",
    );
    expect(shownStart("2026-11-27", "Asia/Yerevan", "Europe/Berlin")).toBe("2026-11-27");
  });

  it("stores local edits in the item's zone using the offset on the edited day", () => {
    const berlin = "Europe/Berlin";
    const yerevan = "Asia/Yerevan";
    for (const [local, stored] of [
      ["2026-12-04T15:00", "2026-12-04T12:00"],
      ["2026-01-01T01:30", "2025-12-31T22:30"],
      ["2026-03-28T15:00", "2026-03-28T12:00"],
      ["2026-03-29T15:00", "2026-03-29T13:00"],
      ["2026-12-04", "2026-12-04"],
    ] as const) {
      expect(storedWall(local, berlin, yerevan)).toBe(stored);
      expect(shownStart(stored, berlin, yerevan)).toBe(local);
      expect(storedWall(stored, yerevan, berlin)).toBe(local);
    }
    expect(storedWall("2026-12-04T15:00", undefined, yerevan)).toBe("2026-12-04T15:00");
  });

  it("lays out a month from Monday", () => {
    const grid = monthGrid(2026, 11);
    expect(grid).toHaveLength(42);
    expect(grid[0]).toBe("2026-10-26");
    expect(grid[6]).toBe("2026-11-01");
    expect(grid[41]).toBe("2026-12-06");
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
  });

  it("finds weeks and steps through months", () => {
    expect(weekStart("2026-11-27")).toBe("2026-11-23");
    expect(weekStart("2026-11-23")).toBe("2026-11-23");
    expect(weekStart("2026-11-29")).toBe("2026-11-23");
    expect(daysFrom("2026-12-30", 4)).toEqual([
      "2026-12-30",
      "2026-12-31",
      "2027-01-01",
      "2027-01-02",
    ]);
    expect(addMonths("2026-11-27", 1)).toBe("2026-12-27");
    expect(addMonths("2026-01-31", 1)).toBe("2026-02-28");
    expect(addMonths("2026-01-15", -2)).toBe("2025-11-15");
    expect(addMonths("2026-11-27", 12)).toBe("2027-11-27");
    expect(monthDays(2028, 2)).toHaveLength(29);
  });

  it("writes dates and durations in words", () => {
    expect(formatWhen("2026-11-27T18:00", 60)).toBe("Fri 2026-11-27 18:00, 1 h");
    expect(formatWhen("2026-11-27")).toBe("Fri 2026-11-27");
    expect(formatStamp(Date.UTC(2026, 10, 27, 14, 5), "Asia/Yerevan")).toBe("2026-11-27 18:05");
    expect(formatDuration(90)).toBe("1 h 30 min");
    expect(formatDuration(2880)).toBe("2 d");
  });

  it("reads a typed time, 24 hours", () => {
    expect(parseTime("18:30")).toBe("18:30");
    expect(parseTime("1830")).toBe("18:30");
    expect(parseTime("9")).toBe("09:00");
    expect(parseTime("9:5")).toBeNull();
    expect(parseTime("25")).toBeNull();
    expect(parseTime("6 pm")).toBeNull();
  });

  it("gives the quick dates", () => {
    const at = (h: number, m: number) => new Date(2026, 10, 27, h, m);
    expect(quickDate("later", at(14, 0))).toBe("2026-11-27T17:00");
    expect(quickDate("later", at(14, 20))).toBe("2026-11-27T18:00");
    expect(quickDate("later", at(22, 30))).toBe("2026-11-27T23:00");
    expect(quickDate("tomorrow", at(14, 20))).toBe("2026-11-28");
    expect(quickDate("tomorrow", at(14, 20), "09:15")).toBe("2026-11-28T09:15");
    expect(quickDate("week", at(14, 20))).toBe("2026-12-04");
  });

  it("knows a real date from a wrong one", () => {
    expect(validWall("2026-02-28T23:59")).toBe(true);
    expect(validWall("2026-02-30")).toBe(false);
    expect(validWall("2026-11-27T25:00")).toBe(false);
    expect(validWall("tomorrow")).toBe(false);
  });
});

describe("items", () => {
  it("makes ids that sort by time", () => {
    const a = newId(1000);
    const b = newId(2000);
    expect(a < b).toBe(true);
    expect(idTime(b)).toBe(2000);
  });

  it("stamps a field only when it changes", () => {
    const item = newItem({ title: "Dinner" }, 1000);
    expect(item.times.title).toBe(1000);
    expect(setField(item, "title", "Dinner", 2000)).toBe(false);
    expect(item.times.title).toBe(1000);
    expect(setField(item, "title", "Lunch", 2000)).toBe(true);
    expect(item.times.title).toBe(2000);
    // a clock that went back still moves the stamp forward
    expect(setField(item, "title", "Tea", 500)).toBe(true);
    expect(item.times.title).toBe(2001);
    expect(changedAt(item)).toBe(2001);
  });

  it("clears a field", () => {
    const item = newItem({ start: "2026-11-27", tz: "UTC" }, 1000);
    setField(item, "start", undefined, 2000);
    expect("start" in item).toBe(false);
    expect(item.times.start).toBe(2000);
  });

  it("tells an address from a name", () => {
    expect(person(" Anna ")).toEqual({ text: "Anna" });
    expect(person("Bob@Rsntr.net")).toEqual({ text: "bob@rsntr.net", address: "bob@rsntr.net" });
    expect(person("anna @ home")).toEqual({ text: "anna @ home" });
  });

  it("works out when reminders ring", () => {
    const item = newItem({
      start: "2026-11-27T18:00",
      tz: "UTC",
      reminders: [10, 0, "2026-11-26T09:00"],
    });
    const start = Date.UTC(2026, 10, 27, 18, 0);
    expect(reminderInstants(item)).toEqual([start - 600000, start, Date.UTC(2026, 10, 26, 9, 0)]);
    // 09:00 on a whole day
    const day = newItem({ start: "2026-11-27", tz: "UTC", reminders: [-540] });
    expect(reminderInstants(day)).toEqual([Date.UTC(2026, 10, 27, 9, 0)]);
    // minutes before nothing is nothing, a time of its own still rings
    const note = newItem({ tz: "UTC", reminders: [10, "2026-11-26T09:00"] });
    expect(reminderInstants(note)).toEqual([Date.UTC(2026, 10, 26, 9, 0)]);
  });

  it("writes the line other Resonator clients see", () => {
    const item = newItem({
      title: "Dinner",
      start: "2026-11-27T18:00",
      tz: "Asia/Yerevan",
      duration: 60,
      location: { text: "Cafe X" },
      participants: [person("Anna"), person("bob@rsntr.net")],
    });
    expect(summary(item)).toBe(
      "Fri 2026-11-27 18:00, 1 h (Asia/Yerevan) · Cafe X · with Anna, bob@rsntr.net",
    );
    expect(summary(newItem({ title: "A thought" }))).toBe("");
    expect(summary(newItem({ title: "Tax return", todo: true }))).toBe("To do");
    expect(
      summary(newItem({ title: "Tax return", todo: true, start: "2026-11-27", tz: "UTC" })),
    ).toBe("To do · Fri 2026-11-27");
  });

  it("searches title, note, place and people", () => {
    const item = newItem({
      title: "Dinner",
      note: "bring wine",
      location: { text: "Cafe X" },
      participants: [person("Anna")],
    });
    expect(matches(item, "wine dinner")).toBe(true);
    expect(matches(item, "cafe anna")).toBe(true);
    expect(matches(item, "beer")).toBe(false);
    expect(matches(item, "  ")).toBe(true);
  });
});

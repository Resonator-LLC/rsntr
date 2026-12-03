import { describe, expect, test } from "vitest";

import { newItem, type Item } from "../../planner";
import {
  addWallMinutes,
  byDay,
  chosen,
  clockOf,
  column,
  inMonth,
  isSpan,
  minutesAt,
  moveByDays,
  moveSegment,
  openingMinutes,
  pathOf,
  placeOf,
  rangeOf,
  resizeTo,
  segmentsOf,
  shownDays,
  startFor,
  step,
  titleOf,
} from "./calendarModel";

const ZONE = "Asia/Yerevan";
let n = 0;
const item = (title: string, fields: Partial<Item> = {}): Item => newItem({ title, tz: ZONE, ...fields }, 1_000 + n++);

describe("the place in the route", () => {
  test("the path gives the span and the day; anything else is the month of today", () => {
    expect(placeOf(["week", "2026-12-03"], "2026-01-01")).toEqual({ span: "week", day: "2026-12-03" });
    expect(placeOf([], "2026-12-04")).toEqual({ span: "month", day: "2026-12-04" });
    expect(placeOf(["decade", "2026-12-03"], "2026-12-04")).toEqual({ span: "month", day: "2026-12-03" });
    expect(placeOf(["day", "2026-02-30"], "2026-12-04")).toEqual({ span: "day", day: "2026-12-04" });
    expect(placeOf(["day", "soon"], "2026-12-04")).toEqual({ span: "day", day: "2026-12-04" });
    expect(pathOf({ span: "year", day: "2026-12-03" })).toEqual(["year", "2026-12-03"]);
  });

  test("a step back or on is a day, a week, a month or a year", () => {
    expect(step({ span: "day", day: "2026-12-31" }, 1).day).toBe("2027-01-01");
    expect(step({ span: "week", day: "2026-12-03" }, -1).day).toBe("2026-11-26");
    expect(step({ span: "month", day: "2026-03-31" }, -1).day).toBe("2026-02-28");
    expect(step({ span: "year", day: "2026-12-03" }, 1)).toEqual({ span: "year", day: "2027-12-03" });
  });

  test("a path with no span shows the span last looked at", () => {
    expect(placeOf([], "2026-12-04", "week")).toEqual({ span: "week", day: "2026-12-04" });
    expect(placeOf([], "2026-12-04", null)).toEqual({ span: "month", day: "2026-12-04" });
    // what was kept is not a span any more: a month
    expect(placeOf([], "2026-12-04", "decade")).toEqual({ span: "month", day: "2026-12-04" });
    // the path's own span comes first
    expect(placeOf(["day"], "2026-12-04", "week")).toEqual({ span: "day", day: "2026-12-04" });
    expect(isSpan("ahead")).toBe(true);
    expect(isSpan("soon")).toBe(false);
    expect(isSpan(null)).toBe(false);
  });

  test("the week ahead is seven days from a day on, and a day chosen in it does not move it", () => {
    // a Thursday: the seven days start there, not on the Monday
    const ahead = placeOf(["ahead", "2026-12-03"], "2026-01-01");
    expect(ahead).toEqual({ span: "ahead", day: "2026-12-03" });
    expect(shownDays(ahead)).toEqual([
      "2026-12-03",
      "2026-12-04",
      "2026-12-05",
      "2026-12-06",
      "2026-12-07",
      "2026-12-08",
      "2026-12-09",
    ]);
    expect(titleOf(ahead)).toBe("2026-12-03 to 2026-12-09");
    // a day chosen in it: the same seven days, and the path says both
    const picked = chosen(ahead, "2026-12-05");
    expect(picked).toEqual({ span: "ahead", day: "2026-12-05", from: "2026-12-03" });
    expect(pathOf(picked)).toEqual(["ahead", "2026-12-05", "2026-12-03"]);
    expect(placeOf(pathOf(picked), "2026-01-01")).toEqual(picked);
    expect(shownDays(picked)).toEqual(shownDays(ahead));
    expect(titleOf(picked)).toBe("2026-12-03 to 2026-12-09");
    // the first day chosen again: the short path
    expect(pathOf(chosen(picked, "2026-12-03"))).toEqual(["ahead", "2026-12-03"]);
    // a day outside the seven starts seven new days
    expect(chosen(picked, "2026-12-20")).toEqual({ span: "ahead", day: "2026-12-20" });
    expect(chosen(picked, "2026-12-01")).toEqual({ span: "ahead", day: "2026-12-01" });
    // a step moves the seven days and the chosen day with them
    expect(step(ahead, 1)).toEqual({ span: "ahead", day: "2026-12-10" });
    expect(step(picked, -1)).toEqual({ span: "ahead", day: "2026-11-28", from: "2026-11-26" });
    // a first day the chosen day is not within seven days of is dropped
    expect(placeOf(["ahead", "2026-12-05", "2026-11-01"], "2026-01-01")).toEqual({ span: "ahead", day: "2026-12-05" });
    expect(placeOf(["ahead", "2026-12-05", "2026-12-09"], "2026-01-01")).toEqual({ span: "ahead", day: "2026-12-05" });
    expect(placeOf(["ahead", "2026-12-05", "soon"], "2026-01-01")).toEqual({ span: "ahead", day: "2026-12-05" });
    // in the other spans a chosen day is just the day
    expect(chosen({ span: "month", day: "2026-12-03" }, "2026-12-05")).toEqual({ span: "month", day: "2026-12-05" });
    expect(placeOf(["week", "2026-12-05", "2026-12-03"], "2026-01-01")).toEqual({ span: "week", day: "2026-12-05" });
  });

  test("the days shown and the heading", () => {
    expect(shownDays({ span: "day", day: "2026-12-03" })).toEqual(["2026-12-03"]);
    const week = shownDays({ span: "week", day: "2026-12-03" });
    expect([week[0], week[6]]).toEqual(["2026-11-30", "2026-12-06"]);
    const month = shownDays({ span: "month", day: "2026-12-03" });
    expect(month).toHaveLength(42);
    expect(month[0]).toBe("2026-11-30");
    expect(shownDays({ span: "year", day: "2026-12-03" })).toEqual([]);
    expect(titleOf({ span: "day", day: "2026-12-03" })).toBe("Thu 2026-12-03");
    expect(titleOf({ span: "week", day: "2026-12-03" })).toBe("2026-11-30 to 2026-12-06");
    expect(titleOf({ span: "month", day: "2026-12-03" })).toBe("December 2026");
    expect(titleOf({ span: "year", day: "2026-12-03" })).toBe("2026");
    expect(inMonth({ span: "month", day: "2026-12-03" }, "2026-11-30")).toBe(false);
    expect(inMonth({ span: "month", day: "2026-12-03" }, "2026-12-31")).toBe(true);
  });
});

describe("items on days", () => {
  test("a timed item is on its day, at its time and as long as it is", () => {
    const [s] = segmentsOf(item("Dinner", { start: "2026-12-03T18:00", duration: 90 }), ZONE);
    expect(s).toMatchObject({ day: "2026-12-03", whole: false, from: 18 * 60, to: 19 * 60 + 30, first: true, more: false, time: "18:00" });
  });

  test("a whole day, and whole days in a row", () => {
    const one = segmentsOf(item("Market", { start: "2026-12-12" }), ZONE);
    expect(one.map((s) => [s.day, s.whole, s.first, s.more])).toEqual([["2026-12-12", true, true, false]]);
    const three = segmentsOf(item("Trip", { start: "2026-12-30", duration: 3 * 1440 }), ZONE);
    expect(three.map((s) => [s.day, s.first, s.more])).toEqual([
      ["2026-12-30", true, true],
      ["2026-12-31", false, true],
      ["2027-01-01", false, false],
    ]);
  });

  test("a timed item past midnight is on both days; ending at midnight it is not", () => {
    const late = segmentsOf(item("Party", { start: "2026-12-31T22:00", duration: 4 * 60 }), ZONE);
    expect(late.map((s) => [s.day, s.from, s.to, s.time])).toEqual([
      ["2026-12-31", 22 * 60, 1440, "22:00"],
      ["2027-01-01", 0, 2 * 60, ""],
    ]);
    const toMidnight = segmentsOf(item("Shift", { start: "2026-12-03T20:00", duration: 4 * 60 }), ZONE);
    expect(toMidnight.map((s) => [s.day, s.from, s.to])).toEqual([["2026-12-03", 20 * 60, 1440]]);
  });

  test("a timed item of a day or more goes with the whole days", () => {
    const long = segmentsOf(item("Conference", { start: "2026-12-03T09:00", duration: 2 * 1440 }), ZONE);
    expect(long.map((s) => [s.day, s.whole, s.time])).toEqual([
      ["2026-12-03", true, "09:00"],
      ["2026-12-04", true, ""],
      ["2026-12-05", true, ""],
    ]);
  });

  test("a time is shown in the zone of the device; a whole day stays its day", () => {
    const [call] = segmentsOf(item("Call", { start: "2026-12-03T23:30" }), "Asia/Tokyo");
    expect([call!.day, call!.time]).toEqual(["2026-12-04", "04:30"]);
    const [day] = segmentsOf(item("Holiday", { start: "2026-12-03" }), "America/Los_Angeles");
    expect(day!.day).toBe("2026-12-03");
  });

  test("by day: whole days first, then by time; the filter words count", () => {
    const map = byDay(
      [
        item("Dinner", { start: "2026-12-03T18:00" }),
        item("Stand-up", { start: "2026-12-03T09:30" }),
        item("Holiday", { start: "2026-12-03" }),
        item("A note"),
      ],
      "",
      ZONE,
    );
    expect([...map.keys()]).toEqual(["2026-12-03"]);
    expect(map.get("2026-12-03")!.map((s) => s.item.title)).toEqual(["Holiday", "Stand-up", "Dinner"]);
    expect(byDay([item("Dinner", { start: "2026-12-03T18:00" })], "lunch", ZONE).size).toBe(0);
  });

  test("a column: whole days apart, overlapping times in lanes, short ones made readable", () => {
    const segments = byDay(
      [
        item("All day", { start: "2026-12-03" }),
        item("A", { start: "2026-12-03T09:00", duration: 60 }),
        item("B", { start: "2026-12-03T09:30", duration: 60 }),
        item("C", { start: "2026-12-03T12:00" }),
      ],
      "",
      ZONE,
    ).get("2026-12-03")!;
    const { whole, placed } = column(segments);
    expect(whole.map((s) => s.item.title)).toEqual(["All day"]);
    expect(placed.map((p) => [p.segment.item.title, p.lane, p.lanes, p.from, p.to])).toEqual([
      ["A", 0, 2, 540, 600],
      ["B", 1, 2, 570, 630],
      ["C", 0, 1, 720, 750],
    ]);
    expect(openingMinutes(placed, null)).toBe(7 * 60);
    expect(openingMinutes(placed, 6 * 60)).toBe(5 * 60);
    expect(openingMinutes([], null)).toBe(7 * 60);
  });
});

describe("pointing and moving", () => {
  test("a point on a column is a minute, snapped; a drag is a range", () => {
    expect(minutesAt(0, 960)).toBe(0);
    expect(minutesAt(480, 960)).toBe(12 * 60);
    expect(minutesAt(491, 960)).toBe(12 * 60 + 15);
    expect(minutesAt(2000, 960)).toBe(1440 - 15);
    expect(rangeOf(600, 540)).toEqual({ from: 540, to: 615 });
    expect(rangeOf(540, 540)).toEqual({ from: 540, to: 555 });
    expect(clockOf(9 * 60 + 5)).toBe("09:05");
    expect(addWallMinutes("2026-12-31T23:30", 45)).toBe("2027-01-01T00:15");
  });

  test("a move keeps the item's own zone", () => {
    const here = item("Here", { start: "2026-12-03T10:00" });
    expect(startFor(here, "2026-12-04T11:00", ZONE)).toBe("2026-12-04T11:00");
    const tokyo = item("There", { start: "2026-12-03T10:00", tz: "Asia/Tokyo" });
    // 11:00 in Yerevan is 16:00 in Tokyo
    expect(startFor(tokyo, "2026-12-04T11:00", ZONE)).toBe("2026-12-04T16:00");
    expect(startFor(tokyo, "2026-12-04", ZONE)).toBe("2026-12-04");
  });

  test("by whole days, in the month: the time stays", () => {
    expect(moveByDays(item("Dinner", { start: "2026-12-03T18:00" }), 2, ZONE)).toEqual({ start: "2026-12-05T18:00" });
    expect(moveByDays(item("Market", { start: "2026-12-12" }), -1, ZONE)).toEqual({ start: "2026-12-11" });
    expect(moveByDays(item("Dinner", { start: "2026-12-03T18:00" }), 0, ZONE)).toBeNull();
    expect(moveByDays(item("A note"), 1, ZONE)).toBeNull();
  });

  test("a segment in the hours moves to another day and time", () => {
    const dinner = item("Dinner", { start: "2026-12-03T18:00", duration: 60 });
    const [s] = segmentsOf(dinner, ZONE);
    expect(moveSegment(s!, "2026-12-04", 19 * 60 + 30, ZONE)).toEqual({ start: "2026-12-04T19:30" });
    expect(moveSegment(s!, "2026-12-03", 18 * 60, ZONE)).toBeNull();
    // the second part of a late thing moves all of it
    const party = item("Party", { start: "2026-12-31T22:00", duration: 4 * 60 });
    const [, second] = segmentsOf(party, ZONE);
    expect(moveSegment(second!, "2027-01-01", 60, ZONE)).toEqual({ start: "2026-12-31T23:00" });
  });

  test("a resize sets how long, at least a quarter of an hour", () => {
    const dinner = item("Dinner", { start: "2026-12-03T18:00", duration: 60 });
    const [s] = segmentsOf(dinner, ZONE);
    expect(resizeTo(s!, 20 * 60)).toEqual({ duration: 120 });
    expect(resizeTo(s!, 18 * 60)).toEqual({ duration: 15 });
    expect(resizeTo(s!, 19 * 60)).toBeNull();
    const party = item("Party", { start: "2026-12-31T22:00", duration: 4 * 60 });
    const [, second] = segmentsOf(party, ZONE);
    expect(resizeTo(second!, 3 * 60)).toEqual({ duration: 5 * 60 });
  });
});

import { describe, expect, test } from "vitest";

import { newItem, type Item } from "../../planner";
import { agendaDays, agendaTodos, nextToday, todaySummary } from "./agendaModel";

const ZONE = "Asia/Yerevan";
let n = 0;
const item = (title: string, fields: Partial<Item> = {}): Item => newItem({ title, tz: ZONE, ...fields }, 1_000 + n++);

describe("what the Agenda lists", () => {
  const dinner = item("Dinner", { start: "2026-12-04T18:00" });
  const dentist = item("Dentist", { start: "2026-12-04T09:30", todo: true });
  const holiday = item("Holiday", { start: "2026-12-05" });
  const taxes = item("Taxes", { todo: true });
  const note = item("A note");

  test("days: dated items by day, a whole day first, then by time", () => {
    const days = agendaDays([dinner, holiday, dentist, taxes, note], "", ZONE);
    expect(days.map((d) => [d.day, d.entries.map((e) => `${e.time} ${e.item.title}`)])).toEqual([
      ["2026-12-04", ["09:30 Dentist", "18:00 Dinner"]],
      ["2026-12-05", [" Holiday"]],
    ]);
  });

  test("days are shown in the zone of the device", () => {
    const late = item("Late call", { start: "2026-12-04T23:30" });
    const [day] = agendaDays([late], "", "Asia/Tokyo");
    expect(day).toMatchObject({ day: "2026-12-05" });
    expect(day!.entries[0]!.time).toBe("04:30");
  });

  test("the filter words narrow both lists", () => {
    expect(agendaDays([dinner, dentist, holiday], "din", ZONE).flatMap((d) => d.entries.map((e) => e.item.title))).toEqual([
      "Dinner",
    ]);
    expect(agendaTodos([dentist, taxes], "tax").map((i) => i.title)).toEqual(["Taxes"]);
  });

  test("todos: every item to do, with no day first, then by day", () => {
    const later = item("Renew passport", { todo: true, start: "2026-12-20" });
    expect(agendaTodos([later, dinner, dentist, taxes, note], "").map((i) => i.title)).toEqual([
      "Taxes",
      "Dentist",
      "Renew passport",
    ]);
  });

  test("what is next today, and the words for today", () => {
    const [today] = agendaDays([dinner, dentist], "", ZONE);
    expect(nextToday(today!.entries, "08:00")?.item.title).toBe("Dentist");
    expect(nextToday(today!.entries, "12:00")?.item.title).toBe("Dinner");
    expect(nextToday(today!.entries, "19:00")).toBeUndefined();
    expect(todaySummary([], undefined)).toBe("Nothing today");
    expect(todaySummary(today!.entries, nextToday(today!.entries, "12:00"))).toBe("2 things today, next at 18:00: Dinner");
    expect(todaySummary(today!.entries.slice(0, 1), undefined)).toBe("1 thing today");
  });
});

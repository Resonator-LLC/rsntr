import { describe, expect, test } from "vitest";

import { instant } from "../model/dates";
import { newItem, type Item } from "../model/item";
import { type DueReminder, LATE_MS, Reminders, reminderTag, upcomingReminders } from "./reminders";

const ZONE = "Asia/Yerevan";
const at = (wall: string) => instant(wall, ZONE);

function item(title: string, fields: Partial<Item>, n = 1): Item {
  return { ...newItem({ title, tz: ZONE, ...fields }, 1_000 + n), waveId: `example.com/w+${n}` };
}

function make(items: Item[], start: number, memory?: { value: string | null }) {
  let now = start;
  let pending: { run: () => void; due: number } | null = null;
  const rung: DueReminder[] = [];
  const reminders = new Reminders({
    items: () => items,
    ring: (due) => rung.push(due),
    now: () => now,
    timers: {
      setTimeout: (run, ms) => (pending = { run, due: now + ms }),
      clearTimeout: () => (pending = null),
    },
    memory: memory ? { read: () => memory.value, write: (v) => (memory.value = v) } : null,
  });
  return {
    reminders,
    rung,
    /** Moves the clock, firing the one timer when it is due. */
    advance(ms: number) {
      const end = now + ms;
      while (pending !== null && pending.due <= end) {
        const { run, due } = pending;
        pending = null;
        now = due;
        run();
      }
      now = end;
    },
    waits: () => (pending === null ? null : pending.due - now),
  };
}

describe("reminders", () => {
  const dinner = item("Dinner", { start: "2026-12-04T18:00", reminders: [30, "2026-12-04T09:00"], location: { text: "Cafe X" } });

  test("nextReminders lists the soonest instants with what a notification needs", () => {
    const call = item("Call", { reminders: ["2026-12-04T12:00"] }, 2);
    const next = upcomingReminders([dinner, call], at("2026-12-04T08:00"), 2);
    expect(next.map((r) => [r.title, r.at])).toEqual([
      ["Dinner", at("2026-12-04T09:00")],
      ["Call", at("2026-12-04T12:00")],
    ]);
    expect(next[0]).toMatchObject({
      itemId: dinner.id,
      waveId: "example.com/w+1",
      tag: reminderTag("example.com/w+1", at("2026-12-04T09:00")),
    });
    // the tag of the node's notice and push (docs/reminders.md)
    expect(next[0]!.tag).toBe(`example.com/w+1/reminder/${at("2026-12-04T09:00")}`);
    expect(next[0]!.body).toContain("Cafe X");
    // what passed is not listed; n bounds the list
    expect(upcomingReminders([dinner, call], at("2026-12-04T17:45"), 5)).toEqual([]);
    expect(upcomingReminders([dinner, call], 0, 1)).toHaveLength(1);
    const t = make([dinner, call], at("2026-12-04T10:00"));
    expect(t.reminders.nextReminders(64).map((r) => r.title)).toEqual(["Call", "Dinner"]);
  });

  test("rings each reminder once, at its moment", () => {
    const t = make([dinner], at("2026-12-04T08:59"));
    t.reminders.start();
    t.advance(30_000);
    expect(t.rung).toEqual([]);
    t.advance(31_000);
    expect(t.rung.map((r) => r.at)).toEqual([at("2026-12-04T09:00")]);
    t.advance(9 * 3600_000);
    expect(t.rung.map((r) => r.at)).toEqual([at("2026-12-04T09:00"), at("2026-12-04T17:30")]);
    t.advance(3600_000);
    t.reminders.check();
    expect(t.rung).toHaveLength(2);
  });

  test("waits for the next reminder exactly, and looks now and then", () => {
    const t = make([dinner], at("2026-12-04T08:59") + 55_000);
    t.reminders.start();
    t.advance(300);
    expect(t.waits()).toBeLessThanOrEqual(5000);
    // 09:00 rang; the next is hours away: a look every 15 s
    t.advance(60_000 - 55_300);
    expect(t.rung).toHaveLength(1);
    expect(t.waits()).toBe(15_000);
  });

  test("an item that arrives with a reminder already due does not ring for the past of this session", () => {
    const items: Item[] = [];
    const t = make(items, at("2026-12-04T10:00"));
    t.reminders.start();
    t.advance(1000);
    items.push(dinner);
    t.reminders.check();
    // 09:00 passed before the session looked: it is not rung late in the same session
    expect(t.rung).toEqual([]);
  });

  test("what passed while the client was closed rings at the next start, unless too late or rung", () => {
    const memory = { value: null as string | null };
    const first = make([dinner], at("2026-12-04T08:00"), memory);
    first.reminders.start();
    first.advance(1000);
    first.reminders.stop();
    // closed over 09:00, open again at 10:00
    const second = make([dinner], at("2026-12-04T10:00"), memory);
    second.reminders.start();
    second.advance(1000);
    expect(second.rung.map((r) => r.at)).toEqual([at("2026-12-04T09:00")]);
    second.reminders.stop();
    // a reload does not ring it again
    const third = make([dinner], at("2026-12-04T10:05"), memory);
    third.reminders.start();
    third.advance(1000);
    expect(third.rung).toEqual([]);
    // more than half a day late: silent
    const late = make([dinner], at("2026-12-04T18:00") + LATE_MS + 60_000, { value: memory.value });
    late.reminders.start();
    late.advance(1000);
    expect(late.rung).toEqual([]);
  });

  test("stop ends it", () => {
    const t = make([dinner], at("2026-12-04T08:59"));
    t.reminders.start();
    t.reminders.stop();
    t.advance(3600_000);
    expect(t.rung).toEqual([]);
    expect(t.waits()).toBeNull();
  });
});

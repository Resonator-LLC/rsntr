import { signal } from "@preact/signals";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { FakeApp } from "../platform/fakeApp";
import { NativeBridge, type NativePort } from "../platform/native";
import { NativeLink, type PlannedReminder, nativeReminders } from "./nativeLink";
import { projectionRoute } from "./route";

const NOW = 1_800_000_000_000;

const due = (itemId: string, minutes: number): PlannedReminder => ({
  itemId,
  waveId: `example.com/w+${itemId}`,
  at: NOW + minutes * 60_000,
  title: `Title ${itemId}`,
  body: "Fri 18:00",
});

/** A planner and a session of signals. */
function world(app: NativePort | null) {
  const phase = signal("loading");
  const epoch = signal(0);
  const ready = signal(false);
  const items = signal<readonly PlannedReminder[]>([]);
  const bridge = new NativeBridge(app, { timeoutMs: 50, now: () => NOW });
  const link = new NativeLink({
    bridge,
    session: { phase, epoch },
    planner: {
      store: { ready, items },
      reminders: { nextReminders: (n) => items.peek().slice(0, n) },
      routeOf: (waveId) => projectionRoute("agenda", [], { waveId, waveletId: null, blipId: null }),
    },
    scheduler: { debounceMs: 10, everyMs: 0, page: null },
    page: null,
  });
  return { phase, epoch, ready, items, bridge, link };
}

const settle = async (ms = 0): Promise<void> => {
  await vi.advanceTimersByTimeAsync(ms);
};

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("nativeReminders", () => {
  test("maps a reminder to the app's form, with a stable id and the item's route", () => {
    const route = (waveId: string) => projectionRoute("agenda", [], { waveId, waveletId: null, blipId: null });
    expect(nativeReminders([due("a", 5)], route)).toEqual([
      { id: `a/${NOW + 300_000}`, at: NOW + 300_000, title: "Title a", body: "Fri 18:00", route: "~agenda:example.com/w+a" },
    ]);
    // a moved reminder has another id
    expect(nativeReminders([due("a", 6)], route)[0]!.id).not.toBe(nativeReminders([due("a", 5)], route)[0]!.id);
  });

  test("leaves out what has no route", () => {
    expect(nativeReminders([due("a", 5)], () => null)).toEqual([]);
  });
});

describe("the link to the app", () => {
  test("hands the reminders over once the session's items are whole, and again when they change", async () => {
    const app = new FakeApp();
    const { phase, ready, items } = world(app);
    await settle();
    expect(app.schedules).toHaveLength(0);
    phase.value = "signedIn";
    await settle();
    // signed in, but the list is not whole yet: the old schedule stays
    expect(app.schedules).toHaveLength(0);
    items.value = [due("a", 5)];
    ready.value = true;
    await settle();
    expect(app.schedules).toHaveLength(1);
    expect(app.schedules[0]).toEqual([
      { id: `a/${NOW + 300_000}`, at: NOW + 300_000, title: "Title a", body: "Fri 18:00", route: "~agenda:example.com/w+a" },
    ]);
    items.value = [due("a", 5), due("b", 9)];
    await settle(20);
    expect(app.schedules).toHaveLength(2);
    expect(app.schedules[1]!.map((reminder) => reminder.id)).toEqual([`a/${NOW + 300_000}`, `b/${NOW + 540_000}`]);
  });

  test("starts one scheduler per session and clears the schedule at sign-out", async () => {
    const app = new FakeApp();
    const { phase, epoch, ready, items, link } = world(app);
    items.value = [due("a", 5)];
    phase.value = "signedIn";
    ready.value = true;
    await settle();
    expect(app.schedules).toHaveLength(1);
    // sign-out: the items go, and nothing of them rings later
    ready.value = false;
    items.value = [];
    phase.value = "signedOut";
    await settle(20);
    expect(app.schedules.at(-1)).toEqual([]);
    const after = app.schedules.length;
    // changes while signed out are not handed over
    items.value = [due("c", 3)];
    await settle(20);
    expect(app.schedules).toHaveLength(after);
    // the next session hands over afresh
    epoch.value = 1;
    phase.value = "signedIn";
    ready.value = true;
    await settle();
    expect(app.schedules.at(-1)!.map((reminder) => reminder.id)).toEqual([`c/${NOW + 180_000}`]);
    link.dispose();
    items.value = [];
    await settle(20);
    expect(app.schedules.at(-1)!.map((reminder) => reminder.id)).toEqual([`c/${NOW + 180_000}`]);
  });

  test("a page that was never signed in leaves the schedule alone", async () => {
    const app = new FakeApp();
    const { phase } = world(app);
    phase.value = "signedOut";
    await settle(20);
    expect(app.schedules).toHaveLength(0);
  });

  test("never asks for the permission by itself, and asks when told", async () => {
    const app = new FakeApp();
    const { phase, ready, items, link } = world(app);
    items.value = [due("a", 5)];
    phase.value = "signedIn";
    ready.value = true;
    await settle(20);
    expect(app.asked).toBe(0);
    expect(link.available.value).toBe(true);
    expect(link.permission.value).toBe("default");
    expect(link.rings()).toBe(false);
    expect(await link.ask()).toBe("granted");
    expect(app.asked).toBe(1);
    expect(link.permission.value).toBe("granted");
    expect(link.rings()).toBe(true);
    await settle();
    // the schedule is handed over again when the person answered
    expect(app.schedules.length).toBeGreaterThanOrEqual(2);
  });

  test("shows a notice through the app only where it rings", async () => {
    const app = new FakeApp();
    const { link } = world(app);
    await settle();
    const notice = { id: "n", title: "Plans", body: "Alice: hi", route: "example.com/w+1" };
    expect(link.notify(notice)).toBe(false);
    app.permission = "granted";
    await link.refresh();
    expect(link.notify(notice)).toBe(true);
    await settle();
    expect(app.notices).toEqual([notice]);
  });

  test("in a browser nothing is available and nothing throws", async () => {
    const { phase, ready, link } = world(null);
    phase.value = "signedIn";
    ready.value = true;
    await settle(20);
    expect(link.available.value).toBe(false);
    expect(link.permission.value).toBe("unavailable");
    expect(await link.ask()).toBe("unavailable");
    expect(link.notify({ id: "n", title: "t", body: "b", route: "" })).toBe(false);
    link.dispose();
  });
});

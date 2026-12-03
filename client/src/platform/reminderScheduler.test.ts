import { signal } from "@preact/signals";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { NativeBridge, type NativePort, type Reminder } from "./native";
import { type SchedulerPage, startReminderScheduler } from "./reminderScheduler";

type Json = Record<string, unknown>;

const NOW = 1_800_000_000_000;

/** An app that keeps what was scheduled. */
class FakeApp implements NativePort {
  readonly schedules: Reminder[][] = [];
  private receive: (text: string) => void = () => undefined;

  post(text: string): void {
    const request = JSON.parse(text) as Json;
    const re = request["id"];
    let reply: Json = { v: 1, re, ok: true };
    if (request["type"] === "hello") {
      reply = { ...reply, platform: "android", maxPending: 64, opened: null };
    } else if (request["type"] === "schedule") {
      this.schedules.push(request["reminders"] as Reminder[]);
      reply = { ...reply, scheduled: (request["reminders"] as unknown[]).length };
    } else if (request["type"] === "requestPermission") {
      reply = { ...reply, permission: "granted" };
    }
    queueMicrotask(() => this.receive(JSON.stringify(reply)));
  }

  listen(receive: (text: string) => void): void {
    this.receive = receive;
  }

  wake(): void {
    this.receive(JSON.stringify({ v: 1, event: "wake" }));
  }

  get last(): string[] | undefined {
    return this.schedules.at(-1)?.map((reminder) => reminder.id);
  }
}

class FakePage implements SchedulerPage {
  visibilityState = "visible";
  private listeners = new Set<() => void>();
  addEventListener(_type: "visibilitychange", listener: () => void): void {
    this.listeners.add(listener);
  }
  removeEventListener(_type: "visibilitychange", listener: () => void): void {
    this.listeners.delete(listener);
  }
  show(state: string): void {
    this.visibilityState = state;
    for (const listener of this.listeners) {
      listener();
    }
  }
  get listening(): number {
    return this.listeners.size;
  }
}

function reminder(id: string, minutes: number): Reminder {
  return { id, at: NOW + minutes * 60_000, title: id, body: "", route: "~agenda" };
}

/** Lets the timers and the promises behind them run. */
async function settle(ms = 0): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
}

describe("startReminderScheduler", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function setup() {
    const app = new FakeApp();
    const bridge = new NativeBridge(app, { now: () => NOW });
    const page = new FakePage();
    return { app, bridge, page };
  }

  test("hands the reminders over at launch", async () => {
    const { app, bridge, page } = setup();
    const scheduler = startReminderScheduler(bridge, () => [reminder("b", 2), reminder("a", 1)], { page });
    await settle();
    expect(app.schedules).toHaveLength(1);
    expect(app.last).toEqual(["a", "b"]);
    scheduler.dispose();
  });

  test("follows the signals the function reads, several changes at once", async () => {
    const { app, bridge, page } = setup();
    const list = signal<Reminder[]>([reminder("a", 1)]);
    const scheduler = startReminderScheduler(bridge, () => list.value, { page, debounceMs: 100 });
    await settle();
    list.value = [reminder("a", 1), reminder("b", 2)];
    list.value = [reminder("a", 1), reminder("b", 2), reminder("c", 3)];
    await settle(50);
    expect(app.schedules).toHaveLength(1);
    await settle(100);
    expect(app.schedules).toHaveLength(2);
    expect(app.last).toEqual(["a", "b", "c"]);
    scheduler.dispose();
  });

  test("follows onChange for reminders that are not in signals", async () => {
    const { app, bridge, page } = setup();
    let list = [reminder("a", 1)];
    let changed: () => void = () => undefined;
    const stopped = vi.fn();
    const scheduler = startReminderScheduler(bridge, async () => list, {
      page,
      debounceMs: 10,
      onChange: (listener) => {
        changed = listener;
        return stopped;
      },
    });
    await settle();
    list = [];
    changed();
    await settle(10);
    expect(app.schedules).toEqual([[expect.objectContaining({ id: "a" })], []]);
    scheduler.dispose();
    expect(stopped).toHaveBeenCalledOnce();
  });

  test("does not send the same schedule twice, but tops up when shown again", async () => {
    const { app, bridge, page } = setup();
    let list = [reminder("a", 1)];
    const scheduler = startReminderScheduler(bridge, () => list, { page });
    await settle();
    page.show("hidden");
    page.show("visible");
    await settle();
    expect(app.schedules).toHaveLength(1);
    list = [reminder("b", 5)];
    page.show("hidden");
    await settle();
    expect(app.schedules).toHaveLength(1);
    page.show("visible");
    await settle();
    expect(app.last).toEqual(["b"]);
    scheduler.dispose();
  });

  test("tops up on a silent wake and now and then", async () => {
    const { app, bridge, page } = setup();
    let list = [reminder("a", 1)];
    const scheduler = startReminderScheduler(bridge, () => list, { page, everyMs: 1000 });
    await settle();
    list = [reminder("b", 1)];
    app.wake();
    await settle();
    expect(app.last).toEqual(["b"]);
    list = [reminder("c", 1)];
    await settle(1000);
    expect(app.last).toEqual(["c"]);
    scheduler.dispose();
  });

  test("hands over again when the person answers the permission question", async () => {
    const { app, bridge, page } = setup();
    const scheduler = startReminderScheduler(bridge, () => [reminder("a", 1)], { page });
    await settle();
    await bridge.requestPermission();
    await settle();
    expect(app.schedules).toHaveLength(2);
    scheduler.dispose();
  });

  test("refresh sends even an unchanged schedule", async () => {
    const { app, bridge, page } = setup();
    const scheduler = startReminderScheduler(bridge, () => [reminder("a", 1)], { page });
    await settle();
    await scheduler.refresh();
    expect(app.schedules).toHaveLength(2);
    scheduler.dispose();
  });

  test("a function that throws leaves the schedule alone", async () => {
    const { app, bridge, page } = setup();
    let fail = true;
    const scheduler = startReminderScheduler(
      bridge,
      () => {
        if (fail) {
          throw new Error("not loaded");
        }
        return [reminder("a", 1)];
      },
      { page },
    );
    await settle();
    expect(app.schedules).toHaveLength(0);
    fail = false;
    await scheduler.refresh();
    expect(app.last).toEqual(["a"]);
    scheduler.dispose();
  });

  test("after dispose nothing is sent and nothing listens", async () => {
    const { app, bridge, page } = setup();
    const list = signal<Reminder[]>([reminder("a", 1)]);
    const scheduler = startReminderScheduler(bridge, () => list.value, { page, debounceMs: 10, everyMs: 1000 });
    await settle();
    scheduler.dispose();
    list.value = [];
    app.wake();
    page.show("visible");
    await settle(5000);
    expect(app.schedules).toHaveLength(1);
    expect(page.listening).toBe(0);
  });

  test("does nothing in a browser", async () => {
    const page = new FakePage();
    const next = vi.fn(() => [reminder("a", 1)]);
    const scheduler = startReminderScheduler(new NativeBridge(null), next, { page });
    await settle();
    await scheduler.refresh();
    scheduler.dispose();
  });
});

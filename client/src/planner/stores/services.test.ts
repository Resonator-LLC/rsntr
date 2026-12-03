// @vitest-environment happy-dom
import { describe, expect, test } from "vitest";

import { PrefsStore } from "../../app/prefs";
import { projectionRoute } from "../../app/route";
import { FakeApp } from "../../platform/fakeApp";
import { NativeBridge } from "../../platform/native";
import { testProjection, testServices } from "../../app/testing";
import { instant } from "../model/dates";
import { newItem } from "../model/item";
import { FakeSync } from "./testing";

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function make(options: { now?: () => number; app?: FakeApp } = {}) {
  const syncs: { sync: FakeSync; address: string; ignore: readonly string[] }[] = [];
  const shown: { title: string; body: string; tag: string }[] = [];
  const clicks: (() => void)[] = [];
  class Notifications {
    static permission = "granted" as NotificationPermission;
    static requestPermission = async () => "granted" as NotificationPermission;
    onclick: ((event: Event) => void) | null = null;
    constructor(title: string, init?: NotificationOptions) {
      shown.push({ title, body: init?.body ?? "", tag: init?.tag ?? "" });
      clicks.push(() => this.onclick?.(new Event("click")));
    }
    close(): void {}
  }
  const prefs = new PrefsStore(null, null);
  prefs.set("notifyReminders", true);
  const changes: { answer: ((text: string) => void) | null } = { answer: null };
  const made = testServices([testProjection("conversations"), testProjection("agenda")], {
    fragment: "~agenda",
    notifications: Notifications,
    prefs,
    // One long poll at a time; the test answers it.
    changesRequest: () =>
      new Promise((resolve) => {
        changes.answer = (text) => resolve({ ok: true, status: 200, text });
      }),
    ...(options.app !== undefined ? { native: new NativeBridge(options.app, { timeoutMs: 50 }) } : {}),
    ...(options.now !== undefined ? { clock: options.now } : {}),
    plannerSync: (address, syncOptions) => {
      const sync = new FakeSync();
      syncs.push({ sync, address, ignore: syncOptions.ignoreAddresses ?? [] });
      return sync;
    },
  });
  return { ...made, syncs, shown, clicks, prefs, changes };
}

describe("the planner as a service", () => {
  test("loads the items of the session and clears them when it ends", async () => {
    const { services, syncs } = make();
    expect(syncs).toHaveLength(0);
    await services.session.start();
    expect(syncs).toHaveLength(1);
    expect(syncs[0]!.address).toBe("me@example.com");
    // the old robot is on waves, never a person of an item
    expect(syncs[0]!.ignore).toEqual(["planator@example.com"]);
    syncs[0]!.sync.ready([newItem({ title: "Dinner" })]);
    expect(services.planner.store.items.value).toHaveLength(1);
    await services.session.signOut();
    expect(services.planner.store.items.value).toEqual([]);
    expect(syncs[0]!.sync.status().phase).toBe("stopped");
    services.dispose();
  });

  test("an item opens through the route, in the place that is shown", async () => {
    const { services, syncs, location } = make();
    await services.session.start();
    const { planner } = services;
    syncs[0]!.sync.ready([newItem({ title: "Dinner" })]);
    const item = planner.store.items.value[0]!;
    planner.openItem(item);
    expect(location.fragment()).toBe(`#~agenda:${item.waveId}`);
    expect(planner.itemOfRoute(services.nav.route.value)?.id).toBe(item.id);
    planner.closeItem();
    expect(services.nav.route.value).toEqual(projectionRoute("agenda"));
    planner.openAsConversation(item);
    expect(location.fragment()).toBe(`#${item.waveId}`);
    planner.openAsItem(item.waveId!);
    expect(location.fragment()).toBe(`#~agenda:${item.waveId}`);
    expect(planner.routeOf(item, "notes")).toEqual(projectionRoute("notes", [], services.nav.route.value.wave));
    services.dispose();
  });

  test("New makes a draft and opens it; left empty it goes again", async () => {
    const { services, syncs } = make();
    await services.session.start();
    const { planner } = services;
    syncs[0]!.sync.ready();
    const item = await planner.newItem({ start: "2026-12-04" }, "scheduled");
    expect(item).not.toBeNull();
    expect(services.nav.route.value.wave?.waveId).toBe(item!.waveId);
    expect(planner.store.item(item!.id)?.parent).toBe(planner.store.items.value.find((i) => i.role === "scheduled")!.id);
    planner.store.leave(item!.id);
    await settle();
    expect(planner.store.item(item!.id)).toBeUndefined();
    services.dispose();
  });

  test("a failed New tells the user", async () => {
    const { services, syncs } = make();
    await services.session.start();
    syncs[0]!.sync.ready();
    syncs[0]!.sync.create = async () => {
      throw new Error("offline");
    };
    expect(await services.planner.newItem()).toBeNull();
    expect(services.shell.problem.value).toMatch(/could not be made/);
    services.dispose();
  });

  test("a problem of the sync shows in the shell; the feed asks for a refresh", async () => {
    const { services, syncs } = make();
    await services.session.start();
    syncs[0]!.sync.ready();
    syncs[0]!.sync.problem("A change could not be saved (no)");
    expect(services.shell.problem.value).toBe("A change could not be saved (no)");
    services.dispose();
  });

  test("a reminder rings as a note of the shell and as a notification; Open shows the item", async () => {
    const zone = "Asia/Yerevan";
    let now = instant("2026-12-04T08:00", zone);
    const { services, syncs, shown, location } = make({ now: () => now });
    await services.session.start();
    const dinner = newItem({ title: "Dinner", tz: zone, reminders: ["2026-12-04T09:00"], location: { text: "Cafe X" } });
    syncs[0]!.sync.ready([dinner]);
    const { planner } = services;
    expect(planner.reminders.nextReminders(5).map((r) => r.title)).toEqual(["Dinner"]);
    planner.reminders.check();
    expect(services.shell.note.value).toBeNull();
    now = instant("2026-12-04T09:00", zone) + 1000;
    planner.reminders.check();
    expect(services.shell.note.value?.text).toBe("Dinner: Cafe X");
    const waveId = planner.store.items.value[0]!.waveId!;
    expect(shown).toEqual([
      { title: "Dinner", body: "Cafe X", tag: `${waveId}/reminder/${instant("2026-12-04T09:00", zone)}` },
    ]);
    services.shell.note.value!.action!.run();
    expect(location.fragment()).toBe(`#~agenda:${waveId}`);
    // once
    planner.reminders.check();
    expect(shown).toHaveLength(1);
    services.dispose();
  });

  test("one reminder, one ring: the node's notice of a reminder that rang here is not shown again", async () => {
    const zone = "Asia/Yerevan";
    const due = instant("2026-12-04T09:00", zone);
    let now = due - 3600_000;
    const { services, syncs, shown, changes, location } = make({ now: () => now });
    await services.session.start();
    syncs[0]!.sync.ready([newItem({ title: "Dinner", tz: zone, reminders: ["2026-12-04T09:00"] })]);
    const waveId = services.planner.store.items.value[0]!.waveId!;
    now = due + 1000;
    services.planner.reminders.check();
    expect(shown).toHaveLength(1);
    const notice = {
      kind: "reminder",
      waveId,
      waveletId: null,
      blipId: null,
      author: null,
      title: "Dinner",
      snippet: "",
      time: due,
      itemId: "x",
      route: `/waveref/${waveId}`,
      tag: `${waveId}/reminder/${due}`,
    };
    changes.answer!(JSON.stringify({ generation: "1", changed: true, finished: [notice] }));
    await settle();
    await settle();
    expect(shown).toHaveLength(1);
    // Another reminder, known only from the node: shown with the same kind of tag.
    changes.answer!(JSON.stringify({ generation: "2", changed: true, finished: [{ ...notice, time: due + 60_000, tag: `${waveId}/reminder/${due + 60_000}` }] }));
    await settle();
    await settle();
    expect(shown.map((s) => s.tag)).toEqual([`${waveId}/reminder/${due}`, `${waveId}/reminder/${due + 60_000}`]);
    expect(location.fragment()).toBe("#~agenda");
    services.dispose();
  });

  test("a click on the node's reminder notice opens the item in the planner", async () => {
    const { services, syncs, shown, clicks, changes, location } = make();
    await services.session.start();
    syncs[0]!.sync.ready([]);
    const waveId = "example.com/w+abc";
    const notice = { kind: "reminder", waveId, author: null, title: "Dinner", snippet: "", time: 5, itemId: "x", route: `/waveref/${waveId}` };
    changes.answer!(JSON.stringify({ generation: "1", changed: true, finished: [notice] }));
    await settle();
    await settle();
    expect(shown).toEqual([{ title: "Dinner", body: "", tag: `${waveId}/reminder/5` }]);
    clicks[0]!();
    expect(location.fragment()).toBe(`#~agenda:${waveId}`);
    services.dispose();
  });

  test("without a place for items, the click follows the notice's route", async () => {
    const left: string[] = [];
    const shown: (() => void)[] = [];
    class Notifications {
      static permission = "granted" as NotificationPermission;
      static requestPermission = async () => "granted" as NotificationPermission;
      onclick: ((event: Event) => void) | null = null;
      constructor() {
        shown.push(() => this.onclick?.(new Event("click")));
      }
      close(): void {}
    }
    const prefs = new PrefsStore(null, null);
    prefs.set("notifyReminders", true);
    const { services } = testServices([testProjection("conversations")], {
      notifications: Notifications,
      prefs,
      leave: (path) => left.push(path),
      plannerSync: () => new FakeSync(),
    });
    await services.session.start();
    services.notifier.add([
      { kind: "reminder", waveId: "example.com/w+abc", waveletId: null, blipId: null, author: null, title: "Dinner", snippet: "", time: 5, route: "/waveref/example.com/w+abc" },
    ]);
    shown[0]!();
    expect(left).toEqual(["/waveref/example.com/w+abc"]);
    services.dispose();
  });

  test("the reminder switch decides about the notification, not about the note", async () => {
    const zone = "Asia/Yerevan";
    let now = instant("2026-12-04T08:00", zone);
    const { services, syncs, shown, prefs } = make({ now: () => now });
    prefs.set("notifyReminders", false);
    await services.session.start();
    syncs[0]!.sync.ready([newItem({ title: "Dinner", tz: zone, reminders: ["2026-12-04T09:00"] })]);
    now = instant("2026-12-04T09:00", zone) + 1000;
    services.planner.reminders.check();
    expect(services.shell.note.value?.text).toBe("Dinner");
    expect(shown).toEqual([]);
    services.dispose();
  });

  test("in an app that may notify, the phone rings and the open client stays silent", async () => {
    const zone = "Asia/Yerevan";
    let now = instant("2026-12-04T08:00", zone);
    const app = new FakeApp();
    app.permission = "granted";
    const { services, syncs, shown } = make({ now: () => now, app });
    await services.session.start();
    syncs[0]!.sync.ready([newItem({ title: "Dinner", tz: zone, reminders: ["2026-12-04T09:00"] })]);
    await settle();
    await settle();
    expect(services.native!.rings()).toBe(true);
    now = instant("2026-12-04T09:00", zone) + 1000;
    services.planner.reminders.check();
    expect(services.shell.note.value).toBeNull();
    expect(shown).toEqual([]);
    services.dispose();
  });

  test("in an app, a finished message is shown by the phone, with the route a tap opens", async () => {
    const app = new FakeApp();
    app.permission = "granted";
    const { services, syncs, shown, prefs, changes } = make({ app });
    prefs.set("notifyMessages", true);
    // a phone's webview has no Notification
    (services.notifications as unknown as { permission: string }).permission = "denied";
    await services.session.start();
    syncs[0]!.sync.ready([]);
    await settle();
    await settle();
    const notice = { kind: "message", waveId: "example.com/w+1", waveletId: "example.com/conv+root", blipId: "b+2", author: "alice@example.com", title: "Plans", snippet: "Lunch?", time: 10 };
    const reminder = { kind: "reminder", waveId: "example.com/w+1", author: null, title: "Dinner", snippet: "", time: 5 };
    const addedNotice = { ...notice, kind: "added", blipId: null };
    changes.answer!(JSON.stringify({ generation: "1", changed: true, finished: [notice, reminder, addedNotice] }));
    await settle();
    await settle();
    expect(shown).toEqual([]);
    // the message only: "added" is switched off, and the phone rings for reminders by its schedule
    expect(app.notices).toEqual([
      { id: "example.com/w+1/b+2", title: "Plans", body: "Alice: Lunch?", route: "example.com/w+1/~/conv+root/b+2" },
    ]);
    services.dispose();
  });

  test("in an app that may not notify, the open client rings with its note", async () => {
    const zone = "Asia/Yerevan";
    let now = instant("2026-12-04T08:00", zone);
    const { services, syncs } = make({ now: () => now, app: new FakeApp() });
    await services.session.start();
    syncs[0]!.sync.ready([newItem({ title: "Dinner", tz: zone, reminders: ["2026-12-04T09:00"] })]);
    await settle();
    await settle();
    expect(services.native!.rings()).toBe(false);
    now = instant("2026-12-04T09:00", zone) + 1000;
    services.planner.reminders.check();
    expect(services.shell.note.value?.text).toBe("Dinner");
    services.dispose();
  });
});

// @vitest-environment happy-dom
import { describe, expect, test } from "vitest";

import { projectionRoute } from "../../app/route";
import { testProjection, testServices } from "../../app/testing";
import { instant } from "../model/dates";
import { newItem } from "../model/item";
import { FakeSync } from "./testing";

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function make(options: { now?: () => number } = {}) {
  const syncs: { sync: FakeSync; address: string; ignore: readonly string[] }[] = [];
  const shown: { title: string; body: string; tag: string }[] = [];
  class Notifications {
    static permission = "granted" as NotificationPermission;
    static requestPermission = async () => "granted" as NotificationPermission;
    onclick: ((event: Event) => void) | null = null;
    constructor(title: string, init?: NotificationOptions) {
      shown.push({ title, body: init?.body ?? "", tag: init?.tag ?? "" });
    }
    close(): void {}
  }
  const made = testServices([testProjection("conversations"), testProjection("agenda")], {
    fragment: "~agenda",
    notifications: Notifications,
    ...(options.now !== undefined ? { clock: options.now } : {}),
    plannerSync: (address, syncOptions) => {
      const sync = new FakeSync();
      syncs.push({ sync, address, ignore: syncOptions.ignoreAddresses ?? [] });
      return sync;
    },
  });
  return { ...made, syncs, shown };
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
    expect(shown).toEqual([{ title: "Dinner", body: "Cafe X", tag: `${waveId}|${instant("2026-12-04T09:00", zone)}` }]);
    services.shell.note.value!.action!.run();
    expect(location.fragment()).toBe(`#~agenda:${waveId}`);
    // once
    planner.reminders.check();
    expect(shown).toHaveLength(1);
    services.dispose();
  });
});

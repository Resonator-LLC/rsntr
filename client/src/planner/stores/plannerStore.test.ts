import { describe, expect, test, vi } from "vitest";

import type { WaveClient } from "../../client";
import { newItem } from "../model/item";
import type { WaveHolder } from "../sync/waves";
import { PlannerStore } from "./plannerStore";
import { FakeSync } from "./testing";

function make() {
  const sync = new FakeSync();
  const problems: string[] = [];
  const store = new PlannerStore({
    client: {} as WaveClient,
    waves: {} as WaveHolder,
    onProblem: (text) => problems.push(text),
    makeSync: () => sync,
  });
  store.load("me@example.com");
  return { sync, store, problems };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("the planner store", () => {
  test("follows the sync: items, status, problems; clear forgets them", () => {
    const { sync, store, problems } = make();
    expect(store.ready.value).toBe(false);
    expect(store.status.value.phase).toBe("loading");
    sync.ready([newItem({ title: "Dinner" })]);
    expect(store.ready.value).toBe(true);
    expect(store.items.value.map((i) => i.title)).toEqual(["Dinner"]);
    // the same array until something changes
    expect(store.items.value).toBe(store.items.value);
    expect(store.itemOfWave(store.items.value[0]!.waveId!)?.title).toBe("Dinner");
    sync.problem("A change could not be saved");
    expect(problems).toEqual(["A change could not be saved"]);
    store.clear();
    expect(store.items.value).toEqual([]);
    expect(store.status.value.phase).toBe("idle");
    expect(store.item("x")).toBeUndefined();
  });

  test("folders are kept apart: not among the items, in a tree of their own", async () => {
    const { sync, store } = make();
    const top = newItem({ title: "Work", folder: true }, 1000);
    const inner = newItem({ title: "Contracts", folder: true, parent: top.id }, 2000);
    const other = newItem({ title: "Home", folder: true }, 3000);
    sync.ready([newItem({ title: "Idea" }, 500), top, inner, other]);
    expect(store.items.value.map((i) => i.title)).toEqual(["Idea"]);
    expect(store.tree.value.map((n) => n.item.title)).toEqual(["Idea"]);
    expect(store.folders.value.map((i) => i.title).sort()).toEqual(["Contracts", "Home", "Work"]);
    const tree = store.folderTree.value;
    expect(tree.map((n) => n.item.title)).toEqual(["Home", "Work"]);
    expect(tree[1]!.children.map((n) => n.item.title)).toEqual(["Contracts"]);
    // a folder moves among the folders: last at the top is after "Work"
    const moved = await store.moveTo(inner.id, undefined, 2);
    expect(moved.parent).toBeUndefined();
    expect(store.folderTree.value.map((n) => n.item.title)).toEqual(["Home", "Work", "Contracts"]);
  });

  test("a change before the session is loaded rejects and throws nothing", async () => {
    const store = new PlannerStore({ client: {} as WaveClient, waves: {} as WaveHolder });
    await expect(store.create({ title: "x" })).rejects.toThrow("not loaded");
    await expect(store.update("nope", { todo: true })).rejects.toThrow();
  });

  test("a failed change does not become an unhandled rejection", async () => {
    const { sync, store } = make();
    sync.ready();
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    void store.update("gone", { todo: true });
    void store.remove("gone");
    await settle();
    process.off("unhandledRejection", unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });

  test("home makes the note of a kind once, also when asked twice at once", async () => {
    const { sync, store } = make();
    sync.ready();
    const [a, b] = await Promise.all([store.home("map"), store.home("map")]);
    expect(a.id).toBe(b.id);
    expect(a).toMatchObject({ title: "Map", role: "map" });
    expect((await store.home("map")).id).toBe(a.id);
    expect(sync.calls.filter((c) => c === "create")).toHaveLength(1);
  });

  test("createIn puts the new item under the home of its kind", async () => {
    const { sync, store } = make();
    sync.ready();
    const item = await store.createIn("scheduled", { title: "Dentist", start: "2026-12-04" });
    const home = store.items.value.find((i) => i.role === "scheduled")!;
    expect(item.parent).toBe(home.id);
    expect(store.tree.value.map((n) => [n.item.title, n.children.map((c) => c.item.title)])).toEqual([
      ["Scheduled", ["Dentist"]],
    ]);
  });

  test("tidy: a dated item with no place gets the Scheduled note, once, and only when the list is whole", async () => {
    const { sync, store } = make();
    const dated = newItem({ title: "Dentist", start: "2026-12-04" });
    sync.ready([dated]);
    await settle();
    expect(store.items.value.filter((i) => i.role === "scheduled")).toHaveLength(1);
    // more dated items make no second one
    await store.create({ title: "Lunch", start: "2026-12-05" });
    await store.update(store.items.value.find((i) => i.title === "Lunch")!.id, { start: "2026-12-06" });
    await settle();
    expect(store.items.value.filter((i) => i.role === "scheduled")).toHaveLength(1);
    expect(store.tree.value[0]!.children.map((c) => c.item.title).sort()).toEqual(["Dentist", "Lunch"]);
  });

  test("tidy makes nothing while no item is adrift", async () => {
    const { sync, store } = make();
    sync.ready([newItem({ title: "A note" })]);
    await store.create({ title: "Another" });
    await settle();
    expect(store.items.value.some((i) => i.role === "scheduled")).toBe(false);
  });

  test("moveTo places an item among its new siblings", async () => {
    const { sync, store } = make();
    sync.ready();
    const top = await store.create({ title: "Project" });
    const a = await store.create({ title: "A", parent: top.id });
    const b = await store.create({ title: "B", parent: top.id });
    const c = await store.create({ title: "C" });
    const under = () => store.tree.value.find((n) => n.item.id === top.id)!.children.map((n) => n.item.title);
    // newest first until moved
    expect(under()).toEqual(["B", "A"]);
    await store.moveTo(c.id, top.id, 1);
    expect(under()).toEqual(["B", "C", "A"]);
    await store.moveTo(a.id, top.id, 0);
    expect(under()).toEqual(["A", "B", "C"]);
    await store.moveTo(b.id, undefined, 99);
    expect(under()).toEqual(["A", "C"]);
    expect(store.item(b.id)?.parent).toBeUndefined();
  });

  test("a draft left empty is removed; one written into is kept", async () => {
    const { sync, store } = make();
    sync.ready();
    const empty = await store.draft({ start: "2026-12-04" }, "scheduled");
    expect(store.drafts.value.has(empty.id)).toBe(true);
    store.leave(empty.id);
    await settle();
    expect(store.item(empty.id)).toBeUndefined();
    expect(store.drafts.value.size).toBe(0);

    const kept = await store.draft();
    await sync.update(kept.id, { location: { text: "Cafe X" } });
    store.leave(kept.id);
    await settle();
    expect(store.item(kept.id)?.location?.text).toBe("Cafe X");
    // leaving an item that is no draft removes nothing, empty or not
    const plain = await store.create();
    store.leave(plain.id);
    await settle();
    expect(store.item(plain.id)).toBeDefined();
  });
});

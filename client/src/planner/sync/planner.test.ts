// A held wave whose channel broke is opened again until that works, for as
// long as its editor is open. The waves here are stand-ins with no content:
// only opening, failing and letting go are looked at.
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import type { OpenWave, WaveClient } from "../../client";
import { newItem, type Item } from "../model/item";
import { PlannerSync } from "./planner";
import type { WaveHolder } from "./waves";

const WAVE = "example.com/w+one";

function emitter() {
  const handlers = new Map<string, Set<(event: unknown) => void>>();
  return {
    on(name: string, fn: (event: unknown) => void) {
      const set = handlers.get(name) ?? new Set();
      handlers.set(name, set);
      set.add(fn);
      return () => set.delete(fn);
    },
    emit(name: string, event: unknown = {}) {
      for (const fn of [...(handlers.get(name) ?? [])]) fn(event);
    },
  };
}

function fakeWave() {
  const events = emitter();
  const wave = {
    waveId: { serialise: () => WAVE },
    events,
    view: {
      rootId: () => "root",
      wavelet: () => undefined,
      userDataId: () => "own",
      userData: () => undefined,
      events: emitter(),
    },
    conversation: () => null,
    userDataDocument: () => null,
    whenSaved: async () => {},
  };
  return { wave: wave as unknown as OpenWave, fail: () => events.emit("failed") };
}

function make() {
  const state = { down: false, opens: 0, released: 0 };
  const made: ReturnType<typeof fakeWave>[] = [];
  const waves: WaveHolder = {
    async open() {
      state.opens++;
      if (state.down) throw new Error("offline");
      const one = fakeWave();
      made.push(one);
      return one.wave;
    },
    create: async () => fakeWave().wave,
    release: () => void state.released++,
  };
  const clientEvents = emitter();
  const client = {
    events: clientEvents,
    connectionState: "connected",
    search: async () => ({ digests: [] }),
  } as unknown as WaveClient;
  const sync = new PlannerSync(client, "me@example.com", { waves, watch: false });
  const problems: string[] = [];
  sync.subscribe((change) => {
    if (change.kind === "problem") problems.push(change.text);
  });
  // puts the item in the list, as a round that read its wave does
  const item: Item = { ...newItem({ title: "Dinner" }, 1), waveId: WAVE };
  const list = () => void (sync as unknown as { put(item: Item): boolean }).put(item);
  list();
  return { sync, state, made, problems, item, list, signOut: () => clientEvents.emit("signedOut") };
}

describe("a held wave that broke", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  test("is opened again after failed tries, with longer waits, while the editor stays open", async () => {
    const { sync, state, made, problems, item } = make();
    const open = await sync.open(item.id);
    const first = open.wave();
    expect(first).not.toBeNull();
    const events: boolean[] = [];
    open.subscribe((event) => events.push(event.reopened));

    state.down = true;
    made[0]!.fail();
    expect(open.wave()).toBeNull();
    expect(state.opens).toBe(1);

    // first try after 1.5 s, the next 3 s later, the next 6 s later
    await vi.advanceTimersByTimeAsync(1500);
    expect(state.opens).toBe(2);
    await vi.advanceTimersByTimeAsync(2999);
    expect(state.opens).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(state.opens).toBe(3);
    await vi.advanceTimersByTimeAsync(6000);
    expect(state.opens).toBe(4);
    expect(open.wave()).toBeNull();
    // told once
    expect(problems).toEqual(["An item could not be opened again"]);

    state.down = false;
    await vi.advanceTimersByTimeAsync(12_000);
    expect(state.opens).toBe(5);
    expect(open.wave()).not.toBeNull();
    expect(open.wave()).not.toBe(first);
    expect(events.at(-1)).toBe(true);

    // open again: nothing more is tried
    await vi.advanceTimersByTimeAsync(120_000);
    expect(state.opens).toBe(5);
    open.close();
  });

  test("the wait does not grow past the longest one", async () => {
    const { sync, state, made, item } = make();
    const open = await sync.open(item.id);
    state.down = true;
    made[0]!.fail();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    const before = state.opens;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(state.opens).toBe(before + 1);
    open.close();
  });

  test("is opened again by a refresh, without waiting", async () => {
    const { sync, state, made, item, list } = make();
    sync.start();
    await vi.advanceTimersByTimeAsync(0);
    list();
    const open = await sync.open(item.id);
    state.down = true;
    made[0]!.fail();
    await vi.advanceTimersByTimeAsync(1500 + 3000);
    expect(state.opens).toBe(3);
    expect(open.wave()).toBeNull();

    state.down = false;
    await sync.refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(state.opens).toBe(4);
    expect(open.wave()).not.toBeNull();
    open.close();
    sync.stop();
  });

  test("is not tried again after the editor closed, the planner stopped or the session ended", async () => {
    for (const end of ["close", "stop", "signOut"] as const) {
      const { sync, state, made, item, list, signOut } = make();
      sync.start();
      await vi.advanceTimersByTimeAsync(0);
      list();
      const open = await sync.open(item.id);
      state.down = true;
      made[0]!.fail();
      await vi.advanceTimersByTimeAsync(1500);
      expect(state.opens).toBe(2);
      if (end === "close") open.close();
      else if (end === "stop") sync.stop();
      else signOut();
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(state.opens, end).toBe(2);
      sync.stop();
    }
  });
});

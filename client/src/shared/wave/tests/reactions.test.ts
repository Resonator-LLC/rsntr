// Emoji reactions: reading the reactions wavelet, and the queue of the
// user's own changes (shown at once, sent in the background, kept while
// the server cannot be reached, dropped when it refuses).

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { ParticipantId, WaveId, WaveletId } from "../../../model/id";
import { WaveView } from "../../../model/wavelet";
import {
  type Reaction,
  type ReactionSource,
  ReactionStore,
  reactWaveletId,
  readReactions,
} from "../reactions";

const THUMB = "\u{1F44D}";
const PARTY = "\u{1F389}";
const ME = "alice@example.com";
const BOB = "bob@example.com";

test("the reactions wavelet is named after its conversation", () => {
  expect(reactWaveletId(WaveletId.of("example.com", "conv+root"))?.id).toBe("react+root");
  expect(reactWaveletId(WaveletId.of("example.com", "conv+Ab_9"))?.id).toBe("react+Ab_9");
  expect(reactWaveletId(WaveletId.of("example.com", "user+alice@example.com"))).toBeNull();
});

test("reactions are read by blip, a person's emoji once, other elements skipped", () => {
  const view = new WaveView(WaveId.of("example.com", "w+1"), ParticipantId.of(ME), { timestamp: 1 });
  const wavelet = view.createWavelet(WaveletId.of("example.com", "react+root"));
  const add = (doc: string, entries: [string, Record<string, string>][]): void =>
    wavelet.editDocument(doc, (d) => {
      for (const [tag, attributes] of entries) {
        d.createElement(d.view().size(), tag, Object.entries(attributes));
      }
    });
  add(`by+${BOB}`, [
    ["r", { b: "b+1", e: THUMB }],
    ["r", { b: "b+2", e: PARTY }],
  ]);
  add(`by+${ME}`, [
    ["r", { b: "b+1", e: PARTY }],
    ["r", { b: "b+1", e: THUMB }],
    ["r", { b: "b+1", e: THUMB }],
    ["x", { b: "b+1", e: "no" }],
    ["r", { b: "b+1" }],
  ]);
  add("other", [["r", { b: "b+1", e: "no" }]]);
  expect([...readReactions(wavelet.data())]).toEqual([
    [
      "b+1",
      [
        { emoji: PARTY, by: [ME] },
        { emoji: THUMB, by: [ME, BOB] },
      ],
    ],
    ["b+2", [{ emoji: PARTY, by: [BOB] }]],
  ]);
});

/** A reactions wavelet that changes when told, and a server that answers as told. */
class Fake implements ReactionSource {
  data = new Map<string, Reaction[]>();
  there = true;
  private listeners = new Set<() => void>();
  readonly sent: string[] = [];
  /** What the next sendings answer: a status, or "down" for no connection; default 204. */
  answers: (number | "down")[] = [];
  /** Whether a taken reaction shows in the wavelet at once. */
  echo = true;

  exists(): boolean {
    return this.there;
  }
  read(): Map<string, Reaction[]> {
    return new Map([...this.data].map(([blip, list]) => [blip, list.map((r) => ({ ...r, by: [...r.by] }))]));
  }
  watch(changed: () => void): () => void {
    this.listeners.add(changed);
    changed();
    return () => this.listeners.delete(changed);
  }
  set(blip: string, emoji: string, who: string, on: boolean): void {
    const list = this.data.get(blip) ?? [];
    const entry = list.find((r) => r.emoji === emoji);
    const by = (entry?.by ?? []).filter((address) => address !== who);
    if (on) {
      by.push(who);
      by.sort();
    }
    const next = list.filter((r) => r.emoji !== emoji);
    if (by.length > 0) {
      if (entry !== undefined) {
        next.splice(list.indexOf(entry), 0, { emoji, by });
      } else {
        next.push({ emoji, by });
      }
    }
    if (next.length > 0) {
      this.data.set(blip, next);
    } else {
      this.data.delete(blip);
    }
    for (const listener of [...this.listeners]) {
      listener();
    }
  }
  send = async (blip: string, emoji: string, on: boolean): Promise<number> => {
    this.sent.push(`${blip} ${emoji} ${on ? "on" : "off"}`);
    const answer = this.answers.shift() ?? 204;
    if (answer === "down") {
      throw new Error("no connection");
    }
    if (answer === 204 && this.echo) {
      this.set(blip, emoji, ME, on);
    }
    return answer;
  };
}

function shown(store: ReactionStore, blip = "b+1"): string[] {
  return store
    .of(blip)
    .map((r) => `${r.emoji}${r.by.length}${r.mine ? " mine" : ""}${r.pending ? " pending" : ""}`);
}

describe("the user's reactions", () => {
  let fake: Fake;
  let refused: string[];
  let store: ReactionStore;
  const make = (options: { viewer?: string | null; hosted?: boolean; send?: boolean } = {}): ReactionStore => {
    store = new ReactionStore({
      source: fake,
      viewer: options.viewer === undefined ? ME : options.viewer,
      send: options.send === false ? null : fake.send,
      hosted: options.hosted ?? true,
      onRefused: (message) => refused.push(message),
    });
    return store;
  };
  beforeEach(() => {
    vi.useFakeTimers();
    fake = new Fake();
    refused = [];
  });
  afterEach(() => {
    store?.dispose();
    vi.useRealTimers();
  });
  const settle = async (): Promise<void> => {
    await vi.advanceTimersByTimeAsync(0);
  };

  test("show at once, then as the server has them", async () => {
    fake.set("b+1", THUMB, BOB, true);
    make();
    expect(shown(store)).toEqual([`${THUMB}1`]);
    store.toggle("b+1", THUMB);
    store.toggle("b+1", PARTY);
    expect(shown(store)).toEqual([`${THUMB}2 mine pending`, `${PARTY}1 mine pending`]);
    await settle();
    expect(fake.sent).toEqual([`b+1 ${THUMB} on`, `b+1 ${PARTY} on`]);
    expect(shown(store)).toEqual([`${THUMB}2 mine`, `${PARTY}1 mine`]);
    // And off again.
    store.toggle("b+1", PARTY);
    expect(shown(store)).toEqual([`${THUMB}2 mine`]);
    await settle();
    expect(fake.sent[2]).toBe(`b+1 ${PARTY} off`);
    expect(shown(store)).toEqual([`${THUMB}2 mine`]);
    // What others do shows too.
    fake.set("b+1", THUMB, BOB, false);
    expect(shown(store)).toEqual([`${THUMB}1 mine`]);
    expect(refused).toEqual([]);
  });

  test("wait for the connection and are sent when it is back", async () => {
    make();
    fake.answers = ["down", 503, "down"];
    store.toggle("b+1", THUMB);
    await settle();
    expect(fake.sent).toHaveLength(1);
    expect(shown(store)).toEqual([`${THUMB}1 mine pending`]);
    await vi.advanceTimersByTimeAsync(2000);
    expect(fake.sent).toHaveLength(2);
    // The wait grows; coming back online sends at once.
    await vi.advanceTimersByTimeAsync(2000);
    expect(fake.sent).toHaveLength(2);
    store.retryNow();
    await settle();
    expect(fake.sent).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(8000);
    expect(fake.sent).toHaveLength(4);
    expect(shown(store)).toEqual([`${THUMB}1 mine`]);
    expect(refused).toEqual([]);
  });

  test("set and removed before it was sent, nothing is sent", async () => {
    make();
    fake.answers = ["down"];
    store.toggle("b+1", PARTY);
    await settle();
    store.toggle("b+1", THUMB);
    store.toggle("b+1", THUMB);
    store.toggle("b+1", PARTY);
    expect(shown(store)).toEqual([]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fake.sent).toEqual([`b+1 ${PARTY} on`]);
  });

  test("changed while it is sent, the last wish is sent after", async () => {
    make();
    store.toggle("b+1", THUMB);
    store.toggle("b+1", THUMB);
    expect(shown(store)).toEqual([]);
    await settle();
    expect(fake.sent).toEqual([`b+1 ${THUMB} on`, `b+1 ${THUMB} off`]);
    expect(shown(store)).toEqual([]);
    expect(fake.data.size).toBe(0);
  });

  test("a refused one goes, with a notice", async () => {
    make();
    fake.answers = [404, 403, 400];
    store.toggle("b+1", THUMB);
    await settle();
    expect(shown(store)).toEqual([]);
    store.toggle("b+1", THUMB);
    await settle();
    store.toggle("b+1", THUMB);
    await settle();
    expect(refused).toHaveLength(3);
    expect(refused[0]).toContain("no longer there");
    expect(fake.sent).toHaveLength(3);
    expect(store.canReact.value).toBe(true);
  });

  test("a wave that cannot have them here: all go and no more are taken", async () => {
    fake.there = false;
    make();
    fake.answers = [409];
    store.toggle("b+1", THUMB);
    store.toggle("b+1", PARTY);
    await settle();
    expect(fake.sent).toHaveLength(1);
    expect(shown(store)).toEqual([]);
    expect(store.canReact.value).toBe(false);
    store.toggle("b+1", THUMB);
    expect(shown(store)).toEqual([]);
    expect(refused).toHaveLength(1);
  });

  test("taken but never shown (the message went): forgotten after a while", async () => {
    make();
    fake.echo = false;
    store.toggle("b+1", THUMB);
    await settle();
    expect(shown(store)).toEqual([`${THUMB}1 mine pending`]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(shown(store)).toEqual([]);
    expect(fake.sent).toHaveLength(1);
  });

  test("who can react", () => {
    expect(make().canReact.value).toBe(true);
    store.dispose();
    expect(make({ viewer: null }).canReact.value).toBe(false);
    store.dispose();
    expect(make({ send: false }).canReact.value).toBe(false);
    store.dispose();
    // A wave of another server: only once its host made the wavelet.
    fake.there = false;
    expect(make({ hosted: false }).canReact.value).toBe(false);
    store.dispose();
    expect(make({ hosted: true }).canReact.value).toBe(true);
    store.dispose();
    fake.there = true;
    expect(make({ hosted: false }).canReact.value).toBe(true);
    // Read only: shown, not changed.
    store.dispose();
    fake.set("b+1", THUMB, BOB, true);
    make({ viewer: null });
    store.toggle("b+1", THUMB);
    expect(shown(store)).toEqual([`${THUMB}1`]);
  });
});

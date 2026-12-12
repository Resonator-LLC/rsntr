// Folding a message of the conversation to one line: the fold is the
// user's own, kept in the supplement under the blip's id, and so shared by
// their sessions. Two users and a second session on the simulated server.

import { afterEach, describe, expect, test } from "vitest";

import { BackoffScheduler } from "../../../client/backoffScheduler";
import { LiveWaveView } from "../../../client/liveWaveView";
import { OpenWave } from "../../../client/openWave";
import { RemoteWaveViewService } from "../../../client/remoteWaveViewService";
import { SimLoop, SimServer } from "../../../client/testing/simulation";
import { IdGeneratorImpl, ParticipantId, WaveId } from "../../../model/id";
import { ThreadState } from "../../../model/supplement/types";
import { ConversationStore } from "../store";

const DOMAIN = "example.com";
const WAVE = WaveId.of(DOMAIN, "w+fold");

function open(server: SimServer, loop: SimLoop, name: string, seed = name): { wave: OpenWave; failures: unknown[] } {
  const user = ParticipantId.of(`${name}@${DOMAIN}`);
  const connection = server.connect(user);
  const scheduler = new BackoffScheduler({ timers: loop, random: loop.random, maxMs: 2000 });
  const service = new RemoteWaveViewService(WAVE, connection, {
    onMarker: () => scheduler.reset(),
    clock: () => loop.now(),
  });
  const failures: unknown[] = [];
  const live = new LiveWaveView({
    waveId: WAVE,
    viewer: user,
    service,
    scheduler,
    clock: () => loop.now(),
    onListenerError: (error) => failures.push(error),
  });
  live.events.on("failed", ({ error }) => failures.push(error));
  const wave = new OpenWave(
    WAVE,
    live,
    new IdGeneratorImpl(DOMAIN, () => seed),
    () => {
      scheduler.cancel();
      service.dispose();
    },
    (error) => failures.push(error),
    { timers: loop, clock: () => loop.now() },
  );
  connection.connect();
  live.open();
  return { wave, failures };
}

const opened: OpenWave[] = [];

afterEach(() => {
  for (const wave of opened.splice(0)) {
    wave.close();
  }
});

interface Setup {
  loop: SimLoop;
  server: SimServer;
  alice: OpenWave;
  bob: OpenWave;
  store: ConversationStore;
  /** The messages of the conversation: the first has two replies, one below the other. */
  first: string;
  second: string;
  third: string;
  reply: string;
  nested: string;
  failures: () => unknown[];
}

function setup(seed: number): Setup {
  const loop = new SimLoop(seed);
  const server = new SimServer(loop);
  const a = open(server, loop, "alice");
  loop.runFor(1000);
  const first = a.wave.createRootConversation();
  a.wave.addParticipant(`bob@${DOMAIN}`);
  a.wave.appendText(first, "First line\nand more");
  const second = a.wave.appendBlip({ text: "Second" });
  const third = a.wave.appendBlip({ text: "Third" });
  const reply = a.wave.reply(first, { text: "A reply" }).blipId;
  const nested = a.wave.reply(reply, { text: "A reply to the reply" }).blipId;
  loop.runFor(1000);
  const b = open(server, loop, "bob");
  loop.runFor(1000);
  opened.push(a.wave, b.wave);
  // Alice has read what she wrote.
  a.wave.markRead();
  loop.runFor(1000);
  const store = new ConversationStore(a.wave, a.wave.observe()!);
  store.flush();
  return {
    loop,
    server,
    alice: a.wave,
    bob: b.wave,
    store,
    first,
    second,
    third,
    reply,
    nested,
    failures: () => [...a.failures, ...b.failures],
  };
}

const folded = (s: Setup, id: string): boolean => s.store.blips.get(id)!.folded.value;
const stored = (wave: OpenWave, store: ConversationStore, id: string): ThreadState | null =>
  wave.supplement.threadState(store.waveletId, id);

describe("folding a message", () => {
  test("only messages of the conversation itself fold; the fold is kept in the supplement", () => {
    const s = setup(1);
    expect(s.store.canFold(s.first)).toBe(true);
    expect(s.store.canFold(s.reply)).toBe(false);

    s.store.setFolded(s.reply, true);
    expect(folded(s, s.reply)).toBe(false);
    expect(stored(s.alice, s.store, s.reply)).toBeNull();

    s.store.toggleFolded(s.first);
    expect(folded(s, s.first)).toBe(true);
    expect(stored(s.alice, s.store, s.first)).toBe(ThreadState.Collapsed);
    // The threads of its replies keep their own state.
    const thread = s.store.threadOf(s.reply)!;
    expect(s.store.threads.get(thread)!.collapsed.value).toBe(false);
    expect(stored(s.alice, s.store, thread)).toBeNull();

    s.store.toggleFolded(s.first);
    expect(folded(s, s.first)).toBe(false);
    expect(stored(s.alice, s.store, s.first)).toBeNull();
    s.loop.runFor(1000);
    expect(s.failures()).toEqual([]);
  });

  test("another session of the same user sees the fold, live and when it opens; other users do not", () => {
    const s = setup(2);
    const again = open(s.server, s.loop, "alice", "alice2");
    s.loop.runFor(1000);
    opened.push(again.wave);
    const other = new ConversationStore(again.wave, again.wave.observe()!);
    other.flush();
    const bobs = new ConversationStore(s.bob, s.bob.observe()!);
    bobs.flush();

    s.store.setFolded(s.second, true);
    s.loop.runFor(2000);
    expect(other.blips.get(s.second)!.folded.value).toBe(true);
    expect(bobs.blips.get(s.second)!.folded.value).toBe(false);

    // A session opened afterwards starts with it folded.
    const late = open(s.server, s.loop, "alice", "alice3");
    s.loop.runFor(1000);
    opened.push(late.wave);
    const lateStore = new ConversationStore(late.wave, late.wave.observe()!);
    lateStore.flush();
    expect(lateStore.blips.get(s.second)!.folded.value).toBe(true);

    other.setFolded(s.second, false);
    s.loop.runFor(2000);
    expect(folded(s, s.second)).toBe(false);
    expect([...s.failures(), ...again.failures, ...late.failures]).toEqual([]);
  });

  test("the focus frame passes a folded message as one stop and does not stay inside it", () => {
    const s = setup(3);
    s.store.focus(s.nested, { scroll: false, dom: false });
    s.store.setFolded(s.first, true);
    // The frame was in a reply: it moves to the message.
    expect(s.store.focusedId.value).toBe(s.first);
    expect(folded(s, s.first)).toBe(true);

    s.store.moveDown();
    expect(s.store.focusedId.value).toBe(s.second);
    s.store.moveUp();
    expect(s.store.focusedId.value).toBe(s.first);
    // Being focused does not unfold it.
    expect(folded(s, s.first)).toBe(true);

    s.store.setFolded(s.first, false);
    s.store.moveDown();
    expect(s.store.focusedId.value).toBe(s.reply);
  });

  test("what must be seen unfolds: a reply focused, an edit, a new reply, the next unread", () => {
    const s = setup(4);
    s.store.setFolded(s.first, true);
    // A link to a reply inside.
    s.store.focus(s.nested);
    expect(folded(s, s.first)).toBe(false);
    expect(stored(s.alice, s.store, s.first)).toBeNull();

    s.store.setFolded(s.first, true);
    s.store.startEditing(s.first);
    expect(folded(s, s.first)).toBe(false);
    // The message being edited is not folded, nor is the one edited inside.
    s.store.setFolded(s.first, true);
    expect(folded(s, s.first)).toBe(false);
    s.store.stopEditing();

    s.store.setFolded(s.second, true);
    s.store.reply(s.second);
    expect(folded(s, s.second)).toBe(false);
    s.store.stopEditing();
    s.loop.runFor(1000);

    // Bob writes in a folded message: it stays folded and counts the unread
    // reply; "Next unread" then opens it.
    s.store.focus(s.third, { scroll: false, dom: false });
    s.store.setFolded(s.first, true);
    const bobsReply = s.bob.reply(s.reply, { text: "From Bob" }).blipId;
    s.loop.runFor(2000);
    s.store.flush();
    expect(folded(s, s.first)).toBe(true);
    expect(s.store.replyCounts(s.first)).toEqual({ total: 3, unread: 1 });
    s.store.nextUnread();
    expect(s.store.focusedId.value).toBe(bobsReply);
    expect(folded(s, s.first)).toBe(false);
    expect(s.failures()).toEqual([]);
  });

  test("fold all and unfold all, in one change, leaving the message being edited open", () => {
    const s = setup(5);
    expect(s.store.foldCounts()).toEqual({ total: 3, folded: 0 });
    s.store.startEditing(s.reply);
    s.store.foldAll(true);
    // The first message holds the reply being edited.
    expect([s.first, s.second, s.third].map((id) => folded(s, id))).toEqual([false, true, true]);
    s.store.stopEditing();
    s.store.foldAll(true);
    expect(s.store.foldCounts()).toEqual({ total: 3, folded: 3 });
    expect(s.store.focusedId.value).toBe(s.first);
    s.loop.runFor(1000);

    s.store.foldAll(false);
    expect(s.store.foldCounts()).toEqual({ total: 3, folded: 0 });
    for (const id of [s.first, s.second, s.third]) {
      expect(stored(s.alice, s.store, id)).toBeNull();
    }
    s.loop.runFor(1000);
    expect(s.failures()).toEqual([]);
  });

  test("the line of a folded message: the start of its text and its replies", () => {
    const s = setup(6);
    expect(s.store.summaryOf(s.first)).toBe("First line");
    expect(s.store.summaryOf(s.second)).toBe("Second");
    expect(s.store.replyCounts(s.first)).toEqual({ total: 2, unread: 0 });
    expect(s.store.replyCounts(s.second)).toEqual({ total: 0, unread: 0 });

    // A change of the text reaches the line.
    s.store.setFolded(s.second, true);
    const before = s.store.blips.get(s.second)!.meta.value;
    s.bob.appendText(s.second, " thoughts");
    s.loop.runFor(2000);
    expect(s.store.summaryOf(s.second)).toBe("Second thoughts");
    expect(s.store.blips.get(s.second)!.meta.value).toBeGreaterThan(before);
  });

  test("a folded message that is deleted leaves nothing behind", () => {
    const s = setup(7);
    s.store.setFolded(s.third, true);
    s.store.deleteBlip(s.third);
    s.loop.runFor(1000);
    s.store.flush();
    expect(s.store.blips.has(s.third)).toBe(false);
    expect(s.store.foldCounts()).toEqual({ total: 2, folded: 0 });
    expect(s.failures()).toEqual([]);
  });
});

describe("opening a wave at the first unread message", () => {
  test("nothing unread: no message gets the focus frame", () => {
    const s = setup(11);
    expect(s.store.firstUnread()).toBeNull();
    s.store.openAtUnread();
    expect(s.store.focusedId.value).toBeNull();
  });

  test("the first unread message in reading order, asked to the top of the view", () => {
    const s = setup(12);
    const late = s.bob.appendBlip({ text: "Later" });
    const early = s.bob.reply(s.second, { text: "Earlier in the order" }).blipId;
    s.loop.runFor(2000);
    s.store.flush();
    expect(s.store.firstUnread()).toBe(early);
    s.store.openAtUnread();
    expect(s.store.focusedId.value).toBe(early);
    expect(s.store.blips.get(early)!.focusRequest.value).toEqual({ scroll: true, dom: false, block: "start" });
    // The one after it is still unread.
    expect(s.store.firstUnread()).toBe(late);
    expect(s.failures()).toEqual([]);
  });

  test("an unread reply in a folded message unfolds it; an unread folded message stays folded", () => {
    const s = setup(13);
    s.store.setFolded(s.first, true);
    const inFolded = s.bob.reply(s.reply, { text: "From Bob" }).blipId;
    s.loop.runFor(2000);
    s.store.flush();
    s.store.openAtUnread();
    expect(s.store.focusedId.value).toBe(inFolded);
    expect(folded(s, s.first)).toBe(false);

    const t = setup(14);
    const bobs = t.bob.appendBlip({ text: "Bob's own" });
    t.loop.runFor(2000);
    t.store.flush();
    t.store.setFolded(bobs, true);
    t.store.openAtUnread();
    expect(t.store.focusedId.value).toBe(bobs);
    expect(folded(t, bobs)).toBe(true);
    expect(t.store.firstUnread()).toBe(bobs);
    t.store.focus(t.first);
    expect(t.store.firstUnread()).toBe(bobs);
    t.store.focus(bobs);
    t.store.nextUnread();
    expect(folded(t, bobs)).toBe(false);
    expect(t.store.firstUnread()).toBeNull();
    t.store.setFolded(bobs, true);
    expect(t.alice.readingBlip()).toBeNull();
    t.store.toggleFolded(bobs);
    expect(t.alice.readingBlip()?.blipId).toBe(bobs);
  });

  test("folding around a focused reply leaves its unseen parent unread", () => {
    const s = setup(16);
    const parent = s.bob.appendBlip({ text: "Preview\nMore text" });
    const child = s.bob.reply(parent, { text: "Reply" }).blipId;
    s.loop.runFor(2000);
    s.store.flush();
    s.store.focus(child);
    s.store.setFolded(parent, true);
    expect(s.store.focusedId.value).toBe(parent);
    expect(s.alice.readingBlip()).toBeNull();
    expect(s.store.firstUnread()).toBe(parent);
    s.store.dispose();
    expect(s.alice.supplement.isUnread(s.store.waveletId, parent)).toBe(true);
    expect(s.failures()).toEqual([]);
  });

  test("a message that already has the focus frame keeps it", () => {
    const s = setup(15);
    s.bob.appendBlip({ text: "Later" });
    s.loop.runFor(2000);
    s.store.flush();
    s.store.focus(s.second, { scroll: false, dom: false });
    s.store.openAtUnread();
    expect(s.store.focusedId.value).toBe(s.second);
  });
});

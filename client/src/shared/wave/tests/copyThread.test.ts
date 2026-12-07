// Copying and moving a message with its replies, between two waves and
// inside one. Two users on the simulated server.

import { afterEach, describe, expect, test } from "vitest";

import { BackoffScheduler } from "../../../client/backoffScheduler";
import { LiveWaveView } from "../../../client/liveWaveView";
import { OpenWave } from "../../../client/openWave";
import { RemoteWaveViewService } from "../../../client/remoteWaveViewService";
import { SimLoop, SimServer } from "../../../client/testing/simulation";
import type { Conversation, ConversationBlip } from "../../../model/conversation";
import { XmlFragment } from "../../../model/doc";
import { Attributes } from "../../../model/docop";
import { IdGeneratorImpl, ParticipantId, WaveId } from "../../../model/id";
import { type Side, copyThread, countThread, moveRefusal, moveThread } from "../copyThread";
import { pendingThread } from "../pendingThread";
import { ConversationStore } from "../store";

const DOMAIN = "example.com";
const FROM = WaveId.of(DOMAIN, "w+from");
const TO = WaveId.of(DOMAIN, "w+to");

const failures: unknown[] = [];
const opened: OpenWave[] = [];

function open(server: SimServer, loop: SimLoop, name: string, waveId: WaveId): OpenWave {
  const user = ParticipantId.of(`${name}@${DOMAIN}`);
  const connection = server.connect(user);
  const scheduler = new BackoffScheduler({ timers: loop, random: loop.random, maxMs: 2000 });
  const service = new RemoteWaveViewService(waveId, connection, {
    onMarker: () => scheduler.reset(),
    clock: () => loop.now(),
  });
  const live = new LiveWaveView({
    waveId,
    viewer: user,
    service,
    scheduler,
    clock: () => loop.now(),
    onListenerError: (error) => failures.push(error),
  });
  live.events.on("failed", ({ error }) => failures.push(error));
  const wave = new OpenWave(
    waveId,
    live,
    // A seed per wave and user: ids of one wave do not depend on the other.
    new IdGeneratorImpl(DOMAIN, () => `${name}${waveId.id.slice(2)}`),
    () => {
      scheduler.cancel();
      service.dispose();
    },
    (error) => failures.push(error),
    { timers: loop, clock: () => loop.now() },
  );
  connection.connect();
  live.open();
  opened.push(wave);
  return wave;
}

afterEach(() => {
  for (const wave of opened.splice(0)) {
    wave.close();
  }
  failures.length = 0;
  pendingThread.value = null;
});

/** Lets promises settle and the simulated time pass, until the work is done. */
async function settle<T>(loop: SimLoop, work: Promise<T>): Promise<T> {
  let done = false;
  let result: T | undefined;
  let failure: unknown;
  let failed = false;
  work.then(
    (value) => {
      result = value;
      done = true;
    },
    (error) => {
      failure = error;
      failed = true;
      done = true;
    },
  );
  for (let i = 0; i < 50 && !done; i++) {
    await Promise.resolve();
    await Promise.resolve();
    loop.runFor(200);
  }
  if (!done) {
    throw new Error("the work did not finish");
  }
  if (failed) {
    throw failure;
  }
  return result as T;
}

/** The tree under a blip as text: `text[inline reply|..](reply|..)`. */
function shape(wave: OpenWave, blipId: string): string {
  const conversation = wave.conversation()!;
  const show = (c: Conversation, blip: ConversationBlip): string => {
    let out = wave.blipText(blip.id) ?? "?";
    for (const { thread, location } of c.locateReplyThreads(blip)) {
      const inner = thread.blips.map((b) => show(c, b)).join("|");
      out += location !== null ? `[${location}:${inner}]` : `(${inner})`;
    }
    return out;
  };
  return show(conversation, conversation.blip(blipId)!);
}

function allIds(wave: OpenWave): string[] {
  return wave.conversation()!.blipsDepthFirst().map((b) => b.id);
}

/**
 * Alice's wave "from" with Bob on it:
 *   Title
 *   Question            <- `question`
 *     (Answer (Thanks), Second answer)
 *     [inline at "Ques|tion": Aside]
 *   Last
 * and her wave "to": Target, Other.
 */
function setup(seed: number) {
  const loop = new SimLoop(seed);
  const server = new SimServer(loop);
  const from = open(server, loop, "alice", FROM);
  const to = open(server, loop, "alice", TO);
  loop.runFor(1000);
  const fromRoot = from.createRootConversation();
  from.addParticipant(`bob@${DOMAIN}`);
  from.appendText(fromRoot, "Title");
  const question = from.appendBlip({ text: "Question" });
  const answer = from.reply(question, { text: "Answer" });
  const thanks = from.reply(answer.blipId, { text: "Thanks" }).blipId;
  from.appendBlip({ threadId: answer.threadId, text: "Second answer" });
  const range = from.blipTextRange(question)!;
  const aside = from.inlineReply(question, range.start + 4, { text: "Aside" }).blipId;
  const last = from.appendBlip({ text: "Last" });
  const toRoot = to.createRootConversation();
  to.addParticipant(`bob@${DOMAIN}`);
  to.appendText(toRoot, "Target");
  const other = to.appendBlip({ text: "Other" });
  loop.runFor(1000);
  const bobFrom = open(server, loop, "bob", FROM);
  const bobTo = open(server, loop, "bob", TO);
  loop.runFor(1000);
  const source: Side = { wave: from, target: {} };
  const dest: Side = { wave: to, target: {} };
  return { loop, from, to, bobFrom, bobTo, source, dest, fromRoot, question, answer: answer.blipId, thanks, aside, last, toRoot, other };
}

const QUESTION = "Question[7:Aside](Answer(Thanks)|Second answer)";

describe("copying a message with its replies", () => {
  test("the shape of the test wave", () => {
    const s = setup(1);
    expect(shape(s.from, s.question)).toBe(QUESTION);
    expect(countThread(s.source, s.question)).toBe(5);
    expect(countThread(s.source, "b+none")).toBe(0);
  });

  test("to the end of another wave: the same tree with new ids, for the others too", async () => {
    const s = setup(2);
    const before = allIds(s.to);
    const result = await settle(s.loop, copyThread(s.source, s.question, s.dest, { atEnd: true }));
    s.loop.runFor(2000);
    expect(result.blips).toBe(5);
    expect(result.attachmentsLeft).toBe(0);
    expect(shape(s.to, result.blipId)).toBe(QUESTION);
    expect(s.to.conversation()!.rootThread.blips.map((b) => b.id)).toEqual([s.toRoot, s.other, result.blipId]);
    expect(allIds(s.to).length).toBe(before.length + 5);
    // Bob sees the same.
    expect(shape(s.bobTo, result.blipId)).toBe(QUESTION);
    // The source is as it was.
    expect(shape(s.from, s.question)).toBe(QUESTION);
    expect(failures).toEqual([]);
  });

  test("as a reply to a message of another wave", async () => {
    const s = setup(3);
    const result = await settle(s.loop, copyThread(s.source, s.answer, s.dest, { replyTo: s.other }));
    s.loop.runFor(2000);
    expect(shape(s.bobTo, s.other)).toBe("Other(Answer(Thanks))");
    expect(result.blips).toBe(2);
    expect(failures).toEqual([]);
  });

  test("inside the same wave, also into its own replies", async () => {
    const s = setup(4);
    const result = await settle(s.loop, copyThread(s.source, s.question, s.source, { replyTo: s.thanks }));
    s.loop.runFor(2000);
    expect(result.blips).toBe(5);
    expect(shape(s.bobFrom, s.question)).toBe(
      `Question[7:Aside](Answer(Thanks(${QUESTION}))|Second answer)`,
    );
    expect(new Set(allIds(s.from)).size).toBe(allIds(s.from).length);
    expect(failures).toEqual([]);
  });

  test("two inline replies keep their places", async () => {
    const s = setup(5);
    const range = s.from.blipTextRange(s.question)!;
    // Before the first one, and at the end.
    s.from.inlineReply(s.question, range.start + 1, { text: "Early" });
    s.from.inlineReply(s.question, s.from.blipTextRange(s.question)!.end, { text: "Late" });
    s.loop.runFor(1000);
    const original = shape(s.from, s.question);
    expect(original).toBe("Question[4:Early][9:Aside][15:Late](Answer(Thanks)|Second answer)");
    const result = await settle(s.loop, copyThread(s.source, s.question, s.dest, { atEnd: true }));
    s.loop.runFor(2000);
    expect(shape(s.bobTo, result.blipId)).toBe(original);
    expect(failures).toEqual([]);
  });

  test("styled text around an inline reply is kept", async () => {
    const s = setup(16);
    const range = s.from.blipTextRange(s.question)!;
    // Ends where the anchor is, and one that spans it.
    s.from.setAnnotation(s.question, range.start, range.start + 4, "style/fontWeight", "bold");
    s.from.setAnnotation(s.question, range.start + 2, s.from.blipTextRange(s.question)!.end, "style/fontStyle", "italic");
    s.loop.runFor(1000);
    const result = await settle(s.loop, copyThread(s.source, s.question, s.dest, { atEnd: true }));
    s.loop.runFor(2000);
    expect(shape(s.bobTo, result.blipId)).toBe(QUESTION);
    // The anchor is put back at its location; which side of a style's end
    // it falls on does not show.
    const strip = (xml: string): string => xml.replace(/<reply id="[^"]*"><\/reply>|<reply id="[^"]*"\/>/g, "");
    expect(strip(s.bobTo.blipXml(result.blipId)!)).toBe(strip(s.from.blipXml(s.question)!));
    expect(strip(s.from.blipXml(s.question)!)).toContain('"style/fontWeight"="bold"');
    expect(s.from.blipXml(s.question)).toContain("<reply");
    expect(failures).toEqual([]);
  });

  test("a message that is gone is refused", async () => {
    const s = setup(6);
    await expect(settle(s.loop, copyThread(s.source, "b+none", s.dest, { atEnd: true }))).rejects.toThrow(
      "no longer there",
    );
    await expect(
      settle(s.loop, copyThread(s.source, s.question, s.dest, { replyTo: "b+none" })),
    ).rejects.toThrow("no longer there");
    expect(allIds(s.to)).toEqual([s.toRoot, s.other]);
  });
});

describe("attachments", () => {
  function withImage(s: ReturnType<typeof setup>): void {
    s.from.editBlip(s.answer, (doc) => {
      doc.insertXml(
        s.from.blipTextRange(s.answer)!.end,
        XmlFragment.text("photo").wrap("caption").wrapWithAttributes("image", Attributes.fromRecord({ attachment: "att1" })),
      );
    });
    s.loop.runFor(1000);
  }

  test("are copied for another wave and kept inside one", async () => {
    const s = setup(7);
    withImage(s);
    const asked: string[] = [];
    const copyAttachment = async (id: string): Promise<string> => {
      asked.push(id);
      return `new-${id}`;
    };
    const across = await settle(s.loop, copyThread(s.source, s.question, s.dest, { atEnd: true }, { copyAttachment }));
    s.loop.runFor(2000);
    expect(asked).toEqual(["att1"]);
    expect(across.attachmentsLeft).toBe(0);
    const copied = s.bobTo.conversation()!.blip(across.blipId)!.replyThreads[0]!.blips[0]!.id;
    expect(s.bobTo.blipXml(copied)).toContain('<image attachment="new-att1"><caption>photo</caption></image>');

    const within = await settle(s.loop, copyThread(s.source, s.answer, s.source, { atEnd: true }, { copyAttachment }));
    s.loop.runFor(2000);
    expect(asked).toEqual(["att1"]);
    expect(s.from.blipXml(within.blipId)).toContain('attachment="att1"');
    expect(failures).toEqual([]);
  });

  test("one that cannot be copied keeps its id and is counted; a move then keeps the original", async () => {
    const s = setup(8);
    withImage(s);
    const copyAttachment = (): Promise<string> => Promise.reject(new Error("refused"));
    const result = await settle(s.loop, moveThread(s.source, s.answer, s.dest, { atEnd: true }, { copyAttachment }));
    s.loop.runFor(2000);
    expect(result.attachmentsLeft).toBe(1);
    expect(result.moved).toBe(false);
    expect(s.to.blipXml(result.blipId)).toContain('attachment="att1"');
    expect(s.from.conversation()!.blip(s.answer)).not.toBeNull();
    expect(failures).toEqual([]);
  });
});

describe("moving a message with its replies", () => {
  test("to another wave: the copy is there, the original gone, for the others too", async () => {
    const s = setup(9);
    const result = await settle(s.loop, moveThread(s.source, s.question, s.dest, { replyTo: s.other }));
    s.loop.runFor(2000);
    expect(result.moved).toBe(true);
    expect(shape(s.bobTo, s.other)).toBe(`Other(${QUESTION})`);
    expect(s.bobFrom.conversation()!.rootThread.blips.map((b) => b.id)).toEqual([s.fromRoot, s.last]);
    expect(allIds(s.bobFrom)).toEqual([s.fromRoot, s.last]);
    expect(failures).toEqual([]);
  });

  test("inside the same wave", async () => {
    const s = setup(10);
    const result = await settle(s.loop, moveThread(s.source, s.answer, s.source, { replyTo: s.last }));
    s.loop.runFor(2000);
    expect(result.moved).toBe(true);
    expect(shape(s.bobFrom, s.question)).toBe("Question[7:Aside](Second answer)");
    expect(shape(s.bobFrom, s.last)).toBe("Last(Answer(Thanks))");
    expect(failures).toEqual([]);
  });

  test("the first message and a place in its own replies are refused", async () => {
    const s = setup(11);
    expect(moveRefusal(s.source, s.fromRoot, s.dest, { atEnd: true })).toContain("first message");
    expect(moveRefusal(s.source, s.question, s.source, { replyTo: s.thanks })).toContain("own replies");
    expect(moveRefusal(s.source, s.question, s.source, { replyTo: s.question })).toContain("own replies");
    expect(moveRefusal(s.source, s.question, s.source, { replyTo: s.last })).toBeNull();
    // The same blip id in another wave is another message.
    expect(moveRefusal(s.source, s.question, s.dest, { replyTo: s.other })).toBeNull();
    const before = allIds(s.from);
    await expect(settle(s.loop, moveThread(s.source, s.question, s.source, { replyTo: s.thanks }))).rejects.toThrow(
      "own replies",
    );
    expect(allIds(s.from)).toEqual(before);
  });
});

describe("the store: hold, then paste", () => {
  function stores(s: ReturnType<typeof setup>) {
    const borrowWave = async (waveId: string) => ({
      wave: waveId === FROM.serialise() ? s.from : s.to,
      release: () => undefined,
    });
    const fromStore = new ConversationStore(s.from, s.from.observe()!, { borrowWave });
    const toStore = new ConversationStore(s.to, s.to.observe()!, { borrowWave });
    return { fromStore, toStore };
  }

  test("copy to another wave: pasted as a reply, focused, nothing held after", async () => {
    const s = setup(12);
    const { fromStore, toStore } = stores(s);
    fromStore.holdThread(s.question, "copy");
    expect(pendingThread.value).toMatchObject({ blipId: s.question, mode: "copy", replies: 4 });
    await settle(s.loop, toStore.pasteThread({ replyTo: s.other }));
    s.loop.runFor(2000);
    expect(pendingThread.value).toBeNull();
    expect(toStore.pasting.value).toBe(false);
    expect(toStore.error.value).toBeNull();
    expect(shape(s.bobTo, s.other)).toBe(`Other(${QUESTION})`);
    const copy = s.to.conversation()!.blip(s.other)!.replyThreads[0]!.blips[0]!.id;
    expect(toStore.focusedId.value).toBe(copy);
    expect(shape(s.from, s.question)).toBe(QUESTION);
    expect(failures).toEqual([]);
  });

  test("move inside one wave, to the end", async () => {
    const s = setup(13);
    const { fromStore } = stores(s);
    fromStore.holdThread(s.answer, "move");
    await settle(s.loop, fromStore.pasteThread({ atEnd: true }));
    s.loop.runFor(2000);
    expect(pendingThread.value).toBeNull();
    expect(fromStore.error.value).toBeNull();
    expect(shape(s.bobFrom, s.question)).toBe("Question[7:Aside](Second answer)");
    const end = s.bobFrom.conversation()!.rootThread.blips.at(-1)!.id;
    expect(shape(s.bobFrom, end)).toBe("Answer(Thanks)");
    expect(fromStore.blips.has(s.answer)).toBe(false);
    expect(failures).toEqual([]);
  });

  test("a refused move says why and keeps the message held", async () => {
    const s = setup(14);
    const { fromStore } = stores(s);
    fromStore.holdThread(s.question, "move");
    await settle(s.loop, fromStore.pasteThread({ replyTo: s.thanks }));
    expect(fromStore.error.value).toContain("own replies");
    expect(pendingThread.value).not.toBeNull();
    expect(shape(s.from, s.question)).toBe(QUESTION);
  });

  test("pasting with nothing held does nothing", async () => {
    const s = setup(15);
    const { toStore } = stores(s);
    await settle(s.loop, toStore.pasteThread({ atEnd: true }));
    expect(allIds(s.to)).toEqual([s.toRoot, s.other]);
    expect(toStore.error.value).toBeNull();
  });
});

describe("moving a message up and down among its neighbours", () => {
  test("it stays the same message, with its replies, for the others too", () => {
    const s = setup(20);
    const store = new ConversationStore(s.from, s.from.observe()!);
    const vm = store.blips.get(s.question);
    expect(vm).toBeDefined();
    // The first message stays first.
    expect(store.canShift(s.fromRoot, "down")).toBe(false);
    expect(store.canShift(s.question, "up")).toBe(false);
    expect(store.canShift(s.last, "down")).toBe(false);
    store.shift(s.question, "up");
    expect(s.from.conversation()!.rootThread.blips.map((b) => b.id)).toEqual([s.fromRoot, s.question, s.last]);

    store.shift(s.question, "down");
    s.loop.runFor(2000);
    expect(s.from.conversation()!.rootThread.blips.map((b) => b.id)).toEqual([s.fromRoot, s.last, s.question]);
    expect(s.bobFrom.conversation()!.rootThread.blips.map((b) => b.id)).toEqual([s.fromRoot, s.last, s.question]);
    expect(shape(s.bobFrom, s.question)).toBe(QUESTION);
    expect(store.blips.get(s.question)).toBe(vm);
    expect(store.focusedId.peek()).toBe(s.question);
    expect(store.threads.get("")!.blipIds.peek()).toEqual([s.fromRoot, s.last, s.question]);

    // A reply moves in its own thread.
    store.shift(s.answer, "down");
    s.loop.runFor(2000);
    expect(shape(s.bobFrom, s.question)).toBe("Question[7:Aside](Second answer|Answer(Thanks))");
    expect(failures).toEqual([]);
  });
});

// Editing the root blip's first line changes the wave's title with it, even an
// explicit one; other edits keep it. Two users on the simulated server.


import { afterEach, describe, expect, test } from "vitest";

import { BackoffScheduler } from "../../../client/backoffScheduler";
import { LiveWaveView } from "../../../client/liveWaveView";
import { OpenWave } from "../../../client/openWave";
import { RemoteWaveViewService } from "../../../client/remoteWaveViewService";
import { SimLoop, SimServer } from "../../../client/testing/simulation";
import { IdGeneratorImpl, ParticipantId, WaveId } from "../../../model/id";
import { XmlFragment } from "../../../model/doc";
import { ConversationStore } from "../store";

const DOMAIN = "example.com";
const WAVE = WaveId.of(DOMAIN, "w+title");

function open(server: SimServer, loop: SimLoop, name: string): { wave: OpenWave; failures: unknown[] } {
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
    new IdGeneratorImpl(DOMAIN, () => name),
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

/** Alice's wave "Question" / "Second", Bob in it, and Alice's store. */
function setup(seed: number) {
  const loop = new SimLoop(seed);
  const server = new SimServer(loop);
  const a = open(server, loop, "alice");
  loop.runFor(1000);
  const root = a.wave.createRootConversation();
  a.wave.addParticipant(`bob@${DOMAIN}`);
  a.wave.appendText(root, "Question");
  const end = a.wave.blipTextRange(root)!.end;
  a.wave.editBlip(root, (doc) => doc.insertXml(end, XmlFragment.parse("<line/>")));
  a.wave.appendText(root, "Second");
  loop.runFor(1000);
  const b = open(server, loop, "bob");
  loop.runFor(1000);
  opened.push(a.wave, b.wave);
  const store = new ConversationStore(a.wave, a.wave.observe()!);
  // Where the first line's text ends, before the second line.
  const firstLineEnd = a.wave.blipTextRange(root)!.start + "Question".length;
  return { loop, alice: a.wave, bob: b.wave, store, root, firstLineEnd, failures: [...a.failures, ...b.failures] };
}

describe("the title follows the first line", () => {
  test("editing the first line changes an explicit title; other edits keep it", () => {
    const s = setup(3);
    s.alice.setTitle("Fixed title");
    s.store.startEditing(s.root);
    // The second line: the explicit title stays.
    s.alice.appendText(s.root, " more");
    s.store.onLocalEdit(s.root);
    expect(s.alice.title()).toBe("Fixed title");
    // The first line: the title becomes it, and keeps following it.
    s.alice.insertText(s.root, s.firstLineEnd, " now");
    s.store.onLocalEdit(s.root);
    expect(s.alice.title()).toBe("Question now");
    s.alice.insertText(s.root, s.firstLineEnd + 4, "!");
    s.store.onLocalEdit(s.root);
    expect(s.alice.title()).toBe("Question now!");
    s.store.stopEditing();
    s.loop.runFor(1000);
    expect(s.bob.title()).toBe("Question now!");
    expect(s.failures).toEqual([]);
  });

  test("an implicit title follows the first line as before", () => {
    const s = setup(5);
    s.store.startEditing(s.root);
    s.alice.insertText(s.root, s.firstLineEnd, "s");
    s.store.onLocalEdit(s.root);
    expect(s.alice.title()).toBe("Questions");
    s.alice.appendText(s.root, " line");
    s.store.onLocalEdit(s.root);
    expect(s.alice.title()).toBe("Questions");
  });

  test("someone else's change to the first line is not taken for this user's", () => {
    const s = setup(7);
    s.alice.setTitle("Fixed title");
    s.loop.runFor(1000);
    s.store.startEditing(s.root);
    s.bob.insertText(s.root, s.firstLineEnd, " (bob)");
    s.loop.runFor(1000);
    expect(s.alice.blipText(s.root)).toContain("(bob)");
    s.alice.appendText(s.root, " more");
    s.store.onLocalEdit(s.root);
    expect(s.alice.title()).toBe("Fixed title");
  });
});

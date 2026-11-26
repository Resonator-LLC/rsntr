// Deleting the last message of a wave deletes the wave: everyone is
// removed from it, so it leaves every list. Two users on the simulated
// server.

import { afterEach, describe, expect, test, vi } from "vitest";

import { BackoffScheduler } from "../../../client/backoffScheduler";
import { LiveWaveView } from "../../../client/liveWaveView";
import { OpenWave } from "../../../client/openWave";
import { RemoteWaveViewService } from "../../../client/remoteWaveViewService";
import { SimLoop, SimServer } from "../../../client/testing/simulation";
import { IdGeneratorImpl, ParticipantId, WaveId } from "../../../model/id";
import { ConversationStore } from "../store";

const DOMAIN = "example.com";
const WAVE = WaveId.of(DOMAIN, "w+delete");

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

/** Alice's wave with Bob on it: two messages, a reply to the first. */
function setup(seed: number) {
  const loop = new SimLoop(seed);
  const server = new SimServer(loop);
  const a = open(server, loop, "alice");
  loop.runFor(1000);
  const root = a.wave.createRootConversation();
  a.wave.addParticipant(`bob@${DOMAIN}`);
  a.wave.appendText(root, "Question");
  const reply = a.wave.reply(root, { text: "Answer" }).blipId;
  const second = a.wave.appendBlip({ text: "Another" });
  loop.runFor(1000);
  const b = open(server, loop, "bob");
  loop.runFor(1000);
  opened.push(a.wave, b.wave);
  const deleted = vi.fn();
  const store = new ConversationStore(a.wave, a.wave.observe()!, { onWaveDeleted: deleted });
  const people = (wave: OpenWave) => wave.participants().map((p) => p.address);
  return { loop, alice: a.wave, bob: b.wave, store, root, reply, second, deleted, people, failures: () => [...a.failures, ...b.failures] };
}

describe("deleting the last message", () => {
  test("deletes the wave: everyone is removed, for the others too", () => {
    const s = setup(1);
    expect(s.store.deletesWave(s.root)).toBe(false);
    expect(s.store.deletesWave(s.reply)).toBe(false);
    s.store.deleteBlip(s.second);
    s.loop.runFor(1000);
    expect(s.people(s.alice)).toEqual([`alice@${DOMAIN}`, `bob@${DOMAIN}`]);
    expect(s.deleted).not.toHaveBeenCalled();

    // The reply goes with the first message: nothing is left.
    expect(s.store.deletesWave(s.reply)).toBe(false);
    expect(s.store.deletesWave(s.root)).toBe(true);
    s.store.deleteBlip(s.root);
    expect(s.store.blips.size).toBe(0);
    expect(s.people(s.alice)).toEqual([]);
    expect(s.deleted).toHaveBeenCalledTimes(1);
    s.loop.runFor(2000);
    expect(s.alice.unsavedState.unacknowledged).toBe(0);
    expect(s.people(s.bob)).toEqual([]);
    expect(s.failures()).toEqual([]);
  });

  test("deleting other messages leaves the wave and its participants", () => {
    const s = setup(2);
    s.store.deleteBlip(s.reply);
    s.store.deleteBlip(s.root);
    s.loop.runFor(1000);
    expect(s.store.blips.size).toBe(1);
    expect(s.people(s.alice)).toEqual([`alice@${DOMAIN}`, `bob@${DOMAIN}`]);
    expect(s.deleted).not.toHaveBeenCalled();
    expect(s.failures()).toEqual([]);
  });
});

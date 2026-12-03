import { describe, expect, test } from "vitest";

import type { OpenWave, WaveClient } from "../../client";
import { SharedWaves, sharedWaves } from "./sharedWaves";

function fakeWave(id: string, saved = true) {
  let done: () => void = () => {};
  const wave = {
    id,
    closed: 0,
    state: "open",
    unsavedState: { saved },
    whenOpened: async () => wave,
    whenSaved: () => new Promise<void>((resolve) => (done = resolve)),
    close: () => void wave.closed++,
    save: () => done(),
  };
  return wave;
}

function make() {
  const waves = new Map<string, ReturnType<typeof fakeWave>>();
  const client = {
    attachWave: (id: string) => {
      const have = waves.get(id) ?? fakeWave(id);
      waves.set(id, have);
      return have as unknown as OpenWave;
    },
    createWave: async () => {
      const wave = fakeWave(`new${waves.size}`);
      waves.set(wave.id, wave);
      return { wave: wave as unknown as OpenWave, rootBlipId: "b+1" };
    },
  } as unknown as WaveClient;
  return { client, waves, holder: new SharedWaves(client) };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("the shared count of open waves", () => {
  test("a wave is closed after the last of its users let it go", async () => {
    const { holder, waves } = make();
    const panel = holder.attach("w1");
    const planner = await holder.open("w1");
    expect(planner).toBe(panel);
    expect(holder.uses(panel)).toBe(2);
    holder.release(panel);
    expect(waves.get("w1")!.closed).toBe(0);
    holder.release(planner);
    expect(waves.get("w1")!.closed).toBe(1);
    // one release too many does nothing
    holder.release(planner);
    expect(waves.get("w1")!.closed).toBe(1);
  });

  test("unsaved changes go out before the wave is closed, and a wave taken again meanwhile stays open", async () => {
    const { holder, waves } = make();
    waves.set("w1", fakeWave("w1", false));
    const first = holder.attach("w1");
    holder.release(first);
    expect(waves.get("w1")!.closed).toBe(0);
    const again = holder.attach("w1");
    waves.get("w1")!.save();
    await tick();
    expect(waves.get("w1")!.closed).toBe(0);
    waves.get("w1")!.unsavedState.saved = true;
    holder.release(again);
    expect(waves.get("w1")!.closed).toBe(1);
  });

  test("a created wave is held; a wave that cannot be opened is not", async () => {
    const { holder, waves, client } = make();
    const made = await holder.create();
    expect(holder.uses(made)).toBe(1);
    const broken = fakeWave("bad");
    broken.whenOpened = async () => {
      throw new Error("no");
    };
    waves.set("bad", broken);
    await expect(holder.open("bad")).rejects.toThrow("no");
    expect(broken.closed).toBe(1);
    // one holder per client
    expect(sharedWaves(client)).toBe(sharedWaves(client));
  });
});

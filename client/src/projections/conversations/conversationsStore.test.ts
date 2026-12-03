// @vitest-environment happy-dom
import { describe, expect, test } from "vitest";

import { waveRoute } from "../../app/route";
import { testProjection, testServices } from "../../app/testing";
import type { WaveClient } from "../../client";
import { ConversationsStore } from "./conversationsStore";

async function make(createWave: () => Promise<unknown>) {
  const made = testServices([testProjection("conversations"), testProjection("agenda")]);
  (made.services.client as unknown as { createWave: WaveClient["createWave"] }).createWave =
    createWave as WaveClient["createWave"];
  await made.services.session.start();
  return { ...made, store: new ConversationsStore(made.services) };
}

const created = (id: string) => async () => ({ wave: { waveId: { serialise: () => id } } });

describe("the Conversations store", () => {
  test("New wave opens the wave, marks it new and asks the list to search", async () => {
    const { store, services, location } = await make(created("example.com/w+new"));
    await store.newWave();
    expect(services.nav.route.value).toEqual(waveRoute("example.com/w+new"));
    expect(location.fragment()).toBe("#example.com/w+new");
    expect(store.newWaveId.value).toBe("example.com/w+new");
    expect(store.refreshToken.value).toBe(1);
    expect(store.creatingWave.value).toBe(false);
    store.dispose();
  });

  test("the wave is new only while it is the one shown", async () => {
    const { store, services, location } = await make(created("example.com/w+new"));
    await store.newWave();
    services.nav.openWave("example.com/w+other");
    expect(store.newWaveId.value).toBeNull();
    // Back on it, it is an old wave.
    location.back();
    expect(services.nav.route.value).toEqual(waveRoute("example.com/w+new"));
    expect(store.newWaveId.value).toBeNull();
    store.dispose();
  });

  test("a failure is reported above the place and nothing opens", async () => {
    const { store, services, location } = await make(async () => {
      throw new Error("no");
    });
    await store.newWave();
    expect(services.shell.problem.value).toContain("could not be created");
    expect(location.entries.length).toBe(1);
    expect(store.newWaveId.value).toBeNull();
    services.shell.dismissProblem();
    expect(services.shell.problem.value).toBeNull();
    store.dispose();
  });

  test("after dispose the route is no longer followed", async () => {
    const { store, services } = await make(created("example.com/w+new"));
    await store.newWave();
    store.dispose();
    services.nav.goToProjection("agenda");
    expect(store.newWaveId.value).toBe("example.com/w+new");
  });
});

import { expect, test } from "vitest";

import type { WaveClient } from "../../client";
import type { Item } from "../../planner";
import type { PlannerStore } from "../../planner/stores/plannerStore";
import { FilesStore } from "./filesStore";

// A store whose server fails the first `failures` cleanups.
function rig(failures: number) {
  const calls = { deleteWave: 0, removeFile: 0 };
  const reports: string[] = [];
  const failing = (count: () => number) => {
    if (count() <= failures) throw new Error("the server is away");
  };
  const client = {
    api: {
      deleteWave: async () => {
        calls.deleteWave += 1;
        failing(() => calls.deleteWave);
      },
      files: {
        remove: async () => {
          calls.removeFile += 1;
          failing(() => calls.removeFile);
        },
      },
    },
  } as unknown as WaveClient;
  const planner = { remove: async () => undefined } as unknown as PlannerStore;
  const store = new FilesStore({ client, planner, report: (text) => reports.push(text), retryDelaysMs: [0, 0] });
  return { store, calls, reports };
}

const folder = { id: "item-1", waveId: "example.com/w+1" } as unknown as Item;

test("deleting a folder asks the server again when its cleanup fails", async () => {
  const { store, calls, reports } = rig(2);
  await store.deleteFolder(folder);
  expect(calls.deleteWave).toBe(3);
  expect(reports).toEqual([]);
});

test("a folder whose files stay on the server is told to the user", async () => {
  const { store, calls, reports } = rig(5);
  await store.deleteFolder(folder);
  expect(calls.deleteWave).toBe(3);
  expect(reports).toEqual(["The folder is gone, but its files are still on the server."]);
});

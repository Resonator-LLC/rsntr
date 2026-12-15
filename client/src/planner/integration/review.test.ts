import { expect, test } from "vitest";
import { FilesStore } from "../../projections/files/filesStore";
import { sharedWaves } from "../../shared/wave/sharedWaves";
import { PlannerStore } from "../stores/plannerStore";
import { PlannerSync } from "../sync/planner";
import { BINARY_PRESENT, TestNode, until } from "./harness";

test.skipIf(!BINARY_PRESENT)("deleting a folder without read state reaches the server purge", async () => {
  const node = await TestNode.start("server");
  const original = globalThis.fetch;
  let status = 0;
  let store: PlannerStore | undefined;
  let source: PlannerSync | undefined;
  try {
    globalThis.fetch = async (input, init) => {
      const result = await original(input, init);
      if (result.url.endsWith("/waves/delete")) status = result.status;
      return result;
    };
    const client = await node.user("review");
    const address = client.address!.address;
    // Create through the library, without the UI's automatic mark-read.
    source = new PlannerSync(client, address);
    source.start();
    await source.refresh();
    const item = await source.create({ title: "New folder", folder: true });
    await source.whenSaved();
    source.stop();

    const planner = new PlannerStore({ client, waves: sharedWaves(client) });
    store = planner;
    planner.load(address);
    await until("folder in the list", async () => {
      await planner.refresh();
      return planner.folders.peek().some((folder) => folder.id === item.id);
    });
    const files = new FilesStore({ client, planner, report: () => {} });
    await files.deleteFolder(item);
    expect(status).toBe(204);
  } finally {
    globalThis.fetch = original;
    store?.clear();
    source?.stop();
    await node.stop();
  }
});

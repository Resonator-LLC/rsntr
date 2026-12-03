// The inbox address against the real node (docs/inbox-address.md): what is
// posted to an account's secret address becomes an item, made by the node
// itself, in Rust. Here the planner must list it like an item it made: the
// text, and the attachment if a file was posted.
//
// The node is started here, not by the harness: the inbox address is a
// setting of the config file, `[planner] inbox`. As a server and in device
// mode. Skipped when the binary has not been built.
//
//   RESONATOR_INTEGRATION=require npx vitest run src/planner/integration
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { WaveClient } from "../../client";
import * as rdoc from "../../model/doc";
import { withCookieJar } from "../../net";
import type { Item } from "../model/item";
import { readDoc } from "../model/doc";
import { FIELDS_DOC, readFields } from "../sync/fields";
import { PlannerSync } from "../sync/planner";
import { BINARY, BINARY_PRESENT, DOMAIN, until } from "./harness";

// a picture of one pixel
const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  ),
  (c) => c.charCodeAt(0),
);

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

interface Node {
  baseUrl: string;
  dir: string;
  child: ChildProcess;
}

// the node with the inbox address on, and nothing else of the planner
async function startNode(mode: "server" | "device"): Promise<Node> {
  const dir = mkdtempSync(join(process.env.RESONATOR_TEST_TMP ?? tmpdir(), "resonator-inbox-"));
  const port = await freePort();
  const config = join(dir, "inbox-test.toml");
  writeFileSync(config, "[planner]\ninbox = true\n");
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env))
    if (!key.startsWith("RESONATOR_")) env[key] = value;
  const child = spawn(
    BINARY,
    [
      "--config",
      config,
      "--domain",
      DOMAIN,
      "--listen",
      `127.0.0.1:${port}`,
      "--database-path",
      join(dir, "resonator.db"),
      "--register-max-per-hour",
      "0",
      "--login-max-failures",
      "0",
      ...(mode === "device" ? ["--mode", "device"] : []),
      "serve",
    ],
    { cwd: dir, env, stdio: ["ignore", "ignore", "pipe"] },
  );
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr = (stderr + chunk.toString()).slice(-4000);
  });
  const node = { baseUrl: `http://127.0.0.1:${port}`, dir, child };
  try {
    await until(
      "the node to start",
      async () => {
        if (child.exitCode !== null)
          throw new Error(`resonator exited with ${child.exitCode}: ${stderr}`);
        try {
          return (await fetch(`${node.baseUrl}/healthz`)).ok;
        } catch {
          return false;
        }
      },
      20_000,
    );
  } catch (error) {
    await stopNode(node);
    throw error;
  }
  return node;
}

async function stopNode(node: Node) {
  if (node.child.exitCode === null) {
    const exited = new Promise<void>((resolve) => node.child.once("exit", () => resolve()));
    node.child.kill("SIGTERM");
    const timer = setTimeout(() => node.child.kill("SIGKILL"), 5000);
    await exited;
    clearTimeout(timer);
  }
  rmSync(node.dir, { recursive: true, force: true });
}

for (const mode of ["server", "device"] as const) {
  describe.skipIf(!BINARY_PRESENT)(`the inbox address on a ${mode}`, () => {
    let node: Node;
    let jar: typeof fetch;
    let client: WaveClient;
    let planner: PlannerSync;
    // the account's inbox address
    let inbox: string;

    beforeAll(async () => {
      node = await startNode(mode);
      jar = withCookieJar(fetch);
      client = new WaveClient({
        baseUrl: node.baseUrl,
        fetch: jar,
        backoff: { initialMs: 50, maxMs: 500 },
      });
      if (mode === "device") {
        const url = readFileSync(join(node.dir, "device.url"), "utf8").trim();
        const response = await jar(url, { redirect: "manual" });
        expect(response.status).toBe(303);
        expect((await client.start()).address).not.toBeNull();
      } else {
        const address = `alice@${DOMAIN}`;
        await client.register(address, "password-alice");
        await client.signIn(address, "password-alice");
      }
      await client.whenConnected();
      planner = new PlannerSync(client, client.address!.address);
      planner.start();
      await planner.refresh();
      expect(planner.status()).toMatchObject({ phase: "ready", error: null });

      // the account makes its inbox address, as Settings will
      const before = (await (await jar(`${node.baseUrl}/inbox/address`)).json()) as unknown;
      expect(before).toEqual({ exists: false, created_at: null });
      const made = await jar(`${node.baseUrl}/inbox/address`, { method: "POST" });
      expect(made.status).toBe(200);
      const { path } = (await made.json()) as { path: string };
      expect(path).toMatch(/^\/inbox\/[A-Za-z0-9_-]{43}$/);
      inbox = node.baseUrl + path;
    }, 40_000);

    afterAll(async () => {
      planner?.stop();
      client?.dispose();
      if (node) await stopNode(node);
    });

    // the item the planner lists with this title, once it has heard of it
    async function listed(title: string): Promise<Item> {
      let found: Item | undefined;
      await until(`the planner to list "${title}"`, async () => {
        found = planner.items().find((item) => item.title === title);
        if (!found) await planner.refresh();
        return found !== undefined;
      });
      return found!;
    }

    it("lists a posted text as a note", async () => {
      // no cookie, no sign-in: the address is all a poster has
      const response = await fetch(inbox, {
        method: "POST",
        headers: { "content-type": "text/plain; charset=utf-8" },
        body: "Buy milk\nand bread",
      });
      expect(response.status).toBe(201);
      expect(await response.json()).toEqual({ ok: true, title: "Buy milk" });

      const item = await listed("Buy milk");
      expect(item).toMatchObject({
        title: "Buy milk",
        note: "and bread",
        reminders: [],
        participants: [],
        assets: [],
      });
      expect(item.waveId).toBeDefined();
      expect(item.id).toMatch(/^[0-9a-z]{13}$/);
      // a plain note: no date, no place in the tree, nothing of its own
      for (const key of ["start", "tz", "duration", "location", "todo", "parent", "order", "role"])
        expect(item).not.toHaveProperty(key);
      expect(Object.keys(item.times)).toEqual(["doc"]);

      // open, it is a wave like one the planner made: the account alone on
      // it, the id as its only field, no info line, and it can be changed
      const open = await planner.open(item.id);
      try {
        expect(open.people()).toEqual([planner.address]);
        expect(open.comments()).toEqual([]);
        const wave = open.wave()!;
        const root = wave.view.wavelet(wave.view.rootId())!;
        expect(root.data().creator.address).toBe(planner.address);
        expect(readFields(root.documentView(FIELDS_DOC))).toEqual({ id: item.id, fields: {} });
        expect(wave.conversation()!.rootThread.blips).toHaveLength(1);
        expect(wave.title()).toBe("Buy milk");
      } finally {
        open.close();
      }
      const changed = await planner.update(item.id, { start: "2026-11-27T18:00", tz: "UTC" });
      expect(changed.start).toBe("2026-11-27T18:00");
      await planner.whenSaved();
      expect(planner.item(item.id)).toMatchObject({ title: "Buy milk", start: "2026-11-27T18:00" });
    });

    it("lists a posted link with its title", async () => {
      const response = await fetch(inbox, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "A page worth reading", url: "https://example.org/a?b=1" }),
      });
      expect(response.status).toBe(201);
      const item = await listed("A page worth reading");
      expect(item.note).toBe("https://example.org/a?b=1");
    });

    it("lists a posted picture with its attachment", async () => {
      const form = new FormData();
      form.set("text", "The whiteboard");
      form.set("file", new Blob([PNG], { type: "image/png" }), "board.png");
      const response = await fetch(inbox, { method: "POST", body: form });
      expect(response.status).toBe(201);

      const item = await listed("The whiteboard");
      expect(item.assets).toHaveLength(1);
      const attachment = item.assets[0]!;
      expect(attachment.startsWith(`${DOMAIN}/`)).toBe(true);

      const open = await planner.open(item.id);
      try {
        // the text holds the picture as the editor writes an upload
        const doc = open.text()!.document();
        expect(readDoc(doc).pictures).toEqual([{ att: attachment, name: "board.png" }]);
        const view = new rdoc.DocView(doc);
        const images = view
          .descendants(view.root())
          .filter((n) => view.isElement(n) && view.hasTag(n, "image"));
        expect(images).toHaveLength(1);
        expect(view.textContent(images[0]!)).toBe("board.png");
        // and the node serves it to the account, for the wave the item is
        const ref = open.attachmentRef()!;
        const info = await client.api.attachments.getAttachmentsInfo([attachment], ref);
        expect(info.attachment).toHaveLength(1);
        expect(info.attachment[0]).toMatchObject({
          attachmentId: attachment,
          fileName: "board.png",
          mimeType: "image/png",
        });
        const file = await jar(client.api.attachments.attachmentUrl(attachment, ref));
        expect(file.status).toBe(200);
        expect(new Uint8Array(await file.arrayBuffer())).toEqual(PNG);
      } finally {
        open.close();
      }
    });

    it("gives nothing away for a wrong address", async () => {
      const wrong = `${node.baseUrl}/inbox/${"A".repeat(43)}`;
      const response = await fetch(wrong, { method: "POST", body: "x" });
      expect(response.status).toBe(404);
      expect(await response.text()).toBe("");
    });
  });
}

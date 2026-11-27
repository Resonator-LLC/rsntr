// The title follows the first line: a wave made by `rsntr new` has an
// explicit title, and editing the first line in the browser renames it.

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, test } from "@playwright/test";

import { createUser, signedInPage } from "./support/app";
import { TestServers } from "./support/servers";

const RSNTR =
  process.env.RSNTR_BINARY ??
  resolve(fileURLToPath(new URL(".", import.meta.url)), "../../../target/debug/rsntr");

let servers: TestServers;
let dir: string;
test.beforeAll(async () => {
  servers = await TestServers.start({ mcp: true });
  dir = mkdtempSync(join(tmpdir(), "rsntr-title-"));
});
test.afterAll(async () => {
  await servers?.stop();
  rmSync(dir, { recursive: true, force: true });
});

function rsntr(args: string[], input?: string): string {
  const run = spawnSync(RSNTR, args, {
    input,
    encoding: "utf8",
    env: { ...process.env, RSNTR_CONFIG: join(dir, "config.toml") },
  });
  if (run.status !== 0) {
    throw new Error(`rsntr ${args[0]}: ${run.status} ${run.stderr}`);
  }
  return run.stdout;
}

test("editing the first line renames a wave made by rsntr new", async ({ browser }) => {
  const user = await createUser(servers, "titled");
  rsntr(["login", user.address, "--server", servers.backendUrl, "--password-stdin"], user.password);
  rsntr(["new", "Launch plan", "-m", "Launch plan\nFriday at seven."]);

  const { context, page } = await signedInPage(browser, servers, user);
  const digest = page.locator(".digest").filter({ hasText: "Launch plan" });
  await expect(digest.locator(".digest-title")).toHaveText("Launch plan");
  await digest.locator(".digest-link").click();
  await expect(page.locator(".wave-title")).toHaveText("Launch plan");

  // The second line: the title stays.
  const first = page.locator(".thread-root > .blip").first().locator(".blip-main").first();
  await first.locator(".blip-actions [data-action=edit]").click();
  const editing = page.locator(".blip-editing .doc[contenteditable=true]");
  await expect(editing).toBeFocused();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type(" Bring snacks.");
  await expect(editing).toContainText("Bring snacks.");
  await expect(page.locator(".wave-title")).toHaveText("Launch plan");

  // The first line: the title changes with it.
  await page.keyboard.press("ControlOrMeta+Home");
  await page.keyboard.press("End");
  await page.keyboard.type(" v2");
  await page.keyboard.press("Escape");
  await expect(page.locator(".wave-title")).toHaveText("Launch plan v2");
  await expect(digest.locator(".digest-title")).toHaveText("Launch plan v2");
  await context.close();
});

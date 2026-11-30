// The wave list has no "Show more": scrolling to its end brings the next
// twenty waves, until there are no more.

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
  dir = mkdtempSync(join(tmpdir(), "rsntr-paging-"));
});
test.afterAll(async () => {
  await servers?.stop();
  rmSync(dir, { recursive: true, force: true });
});

function rsntr(args: string[], input?: string): void {
  const run = spawnSync(RSNTR, args, {
    input,
    encoding: "utf8",
    env: { ...process.env, RSNTR_CONFIG: join(dir, "config.toml") },
  });
  if (run.status !== 0) {
    throw new Error(`rsntr ${args[0]}: ${run.status} ${run.stderr}`);
  }
}

const LAYOUTS = {
  desktop: {},
  phone: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
};

for (const [layout, options] of Object.entries(LAYOUTS)) {
  test(`${layout}: scrolling to the end of the wave list loads more`, async ({ browser }) => {
    test.setTimeout(90_000);
    const user = await createUser(servers, `pager${layout}`);
    rsntr(["login", user.address, "--server", servers.backendUrl, "--password-stdin"], user.password);
    for (let i = 1; i <= 45; i++) {
      rsntr(["new", `Wave ${i}`, "-m", `Wave ${i}\nNumber ${i}.`]);
    }

    const { context, page } = await signedInPage(browser, servers, user, options);
    const digests = page.locator(".search-list .digest");
    await expect(digests).toHaveCount(20, { timeout: 15_000 });
    await expect(page.getByRole("button", { name: "Show more" })).toHaveCount(0);

    // Not scrolled: still twenty.
    await page.waitForTimeout(1500);
    await expect(digests).toHaveCount(20);

    // One page at a time, until the end.
    await digests.last().scrollIntoViewIfNeeded();
    await expect(digests).toHaveCount(40, { timeout: 15_000 });
    await page.waitForTimeout(1500);
    await expect(digests).toHaveCount(40);
    await digests.last().scrollIntoViewIfNeeded();
    await expect(digests).toHaveCount(45, { timeout: 15_000 });
    await expect(page.locator(".search-folders")).toContainText("1-45 of 45");
    await expect(page.locator(".search-end")).toBeEmpty();
    await context.close();
  });
}

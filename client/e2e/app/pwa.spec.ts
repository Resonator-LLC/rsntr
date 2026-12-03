// The service worker of the installed web app, in Chromium against the
// real server and the built client: it registers and takes the page, the
// app opens with its own files cut off, nothing of the API is kept, a new
// build is still taken, and a device node gets no worker.

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { type Page, expect, test } from "@playwright/test";

import { type User, createUser, signedInPage } from "./support/app";
import { DIST, TestServers } from "./support/servers";

test.describe.configure({ mode: "serial" });

let servers: TestServers;
let user: User;

test.beforeAll(async () => {
  servers = await TestServers.start();
  user = await createUser(servers, "pwa");
});
test.afterAll(async () => {
  await servers?.stop();
});
test.afterEach(() => {
  servers.appFiles.down = false;
  servers.appFiles.replaced.clear();
});

/** The paths kept in the worker's caches, by cache. */
const keptPaths = (page: Page) =>
  page.evaluate(async () => {
    const kept: Record<string, string[]> = {};
    for (const name of await caches.keys()) {
      const cache = await caches.open(name);
      kept[name] = (await cache.keys()).map((request) => new URL(request.url).pathname + new URL(request.url).search).sort();
    }
    return kept;
  });

/** Waits until the worker controls the page and has kept the build. */
async function controlled(page: Page): Promise<void> {
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  await expect
    .poll(async () => Object.values(await keptPaths(page)).flat())
    .toEqual(expect.arrayContaining(["/", `/assets/${entryScript()}`]));
}

/** The name of the script the built page loads. */
function entryScript(): string {
  const name = /\/assets\/([^"'/ ]+\.js)/.exec(readFileSync(join(DIST, "index.html"), "utf8"))?.[1];
  if (name === undefined) {
    throw new Error("no script in dist/index.html");
  }
  return name;
}

const runningScript = (page: Page) =>
  page.evaluate(() => {
    const script = document.querySelector<HTMLScriptElement>('script[type=module][src*="/assets/"]');
    return script === null ? "" : new URL(script.src).pathname;
  });

test("the worker registers at the root, controls the page and keeps only the app's files", async ({ browser }) => {
  const { context, page, problems } = await signedInPage(browser, servers, user);
  await controlled(page);
  const registration = await page.evaluate(async () => {
    const r = await navigator.serviceWorker.getRegistration("/");
    return { scope: r?.scope, script: r?.active?.scriptURL, state: r?.active?.state, cache: r?.updateViaCache };
  });
  expect(registration).toEqual({
    scope: `${servers.baseUrl}/`,
    script: `${servers.baseUrl}/sw.js`,
    state: "activated",
    cache: "none",
  });

  // Use the app: the session, the search, a wave. None of it is kept.
  await page.locator("[data-action=new-wave]").click();
  await page.keyboard.type("Kept nowhere");
  await page.locator(".edit-done").click();
  await expect(page.locator(".wave-title")).toHaveText("Kept nowhere");
  await page.reload();
  await expect(page.locator(".wave-title")).toHaveText("Kept nowhere");
  await controlled(page);
  const kept = await keptPaths(page);
  expect(Object.keys(kept)).toHaveLength(1);
  expect(Object.keys(kept)[0]).toMatch(/^resonator-app-[0-9a-f]{16}$/);
  for (const path of Object.values(kept).flat()) {
    expect(path === "/" || path.startsWith("/assets/"), path).toBe(true);
  }
  expect(problems).toEqual([]);
  await context.close();
});

test("the app opens with the network cut off for its own files", async ({ browser }) => {
  const { context, page, problems } = await signedInPage(browser, servers, user);
  await controlled(page);
  servers.appFiles.down = true;
  servers.appFiles.asked.length = 0;
  await page.reload();
  // The page and its script and styles came from the worker; the API is up.
  await expect(page.locator(".topbar")).toBeVisible();
  await expect(page.locator(".topbar-net")).toHaveText(/Online/);
  expect(await runningScript(page)).toBe(`/assets/${entryScript()}`);
  // The page was asked for first (network first), and nothing under /assets/.
  expect(servers.appFiles.asked).toContain("/");
  expect(servers.appFiles.asked.filter((path) => path.startsWith("/assets/"))).toEqual([]);
  // A second time, and a wave link: the same.
  await page.goto(`${servers.baseUrl}/#settings`);
  await page.reload();
  await expect(page.locator(".settings-page")).toBeVisible();
  expect(problems.filter((p) => !p.includes("sw.js"))).toEqual([]);
  await context.close();
});

test("a new build is taken at once, also by the worker", async ({ browser }) => {
  const { context, page } = await signedInPage(browser, servers, user);
  await controlled(page);
  const old = entryScript();
  expect(await runningScript(page)).toBe(`/assets/${old}`);
  const oldCaches = Object.keys(await keptPaths(page));

  // A deploy: the page names a new script, and the worker a new build.
  const next = "index-NEWBUILD1.js";
  const script = readFileSync(join(DIST, "assets", old));
  const worker = readFileSync(join(DIST, "sw.js"), "utf8");
  const oldVersion = /["'`]([0-9a-f]{16})["'`]/.exec(worker)?.[1];
  expect(oldVersion, "the build name in sw.js").toBeTruthy();
  expect(oldCaches).toEqual([`resonator-app-${oldVersion}`]);
  servers.appFiles.replaced.set(`/assets/${next}`, { type: "text/javascript;charset=utf-8", body: script });
  servers.appFiles.replaced.set("/", {
    type: "text/html;charset=utf-8",
    body: readFileSync(join(DIST, "index.html"), "utf8").split(old).join(next),
  });
  servers.appFiles.replaced.set("/sw.js", {
    type: "text/javascript;charset=utf-8",
    body: worker.split(old).join(next).split(oldVersion!).join("00000000deadbeef"),
  });

  // The page is shown again: the update check asks `/version`, sees the new
  // build and reloads. The reload must not be answered with the kept page.
  let loads = 0;
  page.on("load", () => loads++);
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  // (While the page reloads there is nothing to ask.)
  await expect.poll(() => runningScript(page).catch(() => "")).toBe(`/assets/${next}`);
  await expect(page.locator(".topbar")).toBeVisible();
  // It runs the new build and does not reload again.
  await page.waitForTimeout(1500);
  expect(loads).toBe(1);
  expect(await page.locator(".topbar-update").count()).toBe(0);

  // The new worker took over, kept the new build, and kept the one before.
  await expect
    .poll(async () => (await keptPaths(page))["resonator-app-00000000deadbeef"] ?? [])
    .toEqual(expect.arrayContaining(["/", `/assets/${next}`]));
  await expect
    .poll(() => page.evaluate(async () => (await navigator.serviceWorker.getRegistration("/"))?.active?.state))
    .toBe("activated");
  expect(Object.keys(await keptPaths(page)).sort()).toEqual(["resonator-app-00000000deadbeef", `resonator-app-${oldVersion}`].sort());

  // And the new build opens with its files cut off.
  servers.appFiles.down = true;
  await page.reload();
  await expect(page.locator(".topbar")).toBeVisible();
  expect(await runningScript(page)).toBe(`/assets/${next}`);
  await context.close();
});

test("a device node gets no worker", async ({ browser }) => {
  const device = await TestServers.start({ device: true });
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(device.deviceUrl!);
    await page.locator(".topbar").waitFor();
    await page.waitForTimeout(1000);
    expect(await page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length)).toBe(0);
    expect(await page.evaluate(() => caches.keys())).toEqual([]);
    await context.close();
  } finally {
    await device.stop();
  }
});

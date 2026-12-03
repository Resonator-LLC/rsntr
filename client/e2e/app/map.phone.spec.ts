// The Map at phone width (Chromium and WebKit): the map or the item, one at
// a time; a pin made with a tap; a tap on a pin opens its item; place
// search in the item editor; "Where I am" refused. Tiles and place search
// are answered from fixtures; no request leaves for any other host.

import { type Page, expect, test } from "@playwright/test";

import { createUser, signIn, watchProblems } from "./support/app";
import { SEARCH_HOST, TILE_HOST, pin, routeMap, watchCsp } from "./support/map";
import { editor, hash, itemText, noSidewaysScroll, realProblems, switchTo } from "./support/planner";
import { TestServers } from "./support/servers";

test.describe.configure({ mode: "serial" });
// WebKit does not hand a request of a page that a service worker controls
// to `page.route`: the request would leave for the real host. The map
// needs no worker.
test.use({ serviceWorkers: "block" });

let servers: TestServers;

test.beforeAll(async () => {
  servers = await TestServers.start();
});
test.afterAll(async () => {
  await servers?.stop();
});

const tabBar = (page: Page) => page.locator(".switcher-bottom");

test("the map on a phone: a pin made with a tap, opened, found by name", async ({ page }) => {
  const user = await createUser(servers, "walker");
  const csp = await watchCsp(page);
  const net = await routeMap(page, servers.baseUrl);
  const problems = watchProblems(page);
  await page.goto(servers.baseUrl);
  await signIn(page, user);
  await expect(tabBar(page)).toBeVisible();
  await switchTo(page, "map");
  await expect(page.locator(".map-canvas.leaflet-container")).toBeVisible();
  await expect(page.locator(".leaflet-tile-loaded").first()).toBeVisible();
  await noSidewaysScroll(page);
  // The map and its tools are on the screen, the tools big enough for a finger.
  const view = page.viewportSize()!;
  const canvas = (await page.locator(".map-canvas").boundingBox())!;
  expect(canvas.x).toBeGreaterThanOrEqual(0);
  expect(canvas.x + canvas.width).toBeLessThanOrEqual(view.width + 1);
  for (const action of ["pin", "locate"]) {
    const box = (await page.locator(`[data-action=${action}]`).boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(box.x + box.width).toBeLessThanOrEqual(view.width + 1);
  }

  // "Pin a note" and a tap: the item takes the screen.
  await page.locator("[data-action=pin]").click();
  await page.locator(".map-canvas").click({ position: { x: Math.round(canvas.width / 2), y: Math.round(canvas.height * 0.7) } });
  await expect(itemText(page)).toBeVisible();
  await expect(page.locator(".pl-view")).toBeHidden();
  await expect(tabBar(page)).toBeHidden();
  expect(hash(page)).toMatch(/^#~map:example\.com\/w\+/);
  await itemText(page).click();
  await page.keyboard.type("Bench by the river");
  await noSidewaysScroll(page);

  // Place search in the editor fills the place.
  await editor(page).getByLabel("Place").fill("Yerevan");
  await editor(page).getByRole("button", { name: "Find", exact: true }).click();
  await expect(editor(page).getByRole("button", { name: "On the map at 40.17761, 44.51258" })).toBeVisible();
  expect(net.searches).toEqual(["Yerevan"]);

  // Back to the map: the pin is there and in view; a tap opens it.
  await page.locator(".pl-editor-back").click();
  expect(hash(page)).toBe("#~map");
  await expect(tabBar(page)).toBeVisible();
  await expect(pin(page, "Bench by the river")).toBeInViewport();
  await noSidewaysScroll(page);
  await pin(page, "Bench by the river").click();
  await expect(itemText(page)).toContainText("Bench by the river");
  await page.locator("[data-action=done]").click();
  await expect(page.locator(".map-canvas")).toBeVisible();

  // "Where I am" with no permission: said plainly, nothing breaks.
  await page.locator("[data-action=locate]").click();
  await expect(page.locator(".app-note")).toContainText("Could not get the position", { timeout: 15_000 });
  await expect(page.locator("[data-action=locate]")).toBeEnabled();

  expect(csp).toEqual([]);
  expect(realProblems(problems)).toEqual([]);
  for (const origin of net.outside) expect([TILE_HOST, SEARCH_HOST]).toContain(origin);
  expect(net.leaked).toEqual([]);
});

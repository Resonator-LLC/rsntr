// The Map in Chromium against the real server, under its content security
// policy: its code loads on first open, tiles come from the allowed host,
// pins open their items, place search fills a place, "Where I am" asks
// only on a tap. Tiles and place search are answered from fixtures; no
// request leaves for any other host.

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { type Page, expect, test } from "@playwright/test";

import { type User, createUser, signIn, watchProblems } from "./support/app";
import { SEARCH_HOST, TILE_HOST, type MapNet, pin, routeMap, watchCsp } from "./support/map";
import { editor, hash, itemText, newItem, realProblems, section, switchTo } from "./support/planner";
import { DIST, TestServers } from "./support/servers";

test.describe.configure({ mode: "serial" });

let servers: TestServers;
let alice: User;

test.beforeAll(async () => {
  servers = await TestServers.start();
  alice = await createUser(servers, "alice");
});
test.afterAll(async () => {
  await servers?.stop();
});

interface Watched {
  net: MapNet;
  csp: string[];
  problems: string[];
  scripts: string[];
}

async function watched(page: Page, options: { noTiles?: boolean } = {}): Promise<Watched> {
  const csp = await watchCsp(page);
  const net = await routeMap(page, servers.baseUrl, options);
  const problems = watchProblems(page);
  const scripts: string[] = [];
  page.on("request", (request) => {
    if (request.resourceType() === "script") scripts.push(new URL(request.url()).pathname);
  });
  return { net, csp, problems, scripts };
}

/** Nothing went wrong and nothing left for a host the page may not use. */
function clean(w: Watched): void {
  expect(w.csp).toEqual([]);
  expect(realProblems(w.problems)).toEqual([]);
  for (const origin of w.net.outside) expect([TILE_HOST, SEARCH_HOST]).toContain(origin);
  expect(w.net.leaked).toEqual([]);
}

const note = (page: Page) => page.locator(".app-note");

test("the map: loaded on first open, tiles, a pin made and opened, place search, where I am", async ({ page }) => {
  const w = await watched(page);
  await page.goto(servers.baseUrl);
  await signIn(page, alice);
  await switchTo(page, "agenda");
  await expect(section(page, "events")).toBeVisible();

  // Until the map is opened, neither its code nor a tile is fetched, and
  // the entry chunk holds no Leaflet.
  expect(w.scripts.filter((path) => path.includes("MapView"))).toEqual([]);
  expect(w.net.tiles).toEqual([]);
  const entry = w.scripts.find((path) => /^\/assets\/index-[^/]+\.js$/.test(path));
  expect(entry).toBeDefined();
  const entryCode = readFileSync(join(DIST, entry!), "utf8");
  expect(entryCode).not.toContain("leaflet");
  expect(entryCode).toContain("MapView");

  await switchTo(page, "map");
  expect(hash(page)).toBe("#~map");
  await expect(page.locator(".map-canvas.leaflet-container")).toBeVisible();
  expect(w.scripts.filter((path) => /^\/assets\/MapView-[^/]+\.js$/.test(path))).toHaveLength(1);
  await expect(page.locator(".leaflet-tile-loaded").first()).toBeVisible();
  expect(w.net.tiles.length).toBeGreaterThan(0);
  expect(w.net.tiles.every((path) => /^\/\d+\/\d+\/\d+\.png$/.test(path))).toBe(true);
  const attribution = page.locator(".leaflet-control-attribution");
  await expect(attribution).toContainText("OpenStreetMap contributors");
  await expect(attribution.getByRole("link", { name: "OpenStreetMap" })).toHaveAttribute(
    "href",
    "https://www.openstreetmap.org/copyright",
  );
  await expect(page.locator(".map")).toContainText("Nothing is on the map yet");

  // "Pin a note", then a point of the map: a new item there, opened beside.
  await page.locator("[data-action=pin]").click();
  await expect(page.locator("[data-action=pin]")).toHaveAttribute("aria-pressed", "true");
  await page.locator(".map-canvas").click({ position: { x: 200, y: 250 } });
  await expect(itemText(page)).toBeVisible();
  expect(hash(page)).toMatch(/^#~map:example\.com\/w\+/);
  await expect(editor(page).getByLabel("Place")).toHaveValue(/^-?\d+(\.\d+)?, -?\d+(\.\d+)?$/);
  await expect(page.locator("[data-action=pin]")).toHaveAttribute("aria-pressed", "false");
  await itemText(page).click();
  await page.keyboard.type("Picnic spot");
  await expect(pin(page, "Picnic spot")).toHaveCount(1);
  await expect(pin(page, "Picnic spot").locator(".map-pin")).toHaveClass(/is-open/);
  await expect(pin(page, "Picnic spot")).toHaveAttribute("aria-current", "true");
  // Made under the "Map" note.
  await expect(editor(page).getByLabel("Under which note").locator("option:checked")).toHaveText(/Map/);
  await page.locator("[data-action=done]").click();
  expect(hash(page)).toBe("#~map");

  // A pin opens its item.
  await pin(page, "Picnic spot").click();
  await expect(itemText(page)).toContainText("Picnic spot");
  expect(hash(page)).toMatch(/^#~map:example\.com\/w\+/);
  await page.locator("[data-action=done]").click();

  // The item editor: "Find" looks the place up, "On the map" shows it there.
  await switchTo(page, "agenda");
  await newItem(page, "Concert");
  await editor(page).getByLabel("Place").fill("Opera house, Yerevan");
  await editor(page).getByRole("button", { name: "Find", exact: true }).click();
  const onMap = editor(page).getByRole("button", { name: "On the map at 40.17761, 44.51258" });
  await expect(onMap).toBeVisible();
  expect(w.net.searches).toContain("Opera house, Yerevan");
  await expect(editor(page).getByLabel("Place")).toHaveValue("Opera house, Yerevan");
  await onMap.click();
  expect(hash(page)).toMatch(/^#~map:example\.com\/w\+/);
  await expect(itemText(page)).toContainText("Concert");
  await expect(pin(page, "Concert")).toBeInViewport();
  await expect(pin(page, "Concert").locator(".map-pin")).toHaveClass(/is-open/);

  // A place the search does not know is said so; the place stays a name.
  await editor(page).getByLabel("Place").fill("Atlantis");
  await editor(page).getByRole("button", { name: "Find", exact: true }).click();
  await expect(note(page)).toContainText('The map knows no place called "Atlantis"');
  await editor(page).getByLabel("Place").fill("Opera house, Yerevan");
  await editor(page).getByLabel("Place").press("Enter");
  await page.locator("[data-action=done]").click();

  // A place that is a name only is listed under the map, and found there.
  await switchTo(page, "agenda");
  await newItem(page, "Visit Gyumri");
  await editor(page).getByLabel("Place").fill("Gyumri");
  await editor(page).getByLabel("Place").press("Enter");
  await page.locator("[data-action=done]").click();
  await switchTo(page, "map");
  const named = page.locator(".map-named", { hasText: "Visit Gyumri" });
  await expect(named).toBeVisible();
  await named.getByRole("button", { name: "Find Gyumri on the map" }).click();
  await expect(named).toHaveCount(0);
  await expect(pin(page, "Visit Gyumri")).toBeInViewport();

  // Kinds: all three are notes with no day.
  await page.getByRole("checkbox", { name: "Notes" }).uncheck();
  await expect(page.locator(".map-canvas .leaflet-marker-icon")).toHaveCount(0);
  await expect(page.locator(".map")).toContainText("Nothing of what is ticked is on the map.");
  await page.getByRole("checkbox", { name: "Notes" }).check();
  await expect(page.locator(".map-canvas .leaflet-marker-icon")).toHaveCount(3);
  await page.locator("[data-action=fit]").click();
  for (const title of ["Picnic spot", "Concert", "Visit Gyumri"]) await expect(pin(page, title)).toBeInViewport();

  // "Where I am": refused, it says so; allowed, the map goes there.
  await page.locator("[data-action=locate]").click();
  await expect(note(page)).toContainText("Could not get the position", { timeout: 15_000 });
  await page.context().grantPermissions(["geolocation"], { origin: servers.baseUrl });
  await page.context().setGeolocation({ latitude: 40.18, longitude: 44.51 });
  await page.locator("[data-action=locate]").click();
  await expect(page.locator(".map-me")).toBeInViewport();

  // The position is kept across a switch.
  const centre = await page.locator(".map-me").boundingBox();
  await switchTo(page, "agenda");
  await switchTo(page, "map");
  await expect(page.locator(".map-canvas .leaflet-marker-icon")).toHaveCount(3);
  expect(w.scripts.filter((path) => /^\/assets\/MapView-[^/]+\.js$/.test(path))).toHaveLength(1);
  const near = await pin(page, "Concert").boundingBox();
  expect(centre).not.toBeNull();
  expect(Math.abs(near!.x - centre!.x)).toBeLessThan(400);
  clean(w);
});

test("a server that allows no map tiles: the places as a list", async ({ page }) => {
  const w = await watched(page, { noTiles: true });
  await page.goto(`${servers.baseUrl}/#~map`);
  await signIn(page, alice);
  await expect(page.locator(".map-no-tiles")).toHaveText("This server allows no map tiles, so the places are listed here.");
  await expect(page.locator(".leaflet-container")).toHaveCount(0);
  const listed = page.locator(".map-listed", { hasText: "Concert" });
  await expect(listed).toContainText("At 40.17761, 44.51258");
  await listed.locator(".pl-row").click();
  await expect(itemText(page)).toContainText("Concert");
  expect(w.net.tiles).toEqual([]);
  clean(w);
});

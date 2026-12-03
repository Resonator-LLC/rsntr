// What the Map specs share: map tiles and place search answered from here,
// so no test reaches the internet, a record of every host the page asked,
// and the content security policy violations of the page.

import { crc32, deflateSync } from "node:zlib";

import type { Page } from "@playwright/test";

export const TILE_HOST = "https://tile.openstreetmap.org";
export const SEARCH_HOST = "https://nominatim.openstreetmap.org";

/** Places the fixture search knows, by a word of the name. */
export const PLACES: Record<string, { lat: string; lon: string; display_name: string }> = {
  yerevan: { lat: "40.1776121", lon: "44.5125849", display_name: "Yerevan, Armenia" },
  gyumri: { lat: "40.7942", lon: "43.8453", display_name: "Gyumri, Armenia" },
};

function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(4);
  head.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const sum = Buffer.alloc(4);
  sum.writeUInt32BE(crc32(body));
  return Buffer.concat([head, body, sum]);
}

/** A 256 x 256 tile: a pale ground with a grid and a road, the same every run. */
function makeTile(): Buffer {
  const size = 256;
  const rows: Buffer[] = [];
  for (let y = 0; y < size; y++) {
    const row = Buffer.alloc(1 + size * 3);
    for (let x = 0; x < size; x++) {
      let rgb = [232, 228, 216];
      if (x % 64 === 0 || y % 64 === 0) rgb = [205, 200, 186];
      if (Math.abs(x - y) < 3) rgb = [250, 250, 250];
      if (x > 150 && x < 220 && y > 30 && y < 90) rgb = [200, 222, 190];
      row.set(rgb, 1 + x * 3);
    }
    rows.push(row);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(rows))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

export const TILE = makeTile();

export interface MapNet {
  /** Every origin the page asked, besides its own. */
  readonly outside: Set<string>;
  /** Paths of the tiles asked for. */
  readonly tiles: string[];
  /** The `q` of each place search. */
  readonly searches: string[];
  /**
   * Requests to the tile or search host that were answered by somebody
   * else than the fixtures here: they left the machine. Must stay empty.
   */
  readonly leaked: string[];
}

/**
 * Answers tiles and place search from fixtures, and records what left the
 * page. Call before the page loads. WebKit does not hand the requests of a
 * page that a service worker controls to `page.route`, so they would go to
 * the real hosts: give the page a context with `serviceWorkers: "block"`
 * (`test.use`, or `newContext`). `leaked` tells when that was forgotten. With `noTiles`, `/session` names no
 * image host, as a server with `image_hosts = []` would.
 */
export async function routeMap(page: Page, baseUrl: string, options: { noTiles?: boolean } = {}): Promise<MapNet> {
  const net: MapNet = { outside: new Set(), tiles: [], searches: [], leaked: [] };
  const answered = new Set<string>();
  page.on("response", (response) => {
    const url = response.url();
    if ((url.startsWith(`${TILE_HOST}/`) || url.startsWith(`${SEARCH_HOST}/`)) && !answered.has(url)) {
      net.leaked.push(url);
    }
  });
  const own = new URL(baseUrl).origin;
  page.on("request", (request) => {
    const origin = new URL(request.url()).origin;
    if (origin !== own && !request.url().startsWith("data:")) net.outside.add(origin);
  });
  await page.route(`${TILE_HOST}/**`, async (route) => {
    answered.add(route.request().url());
    net.tiles.push(new URL(route.request().url()).pathname);
    await route.fulfill({ status: 200, contentType: "image/png", body: TILE });
  });
  await page.route(`${SEARCH_HOST}/**`, async (route) => {
    const q = new URL(route.request().url()).searchParams.get("q") ?? "";
    answered.add(route.request().url());
    net.searches.push(q);
    const hit = Object.entries(PLACES).find(([word]) => q.toLowerCase().includes(word));
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      headers: { "access-control-allow-origin": "*" },
      body: JSON.stringify(hit ? [hit[1]] : []),
    });
  });
  if (options.noTiles === true) {
    await page.route(`${own}/session`, async (route) => {
      const answer = await route.fetch();
      const body = (await answer.json()) as Record<string, unknown>;
      await route.fulfill({ response: answer, json: { ...body, image_hosts: [] } });
    });
  }
  return net;
}

/**
 * Collects the page's `securitypolicyviolation` events, across reloads.
 * Call before the page loads.
 */
export async function watchCsp(page: Page): Promise<string[]> {
  const seen: string[] = [];
  await page.exposeFunction("reportCspViolation", (text: string) => void seen.push(text));
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (event) => {
      const report = (window as unknown as { reportCspViolation: (text: string) => void }).reportCspViolation;
      report(`${event.effectiveDirective} ${event.blockedURI} ${event.sourceFile}:${event.lineNumber}`);
    });
  });
  return seen;
}

/** The pins on the map, by the item's title. */
export const pin = (page: Page, title: string) =>
  page.locator(".map-canvas .leaflet-marker-icon", { has: page.locator(".map-pin-name", { hasText: title }) });

// The top bar and the tab bar hold every projection at every width: at
// phone width, in a narrow window and a wide one, at 100% and 200% text, in
// high contrast, and while "Unsaved..." shows. Nothing runs off the screen,
// nothing is cut, the search box keeps its room, and the bar keeps its
// height. Uses the shell harness, which has one projection more than the
// built client: what holds six holds five.

import { type Page, expect, test } from "@playwright/test";

import { type User, createUser, signIn } from "../app/support/app";
import { TestServers } from "../app/support/servers";
import { type ShellHarness, startShellHarness } from "./support";

let servers: TestServers;
let harness: ShellHarness;
let user: User;

test.beforeAll(async () => {
  servers = await TestServers.start();
  harness = await startShellHarness(servers.backendUrl);
  user = await createUser(servers, "bars");
});
test.afterAll(async () => {
  await harness?.close();
  await servers?.stop();
});

const WIDTHS = [320, 390, 768, 900, 960, 1279, 1280, 1700];

interface Measured {
  readonly view: number;
  readonly scroll: number;
  readonly bar: { height: number; rows: number };
  /** Parts of the top bar that run past its edges, or over each other. */
  readonly off: string[];
  /** The search box, if it shows: its width in rem. */
  readonly search: number | null;
  /** Switcher entries that show: their names cut short, or off the screen. */
  readonly cut: string[];
  readonly entries: number;
  /** The smallest entry, in CSS px. */
  readonly smallest: number;
}

async function measure(page: Page): Promise<Measured> {
  return page.evaluate(() => {
    const shown = (el: Element): el is HTMLElement => el instanceof HTMLElement && el.getClientRects().length > 0;
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
    const view = window.innerWidth;
    const bar = document.querySelector<HTMLElement>(".topbar")!;
    const box = bar.getBoundingClientRect();
    const parts = [...bar.children].filter(shown);
    const off: string[] = [];
    const tops = new Set<number>();
    parts.forEach((part, i) => {
      const r = part.getBoundingClientRect();
      tops.add(Math.round(r.top + r.height / 2));
      if (r.left < box.left - 1 || r.right > box.right + 1 || r.right > view + 1 || r.top < box.top - 1 || r.bottom > box.bottom + 1) {
        off.push(`${part.className} leaves the bar`);
      }
      // what is inside a part stays inside it
      for (const inner of part.querySelectorAll("*")) {
        if (!shown(inner)) continue;
        const q = inner.getBoundingClientRect();
        if (q.width > 1 && (q.right > view + 1 || q.left < -1)) off.push(`${inner.className} leaves the screen`);
      }
      for (const other of parts.slice(i + 1)) {
        const q = other.getBoundingClientRect();
        const across = Math.min(r.right, q.right) - Math.max(r.left, q.left);
        const down = Math.min(r.bottom, q.bottom) - Math.max(r.top, q.top);
        if (across > 1 && down > 1) off.push(`${part.className} is over ${other.className}`);
      }
    });
    const searchBox = [...document.querySelectorAll(".topbar .search-box")].filter(shown)[0];
    const entries = [...document.querySelectorAll(".switcher .switcher-item")].filter(shown);
    const cut: string[] = [];
    let smallest = Infinity;
    for (const entry of entries) {
      const r = entry.getBoundingClientRect();
      smallest = Math.min(smallest, r.width, r.height);
      const name = entry.querySelector<HTMLElement>(".switcher-name")!;
      const n = name.getBoundingClientRect();
      const hidden = n.width <= 1.5;
      if (r.left < -1 || r.right > view + 1) cut.push(`${name.textContent} is off the screen`);
      else if (!hidden && (name.scrollWidth > name.clientWidth + 1 || n.left < r.left - 1 || n.right > r.right + 1)) {
        cut.push(`${name.textContent} is cut`);
      }
      if (entry.querySelector("svg") === null) cut.push(`${name.textContent} has no icon`);
    }
    return {
      view,
      scroll: document.documentElement.scrollWidth - view,
      bar: { height: Math.round(box.height), rows: tops.size },
      off,
      search: searchBox ? searchBox.getBoundingClientRect().width / rem : null,
      cut,
      entries: entries.length,
      smallest: Math.round(smallest),
    };
  });
}

/** Shows "Unsaved..." as the session does while a change is on its way. */
async function unsaved(page: Page, on: boolean): Promise<void> {
  await page.evaluate((now) => {
    const saved = document.querySelector<HTMLElement>(".topbar-saved")!;
    saved.classList.toggle("is-unsaved", now);
    saved.classList.toggle("is-saved", !now);
    saved.textContent = now ? "Unsaved..." : "Saved";
  }, on);
}

for (const [look, { fontSize, contrast }] of Object.entries({
  "100% text": { fontSize: "", contrast: false },
  "200% text": { fontSize: "200%", contrast: false },
  "high contrast": { fontSize: "", contrast: true },
})) {
  test(`the bars hold every projection at every width: ${look}`, async ({ page }) => {
    test.slow();
    if (contrast) {
      await page.addInitScript(() => localStorage.setItem("resonator.prefs", '{"contrast":"more"}'));
    }
    await page.goto(harness.url);
    if (fontSize !== "") {
      await page.evaluate((value) => {
        document.documentElement.style.fontSize = value;
      }, fontSize);
    }
    await signIn(page, user);
    await expect(page.locator(".app-search")).toBeVisible();
    await expect(page.locator(".topbar-net")).toHaveText(/Online/);

    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 800 });
      for (const place of ["", "#~probe"]) {
        await page.evaluate((to) => (location.hash = to), place);
        await expect(page.locator("main[data-projection=probe]")).toHaveCount(place === "" ? 0 : 1);
        await unsaved(page, false);
        const calm = await measure(page);
        await unsaved(page, true);
        const busy = await measure(page);
        const where = `${width}px, ${look}, ${place === "" ? "the list" : "another projection"}`;
        for (const [state, m] of [
          ["saved", calm],
          ["unsaved", busy],
        ] as const) {
          const at = `${where}, ${state}`;
          expect.soft(m.scroll, `${at}: sideways scroll`).toBeLessThanOrEqual(0);
          expect.soft(m.off, `${at}: the top bar`).toEqual([]);
          expect.soft(m.cut, `${at}: the switcher`).toEqual([]);
          expect.soft(m.entries, `${at}: one switcher shows, with every projection`).toBe(6);
          // big enough for a pointer; at phone width for a finger
          expect.soft(m.smallest, `${at}: the smallest entry`).toBeGreaterThanOrEqual(24);
          if (m.search !== null) {
            // with the sixth entry of the harness; the built client has more room
            expect.soft(m.search, `${at}: the search box, in rem`).toBeGreaterThanOrEqual(5);
          }
        }
        // the list has a search box; it does not come and go with the state
        if (place === "") expect.soft(calm.search, `${where}: a search box`).not.toBeNull();
        expect.soft(busy.search === null, `${where}: the search box stays`).toBe(calm.search === null);
        expect.soft(busy.bar, `${where}: the bar keeps its height while unsaved`).toEqual(calm.bar);
      }
    }
  });
}

test("phone folders are borderless and connection status stays inside the gear", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 700 });
  await page.goto(harness.url);
  await signIn(page, user);
  const settings = page.locator(".topbar-settings");
  await expect(settings).toHaveClass(/is-online/);
  await expect(settings).toHaveCSS("border-top-width", "0px");
  const folders = page.locator(".search-folder");
  await expect(folders.first()).toBeVisible();
  for (const folder of await folders.all()) {
    await expect(folder).toHaveCSS("border-top-width", "0px");
  }
  await expect(page.locator('.search-folder[aria-pressed="true"]')).toHaveCSS("text-decoration-line", "underline");
  const colors = new Set<string>();
  for (const status of ["online", "connecting", "offline"]) {
    await settings.evaluate((button, state) => {
      button.classList.remove("is-online", "is-connecting", "is-offline");
      button.classList.add("is-" + state);
    }, status);
    const icon = settings.locator("svg");
    const hub = icon.locator("circle");
    await expect(hub).toBeVisible();
    const gear = (await icon.boundingBox())!;
    const dot = (await hub.boundingBox())!;
    expect(dot.x + dot.width / 2).toBeCloseTo(gear.x + gear.width / 2);
    expect(dot.y + dot.height / 2).toBeCloseTo(gear.y + gear.height / 2);
    colors.add(await hub.evaluate((circle) => getComputedStyle(circle).fill));
  }
  expect(colors.size).toBe(3);
});

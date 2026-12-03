// WCAG 2.2 AA, checked by axe on every screen: sign-in, the list of waves,
// a wave read and edited, Settings, and high contrast at 200% text, in light and dark, on desktop Chromium and on an
// iPhone in WebKit. Any violation fails.

import AxeBuilder from "@axe-core/playwright";
import { type Browser, type BrowserContextOptions, type Page, chromium, devices, expect, test, webkit } from "@playwright/test";

import { type User, createUser, signIn } from "./support/app";
import { pin as mapPin, routeMap } from "./support/map";
import { editor, itemText, newItem, section, switchTo } from "./support/planner";
import { addNote, noteNode } from "./support/planner";
import { TestServers } from "./support/servers";

const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"];

let servers: TestServers;
let alice: User;
let bob: User;
let waveId = "";
const browsers: Record<string, Browser> = {};

const CLIENTS: Record<string, { engine: "chromium" | "webkit"; options: BrowserContextOptions }> = {
  desktop: { engine: "chromium", options: { viewport: { width: 1280, height: 860 } } },
  iphone: { engine: "webkit", options: { ...devices["iPhone 15"] } },
};

test.beforeAll(async () => {
  servers = await TestServers.start();
  alice = await createUser(servers, "alice");
  bob = await createUser(servers, "bob");
  browsers.chromium = await chromium.launch();
  browsers.webkit = await webkit.launch();
  // A wave with a reply, a nested reply, a link, and something unread for Alice.
  const page = await browsers.chromium.newPage();
  await page.goto(servers.baseUrl);
  await signIn(page, bob);
  await page.locator("[data-action=new-wave]").click();
  await page.keyboard.type("Launch plan");
  await page.keyboard.press("Enter");
  await page.keyboard.type("The venue is booked for Friday, details at https://rsntr.net today.");
  await page.locator(".edit-done").click();
  await page.locator(".wave-add-participant").click();
  await page.locator("#wave-add-participant-input").fill(alice.address);
  await page.locator("#wave-add-participant-input").press("Enter");
  await expect(page.locator(`.wave-participant[data-participant="${alice.address}"]`)).toBeVisible();
  await page.locator(".reply-box").click();
  await page.keyboard.type("Can we start at seven instead?");
  await page.keyboard.press("Shift+Enter");
  await page.locator(".thread-root > .blip").first().locator(".blip-main").first().focus();
  await page.keyboard.press("Enter");
  await page.keyboard.type("Seven works.");
  await page.keyboard.press("Shift+Enter");
  await expect(page.locator(".topbar-saved")).toHaveText("Saved", { timeout: 15_000 });
  waveId = decodeURIComponent(new URL(page.url()).hash.slice(1));
  await page.close();
});
test.afterAll(async () => {
  for (const b of Object.values(browsers)) {
    await b.close();
  }
  await servers?.stop();
});

async function violations(page: Page): Promise<string[]> {
  const result = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  return result.violations.map(
    (v) => `${v.id} (${v.impact}): ${v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join(", ")}`,
  );
}

for (const [client, { engine, options }] of Object.entries(CLIENTS)) {
  for (const colorScheme of ["light", "dark"] as const) {
    test(`${client} ${colorScheme}: no WCAG violations on any screen`, async () => {
      const context = await browsers[engine]!.newContext({ ...options, colorScheme });
      const page = await context.newPage();
      await page.goto(servers.baseUrl);
      await page.locator(".auth-form").waitFor();
      expect.soft(await violations(page), "sign-in").toEqual([]);

      await signIn(page, alice);
      await expect(page.locator(".digest").first()).toBeVisible();
      expect.soft(await violations(page), "list").toEqual([]);

      await page.locator(".digest-link").first().click();
      await expect(page.locator(".blip-main").nth(2)).toBeVisible();
      expect.soft(await violations(page), "wave").toEqual([]);

      await page.locator(".blip-main").first().focus();
      await page.keyboard.press("Control+e");
      await expect(page.locator(".blip-editing .doc[contenteditable=true]")).toBeFocused();
      expect.soft(await violations(page), "wave, editing").toEqual([]);
      await page.keyboard.press("Escape");
      expect(waveId).not.toBe("");

      await page.locator(".topbar-net").click();
      await expect(page.locator("[data-section=accessibility]")).toBeVisible();
      expect.soft(await violations(page), "settings").toEqual([]);
      // High contrast and 200% text, kept across a reload.
      await page.locator("select[data-pref=contrast]").selectOption("more");
      await page.locator("select[data-pref=textSize]").selectOption("200");
      await expect(page.locator("html")).toHaveAttribute("data-contrast", "more");
      expect.soft(await violations(page), "settings, high contrast").toEqual([]);
      await page.reload();
      await expect(page.locator("html")).toHaveAttribute("data-text-size", "200");
      await expect(page.locator("html")).toHaveAttribute("data-theme", colorScheme);
      expect(await page.evaluate(() => getComputedStyle(document.documentElement).fontSize)).toBe("32px");
      // The reload kept Settings open.
      await page.locator(".settings-back").click();
      await page.locator(".digest-link").first().click();
      await expect(page.locator(".blip-main").nth(2)).toBeVisible();
      expect.soft(await violations(page), "wave, high contrast").toEqual([]);
      await context.close();
    });
  }
}

for (const [client, { engine, options }] of Object.entries(CLIENTS)) {
  for (const colorScheme of ["light", "dark"] as const) {
    test(`${client} ${colorScheme}: no WCAG violations in the Agenda and the item editor`, async () => {
      const user = await createUser(servers, `planner${client}${colorScheme}`);
      const context = await browsers[engine]!.newContext({ ...options, colorScheme });
      const page = await context.newPage();
      await page.goto(servers.baseUrl);
      await signIn(page, user);
      await switchTo(page, "agenda");
      await expect(section(page, "events")).toBeVisible();
      expect.soft(await violations(page), "agenda, empty").toEqual([]);

      await newItem(page, "Buy bread");
      await editor(page).getByRole("switch", { name: /To do/ }).click();
      await editor(page).getByRole("button", { name: "Tomorrow", exact: true }).click();
      await editor(page).getByLabel("Who").fill("Anna");
      await editor(page).getByLabel("Who").press("Enter");
      await expect(editor(page).locator(".pl-chip")).toHaveCount(1);
      await expect(itemText(page)).toContainText("Buy bread");
      expect.soft(await violations(page), "item editor").toEqual([]);

      await editor(page).locator("[data-action=done]").click();
      await expect(section(page, "todos").locator(".agenda-card")).toContainText("Buy bread");
      expect.soft(await violations(page), "agenda, with an item").toEqual([]);
      await context.close();
    });
  }
}

for (const [client, { engine, options }] of Object.entries(CLIENTS)) {
  for (const colorScheme of ["light", "dark"] as const) {
    test(`${client} ${colorScheme}: no WCAG violations in the Map`, async () => {
      const user = await createUser(servers, `map${client}${colorScheme}`);
      // no service worker: WebKit would send the tile requests of a page
      // it controls past the fixtures, to the real host
      const context = await browsers[engine]!.newContext({ ...options, colorScheme, serviceWorkers: "block" });
      const page = await context.newPage();
      const net = await routeMap(page, servers.baseUrl);
      await page.goto(servers.baseUrl);
      await signIn(page, user);
      await switchTo(page, "map");
      await expect(page.locator(".leaflet-tile-loaded").first()).toBeVisible();
      expect.soft(await violations(page), "map, empty").toEqual([]);

      await page.locator("[data-action=pin]").click();
      await page.locator(".map-canvas").click({ position: { x: 120, y: 160 } });
      await expect(itemText(page)).toBeVisible();
      await itemText(page).click();
      await page.keyboard.type("Picnic");
      await expect(mapPin(page, "Picnic")).toHaveCount(1);
      await editor(page).locator("[data-action=done]").click();
      await switchTo(page, "agenda");
      await newItem(page, "Visit Gyumri");
      await editor(page).getByLabel("Place").fill("Gyumri");
      await editor(page).getByLabel("Place").press("Enter");
      await editor(page).locator("[data-action=done]").click();
      await switchTo(page, "map");
      await expect(page.locator(".map-named")).toHaveCount(1);
      await expect(mapPin(page, "Picnic")).toBeVisible();
      expect.soft(await violations(page), "map, with a pin and a place to find").toEqual([]);
      expect(net.leaked, "map requests that left the machine").toEqual([]);
      await context.close();
    });
  }
}

for (const [client, { engine, options }] of Object.entries(CLIENTS)) {
  for (const colorScheme of ["light", "dark"] as const) {
    test(`${client} ${colorScheme}: no WCAG violations in the Notes tree`, async () => {
      const user = await createUser(servers, `notes${client}${colorScheme}`);
      const context = await browsers[engine]!.newContext({ ...options, colorScheme });
      const page = await context.newPage();
      await page.goto(servers.baseUrl);
      await signIn(page, user);
      await switchTo(page, "notes");
      await expect(page.locator(".notes-view")).toBeVisible();
      await expect(page.getByText("No notes yet.")).toBeVisible();
      expect.soft(await violations(page), "notes, empty").toEqual([]);

      await addNote(page, "Home");
      await addNote(page, "Work", "Home");
      await addNote(page, "Plan", "Work");
      await addNote(page, "Garden", "Home");
      await noteNode(page, "Work").locator(".notes-fold").click();
      await expect(noteNode(page, "Plan")).toHaveCount(0);
      expect.soft(await violations(page), "notes, a tree").toEqual([]);

      await noteNode(page, "Garden").locator(".notes-row").click();
      await expect(itemText(page)).toContainText("Garden");
      expect.soft(await violations(page), "notes, a note open").toEqual([]);
      await editor(page).locator("[data-action=done]").click();

      await page.locator(".notes-head input[type=search]").fill("o");
      await expect(page.getByRole("list", { name: "Found notes" })).toBeVisible();
      expect.soft(await violations(page), "notes, filtered").toEqual([]);
      await context.close();
    });
  }
}

test("screen readers hear replies others write, not their own; ? lists the shortcuts", async () => {
  const anna = await createUser(servers, "anna");
  const ben = await createUser(servers, "ben");
  const annaContext = await browsers.chromium!.newContext();
  const annaPage = await annaContext.newPage();
  await annaPage.goto(servers.baseUrl);
  await signIn(annaPage, anna);
  await annaPage.locator("[data-action=new-wave]").click();
  await annaPage.keyboard.type("Announcements");
  await expect(annaPage.locator(".blip-editing .doc[contenteditable=true]")).toContainText("Announcements");
  await annaPage.keyboard.press("Shift+Enter");
  await annaPage.locator(".wave-add-participant").click();
  await annaPage.locator("#wave-add-participant-input").fill(ben.address);
  await annaPage.locator("#wave-add-participant-input").press("Enter");
  await expect(annaPage.locator(`.wave-participant[data-participant="${ben.address}"]`)).toBeVisible();
  await expect(annaPage.locator(".topbar-saved")).toHaveText("Saved", { timeout: 15_000 });
  const announcer = annaPage.locator("[data-testid=wave-announcer]");
  await expect(announcer).toHaveText("");

  const benContext = await browsers.chromium!.newContext();
  const benPage = await benContext.newPage();
  await benPage.goto(servers.baseUrl);
  await signIn(benPage, ben);
  await benPage.locator(".digest-link").first().click();
  await benPage.locator(".blip-actions [data-action=reply]").first().click();
  await benPage.keyboard.type("Sounds good");
  await benPage.keyboard.press("Shift+Enter");
  await expect(announcer).toHaveText(/^Ben\S* replied to you\s?$/, { timeout: 15_000 });
  // Ben's own page says nothing about his reply.
  await expect(benPage.locator("[data-testid=wave-announcer]")).toHaveText("");

  // "?" opens the shortcuts; Escape closes them and focus comes back.
  await annaPage.locator(".blip-main").first().focus();
  await annaPage.keyboard.press("?");
  const dialog = annaPage.getByRole("dialog", { name: "Keyboard shortcuts" });
  await expect(dialog).toBeVisible();
  expect.soft(await violations(annaPage), "shortcuts").toEqual([]);
  await annaPage.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(annaPage.locator(".blip-main").first()).toBeFocused();
  await annaContext.close();
  await benContext.close();
});

// A 2x1 red PNG.
const PHOTO = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAADUlEQVR4nGP4z8AARAAI/gH/xp559wAAAABJRU5ErkJggg==",
  "base64",
);

test("people set their name and photo in Settings, and others see them", async () => {
  const context = await browsers.chromium!.newContext();
  const page = await context.newPage();
  await page.goto(servers.baseUrl);
  await signIn(page, bob);
  await page.locator(".topbar-net").click();
  const editor = page.locator("[data-testid=profile-editor]");
  await expect(editor).toBeVisible();
  await page.getByLabel("Name", { exact: true }).fill("Bob Builder");
  await editor.locator("[data-action=save-name]").click();
  await expect(editor.locator("[data-testid=profile-status]")).toHaveText("Name saved.");
  await editor.locator("[data-testid=photo-input]").setInputFiles({ name: "me.png", mimeType: "image/png", buffer: PHOTO });
  await expect(editor.locator("[data-testid=profile-status]")).toHaveText("Photo changed.");
  await expect(editor.locator("img.avatar-xl")).toHaveAttribute("src", /\/avatar\//);
  await expect(editor.locator("[data-action=remove-photo]")).toBeVisible();
  expect.soft(await violations(page), "profile editor").toEqual([]);
  await context.close();

  const other = await browsers.chromium!.newContext();
  const alicePage = await other.newPage();
  await alicePage.goto(`${servers.baseUrl}/#${waveId}`);
  await signIn(alicePage, alice);
  await expect(alicePage.locator(".blip-names").first()).toHaveText("Bob Builder");
  await expect(alicePage.locator(".blip img.avatar").first()).toHaveAttribute("src", /\/avatar\/bob/);
  await other.close();
});

for (const [client, { engine, options }] of Object.entries(CLIENTS)) {
  for (const colorScheme of ["light", "dark"] as const) {
    test(`${client} ${colorScheme}: no WCAG violations in the Calendar`, async () => {
      const user = await createUser(servers, `calendar${client}${colorScheme}`);
      const context = await browsers[engine]!.newContext({ ...options, colorScheme });
      const page = await context.newPage();
      await page.goto(servers.baseUrl);
      await signIn(page, user);
      await switchTo(page, "calendar");
      await expect(page.locator(".calendar-month")).toBeVisible();
      expect.soft(await violations(page), "calendar, month, empty").toEqual([]);

      await page.locator("[data-action=add-on-day]").click();
      await itemText(page).click();
      await page.keyboard.type("Lunch with Anna");
      await editor(page).getByLabel("Time", { exact: true }).fill("12:30");
      await editor(page).getByLabel("Time", { exact: true }).press("Enter");
      await editor(page).getByRole("switch", { name: /To do/ }).click();
      await editor(page).locator("[data-action=done]").click();
      await expect(page.locator(".calendar-list .pl-row")).toContainText("Lunch with Anna");
      expect.soft(await violations(page), "calendar, month, with an item").toEqual([]);

      await page.evaluate(() => (location.hash = "#~calendar/week"));
      await expect(page.locator(".calendar-tchip")).toContainText("Lunch with Anna");
      expect.soft(await violations(page), "calendar, week").toEqual([]);
      await page.evaluate(() => (location.hash = "#~calendar/year"));
      await expect(page.locator(".calendar-year")).toBeVisible();
      expect.soft(await violations(page), "calendar, year").toEqual([]);
      await context.close();
    });
  }
}


// The look "Ember" (Settings, Look) on every kind of screen: the list, a
// wave with its tree lines, Settings, and the planner views, which wear
// their own palette there.
for (const [client, { engine, options }] of Object.entries(CLIENTS)) {
  for (const colorScheme of ["light", "dark"] as const) {
    test(`${client} ${colorScheme}: no WCAG violations in the look Ember`, async () => {
      test.slow();
      const context = await browsers[engine]!.newContext({ ...options, colorScheme });
      await context.addInitScript(() => localStorage.setItem("resonator.prefs", '{"look":"ember"}'));
      const page = await context.newPage();
      await page.goto(servers.baseUrl);
      await page.locator(".auth-form").waitFor();
      await expect(page.locator("html")).toHaveAttribute("data-look", "ember");
      expect.soft(await violations(page), "sign-in").toEqual([]);

      await signIn(page, alice);
      await expect(page.locator(".digest").first()).toBeVisible();
      expect.soft(await violations(page), "list").toEqual([]);
      await page.locator(".digest-link").first().click();
      await expect(page.locator(".blip-main").nth(2)).toBeVisible();
      expect.soft(await violations(page), "wave").toEqual([]);
      await page.locator(".blip-main").first().focus();
      await page.keyboard.press("Control+e");
      await expect(page.locator(".blip-editing .doc[contenteditable=true]")).toBeFocused();
      expect.soft(await violations(page), "wave, editing").toEqual([]);
      await page.keyboard.press("Escape");

      await page.locator(".topbar-net").click();
      await expect(page.locator("[data-section=accessibility]")).toBeVisible();
      await expect(page.locator("select[data-pref=look]")).toHaveValue("ember");
      expect.soft(await violations(page), "settings").toEqual([]);
      await page.locator(".settings-back").click();
      await context.close();

      // The planner views, with an account of their own.
      const user = await createUser(servers, `ember${client}${colorScheme}`);
      const planner = await browsers[engine]!.newContext({ ...options, colorScheme });
      await planner.addInitScript(() => localStorage.setItem("resonator.prefs", '{"look":"ember"}'));
      const p = await planner.newPage();
      await p.goto(servers.baseUrl);
      await signIn(p, user);
      await switchTo(p, "agenda");
      await newItem(p, "Buy bread");
      await editor(p).getByRole("switch", { name: /To do/ }).click();
      await editor(p).getByRole("button", { name: "Tomorrow", exact: true }).click();
      await expect(itemText(p)).toContainText("Buy bread");
      expect.soft(await violations(p), "item editor").toEqual([]);
      await editor(p).locator("[data-action=done]").click();
      await expect(section(p, "todos").locator(".agenda-card")).toContainText("Buy bread");
      expect.soft(await violations(p), "agenda").toEqual([]);

      await switchTo(p, "notes");
      await addNote(p, "Home");
      await addNote(p, "Work", "Home");
      await addNote(p, "Plan", "Work");
      await expect(noteNode(p, "Plan")).toBeVisible();
      expect.soft(await violations(p), "notes").toEqual([]);

      await switchTo(p, "calendar");
      await expect(p.locator(".calendar-month")).toBeVisible();
      expect.soft(await violations(p), "calendar, month").toEqual([]);
      await p.evaluate(() => (location.hash = "#~calendar/week"));
      await expect(p.locator(".calendar-tg")).toBeVisible();
      expect.soft(await violations(p), "calendar, week").toEqual([]);
      await planner.close();
    });
  }
}

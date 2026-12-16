// Screenshots of the planner: the Agenda and the item editor, at phone and
// desktop size, in light and dark. The clock stands still, so "today" and
// "now" are the same in every run. See visual.spec.ts for how to update.

import { type Browser, type Page, expect, test } from "@playwright/test";

import { type User, createUser, signIn } from "../app/support/app";
import { pin, routeMap } from "../app/support/map";
import { editor, itemText, newItem, section, setDate, switchTo } from "../app/support/planner";
import { addNote, noteNode } from "../app/support/planner";
import { TestServers } from "../app/support/servers";

const SIZES = {
  phone: { width: 390, height: 844, mobile: true },
  desktop: { width: 1280, height: 860, mobile: false },
} as const;

/** A Thursday morning. The pages run in UTC (playwright.visual.config.ts). */
const NOW = new Date("2026-12-03T10:00:00Z");

let servers: TestServers;
let pia: User;
let ben: User;

async function page(
  browser: Browser,
  options: Parameters<Browser["newContext"]>[0],
  user: User,
  look = "",
): Promise<Page> {
  const context = await browser.newContext({ reducedMotion: "reduce", ...options });
  if (look !== "") {
    await context.addInitScript((prefs) => localStorage.setItem("resonator.prefs", prefs), JSON.stringify({ look }));
  }
  const made = await context.newPage();
  await made.clock.setFixedTime(NOW);
  await made.goto(servers.baseUrl);
  await signIn(made, user);
  return made;
}

const saved = (p: Page) => expect(p.locator(".topbar-saved")).toHaveText("Saved", { timeout: 15_000 });

test.beforeAll(async ({ browser }) => {
  servers = await TestServers.start();
  pia = await createUser(servers, "pia", true);
  ben = await createUser(servers, "ben", true);
  const p = await page(browser, { viewport: { width: 1280, height: 860 } }, pia);
  await switchTo(p, "agenda");

  await newItem(p, "Dinner with Ben");
  await p.keyboard.press("Enter");
  await p.keyboard.type("Bring the photos from the trip.");
  await setDate(p, "Date", "2026-12-03", "18:00");
  await editor(p).getByLabel("Hours").fill("1");
  await editor(p).getByLabel("Hours").press("Tab");
  await editor(p).getByLabel("Minutes").fill("30");
  await editor(p).getByLabel("Minutes").press("Tab");
  await editor(p).getByRole("button", { name: "30 min before" }).click();
  await editor(p).getByLabel("Place").fill("Cafe X");
  await editor(p).getByLabel("Place").press("Enter");
  await editor(p).getByLabel("Who").fill(`Anna, ${ben.address}`);
  await editor(p).getByLabel("Who").press("Enter");
  await p.locator("[data-action=done]").click();

  await newItem(p, "Stand-up");
  await setDate(p, "Date", "2026-12-03", "09:30");
  await p.locator("[data-action=done]").click();

  await newItem(p, "Dentist");
  await setDate(p, "Date", "2026-12-04", "09:30");
  await p.locator("[data-action=done]").click();

  await newItem(p, "Winter market");
  await setDate(p, "Date", "2026-12-12", "");
  await p.locator("[data-action=done]").click();

  await newItem(p, "Renew the passport");
  await p.keyboard.press("Enter");
  await p.keyboard.type("The form is on the ministry's site.");
  await editor(p).getByRole("switch", { name: /To do/ }).click();
  await p.locator("[data-action=done]").click();
  await expect(p.locator(".agenda-row, .agenda-card")).toHaveCount(5);

  // Two places on the map, found by name with the fixture search.
  await routeMap(p, servers.baseUrl);
  for (const [title, place] of [
    ["Picnic by the lake", "Yerevan"],
    ["Visit the museum", "Gyumri"],
  ] as const) {
    await newItem(p, title);
    await editor(p).getByLabel("Place").fill(place);
    await editor(p).getByRole("button", { name: "Find", exact: true }).click();
    await expect(editor(p).getByRole("button", { name: /^On the map at/ })).toBeVisible();
    await p.locator("[data-action=done]").click();
  }
  await saved(p);
  await p.context().close();

  // An unread wave for Pia.
  const b = await page(browser, { viewport: { width: 1280, height: 860 } }, ben);
  await b.locator("[data-action=new-wave]").click();
  await b.keyboard.type("Photos from the trip");
  await b.keyboard.press("Enter");
  await b.keyboard.type("Here is the album, tell me which ones you want printed.");
  await b.locator(".edit-done").click();
  await b.locator(".wave-add-participant").click();
  await b.locator("#wave-add-participant-input").fill(pia.address);
  await b.locator("#wave-add-participant-input").press("Enter");
  await expect(b.locator(`.wave-participant[data-participant="${pia.address}"]`)).toBeVisible();
  await saved(b);
  await b.context().close();
});
test.afterAll(async () => {
  await servers?.stop();
});

/** Times of waves change from run to run: they get one text and are covered. */
const shot = async (p: Page) => {
  await p.evaluate(() => {
    for (const time of document.querySelectorAll("time")) {
      time.textContent = "10:00 AM";
    }
  });
  return { mask: [p.locator("time")] };
};

for (const [size, { width, height, mobile }] of Object.entries(SIZES)) {
  for (const colorScheme of ["light", "dark"] as const) {
    const name = `${size}-${colorScheme}`;
    test(`planner ${name}`, async ({ browser }) => {
      const p = await page(
        browser,
        { viewport: { width, height }, isMobile: mobile, hasTouch: mobile, colorScheme },
        pia,
      );
      await switchTo(p, "agenda");
      await expect(p.locator(".agenda-row")).toHaveCount(4);
      await expect(section(p, "unread").locator(".agenda-wave")).toHaveCount(1);
      await expect(p.locator(".topbar-net")).toHaveText(/Online/);
      await expect(p).toHaveScreenshot(`${name}-agenda.png`, await shot(p));

      await section(p, "events").locator(".agenda-row", { hasText: "Dinner with Ben" }).click();
      await expect(itemText(p)).toContainText("Bring the photos");
      await expect(editor(p).locator(".pl-chip")).toHaveCount(3);
      await saved(p);
      await expect(p).toHaveScreenshot(`${name}-item.png`, await shot(p));
      if (mobile) {
        // The rest of the editor: when, remind, where, who.
        await editor(p).getByLabel("Place").scrollIntoViewIfNeeded();
        await expect(p).toHaveScreenshot(`${name}-item-fields.png`, await shot(p));
      }
      await p.context().close();
    });
  }
}

// The Map with fixture tiles: the two pins, and the place that is a name
// only listed under it; on a desktop also with a pin opened beside it.
for (const [size, { width, height, mobile }] of Object.entries(SIZES)) {
  for (const colorScheme of ["light", "dark"] as const) {
    const name = `${size}-${colorScheme}`;
    test(`map ${name}`, async ({ browser }) => {
      const p = await page(
        browser,
        { viewport: { width, height }, isMobile: mobile, hasTouch: mobile, colorScheme },
        pia,
      );
      await routeMap(p, servers.baseUrl);
      await switchTo(p, "map");
      await expect(pin(p, "Picnic by the lake")).toBeVisible();
      await expect(pin(p, "Visit the museum")).toBeVisible();
      await expect(p.locator(".leaflet-tile-loaded").first()).toBeVisible();
      await expect(p.locator(".leaflet-tile:not(.leaflet-tile-loaded)")).toHaveCount(0);
      await expect(p.locator(".topbar-net")).toHaveText(/Online/);
      await expect(p).toHaveScreenshot(`${name}-map.png`, await shot(p));
      if (!mobile) {
        await pin(p, "Picnic by the lake").click();
        await expect(itemText(p)).toContainText("Picnic by the lake");
        await expect(p.locator(".leaflet-tile:not(.leaflet-tile-loaded)")).toHaveCount(0);
        // opening marks the item read: wait until that is saved
        await saved(p);
        await expect(p).toHaveScreenshot(`${name}-map-item.png`, await shot(p));
      }
      await p.context().close();
    });
  }
}

// The Notes tree, three levels deep with a folded branch, and a dated item
// under "Scheduled". On desktop a note is open, so the chosen line shows.
let nora: User;

test.beforeAll(async ({ browser }) => {
  nora = await createUser(servers, "nora", true);
  const p = await page(browser, { viewport: { width: 1280, height: 860 } }, nora);
  await switchTo(p, "notes");
  await addNote(p, "Books");
  await addNote(p, "Home");
  await addNote(p, "Work", "Home");
  await addNote(p, "Plan", "Work");
  await addNote(p, "Call the plumber", "Plan");
  await addNote(p, "Write the budget", "Plan");
  await addNote(p, "Ideas", "Home");
  await addNote(p, "Paint the fence", "Ideas");
  await addNote(p, "Garden", "Home");
  await newItem(p, "Dentist");
  await setDate(p, "Date", "2026-12-04", "09:30");
  await p.locator("[data-action=done]").click();
  await expect(noteNode(p, "Dentist")).toBeVisible();
  await saved(p);
  await p.context().close();
});

// In the look of the client, and in the look "Ember", which is the
// planner's own palette.
for (const look of ["", "ember"]) {
  for (const [size, { width, height, mobile }] of Object.entries(SIZES)) {
    for (const colorScheme of ["light", "dark"] as const) {
      const name = `${size}-${colorScheme}${look === "" ? "" : `-${look}`}`;
      test(`notes ${name}`, async ({ browser }) => {
        const p = await page(
          browser,
          { viewport: { width, height }, isMobile: mobile, hasTouch: mobile, colorScheme },
          nora,
          look,
        );
        await switchTo(p, "notes");
        await expect(noteNode(p, "Dentist")).toBeVisible();
        await noteNode(p, "Ideas").locator(".notes-fold").click();
        await expect(noteNode(p, "Paint the fence")).toHaveCount(0);
        await expect(p.locator(".topbar-net")).toHaveText(/Online/);
        if (!mobile) {
          await noteNode(p, "Plan").locator(".notes-row").click();
          await expect(itemText(p)).toContainText("Plan");
        }
        await p.mouse.move(0, height - 1);
        await expect(p).toHaveScreenshot(`${name}-notes.png`, await shot(p));
        await p.context().close();
      });
    }
  }
}

for (const [size, { width, height, mobile }] of Object.entries(SIZES)) {
  for (const colorScheme of ["light", "dark"] as const) {
    const name = `${size}-${colorScheme}-ember`;
    test(`agenda ${name}`, async ({ browser }) => {
      const p = await page(
        browser,
        { viewport: { width, height }, isMobile: mobile, hasTouch: mobile, colorScheme },
        pia,
        "ember",
      );
      await expect(p.locator("html")).toHaveAttribute("data-look", "ember");
      await switchTo(p, "agenda");
      await expect(p.locator(".agenda-row")).toHaveCount(4);
      await expect(section(p, "unread").locator(".agenda-wave")).toHaveCount(1);
      await expect(p.locator(".topbar-net")).toHaveText(/Online/);
      await expect(p).toHaveScreenshot(`${name}-agenda.png`, await shot(p));
      await p.context().close();
    });
  }
}

for (const [size, { width, height, mobile }] of Object.entries(SIZES)) {
  for (const colorScheme of ["light", "dark"] as const) {
    const name = `${size}-${colorScheme}`;
    test(`calendar ${name}`, async ({ browser }) => {
      const p = await page(
        browser,
        { viewport: { width, height }, isMobile: mobile, hasTouch: mobile, colorScheme },
        pia,
      );
      await switchTo(p, "calendar");
      await expect(p.locator(".calendar-list .pl-row")).toHaveCount(2);
      await expect(p.locator(".topbar-net")).toHaveText(/Online/);
      await expect(p).toHaveScreenshot(`${name}-calendar-month.png`, await shot(p));

      await p.evaluate(() => (location.hash = "#~calendar/week/2026-12-03"));
      await expect(p.locator(".calendar-tchip")).toHaveCount(3);
      await expect(p).toHaveScreenshot(`${name}-calendar-week.png`, await shot(p));
      await p.context().close();
    });
  }
}

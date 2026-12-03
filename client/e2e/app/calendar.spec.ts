// The Calendar in Chromium against the real server: an item made in the
// Agenda in the month and the week, the route of the span and the day
// across a reload, making an item on a day and over a range of hours,
// moving an item to another day and time, and making it longer. The
// clock stands still on a Thursday morning, in UTC.

import { type Page, expect, test } from "@playwright/test";

import { type User, createUser, shoot, signIn, watchProblems } from "./support/app";
import { editor, hash, itemText, newItem, realProblems, setDate, switchTo } from "./support/planner";
import { TestServers } from "./support/servers";

test.describe.configure({ mode: "serial" });
test.use({ timezoneId: "UTC" });

const NOW = new Date("2026-12-03T10:00:00Z");

let servers: TestServers;
let alice: User;

test.beforeAll(async () => {
  servers = await TestServers.start();
  alice = await createUser(servers, "alice");
});
test.afterAll(async () => {
  await servers?.stop();
});

async function open(page: Page, user: User): Promise<void> {
  await page.clock.setFixedTime(NOW);
  await page.goto(servers.baseUrl);
  await signIn(page, user);
}

const cell = (page: Page, day: string) => page.locator(`.calendar-cell[data-day="${day}"]`);
const column = (page: Page, day: string) => page.locator(`.calendar-tg-day[data-day="${day}"]`);
const saved = (page: Page) => expect(page.locator(".topbar-saved")).toHaveText("Saved", { timeout: 15_000 });

/** Scrolls the hours so that a minute of the day is in the middle. */
async function scrollTo(page: Page, minutes: number): Promise<void> {
  await page.locator(".calendar-tg-body").evaluate((el, m) => {
    el.scrollTop = Math.max(0, (el.scrollHeight * m) / 1440 - el.clientHeight / 2);
  }, minutes);
}

/** A point on a day's column of hours. */
async function pointAt(page: Page, day: string, minutes: number): Promise<{ x: number; y: number }> {
  const box = (await column(page, day).boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + (box.height * minutes) / 1440 + 2 };
}

async function dragFrom(page: Page, from: { x: number; y: number }, to: { x: number; y: number }): Promise<void> {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + (to.x - from.x) / 2, from.y + (to.y - from.y) / 2, { steps: 4 });
  await page.mouse.move(to.x, to.y, { steps: 4 });
  await page.mouse.up();
}

test("an item made in the Agenda: in the month and the week, opened, and the route across a reload", async ({ page }) => {
  const problems = watchProblems(page);
  await open(page, alice);
  await switchTo(page, "agenda");
  await newItem(page, "Dinner with Ben");
  await setDate(page, "Date", "2026-12-03", "18:00");
  await editor(page).getByLabel("Hours").fill("1");
  await editor(page).getByLabel("Hours").press("Tab");
  await page.locator("[data-action=done]").click();
  await saved(page);

  await switchTo(page, "calendar");
  expect(hash(page)).toBe("#~calendar");
  await expect(page.locator(".switcher-top .switcher-item.is-current")).toHaveText("Calendar");
  await expect(page.locator(".calendar-title")).toHaveText("December 2026");
  await expect(cell(page, "2026-12-03")).toHaveClass(/is-today/);
  await expect(cell(page, "2026-12-03")).toHaveClass(/is-selected/);
  const chip = cell(page, "2026-12-03").locator(".calendar-chip");
  await expect(chip).toHaveCount(1);
  await expect(chip.locator(".calendar-at")).toHaveText("18:00");
  await expect(chip).toContainText("Dinner with Ben");
  // The chosen day lists it underneath.
  await expect(page.locator(".calendar-list .pl-row")).toContainText("Dinner with Ben");
  await shoot(page, "calendar-month-wide");

  // The week: the span and the day go into the route.
  await page.locator(".calendar-span[data-span=week]").click();
  expect(hash(page)).toBe("#~calendar/week/2026-12-03");
  await expect(page.locator(".calendar-title")).toHaveText("2026-11-30 to 2026-12-06");
  const timed = column(page, "2026-12-03").locator(".calendar-tchip");
  await expect(timed).toHaveCount(1);
  await expect(timed).toContainText("18:00");
  await expect(timed).toContainText("Dinner with Ben");
  // An hour is a hour high: 18:00 to 19:00 is 1/24 of the day.
  const col = (await column(page, "2026-12-03").boundingBox())!;
  const box = (await timed.boundingBox())!;
  expect(Math.abs(box.height - col.height / 24)).toBeLessThan(2);
  await expect(column(page, "2026-12-03").locator(".calendar-now")).toHaveCount(1);
  await expect(column(page, "2026-12-04").locator(".calendar-now")).toHaveCount(0);

  // On and back.
  await page.locator("[data-action=after]").click();
  expect(hash(page)).toBe("#~calendar/week/2026-12-10");
  await expect(page.locator(".calendar-tchip")).toHaveCount(0);
  await page.locator("[data-action=today]").click();
  expect(hash(page)).toBe("#~calendar/week/2026-12-03");

  // Open it: the item is beside the week, and the route says so.
  await timed.click();
  expect(hash(page)).toMatch(/^#~calendar\/week\/2026-12-03:example\.com\/w\+/);
  await expect(itemText(page)).toContainText("Dinner with Ben");
  await expect(page.locator(".calendar-tg")).toBeVisible();
  await expect(timed).toHaveClass(/is-open/);
  const withItem = hash(page);

  // A reload shows the same.
  await page.reload();
  expect(hash(page)).toBe(withItem);
  await expect(itemText(page)).toContainText("Dinner with Ben");
  await expect(column(page, "2026-12-03").locator(".calendar-tchip")).toContainText("Dinner with Ben");
  await page.locator("[data-action=done]").click();
  expect(hash(page)).toBe("#~calendar/week/2026-12-03");

  // A day, then the month again; the browser's back button goes back.
  await page.locator(".calendar-span[data-span=day]").click();
  expect(hash(page)).toBe("#~calendar/day/2026-12-03");
  await expect(page.locator(".calendar-title")).toHaveText("Thu 2026-12-03");
  await expect(page.locator(".calendar-tchip")).toContainText("Dinner with Ben");
  await page.goBack();
  expect(hash(page)).toBe("#~calendar/week/2026-12-03");
  await page.locator(".calendar-span[data-span=month]").click();
  expect(hash(page)).toBe("#~calendar/month/2026-12-03");
  await page.reload();
  await expect(cell(page, "2026-12-03").locator(".calendar-chip")).toContainText("Dinner with Ben");
  expect(realProblems(problems)).toEqual([]);
});

test("make an item on a day, and over a range of hours", async ({ page }) => {
  await open(page, alice);
  await switchTo(page, "calendar");

  // Tap a day, then add on it: a whole day.
  await cell(page, "2026-12-12").click();
  expect(hash(page)).toBe("#~calendar/month/2026-12-12");
  await expect(page.locator(".calendar-list h3")).toHaveText("Sat 2026-12-12");
  await page.locator("[data-action=add-on-day]").click();
  await expect(itemText(page)).toBeVisible();
  expect(hash(page)).toMatch(/^#~calendar\/month\/2026-12-12:/);
  await expect(editor(page).getByLabel("Date", { exact: true })).toHaveValue("2026-12-12");
  await itemText(page).click();
  await page.keyboard.type("Winter market");
  await page.locator("[data-action=done]").click();
  await expect(cell(page, "2026-12-12").locator(".calendar-chip")).toContainText("Winter market");
  await expect(cell(page, "2026-12-12").locator(".calendar-at")).toHaveCount(0);

  // A double click on a day adds there too; left empty, it goes again.
  await cell(page, "2026-12-14").dblclick();
  await expect(itemText(page)).toBeVisible();
  await expect(editor(page).getByLabel("Date", { exact: true })).toHaveValue("2026-12-14");
  await page.locator("[data-action=done]").click();
  await expect(cell(page, "2026-12-14").locator(".calendar-chip")).toHaveCount(0);

  // A drag over the hours of Friday, 09:00 to 10:30.
  await page.locator(".calendar-span[data-span=week]").click();
  expect(hash(page)).toBe("#~calendar/week/2026-12-14");
  await page.locator("[data-action=before]").click();
  expect(hash(page)).toBe("#~calendar/week/2026-12-07");
  await page.locator("[data-action=today]").click();
  expect(hash(page)).toBe("#~calendar/week/2026-12-03");
  await scrollTo(page, 10 * 60);
  const from = await pointAt(page, "2026-12-04", 9 * 60);
  const to = await pointAt(page, "2026-12-04", 10 * 60 + 15);
  await dragFrom(page, from, to);
  await expect(itemText(page)).toBeVisible();
  await expect(editor(page).getByLabel("Date", { exact: true })).toHaveValue("2026-12-04");
  await expect(editor(page).getByLabel("Time", { exact: true })).toHaveValue("09:00");
  await expect(editor(page).getByLabel("Hours")).toHaveValue("1");
  await expect(editor(page).getByLabel("Minutes")).toHaveValue("30");
  await itemText(page).click();
  await page.keyboard.type("Planning");
  await page.locator("[data-action=done]").click();
  const planning = column(page, "2026-12-04").locator(".calendar-tchip", { hasText: "Planning" });
  await expect(planning).toContainText("09:00");
  await saved(page);
});

test("move an item to another day and time, and make it longer", async ({ page }) => {
  await open(page, alice);
  await switchTo(page, "calendar");

  // In the month: Dinner to Saturday, at the same time.
  const dinner = cell(page, "2026-12-03").locator(".calendar-chip", { hasText: "Dinner with Ben" });
  await expect(dinner).toBeVisible();
  const a = (await dinner.boundingBox())!;
  const b = (await cell(page, "2026-12-05").boundingBox())!;
  await dragFrom(page, { x: a.x + a.width / 2, y: a.y + a.height / 2 }, { x: b.x + b.width / 2, y: b.y + b.height / 2 });
  await expect(cell(page, "2026-12-05").locator(".calendar-chip", { hasText: "Dinner with Ben" })).toContainText("18:00");
  await expect(cell(page, "2026-12-03").locator(".calendar-chip")).toHaveCount(0);
  // The drag did not open it.
  await expect(editor(page)).toHaveCount(0);

  // In the week: Planning from Friday 09:00 to Thursday 11:00.
  await page.locator(".calendar-span[data-span=week]").click();
  const planning = page.locator(".calendar-tchip", { hasText: "Planning" });
  await expect(planning).toBeVisible();
  await scrollTo(page, 10 * 60);
  const grab = await pointAt(page, "2026-12-04", 9 * 60 + 20);
  const drop = await pointAt(page, "2026-12-03", 11 * 60 + 20);
  await dragFrom(page, grab, drop);
  await expect(column(page, "2026-12-03").locator(".calendar-tchip", { hasText: "Planning" })).toContainText("11:00");
  await expect(column(page, "2026-12-04").locator(".calendar-tchip")).toHaveCount(0);
  await expect(editor(page)).toHaveCount(0);

  // Its lower edge: down to 13:00.
  const box = (await planning.boundingBox())!;
  const edge = { x: box.x + box.width / 2, y: box.y + box.height - 3 };
  const col = (await column(page, "2026-12-03").boundingBox())!;
  await dragFrom(page, edge, { x: edge.x, y: col.y + (col.height * 13 * 60) / 1440 + 2 });
  await expect(async () => {
    const after = (await planning.boundingBox())!;
    expect(Math.abs(after.height - (col.height * 2) / 24)).toBeLessThan(3);
  }).toPass();

  // The editor has the new day, time and length, after a reload too.
  await saved(page);
  await page.reload();
  await page.locator(".calendar-tchip", { hasText: "Planning" }).click();
  await expect(editor(page).getByLabel("Date", { exact: true })).toHaveValue("2026-12-03");
  await expect(editor(page).getByLabel("Time", { exact: true })).toHaveValue("11:00");
  await expect(editor(page).getByLabel("Hours")).toHaveValue("2");
  await page.locator("[data-action=done]").click();
  await page.locator(".calendar-span[data-span=month]").click();
  await cell(page, "2026-12-05").locator(".calendar-chip").click();
  await expect(editor(page).getByLabel("Date", { exact: true })).toHaveValue("2026-12-05");
  await expect(editor(page).getByLabel("Time", { exact: true })).toHaveValue("18:00");
});

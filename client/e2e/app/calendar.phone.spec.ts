// The Calendar at phone width (the phone projects: Chromium and WebKit):
// the month marks a day with something on it, a tap on a day lists it, an
// item made on a day, the week's hours, a move, and the route across a
// reload; nothing is wider than the screen. The clock stands still on a
// Thursday morning, in UTC.

import { type Page, expect, test } from "@playwright/test";

import { createUser, shoot, signIn, watchProblems } from "./support/app";
import { editor, hash, itemText, newItem, noSidewaysScroll, realProblems, setDate, switchTo } from "./support/planner";
import { TestServers } from "./support/servers";

test.describe.configure({ mode: "serial" });
test.use({ timezoneId: "UTC" });

const NOW = new Date("2026-12-03T10:00:00Z");

let servers: TestServers;

test.beforeAll(async () => {
  servers = await TestServers.start();
});
test.afterAll(async () => {
  await servers?.stop();
});

const tabBar = (page: Page) => page.locator(".switcher-bottom");
const cell = (page: Page, day: string) => page.locator(`.calendar-cell[data-day="${day}"]`);
const column = (page: Page, day: string) => page.locator(`.calendar-tg-day[data-day="${day}"]`);
const saved = (page: Page) => expect(page.locator(".topbar-saved")).toHaveText("Saved", { timeout: 15_000 });

test("the calendar on a phone: month, a day, a new item, the week, a move, a reload", async ({ page }, testInfo) => {
  const user = await createUser(servers, "phone");
  const problems = watchProblems(page);
  await page.clock.setFixedTime(NOW);
  await page.goto(servers.baseUrl);
  await signIn(page, user);
  await expect(tabBar(page)).toBeVisible();

  // An item made in the Agenda.
  await switchTo(page, "agenda");
  await newItem(page, "Dinner with a friend");
  await setDate(page, "Date", "2026-12-03", "18:00");
  await page.locator("[data-action=done]").click();
  await saved(page);

  // The month: a dot on its day, the controls in the top bar on the screen.
  await switchTo(page, "calendar");
  expect(hash(page)).toBe("#~calendar");
  await expect(page.locator(".calendar-title")).toHaveText("December 2026");
  await expect(cell(page, "2026-12-03").locator(".calendar-dot")).toBeVisible();
  await expect(cell(page, "2026-12-03").locator(".calendar-chip").first()).toBeHidden();
  await expect(cell(page, "2026-12-04").locator(".calendar-dot")).toHaveCount(0);
  await noSidewaysScroll(page);
  const view = page.viewportSize()!;
  for (const part of ["[data-action=before]", "[data-action=today]", "[data-action=after]", ".calendar-span-select"]) {
    const box = (await page.locator(`${part}:visible`).first().boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(view.width + 1);
    expect(box.height).toBeGreaterThanOrEqual(36);
  }
  // A day is big enough for a finger.
  expect((await cell(page, "2026-12-10").boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await shoot(page, `calendar-phone-month-${testInfo.project.name}`);

  // The chosen day lists what is on it; a tap on the row opens it over the calendar.
  await expect(page.locator(".calendar-list .pl-row")).toContainText("Dinner with a friend");
  await page.locator(".calendar-list .pl-row").click();
  await expect(itemText(page)).toContainText("Dinner with a friend");
  await expect(page.locator(".pl-view")).toBeHidden();
  await expect(tabBar(page)).toBeHidden();
  await page.locator(".pl-editor-back").click();
  expect(hash(page)).toBe("#~calendar");

  // Tap another day, and add on it.
  await cell(page, "2026-12-11").click();
  expect(hash(page)).toBe("#~calendar/month/2026-12-11");
  await expect(page.locator(".calendar-none")).toBeVisible();
  await page.locator("[data-action=add-on-day]").click();
  await expect(itemText(page)).toBeVisible();
  await expect(editor(page).getByLabel("Date", { exact: true })).toHaveValue("2026-12-11");
  await itemText(page).click();
  await page.keyboard.type("Concert");
  await page.locator("[data-action=done]").click();
  expect(hash(page)).toBe("#~calendar/month/2026-12-11");
  await expect(cell(page, "2026-12-11").locator(".calendar-dot")).toBeVisible();
  await expect(page.locator(".calendar-list .pl-row")).toContainText("Concert");

  // The week, by the menu in the top bar.
  await page.locator("[data-action=today]").click();
  await page.locator(".calendar-span-select").selectOption("week");
  expect(hash(page)).toBe("#~calendar/week/2026-12-03");
  const dinner = column(page, "2026-12-03").locator(".calendar-tchip");
  await expect(dinner).toContainText("Dinner with a friend");
  await expect(column(page, "2026-12-03").locator(".calendar-now")).toHaveCount(1);
  await noSidewaysScroll(page);
  await shoot(page, `calendar-phone-week-${testInfo.project.name}`);

  // Move it an hour later and a day on (a drag with the pointer).
  await page.locator(".calendar-tg-body").evaluate((el) => {
    el.scrollTop = (el.scrollHeight * 17) / 24 - el.clientHeight / 2;
  });
  // The top bar is one row shorter once everything is saved.
  await saved(page);
  const a = (await dinner.boundingBox())!;
  const col = (await column(page, "2026-12-04").boundingBox())!;
  const from = { x: a.x + a.width / 2, y: a.y + 4 };
  const to = { x: col.x + col.width / 2, y: from.y + col.height / 24 };
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  // A finger holds a moment before it drags; a swipe scrolls.
  await page.waitForTimeout(700);
  await page.mouse.move((from.x + to.x) / 2, (from.y + to.y) / 2, { steps: 4 });
  await page.mouse.move(to.x, to.y, { steps: 4 });
  await page.mouse.up();
  await expect(column(page, "2026-12-04").locator(".calendar-tchip")).toContainText("Dinner with a friend");
  await expect(column(page, "2026-12-03").locator(".calendar-tchip")).toHaveCount(0);
  await saved(page);

  // A reload keeps the week and the day; the item has its new time.
  await page.reload();
  expect(hash(page)).toBe("#~calendar/week/2026-12-03");
  await column(page, "2026-12-04").locator(".calendar-tchip").click();
  await expect(editor(page).getByLabel("Date", { exact: true })).toHaveValue("2026-12-04");
  await expect(editor(page).getByLabel("Time", { exact: true })).toHaveValue("19:00");
  await noSidewaysScroll(page);
  await page.locator(".pl-editor-back").click();
  // Opening it chose its day.
  expect(hash(page)).toBe("#~calendar/week/2026-12-04");
  await expect(tabBar(page)).toBeVisible();
  expect(realProblems(problems)).toEqual([]);
});

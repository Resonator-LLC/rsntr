// The Agenda and the item editor at phone width (the phone projects:
// Chromium and WebKit): the list or the item, one at a time; the tab bar
// makes way for an open item; nothing is wider than the screen.

import { type Page, expect, test } from "@playwright/test";

import { type User, createUser, shoot, signIn, signedInPage, watchProblems } from "./support/app";
import {
  editor,
  hash,
  itemText,
  newItem,
  noSidewaysScroll,
  realProblems,
  section,
  setDate,
  switchTo,
  wallIn,
} from "./support/planner";
import { TestServers } from "./support/servers";

test.describe.configure({ mode: "serial" });

let servers: TestServers;

test.beforeAll(async () => {
  servers = await TestServers.start();
});
test.afterAll(async () => {
  await servers?.stop();
});

const tabBar = (page: Page) => page.locator(".switcher-bottom");

async function openAgenda(page: Page, user: User): Promise<void> {
  await page.goto(servers.baseUrl);
  await signIn(page, user);
  await expect(tabBar(page)).toBeVisible();
  await switchTo(page, "agenda");
  await expect(section(page, "events")).toBeVisible();
}

test("an item on a phone: made, when, where, who, listed, as a conversation and back", async ({ page }, testInfo) => {
  const user = await createUser(servers, "phone");
  const friend = await createUser(servers, "friend");
  const problems = watchProblems(page);
  await openAgenda(page, user);
  await noSidewaysScroll(page);
  // The top bar keeps its parts on the screen with the switcher at the bottom.
  const view = page.viewportSize()!;
  for (const part of [".topbar-brand", ".topbar-settings", "[data-action=new-item]"]) {
    const box = (await page.locator(`${part}:visible`).first().boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(view.width + 1);
  }
  await shoot(page, `agenda-phone-list-${testInfo.project.name}`);

  await newItem(page, "Dinner with a friend");
  // The item takes the screen: no list, no tab bar, no filter row.
  await expect(page.locator(".pl-view")).toBeHidden();
  await expect(tabBar(page)).toBeHidden();
  await expect(page.locator("[data-action=new-item]")).toBeHidden();
  expect(hash(page)).toMatch(/^#~agenda:example\.com\/w\+/);
  const waveRef = hash(page).slice("#~agenda:".length);

  const tomorrow = await wallIn(page, 24 * 60);
  await setDate(page, "Date", tomorrow.day, "18:00");
  await editor(page).getByRole("switch", { name: /To do/ }).click();
  await editor(page).getByLabel("Place").fill("Cafe X");
  await editor(page).getByLabel("Place").press("Enter");
  await editor(page).getByLabel("Who").fill(friend.address);
  await editor(page).getByLabel("Who").press("Enter");
  await expect(editor(page).locator(".pl-chip.is-address")).toContainText(friend.address);
  await noSidewaysScroll(page);
  await shoot(page, `agenda-phone-item-${testInfo.project.name}`);

  // As a conversation and back.
  await page.locator("[data-action=open-as-conversation]").click();
  await expect(page.locator(".wave-title")).toHaveText("Dinner with a friend");
  expect(hash(page)).toBe(`#${waveRef}`);
  await expect(page.locator(".pl-view-as-check")).toBeVisible();
  await page.locator("[data-action=view-as]").click();
  await page.locator("[data-action=open-as-item]").click();
  expect(hash(page)).toBe(`#~agenda:${waveRef}`);
  await expect(itemText(page)).toContainText("Dinner with a friend");
  await noSidewaysScroll(page);

  // Back to the list: it is in both sections, and the tab bar is back.
  await page.locator(".pl-editor-back").click();
  expect(hash(page)).toBe("#~agenda");
  await expect(tabBar(page)).toBeVisible();
  const row = section(page, "events").locator(`.agenda-day[data-day="${tomorrow.day}"] .agenda-row`);
  await expect(row.locator(".agenda-when")).toHaveText("18:00");
  await expect(row.locator(".agenda-title")).toContainText("Dinner with a friend");
  await expect(row.locator(".agenda-details").first()).toContainText("Cafe X");
  await expect(section(page, "todos").locator(".agenda-card")).toContainText("Dinner with a friend");
  // Rows are tall enough for a finger.
  expect((await row.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await noSidewaysScroll(page);

  // A tap on the row opens it again; Done closes it.
  await row.click();
  await expect(editor(page).getByLabel("Place")).toHaveValue("Cafe X");
  await page.locator("[data-action=done]").click();
  await expect(section(page, "events")).toBeVisible();
  expect(realProblems(problems)).toEqual([]);
});

test("a reminder rings on a phone while the client is open", async ({ page }) => {
  const user = await createUser(servers, "ring");
  await page.clock.install();
  await openAgenda(page, user);
  await newItem(page, "Call the bank");
  const soon = await wallIn(page, 3);
  await setDate(page, "Remind at", soon.day, soon.time);
  await editor(page).getByRole("button", { name: "Remind then" }).click();
  await expect(editor(page).locator(".pl-chip")).toHaveCount(1);
  await page.locator("[data-action=done]").click();
  await switchTo(page, "conversations");
  await page.clock.fastForward("04:00");
  await expect(page.locator(".app-note")).toContainText("Call the bank");
  await noSidewaysScroll(page);
  await page.locator("[data-action=note-action]").click();
  await expect(itemText(page)).toContainText("Call the bank");
});

test("unread waves on a phone: listed, opened over the list, back", async ({ browser, page }) => {
  const user = await createUser(servers, "reader");
  const writer = await createUser(servers, "writer");
  await openAgenda(page, user);
  const a = await signedInPage(browser, servers, writer);
  await a.page.locator("[data-action=new-wave]").click();
  await expect(a.page.locator(".blip-editing .doc[contenteditable=true]")).toBeFocused();
  await a.page.keyboard.type("Lunch plans");
  await a.page.locator(".edit-done").click();
  await a.page.locator(".wave-add-participant").click();
  await a.page.locator("#wave-add-participant-input").fill(user.address);
  await a.page.locator("#wave-add-participant-input").press("Enter");

  const wave = section(page, "unread").locator(".agenda-wave", { hasText: "Lunch plans" });
  await expect(wave).toBeVisible({ timeout: 20_000 });
  await wave.click();
  await expect(page.locator(".app-main .wave-title")).toHaveText("Lunch plans");
  await expect(page.locator(".pl-view")).toBeHidden();
  await expect(tabBar(page)).toBeHidden();
  await noSidewaysScroll(page);
  await page.locator(".wave-back").click();
  expect(hash(page)).toBe("#~agenda");
  await expect(section(page, "unread")).toBeVisible();
  await a.context.close();
});

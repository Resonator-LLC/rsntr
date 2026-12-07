// A conversation is made an item: it keeps its text and its replies,
// shows in Notes, and with a date in the Calendar's list of the day.

import { expect, test } from "@playwright/test";

import { createUser, shoot, signIn, watchProblems } from "./support/app";
import { hash, itemText, noteNode, realProblems, switchTo } from "./support/planner";
import { TestServers } from "./support/servers";

let servers: TestServers;

test.beforeAll(async () => {
  servers = await TestServers.start();
});
test.afterAll(async () => {
  await servers?.stop();
});

test("a conversation becomes an item and shows in Notes", async ({ page }) => {
  const problems = watchProblems(page);
  await page.goto(servers.baseUrl);
  await signIn(page, await createUser(servers, "conv"));
  await page.locator("[data-action=new-wave]").click();
  await expect(page.locator(".blip-editing .doc[contenteditable=true]")).toBeFocused();
  await page.keyboard.type("Trip to Gyumri");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Train at nine.");
  await page.locator(".edit-done").click();
  await expect(page.locator(".topbar-saved.is-saved")).toBeVisible({ timeout: 15_000 });
  await expect(page.locator(".digest")).toHaveCount(1);
  const wave = hash(page);

  // The button in the toolbar makes the wave an item as well.
  await expect(page.locator("[data-action=open-as-item]")).toHaveCount(0);
  await shoot(page, "convert-01-button");
  // It sits in the toolbar of the wave, after Link.
  await expect(page.locator("[data-action=wave-link] + [data-action=make-item]")).toBeVisible();
  await page.locator("[data-action=make-item]").click();
  // It stays open as the conversation it is, and stays in the list.
  await expect(page.locator("[data-action=open-as-item]")).toBeVisible({ timeout: 15_000 });
  await expect(page.locator("[data-action=make-item]")).toHaveCount(0);
  await expect(page.locator(".wave-panel")).toContainText("Train at nine.");
  expect(hash(page)).toBe(wave);
  await expect(page.locator(".digest")).toHaveCount(1);
  // As an item it has the same text.
  await page.locator("[data-action=open-as-item]").click();
  await expect(itemText(page)).toBeVisible({ timeout: 15_000 });
  await expect(itemText(page)).toContainText("Trip to Gyumri");
  await expect(itemText(page)).toContainText("Train at nine.");
  expect(hash(page)).toContain(wave.slice(1));
  await page.locator("[data-action=done]").click();
  await expect(page.locator(".topbar-saved.is-saved")).toBeVisible({ timeout: 15_000 });

  // It is a note now,
  await switchTo(page, "notes");
  await expect(noteNode(page, "Trip to Gyumri")).toBeVisible({ timeout: 15_000 });
  // and as a conversation it says so, and is still listed with them.
  await page.goto(`${servers.baseUrl}/${wave}`);
  await expect(page.locator("[data-action=open-as-item]")).toBeVisible({ timeout: 15_000 });
  await expect(page.locator("[data-action=make-item]")).toHaveCount(0);
  await expect(page.locator(".wave-panel")).toContainText("Train at nine.");
  await expect(page.locator(".digest")).toHaveCount(1);
  await expect(page.locator(".digest")).toContainText("Trip to Gyumri");

  // After a reload it still is one.
  await page.reload();
  await switchTo(page, "notes");
  await expect(noteNode(page, "Trip to Gyumri")).toBeVisible({ timeout: 15_000 });
  expect(realProblems(problems)).toEqual([]);
});

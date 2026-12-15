// "View as" opens a conversation as a note, an event or a point on the
// map. It is made an item for that and keeps its text and its replies; it
// stays a conversation as well, and stays in the list.

import { type Page, expect, test } from "@playwright/test";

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

/** Whether the item's fields are above its text in the item pane. */
async function fieldsFirst(page: Page): Promise<boolean> {
  const side = await page.locator(".pl-editor-side").boundingBox();
  const main = await page.locator(".pl-editor-main").boundingBox();
  if (side === null || main === null) throw new Error("the item editor is not shown");
  return side.y < main.y;
}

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

  // "View as" sits in the toolbar of the wave, after Link. A wave without
  // files has no "File" in it.
  const viewAs = page.getByRole("button", { name: "View as", exact: true });
  await expect(viewAs.locator(".pl-view-as-check")).toHaveCount(0);
  await shoot(page, "convert-01-button");
  await expect(page.locator("[data-action=wave-link] + [data-action=view-as]")).toBeVisible();
  await page.locator("[data-action=view-as]").click();
  await expect(page.locator(".menu [role=menuitem]")).toHaveText(["Note", "Event", "Map point"]);
  await shoot(page, "convert-02-view-as");
  // As a note: Notes opens with it, the same text; it is an item as well now.
  await page.locator("[data-action=view-as-note]").click();
  await expect(itemText(page)).toBeVisible({ timeout: 15_000 });
  expect(hash(page)).toBe(`#~notes:${wave.slice(1)}`);
  await expect(itemText(page)).toContainText("Trip to Gyumri");
  await expect(itemText(page)).toContainText("Train at nine.");
  await expect(noteNode(page, "Trip to Gyumri")).toBeVisible({ timeout: 15_000 });
  await page.locator("[data-action=done]").click();
  await expect(page.locator(".topbar-saved.is-saved")).toBeVisible({ timeout: 15_000 });

  // It stays a conversation, and stays in the list.
  await switchTo(page, "conversations");
  await expect(page.locator(".digest")).toHaveCount(1);
  await page.locator(".digest-link").first().click();
  await expect(viewAs.locator(".pl-view-as-check")).toBeVisible({ timeout: 15_000 });
  await expect(viewAs).toHaveAccessibleDescription("Already in your planner");
  await expect(page.locator(".pl-jump")).toHaveCount(0);
  await shoot(page, "convert-planner-indicator");
  await expect(page.locator(".wave-panel")).toContainText("Train at nine.");
  // As an event: the Calendar, with the item beside it; as a point: the Map.
  await page.locator("[data-action=view-as]").click();
  await page.locator("[data-action=view-as-event]").click();
  await expect(itemText(page)).toBeVisible({ timeout: 15_000 });
  expect(hash(page)).toBe(`#~calendar:${wave.slice(1)}`);
  expect(await fieldsFirst(page)).toBe(false);
  await switchTo(page, "conversations");
  await page.locator(".digest-link").first().click();
  await page.locator("[data-action=view-as]").click();
  await page.locator("[data-action=view-as-map]").click();
  await expect(itemText(page)).toBeVisible({ timeout: 15_000 });
  expect(hash(page)).toBe(`#~map:${wave.slice(1)}`);
  // In the Map the fields (when, where) come before the text; elsewhere after it.
  expect(await fieldsFirst(page)).toBe(true);
  await shoot(page, "convert-03-map");

  // It is a note now,
  await switchTo(page, "notes");
  await expect(noteNode(page, "Trip to Gyumri")).toBeVisible({ timeout: 15_000 });
  // and as a conversation it says so, and is still listed with them.
  await page.goto(`${servers.baseUrl}/${wave}`);
  await expect(viewAs.locator(".pl-view-as-check")).toBeVisible({ timeout: 15_000 });
  await expect(page.locator(".wave-panel")).toContainText("Train at nine.");
  await expect(page.locator(".digest")).toHaveCount(1);
  await expect(page.locator(".digest")).toContainText("Trip to Gyumri");

  // After a reload it still is one.
  await page.reload();
  await switchTo(page, "notes");
  await expect(noteNode(page, "Trip to Gyumri")).toBeVisible({ timeout: 15_000 });
  expect(realProblems(problems)).toEqual([]);
});

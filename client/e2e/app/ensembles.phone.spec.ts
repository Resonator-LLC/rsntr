// The ensembles at phone width (the phone projects: Chromium and WebKit):
// the pills are one line that scrolls beside the pencil, the
// picker is a sheet at the bottom, and everything is big enough to tap.

import { type Page, expect, test } from "@playwright/test";

import { createUser, shoot, signIn, watchProblems } from "./support/app";
import { noSidewaysScroll, realProblems } from "./support/planner";
import { TestServers } from "./support/servers";

let servers: TestServers;
test.beforeAll(async () => {
  servers = await TestServers.start();
});
test.afterAll(async () => {
  await servers?.stop();
});

const TAP = 44;

async function tall(page: Page, selector: string): Promise<void> {
  for (const box of await page.locator(`${selector}:visible`).evaluateAll((els) =>
    els.map((el) => el.getBoundingClientRect().height),
  )) {
    expect(box, selector).toBeGreaterThanOrEqual(TAP - 0.5);
  }
}

test("ensembles on a phone: a row that scrolls, a sheet to pick from", async ({ page }, testInfo) => {
  const user = await createUser(servers, "ensphone");
  const problems = watchProblems(page);
  await page.goto(servers.baseUrl);
  await signIn(page, user);
  const all = page.locator(".ens-all");
  await expect(all).toBeVisible({ timeout: 15_000 });
  await all.click();
  for (let i = 1; i <= 8; i++) {
    await page.locator(".ens-picker-new").click();
    await page.locator(".ens-editor").getByLabel("Name").fill(`Subject ${i}`);
    await page.locator(".ens-editor").getByRole("button", { name: "Create" }).click();
    await expect(page.locator(".ens-row .ens-pill", { hasText: `Subject ${i}` })).toBeVisible();
  }

  await page.locator(".ens-picker [data-action=done]").click();
  await tall(page, ".ens-all");
  // One line; the page itself does not scroll sideways, and the pencil
  // stays at the start however far the row is scrolled.
  const view = page.viewportSize()!;
  await noSidewaysScroll(page);
  const row = page.locator(".ens-pills");
  expect(await row.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
  expect((await page.locator(".ens-row").boundingBox())!.height).toBeLessThan(2 * TAP);
  await row.evaluate((el) => el.scrollTo({ left: el.scrollWidth }));
  const held = (await all.boundingBox())!;
  expect(held.x).toBeGreaterThanOrEqual(0);
  expect(held.x).toBeLessThan(view.width / 3);
  await tall(page, ".ens-row .ens-pill");
  await shoot(page, `ensembles-phone-row-${testInfo.project.name}`);

  // The picker: a sheet over the whole width at the bottom.
  await all.click();
  const picker = page.locator("dialog.ens-picker");
  await expect(picker).toBeVisible();
  const sheet = (await picker.boundingBox())!;
  expect(sheet.x).toBeLessThanOrEqual(1);
  expect(sheet.width).toBeGreaterThanOrEqual(view.width - 2);
  expect(sheet.y + sheet.height).toBeGreaterThanOrEqual(view.height - 2);
  await tall(page, ".ens-picker-toggle");
  await tall(page, ".ens-picker-inbox");
  await tall(page, ".ens-picker-pin");
  // Typing keeps it open and narrows the list.
  await picker.getByRole("searchbox").fill("subject 5");
  await expect(picker).toBeVisible();
  await expect(picker.locator(".ens-picker-toggle")).toHaveCount(1);
  await shoot(page, `ensembles-phone-picker-${testInfo.project.name}`);
  await picker.locator(".ens-picker-edit").click();
  await expect(picker.locator(".ens-editor")).toBeVisible();
  await shoot(page, `ensembles-phone-editor-${testInfo.project.name}`);
  expect(await picker.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await picker.getByRole("button", { name: "Back" }).click();
  await expect(picker.getByRole("searchbox")).toHaveValue("subject 5");
  await picker.locator(".ens-picker-toggle").click();
  await expect(picker.locator(".ens-picker-toggle")).toHaveAttribute("data-state", "excluded");
  await expect(picker.locator(".ens-picker-name")).toHaveCSS("text-decoration-line", "line-through");
  await picker.getByRole("button", { name: "Done" }).click();
  await expect(picker).toHaveCount(0);
  const excluded = row.locator('[data-state="excluded"]');
  await expect(excluded.locator(".ens-name")).toHaveCSS("text-decoration-line", "line-through");
  await excluded.tap();
  await expect(page.locator('.ens-row .ens-pill[aria-pressed="true"]')).toHaveCount(7);
  await noSidewaysScroll(page);
  expect(realProblems(problems)).toEqual([]);
});

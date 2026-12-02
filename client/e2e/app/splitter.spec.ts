// The divider between the wave list and the wave: dragged wider and
// narrower, all the way left so the wave takes the whole width, kept
// across reloads, and moved with the keys of a window splitter.

import { type Page, expect, test } from "@playwright/test";

import { createUser, signedInPage } from "./support/app";
import { TestServers } from "./support/servers";

let servers: TestServers;
test.beforeAll(async () => {
  servers = await TestServers.start();
});
test.afterAll(async () => {
  await servers?.stop();
});

const width = (page: Page, selector: string) =>
  page.locator(selector).evaluate((el) => el.getBoundingClientRect().width);

async function dragTo(page: Page, x: number): Promise<void> {
  const box = (await page.locator(".app-splitter").boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(x, box.y + box.height / 2, { steps: 5 });
  await page.mouse.up();
}

test("1280x800: the divider resizes the wave list and hides it", async ({ browser }) => {
  const user = await createUser(servers, "split");
  const { page, problems } = await signedInPage(browser, servers, user, { viewport: { width: 1280, height: 800 } });
  await page.locator("[data-action=new-wave]").click();
  await page.keyboard.type("Wide wave");
  const splitter = page.getByRole("separator", { name: "Wave list width" });
  await expect(splitter).toBeVisible();
  const before = await width(page, ".app-search");
  expect(before).toBeGreaterThan(300);

  // Wider.
  const left = (await page.locator(".app-search").boundingBox())!.x;
  await dragTo(page, left + 520);
  expect(Math.abs((await width(page, ".app-search")) - 520)).toBeLessThan(16);

  // All the way left: the list goes, the wave takes the width.
  await dragTo(page, 0);
  await expect(page.locator(".app-search")).toBeHidden();
  const body = await page.locator(".app-body").evaluate((el) => el.clientWidth);
  expect(await width(page, ".app-main")).toBeGreaterThan(body - 64);
  await expect(splitter).toHaveAttribute("aria-valuenow", "0");

  // Kept across a reload.
  await page.reload();
  await expect(page.locator(".app-splitter")).toBeVisible();
  await expect(page.locator(".app-search")).toBeHidden();

  // A double-click brings it back as wide as it was; the keys move it.
  await page.locator(".app-splitter").dblclick();
  await expect(page.locator(".app-search")).toBeVisible();
  expect(Math.abs((await width(page, ".app-search")) - 520)).toBeLessThan(16);
  await page.locator(".app-splitter").focus();
  await page.keyboard.press("ArrowLeft");
  expect(Math.abs((await width(page, ".app-search")) - 504)).toBeLessThan(16);
  await page.keyboard.press("Home");
  await expect(page.locator(".app-search")).toBeHidden();
  await page.keyboard.press("Enter");
  await expect(page.locator(".app-search")).toBeVisible();

  // On a phone one panel shows at a time, with no divider, even when the
  // list was hidden on a wide screen.
  await page.keyboard.press("Home");
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator(".app-splitter")).toBeHidden();
  expect(problems).toEqual([]);
});

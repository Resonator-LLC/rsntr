// Folding the messages of a conversation to one line each, and the
// density of the wave list.

import { type Page, expect, test } from "@playwright/test";

import { createUser, shoot, signIn, watchProblems } from "./support/app";
import { TestServers } from "./support/servers";

let servers: TestServers;
test.beforeAll(async () => {
  servers = await TestServers.start();
});
test.afterAll(async () => {
  await servers?.stop();
});

const editing = (page: Page) => page.locator(".blip-editing .doc[contenteditable=true]");
const content = (page: Page, text: string) => page.locator(".blip-content", { hasText: text });
const line = (page: Page, text: string) => page.locator(".blip-folded", { hasText: text });

async function write(page: Page, text: string): Promise<void> {
  await expect(editing(page)).toBeFocused();
  await page.keyboard.type(text);
  await page.locator(".blip-done").click();
  await expect(editing(page)).toHaveCount(0);
  await expect(content(page, text)).toBeVisible();
}

/** A wave of three messages; the first has a reply. */
async function threeMessages(page: Page, user: string): Promise<void> {
  await page.goto(servers.baseUrl);
  await signIn(page, await createUser(servers, user));
  await page.locator("[data-action=new-wave]").click();
  await page.keyboard.type("Plans for the week");
  await expect(editing(page)).toContainText("Plans for the week");
  await page.locator(".blip-done").click();
  await expect(editing(page)).toHaveCount(0);
  await page.locator(".blip-main [data-action=reply]").first().click();
  await write(page, "A reply to the plans");
  for (const text of ["Second message of the wave", "Third message of the wave"]) {
    await page.locator(".reply-box").click();
    await write(page, text);
  }
}

test("messages fold to a line, stay folded after a reload, and unfold", async ({ page }) => {
  const problems = watchProblems(page);
  await threeMessages(page, "folder");

  // The button of an open message folds it: its text and replies give way to a line.
  const open = page.locator(".blip-main", { hasText: "Plans for the week" }).first();
  // An open message is laid out as a reply is: its text starts at the left,
  // under the button and the picture, not beside them.
  const left = async (target: ReturnType<Page["locator"]>): Promise<number> =>
    target.evaluate((el) => el.getBoundingClientRect().left);
  const buttonLeft = await left(open.locator(".blip-fold"));
  expect(await left(open.locator(".blip-avatar"))).toBeGreaterThan(buttonLeft);
  expect(Math.abs((await left(open.locator(".blip-content"))) - buttonLeft)).toBeLessThan(4);
  await open.locator(".blip-fold").click();
  const folded = line(page, "Plans for the week");
  await expect(folded).toHaveCount(1);
  // The button and the picture stay where they were.
  expect(Math.abs((await left(folded.locator(".blip-fold"))) - buttonLeft)).toBeLessThan(1);
  await expect(folded.locator(".blip-summary")).toHaveText("Plans for the week");
  await expect(folded.locator(".blip-fold-count")).toContainText("1");
  await expect(content(page, "A reply to the plans")).toHaveCount(0);
  await expect(content(page, "Second message of the wave")).toBeVisible();
  const height = await folded.evaluate((el) => el.getBoundingClientRect().height);
  expect(height).toBeLessThan(50);
  await shoot(page, "fold-one");

  // It is the user's own state of the wave: there after a reload.
  await page.reload();
  await expect(line(page, "Plans for the week")).toHaveCount(1);
  await expect(content(page, "A reply to the plans")).toHaveCount(0);

  // Keys: Left folds the message the frame is on, Right and Enter unfold.
  await content(page, "Second message of the wave").click();
  await page.keyboard.press("ArrowLeft");
  await expect(line(page, "Second message of the wave")).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(line(page, "Plans for the week")).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(content(page, "A reply to the plans")).toBeVisible();
  await expect(page.locator(".blip-folded")).toHaveCount(1);
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await expect(line(page, "Second message of the wave")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(content(page, "Second message of the wave")).toBeVisible();
  await expect(page.locator(".blip-folded")).toHaveCount(0);

  // All at once, and back; a click on a line opens that one.
  await page.locator("[data-action=fold-all]").click();
  await expect(page.locator(".blip-folded")).toHaveCount(3);
  await expect(page.locator(".blip-content")).toHaveCount(0);
  await shoot(page, "fold-all");
  await line(page, "Third message of the wave").locator(".blip-summary").click();
  await expect(content(page, "Third message of the wave")).toBeVisible();
  await expect(page.locator(".blip-folded")).toHaveCount(2);
  await page.locator("[data-action=fold-all]").click();
  await page.locator("[data-action=unfold-all]").click();
  await expect(page.locator(".blip-folded")).toHaveCount(0);

  // The menu of a message folds it too; replying into a folded one opens it.
  await content(page, "Third message of the wave").click();
  await page.locator(".blip-focused .blip-menu-btn").click();
  await page.locator("[role=menu] [data-action=fold]").click();
  await expect(line(page, "Third message of the wave")).toHaveCount(1);
  await line(page, "Third message of the wave").locator(".blip-menu-btn").click();
  await page.locator("[role=menu] [data-action=reply]").click();
  await write(page, "Reply into the folded one");
  await expect(page.locator(".blip-folded")).toHaveCount(0);
  expect(problems).toEqual([]);
});

test("the wave list is compact, or comfortable for those who choose it", async ({ page }) => {
  const problems = watchProblems(page);
  await threeMessages(page, "dense");
  const row = page.locator(".digest-link").first();
  await expect(row).toBeVisible();
  const compact = await row.evaluate((el) => el.getBoundingClientRect().height);
  expect(compact).toBeGreaterThanOrEqual(44);
  expect(compact).toBeLessThan(64);
  await shoot(page, "list-compact");

  await page.evaluate(() => document.documentElement.setAttribute("data-density", "comfortable"));
  const comfortable = await row.evaluate((el) => el.getBoundingClientRect().height);
  expect(comfortable).toBeGreaterThan(compact + 15);
  expect(comfortable).toBeLessThan(90);
  await shoot(page, "list-comfortable");
  expect(problems).toEqual([]);
});

test("on a phone a folded message is one line that a tap opens", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  const problems = watchProblems(page);
  await threeMessages(page, "phonefold");
  // No pointer to hover with: the button of an open message is always shown.
  const button = page.locator(".blip-main", { hasText: "Second message of the wave" }).locator(".blip-fold");
  await expect(button).toBeVisible();
  await button.tap();
  const folded = line(page, "Second message of the wave");
  await expect(folded).toHaveCount(1);
  const box = await folded.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { height: r.height, right: r.right, overflow: el.scrollWidth > el.clientWidth };
  });
  // A finger fits, and nothing runs off the side.
  expect(box.height).toBeGreaterThanOrEqual(44);
  expect(box.height).toBeLessThan(60);
  expect(box.right).toBeLessThanOrEqual(390);
  expect(box.overflow).toBe(false);
  await page.locator("[data-action=fold-all]").tap();
  await expect(page.locator(".blip-folded")).toHaveCount(3);
  await shoot(page, "fold-phone");
  await line(page, "Third message of the wave").locator(".blip-summary").tap();
  await expect(content(page, "Third message of the wave")).toBeVisible();
  expect(problems).toEqual([]);
  await context.close();
});

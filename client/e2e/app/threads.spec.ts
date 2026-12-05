// Deep reply threads on a phone-sized screen: a level of replies costs
// little width, and threads deeper than the view shows are reached by
// "Continue thread", which roots the view on their parent message.

import { type Page, expect, test } from "@playwright/test";

import { createUser, shoot, signIn, watchProblems } from "./support/app";
import { TestServers } from "./support/servers";

test.use({ viewport: { width: 390, height: 844 } });

let servers: TestServers;
test.beforeAll(async () => {
  servers = await TestServers.start();
});
test.afterAll(async () => {
  await servers?.stop();
});

const editing = (page: Page) => page.locator(".blip-editing .doc[contenteditable=true]");
const content = (page: Page, text: string) => page.locator(".blip-content", { hasText: text });

/** How many levels of replies a message is shown under (flat threads are none). */
async function shownDepth(page: Page, text: string): Promise<number> {
  return content(page, text).evaluate((el) => {
    let depth = 0;
    for (let p = el.parentElement; p !== null; p = p.parentElement) {
      if (p.classList.contains("thread-reply") && !p.classList.contains("thread-flat")) depth++;
    }
    return depth;
  });
}

async function newWave(page: Page, user: string, title: string): Promise<void> {
  await page.goto(servers.baseUrl);
  await signIn(page, await createUser(servers, user));
  await page.locator("[data-action=new-wave]").click();
  await page.keyboard.type(title);
  await expect(editing(page)).toContainText(title);
  await page.keyboard.press("Shift+Enter");
  await expect(editing(page)).toHaveCount(0);
}

/** Types into the message being edited and ends the edit. */
async function write(page: Page, text: string): Promise<void> {
  await expect(editing(page)).toBeFocused();
  await page.keyboard.type(text);
  await page.keyboard.press("Shift+Enter");
  await expect(editing(page)).toHaveCount(0);
  await expect(content(page, text)).toBeVisible();
}

const DEPTH = 8;

test("a back-and-forth is shown flat on a phone", async ({ page }) => {
  const problems = watchProblems(page);
  await newWave(page, "flat", "Back and forth");
  // The tab is named after the open wave.
  await expect(page).toHaveTitle("Back and forth - Resonator");
  // Each reply is the only reply to the one before: Enter on the focused message.
  for (let i = 1; i <= DEPTH; i++) {
    await page.locator(".blip-focused").focus();
    await page.keyboard.press("Enter");
    await write(page, `Reply number ${i} with enough words to wrap over a few lines`);
  }
  // One level, under the first message; nothing is cut off.
  expect(await shownDepth(page, "Reply number 1 ")).toBe(1);
  expect(await shownDepth(page, "Reply number 8 ")).toBe(1);
  await expect(page.locator(".thread-flat")).toHaveCount(DEPTH - 1);
  await expect(page.locator(".thread-more")).toHaveCount(0);
  await expect(page.locator(".zoom-bar")).toHaveCount(0);
  const width = await content(page, "Reply number 8 ").evaluate((el) => el.getBoundingClientRect().width);
  expect(width).toBeGreaterThan(300);
  // One place to continue: the end of the level.
  await expect(page.locator(".continuation")).toHaveCount(1);
  await shoot(page, "threads-flat");

  // A second message in a thread: the replies to the one before it are replies again.
  await content(page, "Reply number 3 ").click();
  await page.keyboard.press("Shift+Enter");
  await write(page, "Beside number 3");
  expect(await shownDepth(page, "Reply number 3 ")).toBe(1);
  expect(await shownDepth(page, "Beside number 3")).toBe(1);
  expect(await shownDepth(page, "Reply number 4 ")).toBe(2);
  expect(await shownDepth(page, "Reply number 8 ")).toBe(2);

  // Renamed with the wave; the app's own name again once the wave is closed.
  await content(page, "Back and forth").click();
  await page.locator(".blip-focused [data-action=edit]").click();
  await expect(editing(page)).toBeFocused();
  await page.keyboard.press("End");
  await page.keyboard.type(" again");
  await page.keyboard.press("Shift+Enter");
  await expect(page).toHaveTitle("Back and forth again - Resonator");
  await page.locator(".wave-back").click();
  await expect(page).toHaveTitle("Resonator");
  await page.goBack();
  await expect(page).toHaveTitle("Back and forth again - Resonator");

  // On a wide screen nothing is flat.
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(page.locator(".thread-flat")).toHaveCount(0);
  expect(await shownDepth(page, "Reply number 8 ")).toBe(8);
  expect(problems).toEqual([]);
});

test("a deep thread stays readable and continues in a view of its own", async ({ page }) => {
  const problems = watchProblems(page);
  await newWave(page, "deep", "Deep thread");

  // Each reply is a reply to the one before, and has a message after it
  // in its thread, so no thread is flat.
  for (let i = 1; i <= DEPTH; i++) {
    await page.locator(".blip-focused").focus();
    await page.keyboard.press("Enter");
    await write(page, `Reply number ${i} with enough words to wrap over a few lines`);
    await page.locator(".blip-focused").focus();
    await page.keyboard.press("Shift+Enter");
    await write(page, `Beside number ${i}`);
    await content(page, `Reply number ${i} `).click();
  }

  // At 390px five levels are shown; the focus is on the last reply, so the
  // view is rooted on the fifth.
  const back = page.locator(".zoom-back");
  await expect(back).toHaveText("Whole conversation");
  await expect(content(page, "Reply number 4 ")).toHaveCount(0);
  expect(await shownDepth(page, "Reply number 5 ")).toBe(0);
  expect(await shownDepth(page, "Reply number 8 ")).toBe(3);
  await shoot(page, "threads-zoomed");

  // Back up: the whole conversation, down to the fifth reply, then a link.
  await back.click();
  await expect(page.locator(".zoom-bar")).toHaveCount(0);
  await expect(content(page, "Deep thread")).toBeVisible();
  await expect(content(page, "Reply number 6 ")).toHaveCount(0);
  expect(await shownDepth(page, "Reply number 5 ")).toBe(5);
  const more = page.locator(".thread-more");
  await expect(more).toHaveCount(1);
  await expect(more).toHaveAccessibleName("Continue thread: 6 replies");
  // The deepest message shown keeps a readable column.
  const width = await content(page, "Reply number 5 ").evaluate((el) => el.getBoundingClientRect().width);
  expect(width).toBeGreaterThan(240);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await shoot(page, "threads-whole");

  // The link roots the view on the fifth reply again.
  await more.click();
  await expect(back).toBeVisible();
  await expect(content(page, "Reply number 8 ")).toBeVisible();
  await expect(content(page, "Deep thread")).toHaveCount(0);

  // The focus frame leaving the part shown takes the view with it.
  await page.locator("[data-blip-id]").first().focus();
  await page.keyboard.press("ArrowUp");
  await expect(page.locator(".zoom-bar")).toHaveCount(0);
  await expect(page.locator(".blip-focused .blip-content").first()).toContainText("Reply number 4 ");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await expect(back).toBeVisible();
  await expect(page.locator(".blip-focused .blip-content").first()).toContainText("Reply number 6 ");

  expect(problems).toEqual([]);
});

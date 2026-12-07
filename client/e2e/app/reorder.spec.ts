// Moving a message up and down among its neighbours in the same wave:
// from the message menu and with Alt+Up / Alt+Down. The first message of
// a wave stays first.

import AxeBuilder from "@axe-core/playwright";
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

const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"];

const editing = (page: Page) => page.locator(".blip-editing .doc[contenteditable=true]");
const content = (page: Page, text: string) => page.locator(".blip-content", { hasText: text });
/** The message with a text: the innermost one, not those it is a reply to. */
const blip = (page: Page, text: string) =>
  page.locator(".blip", { has: page.locator(":scope > .blip-main .blip-content", { hasText: text }) });
/** The texts of the top-level messages, in order. */
const order = (page: Page) => page.locator(".thread-root > .blip > .blip-main .blip-content");

async function saved(page: Page): Promise<void> {
  await expect(page.locator(".topbar-saved")).toHaveText("Saved", { timeout: 15_000 });
}

async function write(page: Page, text: string): Promise<void> {
  await expect(editing(page)).toBeFocused();
  await page.keyboard.type(text);
  await page.keyboard.press("Shift+Enter");
  await expect(editing(page)).toHaveCount(0);
  await expect(content(page, text).first()).toBeVisible();
}

async function openMenu(page: Page, text: string): Promise<void> {
  await blip(page, text).locator(":scope > .blip-main .blip-menu-btn").click();
  await expect(page.locator('.menu [data-action="reply"]')).toBeVisible();
}

async function menu(page: Page, text: string, action: string): Promise<void> {
  await openMenu(page, text);
  await page.locator(`.menu [data-action="${action}"]`).click();
}

test("a message moves up and down, with its replies, for the others too", async ({ browser }) => {
  const alice = await createUser(servers, "shifta");
  const bob = await createUser(servers, "shiftb");
  const a = await signedInPage(browser, servers, alice);
  const b = await signedInPage(browser, servers, bob);
  const page = a.page;

  // Plan; One; Two (First answer, Second answer); Three.
  await page.locator("[data-action=new-wave]").click();
  await write(page, "Plan");
  for (const text of ["One", "Two", "Three"]) {
    await page.locator(".reply-box").click();
    await write(page, text);
  }
  await menu(page, "Two", "reply");
  await write(page, "First answer");
  await blip(page, "Two").locator(".continuation").first().click();
  await write(page, "Second answer");
  await saved(page);
  const waveId = decodeURIComponent(new URL(page.url()).hash.slice(1));

  await page.locator(".wave-add-participant").click();
  await page.locator("#wave-add-participant-input").fill(bob.address);
  await page.locator("#wave-add-participant-input").press("Enter");
  await expect(page.locator(`.wave-participant[data-participant="${bob.address}"]`)).toBeVisible();
  await page.keyboard.press("Escape");
  await saved(page);

  // Bob opens the wave and reads all of it.
  const digest = b.page.locator(`.digest[data-wave-id="${waveId}"]`);
  await expect(digest).toBeVisible({ timeout: 20_000 });
  await digest.locator(".digest-link").click();
  await expect(b.page.locator(".wave-title")).toHaveText("Plan");
  await expect(order(b.page)).toHaveText(["Plan", "One", "Two", "Three"]);
  await b.page.locator('.wave-tool[title="Mark the whole wave as read"]').click();
  await expect(b.page.locator(".blip-unread")).toHaveCount(0);
  await expect(digest.locator(".badge-unread")).toHaveCount(0, { timeout: 20_000 });

  // The first message does not move, and nothing goes above it.
  await openMenu(page, "Plan");
  await expect(page.locator('.menu [data-action="shift-up"]')).toHaveCount(0);
  await expect(page.locator('.menu [data-action="shift-down"]')).toHaveCount(0);
  await page.keyboard.press("Escape");
  await openMenu(page, "One");
  await expect(page.locator('.menu [data-action="shift-up"]')).toHaveCount(0);
  await expect(page.locator('.menu [data-action="shift-down"]')).toBeVisible();
  const result = await new AxeBuilder({ page }).withTags(TAGS).include(".menu").analyze();
  expect(result.violations.map((violation) => violation.id)).toEqual([]);
  await page.keyboard.press("Escape");
  await openMenu(page, "Three");
  await expect(page.locator('.menu [data-action="shift-up"]')).toBeVisible();
  await expect(page.locator('.menu [data-action="shift-down"]')).toHaveCount(0);
  await page.keyboard.press("Escape");

  // By the menu: Two goes up, with its replies.
  await menu(page, "Two", "shift-up");
  await expect(order(page)).toHaveText(["Plan", "Two", "One", "Three"]);
  await expect(blip(page, "Two").locator(".blip-replies .blip-content")).toHaveText(["First answer", "Second answer"]);
  await expect(blip(page, "Two").locator(":scope > .blip-main")).toHaveClass(/blip-focused/);
  await saved(page);
  await expect(order(b.page)).toHaveText(["Plan", "Two", "One", "Three"], { timeout: 20_000 });
  await expect(blip(b.page, "Two").locator(".blip-replies .blip-content")).toHaveText([
    "First answer",
    "Second answer",
  ]);

  // By the keys: the selected message goes down twice, then no further.
  await page.keyboard.press("Alt+ArrowDown");
  await expect(order(page)).toHaveText(["Plan", "One", "Two", "Three"]);
  await page.keyboard.press("Alt+ArrowDown");
  await expect(order(page)).toHaveText(["Plan", "One", "Three", "Two"]);
  await page.keyboard.press("Alt+ArrowDown");
  await expect(order(page)).toHaveText(["Plan", "One", "Three", "Two"]);
  await expect(blip(page, "Two").locator(":scope > .blip-main")).toHaveClass(/blip-focused/);

  // A reply moves inside its own thread.
  await menu(page, "Second answer", "shift-up");
  await expect(blip(page, "Two").locator(".blip-replies .blip-content")).toHaveText(["Second answer", "First answer"]);
  await saved(page);

  // Bob sees it, with nothing unread and the same title.
  await expect(order(b.page)).toHaveText(["Plan", "One", "Three", "Two"], { timeout: 20_000 });
  await expect(blip(b.page, "Two").locator(".blip-replies .blip-content")).toHaveText([
    "Second answer",
    "First answer",
  ]);
  await expect(b.page.locator(".blip-unread")).toHaveCount(0);
  await expect(digest.locator(".badge-unread")).toHaveCount(0);
  await expect(b.page.locator(".wave-title")).toHaveText("Plan");

  // What the server has, after a reload.
  await page.reload();
  await expect(page.locator(".wave-title")).toHaveText("Plan");
  await expect(order(page)).toHaveText(["Plan", "One", "Three", "Two"]);
  await expect(blip(page, "Two").locator(".blip-replies .blip-content")).toHaveText(["Second answer", "First answer"]);
  expect(a.problems).toEqual([]);
  expect(b.problems).toEqual([]);
  await a.context.close();
  await b.context.close();
});

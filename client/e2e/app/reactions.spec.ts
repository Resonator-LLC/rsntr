// Emoji reactions: set from the picker, shown to the others on the wave
// as chips, toggled by pressing a chip, and quiet: a reaction makes
// nothing unread and moves no wave.

import { type Page, expect, test } from "@playwright/test";

import { type User, createUser, signedInPage } from "./support/app";
import { TestServers } from "./support/servers";

let servers: TestServers;
let alice: User;
let bob: User;
test.beforeAll(async () => {
  servers = await TestServers.start();
  alice = await createUser(servers, "alice");
  bob = await createUser(servers, "bob");
});
test.afterAll(async () => {
  await servers?.stop();
});

const THUMB = "\u{1F44D}";
const PARTY = "\u{1F389}";

const editing = (page: Page) => page.locator(".blip-editing .doc[contenteditable=true]");
const blip = (page: Page, text: string) =>
  page.locator(".blip", { has: page.locator(":scope > .blip-main .blip-content", { hasText: text }) });
const chip = (page: Page, text: string, emoji: string) =>
  blip(page, text).locator(`:scope > .blip-main .reaction[data-emoji="${emoji}"]`);
const digest = (page: Page, title: string) => page.locator(".digest", { hasText: title }).first();

async function write(page: Page, text: string): Promise<void> {
  await expect(editing(page)).toBeFocused();
  await page.keyboard.type(text);
  await page.keyboard.press("Shift+Enter");
  await expect(editing(page)).toHaveCount(0);
  await expect(page.locator(".topbar-saved")).toHaveText("Saved", { timeout: 15_000 });
}

test("react from the picker, toggle a chip, nothing becomes unread", async ({ browser }) => {
  test.setTimeout(120_000);
  const a = await signedInPage(browser, servers, alice);
  const b = await signedInPage(browser, servers, bob);

  // Alice's wave with Bob on it, and a reply.
  await a.page.locator("[data-action=new-wave]").click();
  await write(a.page, "Lunch plans");
  await a.page.locator(".wave-add-participant").click();
  await a.page.locator("#wave-add-participant-input").fill(bob.address);
  await a.page.locator("#wave-add-participant-input").press("Enter");
  await a.page.locator(".reply-box").click();
  await write(a.page, "Noon at the square");

  // Bob reads it, then starts a wave of his own, which is first in his list.
  await expect(digest(b.page, "Lunch plans")).toBeVisible({ timeout: 20_000 });
  await digest(b.page, "Lunch plans").locator(".digest-link").click();
  await expect(b.page.locator(".wave-title")).toHaveText("Lunch plans");
  await expect(blip(b.page, "Noon at the square")).toBeVisible();
  await b.page.locator('.wave-tool[title="Mark the whole wave as read"]').click();
  await expect(digest(b.page, "Lunch plans").locator(".badge-unread")).toHaveCount(0, { timeout: 20_000 });
  await b.page.locator("[data-action=new-wave]").click();
  await write(b.page, "Bob's notes");
  await expect(b.page.locator(".digest").first()).toContainText("Bob's notes", { timeout: 20_000 });

  // Alice reacts: the picker, searched.
  await expect(a.page.locator(".reaction")).toHaveCount(0);
  await blip(a.page, "Noon at the square").locator(':scope > .blip-main [data-action="react"]').click();
  const picker = a.page.locator(".emoji-picker");
  await expect(picker.locator(".emoji-search")).toBeFocused();
  // Every group is offered.
  await expect(picker.locator(".emoji-group")).toHaveCount(10, { timeout: 15_000 });
  await a.page.keyboard.type("thumbs up");
  await expect(picker.locator(".emoji-btn").first()).toHaveAttribute("data-emoji", THUMB);
  await a.page.keyboard.press("Enter");
  await expect(picker).toHaveCount(0);
  const mine = chip(a.page, "Noon at the square", THUMB);
  await expect(mine).toHaveAttribute("aria-pressed", "true");
  await expect(mine.locator(".reaction-count")).toHaveText("1");
  await expect(mine).not.toHaveClass(/reaction-pending/, { timeout: 15_000 });

  // A second one, from the message menu, by a click; it is first among the recent now.
  await blip(a.page, "Noon at the square").locator(":scope > .blip-main .blip-menu-btn").click();
  await a.page.locator('.menu [data-action="react"]').click();
  await expect(picker.locator('[data-group="recent"] .emoji-btn').first()).toHaveAttribute("data-emoji", THUMB);
  await picker.locator(`[data-group="recent"] .emoji-btn[data-emoji="${PARTY}"]`).click();
  await expect(chip(a.page, "Noon at the square", PARTY)).not.toHaveClass(/reaction-pending/, { timeout: 15_000 });
  // Choosing one already set leaves it set.
  await blip(a.page, "Noon at the square").locator(':scope > .blip-main [data-action="react"]').click();
  await picker.locator(`[data-group="recent"] .emoji-btn[data-emoji="${PARTY}"]`).click();
  await expect(chip(a.page, "Noon at the square", PARTY)).toHaveAttribute("aria-pressed", "true");

  // Quiet for Bob: the wave is not unread and did not move up.
  await b.page.waitForTimeout(3000);
  await expect(digest(b.page, "Lunch plans").locator(".badge-unread")).toHaveCount(0);
  await expect(b.page.locator(".digest").first()).toContainText("Bob's notes");

  // Bob sees them, adds his to one, takes it back.
  await digest(b.page, "Lunch plans").locator(".digest-link").click();
  await expect(b.page.locator(".wave-title")).toHaveText("Lunch plans");
  const his = chip(b.page, "Noon at the square", THUMB);
  await expect(his).toHaveAttribute("aria-pressed", "false");
  await expect(his).toHaveAttribute("title", new RegExp(`^${alice.name}$`, "i"));
  await expect(blip(b.page, "Noon at the square").locator(":scope > .blip-main .reaction")).toHaveCount(2);
  await his.click();
  await expect(his).toHaveAttribute("aria-pressed", "true");
  await expect(his.locator(".reaction-count")).toHaveText("2");
  await expect(mine.locator(".reaction-count")).toHaveText("2", { timeout: 15_000 });
  await expect(mine).toHaveAttribute("title", new RegExp(`^You and ${bob.name}$`, "i"));
  await his.click();
  await expect(mine.locator(".reaction-count")).toHaveText("1", { timeout: 15_000 });

  // Alice takes hers away: the chip goes, for both.
  await mine.click();
  await expect(mine).toHaveCount(0);
  await expect(his).toHaveCount(0, { timeout: 15_000 });
  await expect(chip(b.page, "Noon at the square", PARTY)).toHaveCount(1);

  // What the server has, after a reload.
  await a.page.reload();
  await expect(a.page.locator(".wave-title")).toHaveText("Lunch plans");
  await expect(chip(a.page, "Noon at the square", PARTY)).toHaveAttribute("aria-pressed", "true");
  await expect(a.page.locator(".reaction")).toHaveCount(1);
  await expect(a.page.locator(".wave-error")).toHaveCount(0);
  expect(a.problems).toEqual([]);
  expect(b.problems).toEqual([]);
  await a.context.close();
  await b.context.close();
});

test("on a phone the picker stays open when the keyboard comes", async ({ browser }) => {
  const user = await createUser(servers, "phone");
  const a = await signedInPage(browser, servers, user, {
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });
  await a.page.locator("[data-action=new-wave]").click();
  await expect(editing(a.page)).toBeFocused();
  await a.page.keyboard.type("Testing");
  await a.page.locator(".edit-done, .blip-done").first().click();
  await expect(editing(a.page)).toHaveCount(0);
  await blip(a.page, "Testing").locator(':scope > .blip-main [data-action="react"]').tap();
  const picker = a.page.locator(".emoji-picker");
  await expect(picker).toBeVisible();
  // The search field is not focused by itself: no keyboard over the emoji.
  await expect(picker.locator(".emoji-search")).not.toBeFocused();
  // The keyboard of the search field makes the page smaller and scrolls it.
  await picker.locator(".emoji-search").tap();
  await a.page.evaluate(() => {
    window.dispatchEvent(new Event("resize"));
    document.dispatchEvent(new Event("scroll"));
  });
  await a.page.waitForTimeout(500);
  await expect(picker).toBeVisible();
  // All of it is in the upper part, above where the keyboard is.
  const box = (await picker.boundingBox())!;
  expect(box.y + box.height).toBeLessThanOrEqual(500);
  await a.page.keyboard.type("party");
  await picker.locator(`.emoji-btn[data-emoji="${PARTY}"]`).first().tap();
  await expect(picker).toHaveCount(0);
  await expect(chip(a.page, "Testing", PARTY)).toHaveAttribute("aria-pressed", "true");
  // A tap outside closes it.
  await blip(a.page, "Testing").locator(':scope > .blip-main [data-action="react"]').tap();
  await expect(picker).toBeVisible();
  await a.page.touchscreen.tap(195, 760);
  await expect(picker).toHaveCount(0);
  expect(a.problems).toEqual([]);
  await a.context.close();
});

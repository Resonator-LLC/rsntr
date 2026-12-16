// Copy and Move of a message with its replies: held from the message
// menu, pasted as a reply or at the end, in the same wave or another.

import { type Page, expect, test } from "@playwright/test";

import { createUser, signIn, signedInPage, watchProblems } from "./support/app";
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
/** The message with a text: the innermost one, not those it is a reply to. */
const blip = (page: Page, text: string) =>
  page.locator(".blip", { has: page.locator(":scope > .blip-main .blip-content", { hasText: text }) });
const held = (page: Page) => page.locator("[data-testid=wave-held]");

async function saved(page: Page): Promise<void> {
  await expect(page.locator(".topbar-saved")).toHaveText("Saved", { timeout: 15_000 });
}

/** Types into the message being edited and ends the edit. */
async function write(page: Page, text: string): Promise<void> {
  await expect(editing(page)).toBeFocused();
  await page.keyboard.type(text);
  await page.keyboard.press("Shift+Enter");
  await expect(editing(page)).toHaveCount(0);
  await expect(content(page, text).first()).toBeVisible();
}

async function newWave(page: Page, title: string): Promise<string> {
  await page.locator("[data-action=new-wave]").click();
  await write(page, title);
  await saved(page);
  const digest = page.locator(".digest", { hasText: title }).first();
  await expect(digest).toBeVisible({ timeout: 20_000 });
  return (await digest.getAttribute("data-wave-id"))!;
}

async function menu(page: Page, text: string, action: string): Promise<void> {
  await blip(page, text).locator(":scope > .blip-main .blip-menu-btn").click();
  await page.locator(`.menu [data-action="${action}"]`).click();
}

test("copy inside a wave, move to another wave, cancel", async ({ page }) => {
  const problems = watchProblems(page);
  await page.goto(servers.baseUrl);
  await signIn(page, await createUser(servers, "mover"));

  const target = await newWave(page, "Target wave");
  const source = await newWave(page, "Source wave");
  // Source wave: Question (Answer), Last.
  await page.locator(".reply-box").click();
  await write(page, "Question");
  await menu(page, "Question", "reply");
  await write(page, "Answer");
  await page.locator(".reply-box").click();
  await write(page, "Last");
  await saved(page);

  // Nothing held: no bar, no Paste in the menu.
  await expect(held(page)).toHaveCount(0);
  await blip(page, "Last").locator(":scope > .blip-main .blip-menu-btn").click();
  await expect(page.locator('.menu [data-action="copy"]')).toBeVisible();
  await expect(page.locator('.menu [data-action="paste"]')).toHaveCount(0);
  await page.keyboard.press("Escape");

  // Hold, then cancel.
  await menu(page, "Question", "copy");
  await expect(held(page)).toContainText("Copying a message and 1 reply");
  await held(page).locator("[data-action=cancel-held]").click();
  await expect(held(page)).toHaveCount(0);

  // Copy as a reply to Last, in the same wave.
  await menu(page, "Question", "copy");
  await menu(page, "Last", "paste");
  await expect(held(page)).toHaveCount(0);
  await expect(content(page, "Question")).toHaveCount(2);
  await expect(content(page, "Answer")).toHaveCount(2);
  await expect(blip(page, "Last").locator(".blip-replies .blip-content", { hasText: "Answer" })).toHaveCount(1);
  await saved(page);

  // Move the original Question with its reply to the end of the other wave.
  await blip(page, "Question").first().locator(":scope > .blip-main .blip-menu-btn").click();
  await page.locator('.menu [data-action="move"]').click();
  await expect(held(page)).toContainText("Moving a message and 1 reply");
  await page.locator(`.digest[data-wave-id="${target}"] .digest-link`).click();
  await expect(page.locator(".wave-title")).toHaveText("Target wave");
  // Still held in the other wave.
  await expect(held(page)).toContainText("Moving a message and 1 reply");
  await held(page).locator("[data-action=paste-end]").click();
  await expect(held(page)).toHaveCount(0, { timeout: 15_000 });
  await expect(page.locator(".thread-root > .blip").last().locator(":scope > .blip-main .blip-content")).toHaveText(
    "Question",
  );
  await expect(content(page, "Answer")).toHaveCount(1);
  await expect(page.locator(".wave-error")).toHaveCount(0);
  await saved(page);

  // The original is gone from the source wave; the copy made there stays.
  await page.locator(`.digest[data-wave-id="${source}"] .digest-link`).click();
  await expect(page.locator(".wave-title")).toHaveText("Source wave");
  await expect(content(page, "Question")).toHaveCount(1);
  await expect(blip(page, "Last").locator(".blip-replies .blip-content", { hasText: "Question" })).toHaveCount(1);

  // What the server has, after a reload.
  await page.reload();
  await expect(page.locator(".wave-title")).toHaveText("Source wave");
  await expect(content(page, "Question")).toHaveCount(1);
  await page.locator(`.digest[data-wave-id="${target}"] .digest-link`).click();
  await expect(page.locator(".wave-title")).toHaveText("Target wave");
  await expect(content(page, "Question")).toHaveCount(1);
  await expect(content(page, "Answer")).toHaveCount(1);
  expect(problems).toEqual([]);
});

// A 1x1 PNG.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

test("a moved message takes its file along: uploaded again as a file of the other wave", async ({ page }) => {
  const problems = watchProblems(page);
  await page.goto(servers.baseUrl);
  await signIn(page, await createUser(servers, "filer"));
  const target = await newWave(page, "Album");
  await newWave(page, "Camera roll");
  await page.locator(".reply-box").click();
  await expect(editing(page)).toBeFocused();
  await page.keyboard.type("The plan: ");
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    page.locator('.edit-toolbar [data-command="attach"]').click(),
  ]);
  await chooser.setFiles({ name: "plan.png", mimeType: "image/png", buffer: PNG });
  const thumb = page.locator(".doc-image-thumb");
  await expect(thumb).toBeVisible({ timeout: 15_000 });
  await page.keyboard.press("Shift+Enter");
  await saved(page);
  const before = await thumb.getAttribute("src");

  await menu(page, "The plan", "move");
  await page.locator(`.digest[data-wave-id="${target}"] .digest-link`).click();
  await expect(page.locator(".wave-title")).toHaveText("Album");
  await held(page).locator("[data-action=paste-end]").click();
  await expect(held(page)).toHaveCount(0, { timeout: 15_000 });
  await expect(page.locator(".wave-error")).toHaveCount(0);
  await expect(content(page, "The plan")).toHaveCount(1);
  await expect(thumb).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => thumb.evaluate((img) => (img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  // Another attachment: the file belongs to this wave now.
  expect(await thumb.getAttribute("src")).not.toBe(before);
  await saved(page);
  expect(problems).toEqual([]);
});

test("moving another person's message preserves both bylines live and after reload", async ({ browser }) => {
  const author = await createUser(servers, "original");
  const mover = await createUser(servers, "relocate");
  const a = await signedInPage(browser, servers, author);
  const b = await signedInPage(browser, servers, mover);
  const target = await newWave(b.page, "Destination");
  const source = await newWave(a.page, "Original conversation");
  await a.page.locator(".reply-box").click();
  await write(a.page, "Initial message");
  await a.page.locator(".wave-add-participant").click();
  await a.page.locator("#wave-add-participant-input").fill(mover.address);
  await a.page.locator("#wave-add-participant-input").press("Enter");
  await expect(a.page.locator(`.wave-participant[data-participant="${mover.address}"]`)).toBeVisible();
  await a.page.keyboard.press("Escape");
  await saved(a.page);
  await b.page.locator(`.digest[data-wave-id="${source}"] .digest-link`).click();
  await menu(b.page, "Initial message", "reply");
  await write(b.page, "Following reply");
  await saved(b.page);
  const header = (text: string) => blip(b.page, text).locator(":scope > .blip-main .blip-meta");
  const original = await header("Initial message").locator(".blip-names").innerText();
  const reply = await header("Following reply").locator(".blip-names").innerText();
  expect(reply).not.toEqual(original);
  const time = await header("Initial message").locator("time").getAttribute("datetime");
  await menu(b.page, "Initial message", "move");
  await b.page.locator(`.digest[data-wave-id="${target}"] .digest-link`).click();
  await expect(b.page.locator(".wave-title")).toHaveText("Destination");
  await held(b.page).locator("[data-action=paste-end]").click();
  await expect(content(a.page, "Initial message")).toHaveCount(0);
  for (const reload of [false, true]) {
    if (reload) await b.page.reload();
    await expect(header("Initial message").locator(".blip-names")).toHaveText(original);
    await expect(header("Initial message").locator("time")).toHaveAttribute("datetime", time!);
    await expect(header("Following reply").locator(".blip-names")).toHaveText(reply);
  }
  expect(a.problems).toEqual([]);
  expect(b.problems).toEqual([]);
  await a.context.close();
  await b.context.close();
});

// A wave opens where the reader stopped: at its first unread message. And
// the box at the end of the conversation says what it does.

import { type Page, expect, test } from "@playwright/test";

import { WaveClient } from "../../src/client";
import { withCookieJar } from "../../src/net";
import { createUser, signedInPage } from "./support/app";
import { TestServers } from "./support/servers";

let servers: TestServers;
test.beforeAll(async () => {
  servers = await TestServers.start();
});
test.afterAll(async () => {
  await servers?.stop();
});

const blip = (page: Page, id: string) => page.locator(`.blip-main[data-blip-id="${id}"]`);

test("a wave opens at its first unread message", async ({ browser }) => {
  const alice = await createUser(servers, "alice");
  const bob = await createUser(servers, "bob");
  const client = new WaveClient({ baseUrl: servers.backendUrl, fetch: withCookieJar(fetch) });
  await client.signIn(alice.address, alice.password);
  await client.whenConnected();
  const { wave } = await client.createWave({ text: "A long wave\nto read in two sittings" });
  const ids: string[] = [];
  for (let i = 1; i <= 40; i++) {
    ids.push(wave.appendBlip({ text: `Message number ${i}: some text to read.` }));
  }
  wave.addParticipant(bob.address);
  await wave.whenSaved();
  const waveId = wave.waveId.serialise();

  const b = await signedInPage(browser, servers, bob);
  const page = b.page;
  const link = page.locator(`.digest[data-wave-id="${waveId}"] .digest-link`);
  await link.click();
  await expect(page.locator(".wave-title")).toContainText("A long wave");
  await expect(page.locator(".reply-box")).toHaveText("New message");
  await expect(page.locator(".reply-box")).toBeInViewport({ ratio: 1 });
  // All of it is new to Bob: it opens at the top.
  await expect(page.locator(".blip-focused").first()).toContainText("A long wave");
  await page.locator('[title="Mark the whole wave as read"]').click();
  await expect(page.locator('[title="Mark the whole wave as read"]')).toHaveCount(0);

  // Nothing unread: the wave opens at the top, with no message chosen.
  await page.goto(`${servers.baseUrl}/#`);
  await link.click();
  await expect(page.locator(".wave-title")).toContainText("A long wave");
  await expect(blip(page, ids[39]!)).toBeAttached();
  await expect(page.locator(".blip-focused")).toHaveCount(0);
  await expect(page.locator(".wave-title")).toBeInViewport();
  await page.goto(`${servers.baseUrl}/#`);
  await expect(page.locator(".wave-title")).toHaveCount(0);

  // Alice answers a message in the middle and adds one at the end.
  const reply = wave.reply(ids[19]!, { text: "An answer in the middle" }).blipId;
  const last = wave.appendBlip({ text: "And one more at the end" });
  await wave.whenSaved();

  await link.click();
  await expect(blip(page, reply)).toHaveClass(/blip-focused/);
  await expect(blip(page, reply)).toBeInViewport();
  // At the top of the view: what follows it is on the screen too.
  await expect
    .poll(async () => {
      const box = await blip(page, reply).boundingBox();
      const view = page.viewportSize()!;
      return box === null ? 1 : box.y / view.height;
    })
    .toBeLessThan(0.4);
  // The keyboard focus was not taken from where the user was.
  expect(await page.evaluate(() => document.activeElement?.closest("[data-blip-id]") === null)).toBe(true);
  // The one after it is still unread, and "Next unread" goes there.
  await page.locator("[data-action=next-unread]").click();
  await expect(blip(page, last)).toHaveClass(/blip-focused/);

  // A link to a message goes to that message, whatever is unread.
  wave.appendBlip({ text: "Yet another" });
  await wave.whenSaved();
  await page.goto(`${servers.baseUrl}/#`);
  await expect(page.locator(".wave-title")).toHaveCount(0);
  await page.goto(`${servers.baseUrl}/#${waveId}/~/conv+root/${ids[4]}`);
  await expect(blip(page, ids[4]!)).toHaveClass(/blip-focused/);
  await expect(blip(page, ids[4]!)).toBeInViewport();
  await expect(page.locator(".wave-title")).toBeInViewport();
  // Start a message without scrolling through the remaining messages.
  await expect(page.locator(".reply-box")).toBeInViewport({ ratio: 1 });
  await page.locator(".reply-box").click();
  const editor = page.locator(".thread-root > .blip:last-child .doc-editable");
  await expect(editor).toBeFocused();
  await expect(editor).toBeInViewport();
  await page.keyboard.type("From the middle");
  await page.keyboard.press("Shift+Enter");
  await expect(page.locator(".reply-box")).toBeInViewport({ ratio: 1 });
  await expect(page.locator(".thread-root > .blip").last()).toContainText("From the middle");
  // WebKit reports the unsupported viewport setting as a console error.
  expect(b.problems.filter((p) => !p.includes('"interactive-widget" not recognized'))).toEqual([]);
  client.dispose();
  await b.context.close();
});

test("the wave controls follow scroll direction while reading", async ({ browser }) => {
  const user = await createUser(servers, "reader");
  const client = new WaveClient({ baseUrl: servers.backendUrl, fetch: withCookieJar(fetch) });
  await client.signIn(user.address, user.password);
  await client.whenConnected();
  const { wave } = await client.createWave({ text: "Long conversation" });
  for (let i = 1; i <= 40; i++) wave.appendBlip({ text: `Message ${i}` });
  await wave.whenSaved();
  client.dispose();
  const { page, context } = await signedInPage(browser, servers, user);
  await page.locator(".digest-link").first().click();
  const scroll = page.locator(".wave-scroll");
  const title = page.locator(".wave-title");
  const tool = page.locator("[data-action=view-as]");
  await expect(title).toHaveText("Long conversation");
  for (const width of [1280, 390]) {
    await page.emulateMedia({ reducedMotion: width === 390 ? "reduce" : "no-preference" });
    await page.setViewportSize({ width, height: 800 });
    await scroll.evaluate((el) => { el.scrollTop = 0; });
    await expect(title).toBeInViewport();
    await scroll.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)).then(() => {}));
    const height = await scroll.evaluate((el) => el.clientHeight);
    await scroll.hover();
    const toolbar = page.locator(".wave-toolbar");
    const message = scroll.locator(".blip-main").first();
    const barTop = (await toolbar.boundingBox())!.y;
    const textTop = (await message.boundingBox())!.y;
    for (const distance of [32, 64]) {
      await page.mouse.wheel(0, 32);
      await expect.poll(() => scroll.evaluate((el) => el.scrollTop)).toBe(distance);
      // Holding still partway through must not finish hiding the controls.
      await page.waitForTimeout(230);
      expect((await toolbar.boundingBox())!.y).toBeCloseTo(barTop - distance, 0);
      expect((await message.boundingBox())!.y).toBeCloseTo(textTop - distance, 0);
    }
    // A small upward scroll brings back the whole group even mid-hide.
    await page.mouse.wheel(0, -16);
    await expect.poll(() => scroll.evaluate((el) => el.clientHeight)).toBe(height);
    expect((await message.boundingBox())!.y).toBeCloseTo(textTop - 48, 0);
    await page.mouse.wheel(0, 312);
    await expect(title).not.toBeInViewport();
    await expect(page.locator(".wave-participants")).not.toBeInViewport();
    await expect.poll(() => scroll.evaluate((el) => el.clientHeight)).toBeGreaterThan(height + 80);
    await expect(page.locator(".topbar")).toBeInViewport();
    await expect(page.locator(".reply-box")).toBeInViewport({ ratio: 1 });
    await page.mouse.wheel(0, -60);
    await expect(title).toBeInViewport({ ratio: 1 });
    expect(await scroll.evaluate((el) => el.scrollTop)).toBe(300);
    await page.mouse.wheel(0, 10000);
    await expect(title).not.toBeInViewport();
    await expect(page.locator(".wave-controls")).toHaveCSS("height", "0px");
    await tool.focus();
    await expect(title).toBeInViewport({ ratio: 1 });
    await tool.press("Enter");
    await expect(page.getByRole("menu", { name: "View as" })).toBeVisible();
    await page.keyboard.press("Escape");
    await tool.blur();
  }
  await page.locator(".reply-box").click();
  await expect(page.locator(".doc-editable")).toBeFocused();
  await scroll.hover();
  await page.mouse.wheel(0, -350);
  const fromBottom = () => scroll.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
  await expect.poll(fromBottom).toBeGreaterThan(100);
  await page.mouse.wheel(0, 250);
  await expect.poll(fromBottom).toBeLessThan(150);
  await expect(page.locator(".edit-toolbar")).toBeInViewport({ ratio: 1 });
  await expect(title).toBeInViewport();
  await context.close();
});

test("tags stay beside the title and the new message button stays at the bottom", async ({ browser }) => {
  const { page, context } = await signedInPage(browser, servers, await createUser(servers, "tags"));
  await page.locator("[data-action=new-wave]").click();
  await page.keyboard.type("Planning the next team trip");
  await page.locator(".blip-done").click();
  const header = page.locator(".wave-header");
  await header.getByRole("button", { name: "Add tag" }).click();
  const input = header.getByLabel("New tag");
  await input.fill("summer, travel, a long tag for the trip");
  await input.press("Enter");
  await expect(header.locator(".wave-tag")).toHaveCount(3);
  for (const width of [1280, 375]) {
    await page.setViewportSize({ width, height: 800 });
    const title = (await header.locator(".wave-title").boundingBox())!;
    const tags = (await header.locator(".wave-tags").boundingBox())!;
    expect(tags.x).toBeGreaterThanOrEqual(title.x + title.width);
    expect(Math.abs(tags.y + tags.height / 2 - title.y - title.height / 2)).toBeLessThan(1);
    await expect(header.locator(".wave-tag-add")).toBeInViewport({ ratio: 1 });
    const panel = (await page.locator(".wave-panel").boundingBox())!;
    const box = (await page.locator(".reply-box").boundingBox())!;
    expect(panel.y + panel.height - box.y - box.height).toBeLessThan(20);
  }
  await header.getByRole("button", { name: "Remove tag summer" }).click();
  await expect(header.locator(".wave-tag")).toHaveCount(2);
  await context.close();
});

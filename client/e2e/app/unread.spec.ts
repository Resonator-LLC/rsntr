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
  expect(b.problems).toEqual([]);
  client.dispose();
  await b.context.close();
});

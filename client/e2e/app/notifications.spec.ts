// Desktop notifications: finished messages and being added, in Chromium
// against the real server. The page's Notification API is replaced by a
// recorder, so what would be shown can be read back.

import { type Page, expect, test } from "@playwright/test";

import { type User, createUser, signedInPage } from "./support/app";
import { TestServers } from "./support/servers";

test.describe.configure({ mode: "serial" });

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

interface Recorded {
  title: string;
  body: string;
  tag: string;
}

/** Replaces Notification with a recorder that has the permission. */
function recordNotifications(): void {
  const shown: Recorded[] = [];
  const latest: { onclick: ((event: Event) => void) | null }[] = [];
  class Recorder {
    static permission = "granted";
    static requestPermission = async () => "granted";
    onclick: ((event: Event) => void) | null = null;
    constructor(title: string, options?: NotificationOptions) {
      shown.push({ title, body: options?.body ?? "", tag: options?.tag ?? "" });
      latest.push(this);
    }
    close(): void {}
  }
  Object.assign(window, { Notification: Recorder, shownNotifications: shown, notificationObjects: latest });
}

const shown = (page: Page) =>
  page.evaluate(() => (window as unknown as { shownNotifications: Recorded[] }).shownNotifications);

const editing = (page: Page) => page.locator(".blip-editing .doc[contenteditable=true]");

async function session(browser: import("@playwright/test").Browser, user: User, record: boolean) {
  const s = await signedInPage(browser, servers, user);
  if (record) {
    await s.context.addInitScript(recordNotifications);
    await s.page.reload();
  }
  await s.page.locator(".topbar").waitFor();
  return s;
}

test("finished messages and being added notify, typing and the open wave do not", async ({ browser }) => {
  const a = await session(browser, alice, false);
  const b = await session(browser, bob, true);

  // Bob turns both on in Settings.
  await b.page.goto(`${servers.baseUrl}/#settings`);
  const section = b.page.locator("[data-section=notifications]");
  await section.locator("input[data-pref=notifyMessages]").check();
  await section.locator("input[data-pref=notifyAdded]").check();
  await b.page.locator(".settings-back").click();
  await expect(b.page.locator(".app-search")).toBeVisible();

  // Alice starts a wave and adds Bob.
  await a.page.locator("[data-action=new-wave]").click();
  await expect(editing(a.page)).toBeFocused();
  await a.page.keyboard.type("Lunch plans");
  await a.page.locator(".edit-done").click();
  await expect(editing(a.page)).toHaveCount(0);
  const waveId = decodeURIComponent(new URL(a.page.url()).hash.slice(1));
  await a.page.locator(".wave-add-participant").click();
  await a.page.locator("#wave-add-participant-input").fill(bob.address);
  await a.page.locator("#wave-add-participant-input").press("Enter");
  await expect.poll(() => shown(b.page), { timeout: 20_000 }).toHaveLength(1);
  const [addedNotice] = await shown(b.page);
  expect(addedNotice).toMatchObject({ title: "Lunch plans", tag: `${waveId}/added` });
  expect(addedNotice!.body).toMatch(/added you$/);

  // Alice writes a reply: nothing while she types ...
  await a.page.locator(".reply-box").click();
  await expect(editing(a.page)).toBeFocused();
  await a.page.keyboard.type("Noon at the square", { delay: 40 });
  await a.page.waitForTimeout(2500);
  expect(await shown(b.page)).toHaveLength(1);
  // ... and one notification when she is done.
  await a.page.keyboard.press("Shift+Enter");
  await expect.poll(() => shown(b.page), { timeout: 20_000 }).toHaveLength(2);
  const reply = (await shown(b.page))[1]!;
  expect(reply.title).toBe("Lunch plans");
  expect(reply.body).toMatch(/: Noon at the square$/);

  // Clicking it opens the wave.
  await b.page.bringToFront();
  await b.page.evaluate(() => {
    const all = (window as unknown as { notificationObjects: { onclick: ((e: Event) => void) | null }[] })
      .notificationObjects;
    all[all.length - 1]!.onclick!(new Event("click"));
  });
  await expect(b.page.locator(".wave-title")).toHaveText("Lunch plans");
  expect(decodeURIComponent(new URL(b.page.url()).hash)).toContain(waveId);

  // Looking at the wave: no notification for it.
  expect(await b.page.evaluate(() => document.hasFocus())).toBe(true);
  await a.page.locator(".reply-box").click();
  await expect(editing(a.page)).toBeFocused();
  await a.page.keyboard.type("See you there");
  await a.page.keyboard.press("Shift+Enter");
  await expect(b.page.locator(".blip-content", { hasText: "See you there" })).toBeVisible({ timeout: 20_000 });
  await b.page.waitForTimeout(2000);
  expect(await shown(b.page)).toHaveLength(2);

  expect(a.problems).toEqual([]);
  expect(b.problems).toEqual([]);
  await a.context.close();
  await b.context.close();
});

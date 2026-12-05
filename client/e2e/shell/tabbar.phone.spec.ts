// The shell at phone width (the phone projects: Chromium and WebKit).
// The switcher is a tab bar at the bottom, inside the safe areas; it makes
// way for an open wave. The harness adds one projection ("Probe") to those
// of the built client.

import { type Page, expect, test } from "@playwright/test";

import { type User, createUser, shoot, signIn, watchProblems } from "../app/support/app";
import { TestServers } from "../app/support/servers";
import { type ShellHarness, startShellHarness } from "./support";

let servers: TestServers;
let harness: ShellHarness;
let user: User;

test.beforeAll(async () => {
  servers = await TestServers.start();
  harness = await startShellHarness(servers.backendUrl);
  user = await createUser(servers, "phone");
});
test.afterAll(async () => {
  await harness?.close();
  await servers?.stop();
});

const hash = (page: Page): string => new URL(page.url()).hash;
const bar = (page: Page) => page.locator(".switcher-bottom");
const probe = (page: Page) => page.locator("main[data-projection=probe]");

/** Nothing is wider than the screen. */
async function noSidewaysScroll(page: Page): Promise<void> {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
}

test("the built client: a tab bar under the list; new wave, back", async ({ page }) => {
  const problems = watchProblems(page);
  await page.goto(servers.baseUrl);
  await signIn(page, user);
  await expect(page.locator(".app-search")).toBeVisible();
  await expect(page.locator(".app-main")).toBeHidden();
  await expect(bar(page).getByRole("link")).toHaveText(["Map", "Notes", "Calendar", "Agenda", "Conversations"]);
  // The list reaches the tab bar, and the tab bar the bottom of the screen.
  const view = page.viewportSize()!;
  const body = (await page.locator(".app-body").boundingBox())!;
  const tabs = (await bar(page).boundingBox())!;
  expect(Math.abs(body.y + body.height - tabs.y)).toBeLessThanOrEqual(1);
  expect(Math.abs(tabs.y + tabs.height - view.height)).toBeLessThanOrEqual(1);

  await page.locator("[data-action=new-wave]").click();
  await page.keyboard.type("Phone wave");
  await expect(page.locator(".wave-title")).toHaveText("Phone wave");
  await expect(page.locator(".app-search")).toBeHidden();
  await expect(bar(page)).toBeHidden();
  expect(hash(page)).toMatch(/^#example\.com\/w\+/);
  await noSidewaysScroll(page);
  await page.locator(".edit-done").click();
  await page.locator(".wave-back").click();
  await expect(page.locator(".app-search")).toBeVisible();
  await expect(page.locator(".digest-title", { hasText: "Phone wave" })).toBeVisible();
  expect(hash(page)).toBe("");
  // WebKit does not know a viewport key Chrome does.
  expect(problems.filter((p) => !p.includes("interactive-widget"))).toEqual([]);
});

test("a tab bar at the bottom that switches", async ({ page }, testInfo) => {
  await page.goto(harness.url);
  await signIn(page, user);
  await expect(page.locator(".app-search")).toBeVisible();
  await expect(bar(page)).toBeVisible();
  // The switcher of wide screens is not shown.
  await expect(page.locator(".switcher-top")).toBeHidden();
  await expect(bar(page).getByRole("link")).toHaveText(["Probe", "Map", "Notes", "Calendar", "Agenda", "Conversations"]);
  // Turned round: Conversations is at the right, under the thumb.
  const first = (await bar(page).getByRole("link", { name: "Conversations" }).boundingBox())!;
  expect(first.x + first.width).toBeGreaterThan(page.viewportSize()!.width - 2);
  await expect(bar(page).getByRole("link", { name: "Conversations" })).toHaveAttribute("aria-current", "page");

  // At the bottom edge, as wide as the screen, under the place.
  const view = page.viewportSize()!;
  const box = (await bar(page).boundingBox())!;
  expect(Math.abs(box.y + box.height - view.height)).toBeLessThanOrEqual(1);
  expect(box.x).toBeLessThanOrEqual(1);
  expect(Math.abs(box.width - view.width)).toBeLessThanOrEqual(1);
  const body = (await page.locator(".app-body").boundingBox())!;
  expect(Math.abs(body.y + body.height - box.y)).toBeLessThanOrEqual(1);
  // Each tab is a touch target (44px) with its whole name, and together
  // they take the width: a tab is as wide as its name needs.
  const tabs = await bar(page).getByRole("link").all();
  let across = 0;
  for (const tab of tabs) {
    const t = (await tab.boundingBox())!;
    expect(t.height).toBeGreaterThanOrEqual(44);
    expect(t.width).toBeGreaterThanOrEqual(44);
    across += t.width;
    const cut = await tab.locator(".switcher-name").evaluate((name) => name.scrollWidth > name.clientWidth + 1);
    expect(cut, await tab.innerText()).toBe(false);
  }
  expect(Math.abs(across - view.width)).toBeLessThanOrEqual(2);
  await noSidewaysScroll(page);
  await shoot(page, `shell-tabbar-${testInfo.project.name}`);

  await bar(page).getByRole("link", { name: "Probe" }).tap();
  await expect(probe(page)).toBeVisible();
  expect(hash(page)).toBe("#~probe");
  await expect(bar(page).getByRole("link", { name: "Probe" })).toHaveAttribute("aria-current", "page");
  await expect(bar(page)).toBeVisible();

  await bar(page).getByRole("link", { name: "Conversations" }).tap();
  await expect(page.locator(".app-search")).toBeVisible();
  expect(hash(page)).toBe("");
  await page.goBack();
  await expect(probe(page)).toBeVisible();
});

test("the tab bar stays above the home bar", async ({ page }) => {
  await page.goto(harness.url);
  await signIn(page, user);
  await expect(bar(page)).toBeVisible();
  const height = async (): Promise<number> => (await bar(page).boundingBox())!.height;
  const plain = await height();
  // Stand in for an iPhone's home bar (mobile.css: --safe-bottom).
  await page.evaluate(() => document.documentElement.style.setProperty("--safe-bottom", "34px"));
  expect(Math.abs((await height()) - plain - 34)).toBeLessThanOrEqual(1);
  // The tabs themselves are above the inset.
  const view = page.viewportSize()!;
  const tab = (await bar(page).getByRole("link").first().boundingBox())!;
  expect(tab.y + tab.height).toBeLessThanOrEqual(view.height - 34 + 1);
  // The place above ends where the bar begins: it adds no inset of its own.
  const box = (await bar(page).boundingBox())!;
  const body = (await page.locator(".app-body").boundingBox())!;
  expect(Math.abs(body.y + body.height - box.y)).toBeLessThanOrEqual(1);
});

test("an open wave takes the whole screen, the list brings the tab bar back", async ({ page }) => {
  await page.goto(harness.url);
  await signIn(page, user);
  await expect(bar(page)).toBeVisible();
  await page.locator("[data-action=new-wave]").click();
  await page.keyboard.type("Tabbed wave");
  await expect(page.locator(".wave-title")).toHaveText("Tabbed wave");
  await expect(bar(page)).toBeHidden();
  const view = page.viewportSize()!;
  const body = (await page.locator(".app-body").boundingBox())!;
  expect(Math.abs(body.y + body.height - view.height)).toBeLessThanOrEqual(1);
  await noSidewaysScroll(page);
  await page.locator(".edit-done").click();
  await page.locator(".wave-back").click();
  await expect(page.locator(".app-search")).toBeVisible();
  await expect(bar(page)).toBeVisible();
});

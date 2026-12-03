// The projection switcher on a wide screen: in the top bar, with routes
// of the form `#~<projection>`, next to wave links that still open in
// Conversations. Uses the shell harness, which registers one more
// projection ("Probe") after those of the built client.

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
  user = await createUser(servers, "shell");
});
test.afterAll(async () => {
  await harness?.close();
  await servers?.stop();
});

const hash = (page: Page): string => new URL(page.url()).hash;
const top = (page: Page) => page.locator(".topbar .switcher-top");
const bottom = (page: Page) => page.locator(".switcher-bottom");
const probe = (page: Page) => page.locator("main[data-projection=probe]");

test("the built client shows its projections; a route to an unknown one leads home", async ({ page }) => {
  const problems = watchProblems(page);
  await page.goto(servers.baseUrl);
  await signIn(page, user);
  await expect(page.locator(".app-search")).toBeVisible();
  await expect(top(page).getByRole("link")).toHaveText(["Conversations", "Agenda", "Calendar", "Notes", "Map"]);
  // A route to a projection this build does not have leads home.
  await page.goto(`${servers.baseUrl}/#~probe/x`);
  await expect(page.locator(".app-search")).toBeVisible();
  await expect(page.locator(".app-body-list")).toBeVisible();
  expect(problems).toEqual([]);
});

test("the switcher is in the top bar and switches", async ({ page }) => {
  await page.goto(harness.url);
  await signIn(page, user);
  // Lands on Conversations.
  await expect(page.locator(".app-search")).toBeVisible();
  await expect(top(page)).toBeVisible();
  await expect(bottom(page)).toBeHidden();
  await expect(top(page).getByRole("link")).toHaveText(["Conversations", "Agenda", "Calendar", "Notes", "Map", "Probe"]);
  await expect(top(page).getByRole("link", { name: "Conversations" })).toHaveAttribute("aria-current", "page");

  // The bar is one row: the switcher sits between the brand and the status.
  const bar = (await page.locator(".topbar").boundingBox())!;
  const nav = (await top(page).boundingBox())!;
  const brand = (await page.locator(".topbar-brand").boundingBox())!;
  expect(nav.x).toBeGreaterThanOrEqual(brand.x + brand.width);
  expect(nav.y).toBeGreaterThanOrEqual(bar.y);
  expect(nav.y + nav.height).toBeLessThanOrEqual(bar.y + bar.height);

  await shoot(page, "shell-switcher-desktop");

  await top(page).getByRole("link", { name: "Probe" }).click();
  await expect(probe(page)).toBeVisible();
  await expect(page.locator(".app-search")).toHaveCount(0);
  expect(hash(page)).toBe("#~probe");
  await expect(top(page).getByRole("link", { name: "Probe" })).toHaveAttribute("aria-current", "page");
  await expect(top(page).getByRole("link", { name: "Conversations" })).not.toHaveAttribute("aria-current", "page");

  // By keyboard too.
  await top(page).getByRole("link", { name: "Conversations" }).focus();
  await page.keyboard.press("Enter");
  await expect(page.locator(".app-search")).toBeVisible();
  expect(hash(page)).toBe("");

  // Back and forward follow.
  await page.goBack();
  await expect(probe(page)).toBeVisible();
  await page.goForward();
  await expect(page.locator(".app-search")).toBeVisible();
});

test("routes: a projection's own path, wave links in Conversations, settings", async ({ page }) => {
  await page.goto(harness.url);
  await signIn(page, user);
  await page.locator("[data-action=new-wave]").click();
  await page.keyboard.type("Routed wave");
  await expect(page.locator(".wave-title")).toHaveText("Routed wave");
  const waveHash = hash(page);
  expect(waveHash).toMatch(/^#example\.com\/w\+/);

  // A deep link into a projection, with a path.
  await page.goto(`${harness.url}#~probe/week/2026-12-03`);
  await expect(probe(page)).toHaveText("week/2026-12-03");

  // The old form of a wave link opens the wave in Conversations.
  await page.goto(`${harness.url}${waveHash}`);
  await expect(page.locator(".wave-title")).toHaveText("Routed wave");
  await expect(top(page).getByRole("link", { name: "Conversations" })).toHaveAttribute("aria-current", "page");

  // Settings is a place of its own: no projection is current there.
  await page.locator(".topbar-settings").click();
  expect(hash(page)).toBe("#settings");
  await expect(page.locator(".app-body-settings")).toBeVisible();
  await expect(top(page).locator("[aria-current=page]")).toHaveCount(0);
  await page.goBack();
  await expect(page.locator(".wave-title")).toHaveText("Routed wave");

  // From another projection, the brand leads home.
  await top(page).getByRole("link", { name: "Probe" }).click();
  await page.locator(".topbar-brand").click();
  await expect(page.locator(".app-body-list")).toBeVisible();
  expect(hash(page)).toBe("");
});

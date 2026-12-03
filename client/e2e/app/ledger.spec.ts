// The ledger in Settings, against the real server: the balance and the
// entries after an operator credit, nothing while the ledger is off, and
// the switch of a device node.

import { type Page, expect, test } from "@playwright/test";

import { createUser, signedInPage, watchProblems } from "./support/app";
import { TestServers } from "./support/servers";

const LEDGER = ["[ledger]", "enabled = true", 'unit_name = "Credits"', "unit_decimals = 2", ""].join("\n");

async function openSettings(page: Page): Promise<void> {
  await page.locator(".topbar-settings").click();
  await expect(page.locator("[data-section=you]")).toBeVisible();
}

test("the balance and the entries show after an operator credit", async ({ browser }) => {
  const servers = await TestServers.start({ config: LEDGER });
  try {
    const user = await createUser(servers, "ledger");
    expect(servers.operator(["ledger", "credit", user.name, "1250", "--reference", "grant-1", "--note", "launch grant"])).toContain(
      "12.50 Credits",
    );
    const { context, page, problems } = await signedInPage(browser, servers, user);
    await openSettings(page);
    const you = page.locator("[data-section=you]");
    await expect(you.locator("[data-testid=ledger-balance]")).toHaveText("12.50 Credits");
    // A server has no switch.
    await expect(page.locator("[data-section=ledger]")).toHaveCount(0);

    await you.locator("[data-action=ledger-entries]").click();
    const entries = you.locator("[data-testid=ledger-entries] > li");
    await expect(entries).toHaveCount(1);
    await expect(entries.first()).toContainText("launch grant");
    await expect(entries.first().locator("[data-testid=ledger-entry-amount]")).toHaveText("+12.50 Credits");

    // Another credit while the page is open: seen when it gets the focus back.
    servers.operator(["ledger", "credit", user.name, "500", "--reference", "grant-2"]);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(you.locator("[data-testid=ledger-balance]")).toHaveText("17.50 Credits");
    await expect(entries).toHaveCount(2);
    await expect(entries.first().locator("[data-testid=ledger-entry-amount]")).toHaveText("+5.00 Credits");

    // Leaving and opening Settings again reads it again.
    servers.operator(["ledger", "credit", user.name, "5", "--reference", "grant-3"]);
    await page.locator(".settings-back").click();
    await openSettings(page);
    await expect(you.locator("[data-testid=ledger-balance]")).toHaveText("17.55 Credits");
    await expect(page.locator(".settings-page")).not.toContainText(/wallet|turns/i);
    expect(problems).toEqual([]);
    await context.close();
  } finally {
    await servers.stop();
  }
});

test("more entries than a page are read page by page", async ({ browser }) => {
  const servers = await TestServers.start({ config: LEDGER });
  try {
    const user = await createUser(servers, "pager");
    for (let i = 1; i <= 53; i++) {
      servers.operator(["ledger", "credit", user.name, "1", "--reference", `g-${i}`]);
    }
    const { context, page } = await signedInPage(browser, servers, user);
    await openSettings(page);
    await expect(page.locator("[data-testid=ledger-balance]")).toHaveText("0.53 Credits");
    await page.locator("[data-action=ledger-entries]").click();
    const entries = page.locator("[data-testid=ledger-entries] > li");
    await expect(entries).toHaveCount(50);
    await page.locator("[data-action=ledger-more]").click();
    await expect(entries).toHaveCount(53);
    await expect(page.locator("[data-action=ledger-more]")).toHaveCount(0);
    await context.close();
  } finally {
    await servers.stop();
  }
});

test("nothing of the ledger shows, and nothing is asked, while it is off", async ({ browser }) => {
  const servers = await TestServers.start();
  try {
    const user = await createUser(servers, "plain");
    const { context, page, problems } = await signedInPage(browser, servers, user);
    const asked: string[] = [];
    page.on("request", (request) => asked.push(new URL(request.url()).pathname));
    await openSettings(page);
    await expect(page.locator("[data-testid=my-address]")).toBeVisible();
    await page.waitForTimeout(500);
    await expect(page.locator("[data-testid=ledger-balance-row]")).toHaveCount(0);
    await expect(page.locator("[data-section=ledger]")).toHaveCount(0);
    await expect(page.locator("[data-pref=push]")).toHaveCount(0);
    expect(asked.filter((path) => path.startsWith("/ledger") || path.startsWith("/push"))).toEqual([]);
    expect(problems).toEqual([]);
    await context.close();
  } finally {
    await servers.stop();
  }
});

test("a device node has the switch, and the balance once it is on", async ({ browser }) => {
  const servers = await TestServers.start({ device: true });
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    const problems = watchProblems(page);
    await page.goto(servers.deviceUrl!);
    await page.locator(".topbar").waitFor();
    await openSettings(page);
    const box = page.locator("[data-section=ledger] input[data-pref=ledger]");
    await expect(box).not.toBeChecked();
    await expect(page.locator("[data-testid=ledger-balance-row]")).toHaveCount(0);
    await box.check();
    await expect(page.locator("[data-testid=ledger-balance]")).toHaveText(/^0/);
    // It is the node's setting: still on after a reload.
    await page.reload();
    await expect(page.locator("[data-section=ledger] input[data-pref=ledger]")).toBeChecked();
    await expect(page.locator("[data-testid=ledger-balance]")).toHaveText(/^0/);
    await page.locator("[data-section=ledger] input[data-pref=ledger]").uncheck();
    await expect(page.locator("[data-testid=ledger-balance-row]")).toHaveCount(0);
    // (`/person` answers 404 on a device outside person mode, as before.)
    expect(problems.filter((problem) => problem !== "http 404 /person")).toEqual([]);
    await context.close();
  } finally {
    await servers.stop();
  }
});

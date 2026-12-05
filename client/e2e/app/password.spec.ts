// Changing the password in Settings, in Chromium against the real server:
// a wrong current password is refused, the change signs the account out
// in the other browser and keeps this one, and only the new password
// signs in afterwards.

import { expect, test } from "@playwright/test";

import { createUser, signIn, signedInPage, watchProblems } from "./support/app";
import { TestServers } from "./support/servers";

let servers: TestServers;

test.beforeAll(async () => {
  servers = await TestServers.start();
});
test.afterAll(async () => {
  await servers?.stop();
});

const NEW_PASSWORD = "a brand new password";

test("the password is changed in Settings; the other browser is signed out", async ({ page, browser }) => {
  const problems = watchProblems(page);
  const user = await createUser(servers, "pass");
  // The same account in another browser.
  const other = await signedInPage(browser, servers, user);

  await page.goto(servers.baseUrl);
  await signIn(page, user);
  await page.locator(".topbar-settings:visible").click();
  const part = page.locator("[data-section=you] [data-part=password]");
  await part.locator("[data-action=change-password]").click();
  const current = part.getByLabel("Current password");
  const next = part.getByLabel("New password", { exact: true });
  const again = part.getByLabel("New password again");

  // A wrong current password: refused with the server's words, nothing changes.
  await current.fill("not my password");
  await next.fill(NEW_PASSWORD);
  await again.fill(NEW_PASSWORD);
  await part.locator("[data-action=save-password]").click();
  await expect(part.locator("[data-testid=password-problem]")).toHaveText("The current password is not correct");

  // The right one.
  await current.fill(user.password);
  await part.locator("[data-action=save-password]").click();
  await expect(part.locator("[data-testid=password-said]")).toHaveText(
    "Your password is changed. You were signed out in one other place.",
  );
  await expect(part.locator("form")).toHaveCount(0);

  // This browser is still signed in after a reload.
  await page.reload();
  await expect(page.locator(".topbar")).toBeVisible();
  await expect(page.locator(".auth-form")).toHaveCount(0);

  // The other browser is asked to sign in; the old password is refused,
  // the new one works.
  await other.page.reload();
  await expect(other.page.locator(".auth-form")).toBeVisible();
  await other.page.getByLabel("Username").fill(user.name);
  await other.page.getByLabel("Password", { exact: true }).fill(user.password);
  await other.page.locator(".auth-form button[type=submit]").click();
  await expect(other.page.locator(".auth-form [role=alert]")).toBeVisible();
  await other.page.getByLabel("Password", { exact: true }).fill(NEW_PASSWORD);
  await other.page.locator(".auth-form button[type=submit]").click();
  await expect(other.page.locator(".topbar")).toBeVisible();
  await other.context.close();

  // The refused attempt is the only failed request of this page.
  expect(problems.filter((text) => !text.includes("/auth/password"))).toEqual([]);
});

// Deleting the account in Settings, in Chromium against the real server:
// a wrong password is refused, the right one deletes the account, the
// page asks to sign in again and the old password is refused.

import { expect, test } from "@playwright/test";

import { createUser, signIn, watchProblems } from "./support/app";
import { TestServers } from "./support/servers";

let servers: TestServers;

test.beforeAll(async () => {
  servers = await TestServers.start();
});
test.afterAll(async () => {
  await servers?.stop();
});

test("the account is deleted in Settings and cannot sign in again", async ({ page }) => {
  const problems = watchProblems(page);
  const user = await createUser(servers, "leaver");
  await page.goto(servers.baseUrl);
  await signIn(page, user);
  await page.locator(".topbar-settings:visible").click();
  const part = page.locator("[data-section=you] [data-part=delete-account]");
  await part.locator("[data-action=delete-account]").click();
  await expect(part).toContainText("cannot be undone");
  const password = part.getByLabel("Your password, to confirm");

  await password.fill("not my password");
  await part.locator("[data-action=confirm-delete-account]").click();
  await expect(part.locator("[data-testid=delete-account-problem]")).toHaveText("The current password is not correct");

  await password.fill(user.password);
  await part.locator("[data-action=confirm-delete-account]").click();
  // The page loads again, signed out.
  await expect(page.locator(".auth-form")).toBeVisible({ timeout: 15_000 });
  await page.getByLabel("Username").fill(user.name);
  await page.getByLabel("Password", { exact: true }).fill(user.password);
  await page.locator(".auth-form button[type=submit]").click();
  await expect(page.locator(".auth-form [role=alert]")).toBeVisible();
  await expect(page.locator(".topbar")).toHaveCount(0);

  // The refused attempts are the only failed requests of this page.
  expect(problems.filter((text) => !text.includes("/auth/"))).toEqual([]);
});

// The size limit of attachments comes from the server: here it takes 2000
// bytes a file, and Files refuses a larger one, naming that limit.

import { type Locator, type Page, expect, test } from "@playwright/test";

import { createUser, signIn, watchProblems } from "./support/app";
import { realProblems, switchTo } from "./support/planner";
import { TestServers } from "./support/servers";

let servers: TestServers;

test.beforeAll(async () => {
  servers = await TestServers.start({
    config: ["attachment_max_size = 2000", "[files]", "enabled = true", ""].join("\n"),
  });
});
test.afterAll(async () => {
  await servers?.stop();
});

const entry = (page: Page, name: string): Locator =>
  page.locator(".files-view [data-entry]").filter({ has: page.locator(".files-name", { hasText: new RegExp(`^${name.replace(".", "\\.")}$`) }) });

test("a file over the server's limit is left out, and the limit is named", async ({ page }) => {
  const problems = watchProblems(page);
  await page.goto(servers.baseUrl);
  await signIn(page, await createUser(servers, "limit"));
  await switchTo(page, "files");
  await page.locator("[data-action=new-folder]:visible").click();
  const field = page.locator(".files-rename");
  await field.fill("Box");
  await field.press("Enter");
  await entry(page, "Box").dblclick();
  await expect(page.locator(".files-empty")).toBeVisible();

  // One file under the limit and one over it, together.
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    page.locator("[data-action=upload]:visible").click(),
  ]);
  await chooser.setFiles([
    { name: "small.txt", mimeType: "text/plain", buffer: Buffer.alloc(2000, "a") },
    { name: "large.txt", mimeType: "text/plain", buffer: Buffer.alloc(2001, "a") },
  ]);
  await expect(entry(page, "small.txt")).toHaveCount(1);
  await expect(page.getByText("large.txt is over 2 KB and was left out.")).toBeVisible();
  await expect(entry(page, "large.txt")).toHaveCount(0);
  // Refused here: nothing was sent, so the server refused nothing.
  expect(realProblems(problems)).toEqual([]);
});

// Files at phone width (the phone projects): one pane, a tap goes into a
// folder, a file is uploaded, nothing is wider than the screen.

import { expect, test } from "@playwright/test";

import { createUser, shoot, signIn, watchProblems } from "./support/app";
import { noSidewaysScroll, realProblems, switchTo } from "./support/planner";
import { TestServers } from "./support/servers";

let servers: TestServers;

test.beforeAll(async () => {
  servers = await TestServers.start({ config: ["[files]", "enabled = true", ""].join("\n") });
});
test.afterAll(async () => {
  await servers?.stop();
});

test("files on a phone: a folder is made, gone into and takes a file", async ({ page }) => {
  const problems = watchProblems(page);
  await page.goto(servers.baseUrl);
  await signIn(page, await createUser(servers, "phone"));
  await expect(page.locator(".switcher-bottom")).toBeVisible();
  await switchTo(page, "files");
  await expect(page.locator(".files-view")).toBeVisible();
  // The tree is not shown: the pane is the whole screen.
  await expect(page.locator(".files-side")).toBeHidden();
  const name = (text: string) => page.locator(".files-view [data-entry] .files-name", { hasText: text });

  await page.locator("[data-action=new-folder]:visible").click();
  await page.locator(".files-rename").fill("Trips");
  await page.locator(".files-rename").press("Enter");
  await expect(name("Trips")).toHaveCount(1);
  await name("Trips").tap();
  await expect(page.locator(".files-crumbs li")).toHaveText(["Files", "Trips"]);

  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    page.locator("[data-action=choose]").click(),
  ]);
  await chooser.setFiles([{ name: "ticket.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4 t") }]);
  await expect(name("ticket.pdf")).toHaveCount(1, { timeout: 20_000 });
  await noSidewaysScroll(page);
  await shoot(page, "files-phone-01");

  // The buttons above the list do what the menus do: on the open folder,
  await expect(page.locator("[data-action=head-share]")).toBeVisible();
  await page.locator("[data-action=head-more]").click();
  await expect(page.locator(".files-menu [role=menuitem]")).toHaveText([
    "Rename",
    "Share...",
    "Move to...",
    "Delete",
    "Show the wave",
  ]);
  await shoot(page, "files-phone-02-actions");
  await page.keyboard.press("Escape");
  // and Share opens the folder's dialog.
  await page.locator("[data-action=head-share]").click();
  await expect(page.locator("dialog.files-share")).toContainText("Share Trips");
  await page.locator("dialog.files-share .btn-primary").click();
  await noSidewaysScroll(page);

  // Back up by the path.
  await page.locator(".files-crumb", { hasText: "Files" }).click();
  await expect(name("Trips")).toHaveCount(1);
  await noSidewaysScroll(page);
  expect(realProblems(problems)).toEqual([]);
});

test("upload progress belongs to the current file, including while waiting for the server", async ({ page }) => {
  await page.goto(servers.baseUrl);
  await signIn(page, await createUser(servers, "progress"));
  await switchTo(page, "files");
  await page.locator("[data-action=new-folder]:visible").click();
  await page.locator(".files-rename").press("Escape");
  await page.locator(".files-name", { hasText: "New folder" }).tap();

  // Pause before each real request so even localhost has intermediate progress.
  await page.evaluate(() => {
    const send = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.send = function (body) {
      if (!(body instanceof FormData) || !body.has("uploadFormElement")) return send.call(this, body);
      window.addEventListener("partial", () => {
        this.upload.dispatchEvent(new ProgressEvent("progress", { lengthComputable: true, loaded: 2, total: 3 }));
      }, { once: true });
      window.addEventListener("finish", () => this.upload.dispatchEvent(new ProgressEvent("load")), { once: true });
      window.addEventListener("resume", () => send.call(this, body), { once: true });
    };
  });
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    page.locator("[data-action=choose]").click(),
  ]);
  const names = ["a".repeat(120) + ".txt", "last.txt"];
  await chooser.setFiles(names.map((name) => ({ name, mimeType: "text/plain", buffer: Buffer.from("abc") })));
  const status = page.locator(".files-status .wave-upload-status");
  for (const [i, name] of names.entries()) {
    await expect(status).toContainText(`Uploading ${i + 1} of 2`);
    await expect(status).toContainText(name);
    await expect(status.locator(".wave-spinner")).toBeVisible();
    await expect(status.locator("progress")).toHaveCount(0);
    await page.evaluate(() => window.dispatchEvent(new Event("partial")));
    await expect(status).toContainText("66%");
    await expect(status.getByRole("progressbar", { name })).toHaveAttribute("value", "66");
    await noSidewaysScroll(page);
    await page.evaluate(() => window.dispatchEvent(new Event("finish")));
    await expect(status).toContainText("Finishing");
    await page.evaluate(() => window.dispatchEvent(new Event("resume")));
  }
  await expect(status).toHaveCount(0);
  await expect(page.locator(".files-view [data-type=file]")).toHaveCount(2);
});

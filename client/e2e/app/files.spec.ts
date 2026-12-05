// The Files projection in Chromium against the real server: folders in
// folders, files uploaded, renamed, moved and deleted, the automatic
// folders of the inbox, and that folders stay out of Notes and the inbox.

import { type Locator, type Page, expect, test } from "@playwright/test";

import { type User, createUser, shoot, signIn, watchProblems } from "./support/app";
import { hash, itemText, realProblems, switchTo } from "./support/planner";
import { TestServers } from "./support/servers";

test.describe.configure({ mode: "serial" });

let servers: TestServers;

test.beforeAll(async () => {
  servers = await TestServers.start({ config: ["[files]", "enabled = true", "webdav = true", ""].join("\n") });
});
test.afterAll(async () => {
  await servers?.stop();
});

// 8x8, red.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC",
  "base64",
);

async function openFiles(page: Page, user: User): Promise<void> {
  await page.goto(servers.baseUrl);
  await signIn(page, user);
  await switchTo(page, "files");
  await expect(page.locator(".files-view")).toBeVisible();
}

const entry = (page: Page, name: string): Locator =>
  page.locator(".files-view [data-entry]").filter({ has: page.locator(".files-name", { hasText: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`) }) });
const node = (page: Page, name: string): Locator => page.locator(`.files-tree [role=treeitem][aria-label="${name}"]`);
const names = (page: Page): Promise<string[]> => page.locator(".files-view [data-entry] .files-name").allTextContents();
const crumbs = (page: Page): Promise<string[]> => page.locator(".files-crumbs li").allTextContents();
const fromMenu = (page: Page, action: string): Promise<void> =>
  page.locator(`.files-menu [data-action="${action}"]`).click();

async function newFolder(page: Page, name: string): Promise<void> {
  await page.locator("[data-action=new-folder]:visible").click();
  const field = page.locator(".files-rename");
  await expect(field).toBeFocused();
  await field.fill(name);
  await field.press("Enter");
  await expect(entry(page, name)).toHaveCount(1);
}

async function upload(page: Page, opener: Locator, files: { name: string; mimeType: string; buffer: Buffer }[]): Promise<void> {
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), opener.click()]);
  await chooser.setFiles(files);
}

test("folders in folders; files uploaded, renamed, moved and deleted", async ({ page }) => {
  const problems = watchProblems(page);
  await openFiles(page, await createUser(servers, "files"));
  expect(hash(page)).toBe("#~files");
  await expect(page.locator(".switcher-top .switcher-item.is-current")).toHaveText("Files");
  // The top: the inbox, then the user's folders.
  expect(await names(page)).toEqual(["Inbox", "Notes", "Events", "Todos"]);
  await expect(page.locator("[data-action=upload]")).toBeDisabled();

  await newFolder(page, "Work");
  await newFolder(page, "Home");
  expect(await names(page)).toEqual(["Inbox", "Notes", "Events", "Todos", "Home", "Work"]);
  await expect(node(page, "Work")).toBeVisible();

  // Into Work, and a folder in it.
  await entry(page, "Work").dblclick();
  expect(await crumbs(page)).toEqual(["Files", "Work"]);
  await expect(page.locator(".files-empty")).toBeVisible();
  await newFolder(page, "Contracts");
  await expect(node(page, "Contracts")).toHaveAttribute("aria-level", "2");
  await entry(page, "Contracts").dblclick();
  expect(await crumbs(page)).toEqual(["Files", "Work", "Contracts"]);
  expect(hash(page)).toMatch(/^#~files\/f\/[a-z0-9]+$/);

  // Three files, each with the icon of its kind.
  await upload(page, page.locator("[data-action=choose]"), [
    { name: "lease.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4 lease") },
    { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("hello") },
    { name: "plan.png", mimeType: "image/png", buffer: PNG },
  ]);
  await expect(page.locator(".files-view [data-type=file]")).toHaveCount(3, { timeout: 20_000 });
  expect(await names(page)).toEqual(["lease.pdf", "notes.txt", "plan.png"]);
  await expect(entry(page, "lease.pdf").locator(".files-kind-pdf")).toHaveCount(1);
  await expect(entry(page, "lease.pdf").locator(".files-col-kind")).toHaveText("PDF");
  await expect(entry(page, "lease.pdf").locator(".files-col-size")).toHaveText("14 bytes");
  await expect(entry(page, "notes.txt").locator(".files-icon-text")).toHaveText("TXT");
  await expect(entry(page, "plan.png").locator("img.files-thumb")).toHaveCount(1);
  await expect(page.locator("[data-status=count]")).toHaveText(/^3 items, /);
  await shoot(page, "files-01-list");

  // As icons, and back.
  await page.locator("[data-view=grid]").click();
  await expect(page.locator(".files-tile")).toHaveCount(3);
  await shoot(page, "files-02-grid");
  await page.locator("[data-view=list]").click();

  // Sorted by size, largest first.
  await page.locator("[data-sort=size]").click();
  expect((await names(page))[0]).toBe("plan.png");
  await page.locator("[data-sort=name]").click();

  // The button above the list has the menu of what is chosen, or of the folder.
  await entry(page, "notes.txt").click();
  await expect(page.locator("[data-action=head-share]")).toHaveCount(0);
  await page.locator("[data-action=head-more]").click();
  await expect(page.locator(".files-menu [role=menuitem]")).toHaveText(["Open", "Download", "Rename", "Move to...", "Delete"]);
  await page.keyboard.press("Escape");

  // Renamed from the menu.
  await entry(page, "notes.txt").click({ button: "right" });
  await fromMenu(page, "rename");
  await page.locator(".files-rename").fill("Plan.txt");
  await page.locator(".files-rename").press("Enter");
  await expect(entry(page, "Plan.txt")).toHaveCount(1);
  await expect(entry(page, "notes.txt")).toHaveCount(0);

  // Moved to another folder.
  await entry(page, "lease.pdf").click({ button: "right" });
  await fromMenu(page, "move");
  await page.locator(".files-pick-row", { hasText: "Home" }).click();
  await expect(entry(page, "lease.pdf")).toHaveCount(0, { timeout: 20_000 });
  await node(page, "Home").click();
  await expect(entry(page, "lease.pdf")).toHaveCount(1, { timeout: 20_000 });
  await expect(entry(page, "lease.pdf").locator(".files-col-size")).toHaveText("14 bytes");

  // Deleted with the key.
  await page.goBack();
  expect(await crumbs(page)).toEqual(["Files", "Work", "Contracts"]);
  await entry(page, "Plan.txt").click();
  await page.keyboard.press("Delete");
  await page.locator('dialog [data-action="confirm"]').click();
  await expect(entry(page, "Plan.txt")).toHaveCount(0);
  expect(await names(page)).toEqual(["plan.png"]);

  // A reload shows the same.
  await page.reload();
  await expect(entry(page, "plan.png")).toHaveCount(1, { timeout: 20_000 });
  expect(await crumbs(page)).toEqual(["Files", "Work", "Contracts"]);

  // A folder moves into another by dragging it in the tree.
  await node(page, "Contracts").dragTo(node(page, "Home"));
  await expect(node(page, "Contracts")).toHaveAttribute("aria-level", "2");
  expect(await crumbs(page)).toEqual(["Files", "Home", "Contracts"]);

  await page.locator(".files-crumb", { hasText: "Home" }).click();
  expect(await names(page)).toEqual(["Contracts", "lease.pdf"]);
  // A folder is a wave: it can be shown as one.
  await entry(page, "Contracts").click({ button: "right" });
  await fromMenu(page, "wave");
  expect(hash(page)).toMatch(/^#example\.com\/w\+/);
  await expect(page.locator(".wave-panel")).toContainText("Contracts");
  await expect(page.locator(".wave-panel")).toContainText("plan.png");
  await switchTo(page, "files");
  await node(page, "Home").click();
  await entry(page, "Contracts").click({ button: "right" });
  await fromMenu(page, "delete");
  await page.locator('dialog [data-action="confirm"]').click();
  await expect(entry(page, "Contracts")).toHaveCount(0);
  await expect(node(page, "Contracts")).toHaveCount(0);

  // Folders are no notes and no waves of the inbox.
  await switchTo(page, "notes");
  await expect(page.locator(".notes-view")).toBeVisible();
  await expect(page.getByText("No notes yet.")).toBeVisible();
  await switchTo(page, "conversations");
  await expect(page.locator(".search-range")).not.toHaveText(/Searching/, { timeout: 15_000 });
  await expect(page.locator(".digest")).toHaveCount(0);
  expect(realProblems(problems)).toEqual([]);
});

test("the inbox is a folder of the waves that have files", async ({ page }) => {
  const problems = watchProblems(page);
  const user = await createUser(servers, "auto");
  await page.goto(servers.baseUrl);
  await signIn(page, user);
  // A wave with a picture in it, and one without.
  const editing = page.locator(".blip-editing .doc[contenteditable=true]");
  await page.locator("[data-action=new-wave]").click();
  await expect(editing).toBeFocused();
  await page.keyboard.type("Floor plans");
  await page.keyboard.press("Enter");
  await upload(page, page.locator('.edit-toolbar [data-command="attach"]'), [
    { name: "plan.png", mimeType: "image/png", buffer: PNG },
  ]);
  await expect(page.locator(".doc-image-thumb")).toBeVisible({ timeout: 15_000 });
  await page.locator(".edit-done").click();
  await expect(page.locator(".topbar-saved.is-saved")).toBeVisible({ timeout: 15_000 });
  await page.locator("[data-action=new-wave]").click();
  await expect(editing).toBeFocused();
  await page.keyboard.type("Just talk");
  await page.locator(".edit-done").click();
  await expect(page.locator(".topbar-saved.is-saved")).toBeVisible({ timeout: 15_000 });

  await switchTo(page, "files");
  await node(page, "Inbox").click();
  expect(hash(page)).toBe("#~files/inbox");
  await expect(entry(page, "Floor plans")).toHaveCount(1, { timeout: 20_000 });
  expect(await names(page)).toEqual(["Floor plans"]);
  await expect(entry(page, "Floor plans").locator(".files-col-size")).toHaveText("1 item");
  await entry(page, "Floor plans").dblclick();
  expect(await crumbs(page)).toEqual(["Files", "Inbox", "Floor plans"]);
  expect(await names(page)).toEqual(["plan.png"]);
  // Nothing is uploaded or made in a conversation from here.
  await expect(page.locator("[data-action=upload]")).toBeDisabled();

  // It can be copied into a folder of one's own.
  await entry(page, "plan.png").click({ button: "right" });
  await expect(page.locator('.files-menu [data-action="delete"]')).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page.locator(".files-crumb", { hasText: "Files" }).click();
  await newFolder(page, "Kept");
  await node(page, "Inbox").click();
  await entry(page, "Floor plans").dblclick();
  await entry(page, "plan.png").click({ button: "right" });
  await fromMenu(page, "move");
  await page.locator(".files-pick-row", { hasText: "Kept" }).click();
  await node(page, "Kept").click();
  await expect(entry(page, "plan.png")).toHaveCount(1, { timeout: 20_000 });
  // The wave keeps its own.
  await node(page, "Inbox").click();
  await expect(entry(page, "Floor plans")).toHaveCount(1, { timeout: 20_000 });
  expect(realProblems(problems)).toEqual([]);
});

test("the mount dialog makes a password that signs in to the mount", async ({ page }) => {
  const problems = watchProblems(page);
  await openFiles(page, await createUser(servers, "mount"));
  await newFolder(page, "Shared");
  await page.locator("[data-action=mount]").click();
  const url = await page.locator("[data-mount=url]").innerText();
  expect(url).toMatch(/\/dav\/$/);
  const user = await page.locator("[data-mount=user]").innerText();
  await expect(page.locator("[data-mount=password]")).toHaveCount(0);
  await page.locator("[data-action=mount-password]").click();
  const password = await page.locator("[data-mount=password]").innerText();
  expect(password).toMatch(/^wn_pat_/);
  await shoot(page, "files-03-mount");

  // It opens the mount, and it only reads.
  const basic = `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;
  // A new folder shows in the mount within its 20 seconds.
  let status = 0;
  await expect
    .poll(
      async () => {
        const listing = await fetch(`${servers.backendUrl}/dav/`, {
          method: "PROPFIND",
          headers: { Authorization: basic, Depth: "1" },
        });
        status = listing.status;
        return await listing.text();
      },
      { timeout: 40_000, intervals: [1000] },
    )
    .toContain("/dav/Shared/");
  expect(status).toBe(207);
  const search = await fetch(`${servers.backendUrl}/search/?query=in:inbox&index=0&numResults=1`, {
    headers: { Authorization: `Bearer ${password}` },
  });
  expect(search.status).toBe(200);
  const made = await fetch(`${servers.backendUrl}/auth/tokens`, {
    method: "POST",
    headers: { Authorization: `Bearer ${password}`, "content-type": "application/json" },
    body: JSON.stringify({ name: "more" }),
  });
  expect(made.status).toBe(403);

  // Settings lists it, and revoking it shuts the mount.
  await page.locator(".files-mount .btn-primary").click();
  await page.locator(".topbar-settings:visible").click();
  const row = page.locator("[data-section=tokens] [role=listitem]");
  await expect(row).toHaveCount(1);
  await expect(row).toContainText("Files mount");
  await expect(row).toContainText("May read.");
  await shoot(page, "files-04-tokens");
  await row.locator("[data-action=token-revoke]").click();
  await row.locator("[data-action=token-revoke-yes]").click();
  await expect(row).toHaveCount(0);
  const shut = await fetch(`${servers.backendUrl}/dav/`, { method: "PROPFIND", headers: { Authorization: basic } });
  expect(shut.status).toBe(401);
  await switchTo(page, "files");
  await page.locator("[data-action=mount]").click();

  // Gone when the dialog is closed.
  await page.locator(".files-mount .btn-primary").click();
  await page.locator("[data-action=mount]").click();
  await expect(page.locator("[data-mount=password]")).toHaveCount(0);
  expect(realProblems(problems)).toEqual([]);
});

test("a note with a file shows under Notes", async ({ page }) => {
  const problems = watchProblems(page);
  await page.goto(servers.baseUrl);
  await signIn(page, await createUser(servers, "noted"));
  await switchTo(page, "notes");
  await page.locator("[data-action=new-item]:visible").click();
  await expect(itemText(page)).toBeVisible();
  await itemText(page).click();
  await page.keyboard.type("Recipe");
  await page.keyboard.press("Enter");
  await upload(page, page.locator('.pl-text .edit-toolbar [data-command="attach"]'), [
    { name: "soup.txt", mimeType: "text/plain", buffer: Buffer.from("salt") },
  ]);
  await expect(page.locator(".pl-text .doc-image, .pl-text [data-attachment]").first()).toBeVisible({ timeout: 15_000 });
  await page.locator("[data-action=done]").click();
  await expect(page.locator(".topbar-saved.is-saved")).toBeVisible({ timeout: 15_000 });

  await switchTo(page, "files");
  await node(page, "Notes").click();
  await expect(entry(page, "Recipe")).toHaveCount(1, { timeout: 20_000 });
  await entry(page, "Recipe").dblclick();
  expect(await crumbs(page)).toEqual(["Files", "Notes", "Recipe"]);
  expect(await names(page)).toEqual(["soup.txt"]);
  // The inbox has none of it.
  await node(page, "Inbox").click();
  await expect(page.locator(".files-view [data-entry]")).toHaveCount(0);
  expect(realProblems(problems)).toEqual([]);
});

test("a folder is shared from the menu of the tree, and the other has it with its files", async ({ browser }) => {
  const alice = await createUser(servers, "alice");
  const bob = await createUser(servers, "bob");
  const page = await (await browser.newContext()).newPage();
  const problems = watchProblems(page);
  await openFiles(page, alice);
  await newFolder(page, "Team");
  await newFolder(page, "Mine");

  // The tree has a menu of its own: renamed from it, without going in.
  await node(page, "Mine").click({ button: "right" });
  await expect(page.locator(".files-menu [role=menuitem]")).toHaveText([
    "Open",
    "Rename",
    "Share...",
    "Move to...",
    "Delete",
    "Show the wave",
  ]);
  await fromMenu(page, "rename");
  await page.locator(".files-rename").fill("Private");
  await page.locator(".files-rename").press("Enter");
  await expect(node(page, "Private")).toHaveCount(1);
  // An automatic folder is only opened.
  await node(page, "Inbox").click({ button: "right" });
  await expect(page.locator(".files-menu [role=menuitem]")).toHaveText(["Open"]);
  await page.keyboard.press("Escape");

  await node(page, "Team").click();
  await upload(page, page.locator("[data-action=choose]"), [
    { name: "roster.txt", mimeType: "text/plain", buffer: Buffer.from("anna, ben") },
  ]);
  await expect(entry(page, "roster.txt")).toHaveCount(1, { timeout: 20_000 });

  // Shared with Bob; what is no address is refused.
  await node(page, "Team").click({ button: "right" });
  await fromMenu(page, "share");
  const share = page.locator("dialog.files-share");
  await expect(share.locator("[data-share=none]")).toBeVisible();
  await share.getByLabel("Share with").fill("somebody");
  await share.locator("[data-action=share-add]").click();
  await expect(share.getByRole("status")).toContainText("is not an address");
  await share.getByLabel("Share with").fill(bob.address);
  await share.getByLabel("Share with").press("Enter");
  await expect(share.locator(`[data-share="${bob.address}"]`)).toBeVisible();
  await shoot(page, "files-05-share");
  await share.locator(".btn-primary").click();
  await expect(page.locator(".topbar-saved.is-saved")).toBeVisible({ timeout: 15_000 });

  // Bob has the folder and the file, and not the other folder.
  const other = await (await browser.newContext()).newPage();
  await openFiles(other, bob);
  await expect(node(other, "Team")).toBeVisible({ timeout: 20_000 });
  await expect(node(other, "Private")).toHaveCount(0);
  await node(other, "Team").click();
  await expect(entry(other, "roster.txt")).toHaveCount(1, { timeout: 20_000 });

  // No longer shared: it is gone for Bob.
  await entry(page, "roster.txt").click();
  await page.locator(".files-crumb", { hasText: "Files" }).click();
  await entry(page, "Team").click({ button: "right" });
  await fromMenu(page, "share");
  await share.getByRole("button", { name: `Stop sharing with ${bob.address}` }).click();
  await expect(share.locator("[data-share=none]")).toBeVisible();
  await share.locator(".btn-primary").click();
  await expect(page.locator(".topbar-saved.is-saved")).toBeVisible({ timeout: 15_000 });
  await other.reload();
  await expect(other.locator(".files-view")).toBeVisible();
  await expect(other.locator(".files-tree [role=treeitem]").first()).toBeVisible();
  await expect(node(other, "Team")).toHaveCount(0, { timeout: 20_000 });
  expect(realProblems(problems)).toEqual([]);
});

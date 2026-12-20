// The Files projection in Chromium against the real server: folders in
// folders, files uploaded, renamed, moved and deleted, the automatic
// folders of the inbox, and that folders stay out of Notes and the inbox.

import { readFileSync } from "node:fs";
import { type Locator, type Page, expect, test } from "@playwright/test";

import { type User, createUser, shoot, signIn, watchProblems } from "./support/app";
import { hash, itemText, noteNode, realProblems, switchTo } from "./support/planner";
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
  await expect(entry(page, name)).toHaveCount(1, { timeout: 20_000 });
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

  // Three files, each with the icon of its kind. They go in with the
  // button of the top bar, which nothing of the bar may cover.
  await upload(page, page.locator("[data-action=upload]:visible"), [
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
  // "View as" has no "File" for a wave without files.
  await page.locator("[data-action=view-as]").click();
  await expect(page.locator(".menu [role=menuitem]")).toHaveText(["Note", "Event", "Map point"]);
  // Both are made items as well: they stay conversations, and so the one
  // with a file stays under the inbox here, and the one without stays out.
  await page.locator("[data-action=view-as-note]").click();
  await expect(page.locator(".pl-editor")).toBeVisible({ timeout: 15_000 });
  await switchTo(page, "conversations");
  await page.locator(".digest-link", { hasText: "Floor plans" }).click();
  await page.locator("[data-action=view-as]").click();
  await page.locator("[data-action=view-as-note]").click();
  await expect(page.locator(".pl-editor")).toBeVisible({ timeout: 15_000 });
  await switchTo(page, "conversations");
  await expect(page.locator(".digest")).toHaveCount(2);
  // The wave with a picture is viewed as a file: its folder under the inbox.
  await page.locator(".digest-link", { hasText: "Floor plans" }).click();
  await page.locator("[data-action=view-as]").click();
  await expect(page.locator(".menu [role=menuitem]")).toHaveText(["Open as item", "Note", "Event", "Map point", "File"]);
  await page.locator("[data-action=view-as-file]").click();
  // The folder is named once Files has read the inbox.
  await expect(page.locator(".files-crumbs li")).toHaveText(["Files", "Inbox", "Floor plans"], { timeout: 20_000 });
  await expect(entry(page, "plan.png")).toHaveCount(1, { timeout: 20_000 });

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

test("Settings has the mount: a password made there signs in, and revoking it shuts the mount", async ({ page }) => {
  const problems = watchProblems(page);
  await openFiles(page, await createUser(servers, "mount"));
  await newFolder(page, "Shared");
  await expect(page.locator("[data-action=mount]")).toHaveCount(0);
  await page.locator(".topbar-settings:visible").click();
  const section = page.locator("[data-section=integrations]");
  const url = await section.locator("[data-mount=url]").innerText();
  expect(url).toMatch(/\/dav\/$/);
  const user = await section.locator("[data-mount=user]").innerText();
  await expect(section.locator("[data-mount=password]")).toHaveCount(0);
  await expect(section.locator("[role=listitem]")).toHaveCount(0);
  await section.locator("[data-action=mount-password]").click();
  const password = await section.locator("[data-mount=password]").innerText();
  expect(password).toMatch(/^wn_pat_/);
  // It is listed at once, as what it is.
  const row = section.locator("[role=listitem]");
  await expect(row).toHaveCount(1);
  await expect(row).toContainText("Files mount");
  await expect(row).toContainText("May read.");
  await section.scrollIntoViewIfNeeded();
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
  const made = await fetch(`${servers.backendUrl}/auth/tokens`, {
    method: "POST",
    headers: { Authorization: `Bearer ${password}`, "content-type": "application/json" },
    body: JSON.stringify({ name: "more" }),
  });
  expect(made.status).toBe(403);

  // Revoked, it is kept out.
  await row.locator("[data-action=token-revoke]").click();
  await row.locator("[data-action=token-revoke-yes]").click();
  await expect(row).toHaveCount(0);
  const shut = await fetch(`${servers.backendUrl}/dav/`, { method: "PROPFIND", headers: { Authorization: basic } });
  expect(shut.status).toBe(401);

  // The password is gone from the page when Settings is left.
  await page.locator(".settings-back").click();
  await page.locator(".topbar-settings:visible").click();
  await expect(page.locator("[data-section=integrations] [data-mount=password]")).toHaveCount(0);
  expect(realProblems(problems)).toEqual([]);
});

test("a video in a note plays in the editor and opens from Files", async ({ page }) => {
  await page.goto(servers.baseUrl);
  await signIn(page, await createUser(servers, "film"));
  await switchTo(page, "notes");
  await page.locator("[data-action=new-item]:visible").click();
  await itemText(page).click();
  await page.keyboard.type("Screening");
  await page.keyboard.press("Enter");
  await itemText(page).drop({ files: {
    name: "sample.webm",
    mimeType: "video/webm",
    buffer: readFileSync(new URL("./support/sample.webm", import.meta.url)),
  } });
  const player = page.locator(".pl-text video");
  await expect(player).toBeVisible();
  await expect.poll(() => player.evaluate((v: HTMLVideoElement) => v.videoWidth)).toBe(320);
  await page.locator("[data-action=done]").click();
  await expect(page.locator(".topbar-saved.is-saved")).toBeVisible();
  await switchTo(page, "files");
  await node(page, "Notes").click();
  await entry(page, "Screening").dblclick();
  await entry(page, "sample.webm").dblclick();
  await expect(page.locator(".lightbox video[controls]")).toBeVisible();
  await expect(page.locator(".lightbox a[download]")).toHaveAttribute("download", "sample.webm");
  await page.keyboard.press("Escape");
  await expect(page.locator(".lightbox")).toHaveCount(0);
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
  await expect(node(page, "Private")).toHaveCount(1, { timeout: 20_000 });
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

test("notes are made next to folders: documents that hold notes and files", async ({ page }) => {
  const problems = watchProblems(page);
  await openFiles(page, await createUser(servers, "notes"));
  await newFolder(page, "Projects");
  const write = async (text: string): Promise<void> => {
    await expect(itemText(page)).toBeVisible();
    await itemText(page).click();
    await page.keyboard.type(text);
    await page.locator("[data-action=done]").click();
    await expect(itemText(page)).toHaveCount(0);
  };

  // The top makes no notes and lists none: a note in no folder is in Notes.
  await expect(page.locator("[data-action=new-note]:visible")).toBeDisabled();

  // A note in a folder.
  await entry(page, "Projects").dblclick();
  await page.locator("[data-action=new-note]:visible").click();
  await write("Roadmap");
  expect(await names(page)).toEqual(["Roadmap"]);
  // Opened, it is the document; its text is as written.
  await entry(page, "Roadmap").dblclick();
  await expect(itemText(page)).toContainText("Roadmap");
  expect(hash(page)).toMatch(/^#~files\/f\/[a-z0-9]+:example\.com\/w\+/);
  await page.locator("[data-action=done]").click();
  await expect(itemText(page)).toHaveCount(0);

  // Gone into, it holds notes and files as a folder does.
  await entry(page, "Roadmap").click({ button: "right" });
  await fromMenu(page, "inside");
  expect(await crumbs(page)).toEqual(["Files", "Projects", "Roadmap"]);
  await expect(page.locator("[data-action=new-folder]")).toBeDisabled();
  await upload(page, page.locator("[data-action=choose]"), [
    { name: "plan.txt", mimeType: "text/plain", buffer: Buffer.from("q1 q2") },
  ]);
  await expect(entry(page, "plan.txt")).toHaveCount(1, { timeout: 20_000 });
  await page.locator("[data-action=new-note]:visible").click();
  await write("Milestones");
  expect(await names(page)).toEqual(["Milestones", "plan.txt"]);
  // Now that it holds something it is in the tree, under its folder.
  await expect(node(page, "Roadmap")).toHaveAttribute("aria-level", "2");
  await page.locator("[data-action=open-note]").click();
  await expect(itemText(page)).toContainText("Roadmap");
  await page.locator("[data-action=done]").click();
  await shoot(page, "files-06-note");

  // A second note in the folder moves into the first.
  await node(page, "Projects").click();
  await page.locator("[data-action=new-note]:visible").click();
  await write("Ideas");
  expect(await names(page)).toEqual(["Ideas", "Roadmap"]);
  await entry(page, "Ideas").click({ button: "right" });
  await fromMenu(page, "move");
  await page.locator(".files-pick-row", { hasText: "Roadmap" }).click();
  await expect(entry(page, "Ideas")).toHaveCount(0);
  await node(page, "Roadmap").click();
  expect(await names(page)).toEqual(["Ideas", "Milestones", "plan.txt"]);
  // The top lists the folder, not the notes.
  await page.locator(".files-crumb", { hasText: "Files" }).click();
  expect(await names(page)).toEqual(["Inbox", "Notes", "Events", "Todos", "Projects"]);

  // In Notes they are notes: those in a folder at the top, the one under a note under it.
  await switchTo(page, "notes");
  await expect(noteNode(page, "Roadmap")).toHaveAttribute("aria-level", "1");
  await expect(noteNode(page, "Ideas")).toHaveAttribute("aria-level", "2");
  await expect(noteNode(page, "Milestones")).toHaveAttribute("aria-level", "2");
  await expect(noteNode(page, "Projects")).toHaveCount(0);

  // A note is deleted from Files.
  await switchTo(page, "files");
  await node(page, "Roadmap").click();
  await entry(page, "Ideas").click({ button: "right" });
  await fromMenu(page, "delete");
  await expect(page.locator("dialog")).toContainText("Delete this note?");
  await page.locator('dialog [data-action="confirm"]').click();
  await expect(entry(page, "Ideas")).toHaveCount(0);
  expect(await names(page)).toEqual(["Milestones", "plan.txt"]);
  expect(realProblems(problems)).toEqual([]);
});

test("Files shows intermediate progress on a slow upload", async ({ page }) => {
  await openFiles(page, await createUser(servers, "slow"));
  await newFolder(page, "Photos");
  await entry(page, "Photos").dblclick();
  await expect(page.locator(".files-empty")).toBeVisible();

  const network = await page.context().newCDPSession(page);
  await network.send("Network.enable");
  await network.send("Network.emulateNetworkConditions", {
    offline: false,
    latency: 0,
    downloadThroughput: -1,
    uploadThroughput: 512 * 1024,
  });
  await upload(page, page.locator("[data-action=upload]:visible"), [
    { name: "large.bin", mimeType: "application/octet-stream", buffer: Buffer.alloc(2 * 1024 * 1024) },
  ]);
  const status = page.locator(".files-status .wave-upload-status");
  await expect(status).toContainText(/large\.bin[1-9]\d?%/);
  await expect(entry(page, "large.bin")).toBeVisible({ timeout: 20_000 });
  await expect(status).toHaveCount(0);
});

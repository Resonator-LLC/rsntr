// The Notes tree in Chromium against the real server: notes in notes, a
// note under a note, folds that outlive a switch and a reload, moving by
// keys and by dragging, the filter, opening a note and the link to it.

import { type Locator, type Page, expect, test } from "@playwright/test";

import { type User, createUser, shoot, signIn, watchProblems } from "./support/app";
import { addNote, hash, itemText, noteNode, noteShape, realProblems, switchTo } from "./support/planner";
import { TestServers } from "./support/servers";

test.describe.configure({ mode: "serial" });

let servers: TestServers;

test.beforeAll(async () => {
  servers = await TestServers.start();
});
test.afterAll(async () => {
  await servers?.stop();
});

async function openNotes(page: Page, user: User): Promise<void> {
  await page.goto(servers.baseUrl);
  await signIn(page, user);
  await switchTo(page, "notes");
  await expect(page.locator(".notes-view")).toBeVisible();
  await expect(page.getByText("Opening...")).toHaveCount(0);
}

const saved = (page: Page) => expect(page.locator(".topbar-saved.is-saved")).toBeVisible({ timeout: 15_000 });

/** Drags a note with the mouse onto a part of another: 0 is its top edge, 1 its bottom. */
async function drag(page: Page, from: Locator, to: Locator, at: number): Promise<void> {
  const a = (await from.locator(".notes-row").boundingBox())!;
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(a.x + a.width / 2 + 12, a.y + a.height / 2 + 12, { steps: 3 });
  await expect(page.locator(".notes.is-dragging")).toHaveCount(1);
  const b = (await to.boundingBox())!;
  await page.mouse.move(b.x + b.width / 2, b.y + b.height * at, { steps: 6 });
  await page.mouse.up();
  await expect(page.locator(".notes.is-dragging")).toHaveCount(0);
}

test("a tree: nested notes, a note under a note, folds kept, opened by its link", async ({ page }) => {
  const problems = watchProblems(page);
  await openNotes(page, await createUser(servers, "tree"));
  expect(hash(page)).toBe("#~notes");
  await expect(page.locator(".switcher-top .switcher-item.is-current")).toHaveText("Notes");
  await expect(page.getByText("No notes yet.")).toBeVisible();

  await addNote(page, "Home");
  await addNote(page, "Work", "Home");
  await addNote(page, "Plan", "Work");
  await addNote(page, "Garden", "Home");
  expect(await noteShape(page)).toEqual(["1 Home", "2 Garden", "2 Work", "3 Plan"]);
  // The lines: Plan has the rail of Home's branch and its own elbow, the last of its siblings.
  await expect(noteNode(page, "Plan").locator(".pl-rail")).toHaveCount(2);
  await expect(noteNode(page, "Plan").locator(".pl-elbow.is-last")).toHaveCount(1);
  await expect(noteNode(page, "Garden").locator(".pl-elbow")).not.toHaveClass(/is-last/);
  await expect(noteNode(page, "Home")).toHaveAttribute("aria-expanded", "true");
  await expect(noteNode(page, "Plan")).not.toHaveAttribute("aria-expanded");
  await shoot(page, "notes-tree-wide");

  // Fold Work: Plan goes, a count stays; it outlives a switch and a reload.
  await noteNode(page, "Work").locator(".notes-fold").click();
  await expect(noteNode(page, "Work")).toHaveAttribute("aria-expanded", "false");
  await expect(noteNode(page, "Plan")).toHaveCount(0);
  await expect(noteNode(page, "Work").locator(".notes-count")).toHaveAttribute("data-count", "1");
  await switchTo(page, "agenda");
  await switchTo(page, "notes");
  await expect(noteNode(page, "Work")).toHaveAttribute("aria-expanded", "false");
  await expect(noteNode(page, "Plan")).toHaveCount(0);
  await saved(page);
  await page.reload();
  await expect(noteNode(page, "Work")).toHaveAttribute("aria-expanded", "false");
  await noteNode(page, "Work").locator(".notes-fold").click();
  await expect(noteNode(page, "Plan")).toBeVisible();

  // Open a note: the item beside the tree, the link names it, a reload keeps it.
  await noteNode(page, "Work").locator(".notes-row").click();
  expect(hash(page)).toMatch(/^#~notes:example\.com\/w\+/);
  await expect(itemText(page)).toContainText("Work");
  await expect(noteNode(page, "Work")).toHaveAttribute("aria-selected", "true");
  await expect(page.locator(".pl-view")).toBeVisible();
  const link = hash(page);
  await page.reload();
  expect(hash(page)).toBe(link);
  await expect(itemText(page)).toContainText("Work");
  await expect(noteNode(page, "Work")).toHaveAttribute("aria-selected", "true");
  await page.locator("[data-action=done]").click();
  expect(hash(page)).toBe("#~notes");
  await expect(itemText(page)).toHaveCount(0);
  expect(realProblems(problems)).toEqual([]);
});

test("moving notes by keys: up, down, in, out; arrows go through the tree", async ({ page }) => {
  await openNotes(page, await createUser(servers, "keys"));
  await addNote(page, "Alpha");
  await addNote(page, "Beta");
  await addNote(page, "Gamma");
  // Newest first.
  expect(await noteShape(page)).toEqual(["1 Gamma", "1 Beta", "1 Alpha"]);

  // One tab stop: the tree; arrows move the focus.
  await noteNode(page, "Gamma").focus();
  await page.keyboard.press("ArrowDown");
  await expect(noteNode(page, "Beta")).toBeFocused();
  await expect(noteNode(page, "Beta")).toHaveAttribute("tabindex", "0");
  await expect(noteNode(page, "Gamma")).toHaveAttribute("tabindex", "-1");

  await page.keyboard.press("Alt+ArrowUp");
  await expect.poll(() => noteShape(page)).toEqual(["1 Beta", "1 Gamma", "1 Alpha"]);
  await expect(noteNode(page, "Beta")).toBeFocused();
  await page.keyboard.press("Alt+ArrowDown");
  await page.keyboard.press("Alt+ArrowDown");
  await expect.poll(() => noteShape(page)).toEqual(["1 Gamma", "1 Alpha", "1 Beta"]);
  // In: under the one above. Out: after its parent.
  await page.keyboard.press("Alt+ArrowRight");
  await expect.poll(() => noteShape(page)).toEqual(["1 Gamma", "1 Alpha", "2 Beta"]);
  await expect(noteNode(page, "Beta")).toBeFocused();
  // Gamma is first: nothing above it to go under.
  await noteNode(page, "Gamma").focus();
  await page.keyboard.press("Alt+ArrowRight");
  await page.keyboard.press("Alt+ArrowDown");
  await expect.poll(() => noteShape(page)).toEqual(["1 Alpha", "2 Beta", "1 Gamma"]);
  await expect(noteNode(page, "Gamma")).toBeFocused();
  await page.keyboard.press("Alt+ArrowRight");
  await expect.poll(() => noteShape(page)).toEqual(["1 Alpha", "2 Beta", "2 Gamma"]);
  await expect(page.locator("[role=status]", { hasText: "Gamma is now under Alpha" })).toHaveCount(1);
  await page.keyboard.press("Alt+ArrowLeft");
  await expect.poll(() => noteShape(page)).toEqual(["1 Alpha", "2 Beta", "1 Gamma"]);

  // Left folds, then goes to the parent; right unfolds.
  await noteNode(page, "Beta").focus();
  await page.keyboard.press("ArrowLeft");
  await expect(noteNode(page, "Alpha")).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await expect(noteNode(page, "Alpha")).toHaveAttribute("aria-expanded", "false");
  await expect(noteNode(page, "Beta")).toHaveCount(0);
  await page.keyboard.press("ArrowRight");
  await expect(noteNode(page, "Beta")).toBeVisible();

  // Enter opens.
  await page.keyboard.press("Enter");
  await expect(itemText(page)).toContainText("Alpha");
  expect(hash(page)).toMatch(/^#~notes:example\.com\/w\+/);
  await page.locator("[data-action=done]").click();

  // The order is kept by the server.
  await saved(page);
  await page.reload();
  await expect.poll(() => noteShape(page)).toEqual(["1 Alpha", "2 Beta", "1 Gamma"]);
});

test("moving notes by dragging: into, before, after, to the top", async ({ page }) => {
  await openNotes(page, await createUser(servers, "drag"));
  await addNote(page, "One");
  await addNote(page, "Two");
  await addNote(page, "Three");
  expect(await noteShape(page)).toEqual(["1 Three", "1 Two", "1 One"]);

  // Into the middle of One.
  await drag(page, noteNode(page, "Three"), noteNode(page, "One"), 0.5);
  await expect.poll(() => noteShape(page)).toEqual(["1 Two", "1 One", "2 Three"]);
  // The drop opened nothing.
  expect(hash(page)).toBe("#~notes");
  // Before Two: the top edge.
  await drag(page, noteNode(page, "One"), noteNode(page, "Two"), 0.1);
  await expect.poll(() => noteShape(page)).toEqual(["1 One", "2 Three", "1 Two"]);
  // After Three, under One.
  await drag(page, noteNode(page, "Two"), noteNode(page, "Three"), 0.9);
  await expect.poll(() => noteShape(page)).toEqual(["1 One", "2 Three", "2 Two"]);
  // A note can not go into what sits under it: nothing changes.
  await drag(page, noteNode(page, "One"), noteNode(page, "Two"), 0.5);
  await expect.poll(() => noteShape(page)).toEqual(["1 One", "2 Three", "2 Two"]);

  // To the top, by the box at the foot of the window.
  const row = (await noteNode(page, "Two").locator(".notes-row").boundingBox())!;
  await page.mouse.move(row.x + row.width / 2, row.y + row.height / 2);
  await page.mouse.down();
  await page.mouse.move(row.x + row.width / 2 + 12, row.y + row.height / 2 + 12, { steps: 3 });
  const top = page.locator(".notes-top");
  await expect(top).toBeVisible();
  const box = (await top.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 6 });
  await expect(top).toHaveClass(/is-over/);
  await page.mouse.up();
  await expect.poll(() => noteShape(page)).toEqual(["1 Two", "1 One", "2 Three"]);
  await expect(top).toHaveCount(0);

  await saved(page);
  await page.reload();
  await expect.poll(() => noteShape(page)).toEqual(["1 Two", "1 One", "2 Three"]);
});

test("the filter: what matches, flat; empty again, the tree", async ({ page }) => {
  await openNotes(page, await createUser(servers, "filter"));
  await addNote(page, "Recipes");
  await addNote(page, "Bread", "Recipes");
  await addNote(page, "Books");
  const filter = page.locator(".notes-head input[type=search]");
  await filter.fill("bread");
  await expect(page.getByRole("tree")).toHaveCount(0);
  const found = page.getByRole("list", { name: "Found notes" });
  await expect(found.locator(".pl-row")).toHaveCount(1);
  await expect(found.locator(".pl-row")).toContainText("Bread");
  await filter.fill("nothing like this");
  await expect(page.getByText("Nothing found.")).toBeVisible();
  // The words are the planner's: the Agenda filters by them too.
  await switchTo(page, "agenda");
  await expect(page.locator(".agenda-head input[type=search]")).toHaveValue("nothing like this");
  await switchTo(page, "notes");
  await page.locator(".notes-head input[type=search]").fill("");
  expect(await noteShape(page)).toEqual(["1 Books", "1 Recipes", "2 Bread"]);
  // A found note opens like any other.
  await page.locator(".notes-head input[type=search]").fill("books");
  await page.getByRole("list", { name: "Found notes" }).locator(".pl-row").click();
  await expect(itemText(page)).toContainText("Books");
  expect(hash(page)).toMatch(/^#~notes:example\.com\/w\+/);
});

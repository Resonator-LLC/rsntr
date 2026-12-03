// The Notes tree at phone width (the phone projects: Chromium and WebKit):
// the tree or the note, one at a time; a note under a note; folds kept;
// a finger that holds a note drags it, a finger that swipes does not; the
// item editor moves a note too; nothing is wider than the screen.

import { type Page, expect, test } from "@playwright/test";

import { type User, createUser, shoot, signIn, watchProblems } from "./support/app";
import {
  addNote,
  editor,
  hash,
  itemText,
  noSidewaysScroll,
  noteNode,
  noteShape,
  realProblems,
  switchTo,
} from "./support/planner";
import { TestServers } from "./support/servers";

test.describe.configure({ mode: "serial" });

let servers: TestServers;

test.beforeAll(async () => {
  servers = await TestServers.start();
});
test.afterAll(async () => {
  await servers?.stop();
});

const tabBar = (page: Page) => page.locator(".switcher-bottom");

async function openNotes(page: Page, user: User): Promise<void> {
  await page.goto(servers.baseUrl);
  await signIn(page, user);
  await expect(tabBar(page)).toBeVisible();
  await switchTo(page, "notes");
  await expect(page.locator(".notes-view")).toBeVisible();
  await expect(page.getByText("Opening...")).toHaveCount(0);
}

test("notes on a phone: nested, a note under a note, folded, opened over the tree, back", async ({ page }, testInfo) => {
  const problems = watchProblems(page);
  await openNotes(page, await createUser(servers, "phone"));
  await addNote(page, "Home");
  await addNote(page, "Work", "Home");
  await addNote(page, "Plan", "Work");
  expect(await noteShape(page)).toEqual(["1 Home", "2 Work", "3 Plan"]);
  await noSidewaysScroll(page);
  // Cards tall enough for a finger; the add button shows without a hover.
  expect((await noteNode(page, "Plan").locator(".notes-row").boundingBox())!.height).toBeGreaterThanOrEqual(40);
  await expect(noteNode(page, "Plan").locator(".notes-add")).toBeVisible();
  await shoot(page, `notes-phone-tree-${testInfo.project.name}`);

  // Fold, switch away and back.
  await noteNode(page, "Work").locator(".notes-fold").click();
  await expect(noteNode(page, "Plan")).toHaveCount(0);
  await switchTo(page, "agenda");
  await switchTo(page, "notes");
  await expect(noteNode(page, "Work")).toHaveAttribute("aria-expanded", "false");
  await noteNode(page, "Work").locator(".notes-fold").click();

  // A tap opens the note over the tree; the tab bar makes way.
  await noteNode(page, "Plan").locator(".notes-row").click();
  await expect(itemText(page)).toContainText("Plan");
  await expect(page.locator(".pl-view")).toBeHidden();
  await expect(tabBar(page)).toBeHidden();
  expect(hash(page)).toMatch(/^#~notes:example\.com\/w\+/);
  await noSidewaysScroll(page);

  // The editor moves it too: to the top level.
  await editor(page).getByLabel("Under which note").selectOption("");
  await page.locator(".pl-editor-back").click();
  expect(hash(page)).toBe("#~notes");
  await expect(tabBar(page)).toBeVisible();
  await expect.poll(() => noteShape(page)).toEqual(["1 Plan", "1 Home", "2 Work"]);
  expect(realProblems(problems)).toEqual([]);
});

test("a finger: a hold drags a note, a swipe does not", async ({ page, browserName }) => {
  // Touches are sent through the Chrome DevTools protocol.
  test.skip(browserName !== "chromium", "touch is driven by CDP in Chromium only");
  await openNotes(page, await createUser(servers, "finger"));
  await addNote(page, "One");
  await addNote(page, "Two");
  expect(await noteShape(page)).toEqual(["1 Two", "1 One"]);

  // The top bar changes its height while the notes are saved: wait until the tree stands still.
  let last = -1;
  await expect
    .poll(
      async () => {
        const y = (await noteNode(page, "One").boundingBox())!.y;
        const same = y === last;
        last = y;
        return same;
      },
      { intervals: [500] },
    )
    .toBe(true);
  const cdp = await page.context().newCDPSession(page);
  const touch = async (type: "touchStart" | "touchMove" | "touchEnd", x: number, y: number) =>
    cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x, y }] });
  const from = (await noteNode(page, "Two").locator(".notes-row").boundingBox())!;
  const to = (await noteNode(page, "One").boundingBox())!;
  const x = from.x + from.width / 2;
  const y = from.y + from.height / 2;

  // A swipe at once: no drag.
  await touch("touchStart", x, y);
  for (let i = 1; i <= 6; i++) {
    await touch("touchMove", x, y + i * 10);
  }
  await expect(page.locator(".notes.is-dragging")).toHaveCount(0);
  await touch("touchEnd", x, y + 60);
  expect(await noteShape(page)).toEqual(["1 Two", "1 One"]);
  expect(hash(page)).toBe("#~notes");

  // A hold, then a move into One.
  await touch("touchStart", x, y);
  await expect(page.locator(".notes.is-dragging")).toHaveCount(1);
  const steps = 8;
  for (let i = 1; i <= steps; i++) {
    await touch("touchMove", x, y + ((to.y + to.height / 2 - y) * i) / steps);
  }
  await expect(noteNode(page, "One")).toHaveClass(/is-inside/);
  await touch("touchEnd", x, to.y + to.height / 2);
  await expect.poll(() => noteShape(page)).toEqual(["1 One", "2 Two"]);
  // The drop opened nothing.
  expect(hash(page)).toBe("#~notes");
  await expect(itemText(page)).toHaveCount(0);
});

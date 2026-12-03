// What the planner specs share: finding the parts of the Agenda and of the
// item editor, and dates in the page's own time zone.

import { type Locator, type Page, expect } from "@playwright/test";

export const hash = (page: Page): string => decodeURIComponent(new URL(page.url()).hash);

/** Goes to a projection with the switcher: the top bar when wide, the tab bar on a phone. */
export async function switchTo(page: Page, id: string): Promise<void> {
  await page.locator(`.switcher-item[data-projection=${id}]:visible`).click();
  await expect(page.locator(`.switcher-item[data-projection=${id}].is-current:visible`)).toHaveCount(1);
}

export const section = (page: Page, name: "events" | "todos" | "unread"): Locator =>
  page.locator(`.agenda-section[data-section=${name}]`);

export const editor = (page: Page): Locator => page.locator(".pl-editor");

/** The text of the open item: the blip editor. */
export const itemText = (page: Page): Locator => page.locator(".pl-text-host .doc[contenteditable=true]");

/** Makes a new item with the top bar's button and types its text. */
export async function newItem(page: Page, text: string): Promise<void> {
  await page.locator("[data-action=new-item]:visible").click();
  await expect(itemText(page)).toBeVisible();
  await itemText(page).click();
  await page.keyboard.type(text);
}

/** A day and a time some minutes from now, as the page's clock and zone have them. */
export async function wallIn(page: Page, minutes: number): Promise<{ day: string; time: string }> {
  return page.evaluate((m) => {
    const d = new Date(Date.now() + m * 60_000);
    const two = (n: number): string => String(n).padStart(2, "0");
    return {
      day: `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`,
      time: `${two(d.getHours())}:${two(d.getMinutes())}`,
    };
  }, minutes);
}

/** Fills a date and time field pair of the editor and leaves it. */
export async function setDate(page: Page, label: string, day: string, time: string): Promise<void> {
  const date = editor(page).getByLabel(label, { exact: true });
  await date.fill(day);
  await date.press("Enter");
  if (time !== "") {
    const field = editor(page).getByLabel(label === "Date" ? "Time" : `${label}, time`, { exact: true });
    await field.fill(time);
    await field.press("Enter");
  }
}

/**
 * The problems that are none: the planner asks for the account's own data
 * of each item's wave, and the server refuses (403) where there is none
 * yet; WebKit does not know a viewport key; and for a screenshot
 * Playwright injects a stylesheet, which the CSP refuses.
 */
export const realProblems = (problems: readonly string[]): string[] =>
  problems.filter(
    (p) =>
      !/^http 403 \/fetch\/.+\/user\+/.test(p) &&
      !p.includes("interactive-widget") &&
      !p.includes("Refused to apply a stylesheet"),
  );

/** Nothing is wider than the screen. */
export async function noSidewaysScroll(page: Page): Promise<void> {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
}

/** A note of the Notes tree, by its title. */
export const noteNode = (page: Page, title: string): Locator =>
  page
    .getByRole("tree", { name: "Notes" })
    .getByRole("treeitem")
    .filter({ has: page.locator(".notes-title", { hasText: new RegExp(`^${title}$`) }) });

/** The tree as it shows: "level title" for each note, in order. */
export const noteShape = (page: Page): Promise<string[]> =>
  page
    .locator(".notes [role=treeitem]")
    .evaluateAll((nodes) =>
      nodes.map((n) => `${n.getAttribute("aria-level")} ${n.querySelector(".notes-title")?.textContent ?? ""}`),
    );

/**
 * Makes a note in the Notes tree, at the top or under another, writes its
 * text and closes it again.
 */
export async function addNote(page: Page, text: string, under?: string): Promise<void> {
  if (under === undefined) {
    await page.locator("[data-action=new-item]:visible").click();
  } else {
    await noteNode(page, under).hover();
    await noteNode(page, under).locator(".notes-add").click();
  }
  await expect(itemText(page)).toBeVisible();
  await itemText(page).click();
  await page.keyboard.type(text);
  await page.locator("[data-action=done]").click();
  await expect(noteNode(page, text)).toBeVisible();
}

/**
 * Shows a span of the Calendar ("week", "month"): by its button where the
 * top bar has room for the buttons, else by the menu.
 */
export async function showSpan(page: Page, span: string): Promise<void> {
  const button = page.locator(`.calendar-span[data-span=${span}]`);
  if (await button.isVisible()) {
    await button.click();
  } else {
    await page.locator(".calendar-span-select").selectOption(span);
  }
}

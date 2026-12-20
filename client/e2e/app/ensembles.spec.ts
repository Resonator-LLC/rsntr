// Ensembles: a saved query plus a label of its own, shown as pills over the
// wave list. Waves get the label by dragging the pill onto them, or from their menu.
// Several can be on at once; the row holds the pinned ones and those that
// are on, and the picker ("Manage ensembles") has them all.

import AxeBuilder from "@axe-core/playwright";
import { type Page, expect, test } from "@playwright/test";

import { createUser, shoot, signedInPage } from "./support/app";
import { TestServers } from "./support/servers";

let servers: TestServers;
test.beforeAll(async () => {
  servers = await TestServers.start();
});
test.afterAll(async () => {
  await servers?.stop();
});

/** What axe finds against WCAG 2.2 AA in a part of the page, in light and in dark. */
async function violations(page: Page, part: string): Promise<string[]> {
  const found: string[] = [];
  for (const colorScheme of ["dark", "light"] as const) {
    await page.emulateMedia({ colorScheme });
    const result = await new AxeBuilder({ page })
      .include(part)
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"])
      .analyze();
    found.push(
      ...result.violations.map(
        (v) => `${colorScheme} ${v.id} (${v.impact}): ${v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join(", ")}`,
      ),
    );
  }
  return found;
}

async function newWave(page: Page, title: string, body: string): Promise<string> {
  await page.locator("[data-action=new-wave]").click();
  const editing = page.locator(".blip-editing .doc[contenteditable=true]");
  await expect(editing).toBeFocused();
  await page.keyboard.type(title);
  await page.keyboard.press("Enter");
  await page.keyboard.type(body);
  await page.locator(".edit-done").click();
  await expect(editing).toHaveCount(0);
  return decodeURIComponent(new URL(page.url()).hash.slice(1));
}

async function startEnsemble(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Manage ensembles" }).click();
  await page.getByRole("button", { name: "New ensemble" }).click();
  await expect(page.locator("dialog.ens-picker .ens-editor")).toBeVisible();
}

async function finishManaging(page: Page): Promise<void> {
  await page.getByRole("dialog", { name: "Manage ensembles" }).getByRole("button", { name: "Done", exact: true }).click();
}

test("unread badges follow the folder and ignore other filters", async ({ browser }) => {
  const reader = await createUser(servers, "reader");
  const { page, context, problems } = await signedInPage(browser, servers, reader);
  const author = await signedInPage(browser, servers, await createUser(servers, "writer"));
  const share = async (title: string) => {
    await newWave(author.page, title, "Details");
    await author.page.locator(".wave-add-participant").click();
    await author.page.locator("#wave-add-participant-input").fill(reader.address);
    await author.page.locator("#wave-add-participant-input").press("Enter");
    await expect(author.page.locator(`.wave-participant[data-participant="${reader.address}"]`)).toBeVisible();
  };
  for (const [name, query] of [["Work", "project"], ["Finished", "finished"], ["Personal", ""]] as const) {
    await startEnsemble(page);
    const editor = page.locator(".ens-editor");
    await editor.getByLabel("Name").fill(name);
    await editor.getByLabel("Query").fill(query);
    await editor.getByRole("button", { name: "Create" }).click();
    await finishManaging(page);
  }
  const pill = (name: string) => page.locator(".ens-pill", { hasText: name });
  const badge = (name: string) => pill(name).locator(".ens-unread");
  await share("Project draft");
  await share("Project finished");
  await expect(badge("Work")).toHaveText("2", { timeout: 15_000 });
  await author.page.locator(".reply-box").click();
  await expect(author.page.locator(".blip-editing .doc[contenteditable=true]")).toBeFocused();
  await author.page.keyboard.type("A reply");
  await author.page.keyboard.press("Shift+Enter");
  await expect(badge("Work")).toHaveText("3", { timeout: 15_000 });
  await pill("Finished").click();
  await expect(page.locator(".digest")).toHaveCount(1);
  await expect(pill("Finished")).toHaveAccessibleName("Finished 2 unread, excluded");
  await expect(badge("Finished")).toHaveCSS("text-decoration-line", "none");
  await expect(badge("Work")).toHaveText("3");
  await expect(badge("Personal")).toHaveCount(0);
  await pill("Personal").dragTo(page.locator(".digest"));
  await expect(badge("Personal")).toHaveText("1", { timeout: 15_000 });
  await page.locator(".ens-all").click();
  const finished = page.locator(".ens-picker-toggle", { hasText: "Finished" });
  await expect(finished.locator(".ens-unread")).toHaveText("2");
  await finishManaging(page);
  await shoot(page, "ensembles-unread");
  expect(await violations(page, ".ens-row")).toEqual([]);
  await page.locator(".digest-more").click();
  await page.locator('[role=menu] [data-action="archive"]').click();
  await expect(badge("Work")).toHaveText("2", { timeout: 15_000 });
  await expect(badge("Personal")).toHaveCount(0);
  await page.locator(".search-folder", { hasText: "Archive" }).click();
  await expect(badge("Work")).toHaveText("1");
  await expect(badge("Finished")).toHaveCount(0);
  await page.locator(".digest-link").click();
  await expect(badge("Work")).toHaveCount(0, { timeout: 15_000 });
  await expect(badge("Personal")).toHaveCount(0);
  expect(problems).toEqual([]);
  await author.context.close();
  await context.close();
});

test("an ensemble lists its query's waves and the waves it was dragged onto, and stays", async ({ browser }) => {
  const user = await createUser(servers, "ens");
  const { context, page, problems } = await signedInPage(browser, servers, user);
  const relay = await newWave(page, "Relay load", "The relay is busy.");
  const lease = await newWave(page, "Office lease", "Sign by Friday.");
  const notes = await newWave(page, "Notes", "Nothing to see.");
  const digest = (waveId: string) => page.locator(`.digest[data-wave-id="${waveId}"]`);
  await expect(digest(notes)).toBeVisible({ timeout: 15_000 });

  // Make one with a query; the editor counts its waves.
  await startEnsemble(page);
  await page.locator(".ens-editor").getByLabel("Name").fill("Relay");
  await page.locator(".ens-editor").getByLabel("Query").fill("relay");
  await expect(page.locator(".ens-check")).toHaveText("1 wave in inbox", { timeout: 15_000 });
  // SQL queries work, but the editor does not say so.
  await expect(page.locator(".ens-hint")).toContainText("OR work.");
  await expect(page.locator(".ens-hint")).not.toContainText(/SQL|SELECT/);
  await shoot(page, "ensembles-editor");
  await page.locator(".ens-editor").getByRole("button", { name: "Create" }).click();
  await finishManaging(page);
  const pill = page.locator(".ens-pill", { hasText: "Relay" });
  await expect(pill).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".digest")).toHaveCount(1, { timeout: 15_000 });
  await expect(digest(relay)).toBeVisible();

  // Exclude the query, then clear the filter and drag the pill onto a wave.
  await pill.press("Space");
  await expect(pill).toHaveAccessibleName("Relay, excluded");
  await expect(pill.locator(".ens-name")).toHaveCSS("text-decoration-line", "line-through");
  await expect(digest(relay)).toHaveCount(0);
  await expect(page.locator(".search-range")).toHaveText("1-2 of 2");
  await pill.click();
  await expect(digest(lease)).toBeVisible({ timeout: 15_000 });
  await pill.dragTo(digest(lease));
  await expect(page.locator(".toast")).toContainText("Added to Relay");
  await expect(digest(lease).locator(".ens-chip")).toHaveText(/Relay/, { timeout: 15_000 });
  await pill.click();
  await expect(page.locator(".digest")).toHaveCount(2, { timeout: 15_000 });
  await shoot(page, "ensembles-list");

  // The ensemble is kept in the settings wave: it is there after a reload,
  // still on, and that wave is not in the list.
  await page.reload();
  await expect(page.locator(".ens-pill", { hasText: "Relay" })).toHaveAttribute("aria-pressed", "true", {
    timeout: 15_000,
  });
  await expect(page.locator(".digest")).toHaveCount(2, { timeout: 15_000 });
  // Exclude both the query match and the manually labelled wave.
  await pill.click();
  await expect(page.locator(".digest")).toHaveCount(1);
  await expect(digest(notes)).toBeVisible();
  await page.reload();
  await expect(pill).toHaveAttribute("data-state", "excluded");
  await expect(page.locator(".digest")).toHaveCount(1);
  await expect(digest(notes)).toBeVisible();
  await pill.click();
  await expect(page.locator(".digest")).toHaveCount(3, { timeout: 15_000 });

  // From the menu (as on a touch screen): take the lease wave out again.
  await digest(lease).locator(".digest-more").click();
  await page.locator('[role=menu] [data-action="ensemble"]').click();
  await expect(page.locator(".toast")).toContainText("Taken out of Relay");
  await expect(digest(lease).locator(".ens-chip")).toHaveCount(0, { timeout: 15_000 });

  // An SQL query, with its error shown while it is wrong.
  await startEnsemble(page);
  await page.locator(".ens-editor").getByLabel("Name").fill("SQL");
  await page.locator(".ens-editor").getByLabel("Query").fill("SELECT nope FROM waves");
  await expect(page.locator(".ens-check")).toContainText("no such column", { timeout: 15_000 });
  await page
    .locator(".ens-editor")
    .getByLabel("Query")
    .fill("SELECT wave_id FROM texts WHERE texts MATCH 'friday'");
  await expect(page.locator(".ens-check")).toHaveText("1 wave in inbox", { timeout: 15_000 });
  await page.locator(".ens-editor").getByRole("button", { name: "Create" }).click();
  await finishManaging(page);
  await expect(page.locator(".digest")).toHaveCount(1, { timeout: 15_000 });
  await expect(digest(lease)).toBeVisible();

  await page.locator(".ens-pill", { hasText: "SQL" }).click();
  await expect(page.locator(".digest")).toHaveCount(2);
  await expect(digest(lease)).toHaveCount(0);

  // Delete, with Undo.
  await page.locator(".ens-all").click();
  await page.getByRole("button", { name: "Edit SQL" }).click();
  await page.locator(".ens-editor").getByRole("button", { name: "Delete" }).click();
  await expect(page.locator(".ens-pill", { hasText: "SQL" })).toHaveCount(0);
  await page.locator('.toast [data-action="undo"]').click();
  await expect(page.locator(".ens-pill", { hasText: "SQL" })).toBeVisible();

  expect(problems).toEqual([]);
  await context.close();
});

test("exclusion wins over inclusion and follows the selected folder", async ({ browser }) => {
  const { context, page } = await signedInPage(browser, servers, await createUser(servers, "overlap"));
  const both = await newWave(page, "Project finished", "Final review");
  const open = await newWave(page, "Project draft", "First review");
  await newWave(page, "Other", "Outside");
  for (const [name, query] of [["Work", "project"], ["Done", "finished OR title:other"]] as const) {
    await startEnsemble(page);
    await page.locator(".ens-editor").getByLabel("Name").fill(name);
    await page.locator(".ens-editor").getByLabel("Query").fill(query);
    await page.locator(".ens-editor").getByRole("button", { name: "Create" }).click();
    await finishManaging(page);
  }
  await expect(page.locator(".digest")).toHaveCount(3);
  const done = page.locator(".ens-pill", { hasText: "Done" });
  await done.click();
  await expect(page.locator(".digest")).toHaveCount(1);
  await expect(page.locator(".digest")).toHaveAttribute("data-wave-id", open);
  await expect(page.locator(`.digest[data-wave-id="${both}"]`)).toHaveCount(0);
  await page.locator(".search-folder", { hasText: "Archive" }).click();
  await expect(page.locator(".search-range")).toHaveText("No waves");
  await page.locator(".search-folder", { hasText: "Inbox" }).click();
  await expect(page.locator(".digest")).toHaveCount(1);
  await expect(done).toHaveAttribute("data-state", "excluded");
  await shoot(page, "ensembles-excluded");
  expect(await violations(page, ".ens-row")).toEqual([]);
  await page.locator(".ens-clear").click();
  await expect(page.locator(".digest")).toHaveCount(3);
  await expect(done).toHaveAttribute("data-state", "neutral");
  await context.close();
});

test("another device can change or remove an excluded ensemble", async ({ browser }) => {
  const account = await createUser(servers, "two_devices");
  const { page, context } = await signedInPage(browser, servers, account);
  await newWave(page, "Alpha", "One");
  await newWave(page, "Beta", "Two");
  await startEnsemble(page);
  await page.locator(".ens-editor").getByLabel("Name").fill("Filter");
  await page.locator(".ens-editor").getByLabel("Query").fill("alpha");
  await page.locator(".ens-editor").getByRole("button", { name: "Create" }).click();
  await finishManaging(page);
  const pill = page.locator(".ens-pill", { hasText: "Filter" });
  await expect(pill).toHaveAttribute("data-state", "included");
  await pill.click();
  const titles = page.locator(".digest-title");
  await expect(titles).toHaveText(["Beta"]);
  await expect(page.locator(".topbar-saved.is-saved")).toBeVisible();

  const other = await signedInPage(browser, servers, account);
  const remote = other.page;
  await remote.locator(".ens-pill", { hasText: "Filter" }).click();
  await remote.locator(".ens-all").click();
  await remote.getByRole("button", { name: "Edit Filter" }).click();
  await remote.locator(".ens-editor").getByLabel("Query").fill("beta");
  await remote.locator(".ens-editor").getByRole("button", { name: "Save" }).click();
  await expect(titles).toHaveText(["Alpha"]);
  await expect(pill).toHaveAttribute("data-state", "excluded");
  await remote.getByRole("button", { name: "Edit Filter" }).click();
  await remote.locator(".ens-editor").getByRole("button", { name: "Delete" }).click();
  await expect(pill).toHaveCount(0);
  await expect(titles).toHaveCount(2);
  await other.context.close();
  await context.close();
});

test("tens of ensembles: several on at once, a row that does not run off, and a picker to find one", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const user = await createUser(servers, "many");
  const { context, page, problems } = await signedInPage(browser, servers, user);
  const alpha = await newWave(page, "Alpha one", "First.");
  const beta = await newWave(page, "Beta two", "Second.");
  const gamma = await newWave(page, "Gamma three", "Third.");
  const digest = (waveId: string) => page.locator(`.digest[data-wave-id="${waveId}"]`);
  await expect(digest(gamma)).toBeVisible({ timeout: 15_000 });
  const pill = (name: string) => page.locator(".ens-row .ens-pill", { hasText: name });
  const create = async (name: string, query: string): Promise<void> => {
    await startEnsemble(page);
    await page.locator(".ens-editor").getByLabel("Name").fill(name);
    await page.locator(".ens-editor").getByLabel("Query").fill(query);
    await page.locator(".ens-editor").getByRole("button", { name: "Create" }).click();
    await finishManaging(page);
    await expect(pill(name)).toHaveAttribute("aria-pressed", "true");
  };

  // Two on at once list the waves of either.
  await create("Alpha", "alpha");
  await expect(page.locator(".digest")).toHaveCount(1, { timeout: 15_000 });
  await create("Beta", "beta");
  await expect(page.locator(".digest")).toHaveCount(2, { timeout: 15_000 });
  await expect(digest(alpha)).toBeVisible();
  await expect(digest(beta)).toBeVisible();
  for (let i = 1; i <= 22; i++) {
    await create(`Topic ${String(i).padStart(2, "0")}`, "");
  }
  await expect(page.locator(".digest")).toHaveCount(2, { timeout: 15_000 });

  // 24 pills, all on: the row wraps and nothing is off to the right. It
  // folds to two lines, so that the list keeps its place; "More" opens it.
  const row = page.locator(".ens-row");
  const inSight = async (name: string): Promise<boolean> => {
    const frame = (await row.boundingBox())!;
    const box = (await pill(name).boundingBox())!;
    return box.x + box.width <= frame.x + frame.width + 1 && box.y + box.height <= frame.y + frame.height + 1;
  };
  expect(await row.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  const folded = (await row.boundingBox())!.height;
  expect(folded).toBeLessThan(90);
  expect(await inSight("Alpha")).toBe(true);
  expect(await inSight("Topic 22")).toBe(false);
  // No part of a third line shows under the fold.
  const edge = (await row.boundingBox())!;
  for (const box of await page.locator(".ens-row .ens-pill").evaluateAll((els) =>
    els.map((el) => el.getBoundingClientRect()).map((r) => ({ top: r.top, bottom: r.bottom })),
  )) {
    expect(box.top >= edge.y + edge.height - 1 || box.bottom <= edge.y + edge.height).toBe(true);
  }
  await shoot(page, "ensembles-many");
  // "More" tells that ensembles under the fold are on.
  const more = page.locator(".ens-more");
  await expect(more).toHaveAttribute("aria-expanded", "false");
  const hiddenOn = Number(await more.locator(".ens-more-on").evaluate((el) => el.firstChild?.textContent));
  expect(hiddenOn).toBeGreaterThan(10);
  await more.click();
  await expect(more).toHaveText("Less");
  expect(await inSight("Topic 22")).toBe(true);
  expect(await row.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await shoot(page, "ensembles-many-open");
  expect(await violations(page, ".ens-row")).toEqual([]);

  // Switching a pill moves no pill: each stays where it was.
  const places = (): Promise<string[]> =>
    page.locator(".ens-pills .ens-pill[data-ensemble]").evaluateAll((els) =>
      els.map((el) => {
        const r = el.getBoundingClientRect();
        return `${el.textContent} ${Math.round(r.left)},${Math.round(r.top)}`;
      }),
    );
  await page.locator(".ens-clear").click();
  await expect(page.locator('.ens-row .ens-pill[aria-pressed="true"]')).toHaveCount(0);
  const before = await places();
  for (const name of ["Topic 05", "Alpha", "Topic 22"]) {
    await pill(name).click();
    await expect(pill(name)).toHaveAttribute("aria-pressed", "true");
    await expect(pill(name)).toBeFocused();
    expect(await places()).toEqual(before);
  }
  await page.locator(".ens-clear").click();
  expect(await places()).toEqual(before);
  await more.click();
  expect((await row.boundingBox())!.height).toBe(folded);
  await expect(more.locator(".ens-more-on")).toHaveCount(0);
  await pill("Alpha").click();
  await pill("Beta").click();
  expect(await places()).toEqual(before);
  await expect(page.locator(".digest")).toHaveCount(2, { timeout: 15_000 });

  // What is on is still on after a reload.
  await page.reload();
  await expect(pill("Beta")).toHaveAttribute("aria-pressed", "true", { timeout: 15_000 });
  await expect(page.locator(".digest")).toHaveCount(2, { timeout: 15_000 });
  await more.click();
  await page.locator(".ens-clear").click();
  await expect(page.locator('.ens-row .ens-pill[aria-pressed="true"]')).toHaveCount(0);
  await expect(page.locator(".digest")).toHaveCount(3, { timeout: 15_000 });
  await more.click();

  // The picker: all of them and the built-in ones, found by typing.
  const all = page.locator(".ens-all");
  await expect(all).toHaveAccessibleName("Manage ensembles");
  await expect(all).toHaveText("");
  await all.click();
  const picker = page.locator("dialog.ens-picker");
  const find = picker.getByRole("searchbox", { name: "Find an ensemble" });
  await expect(find).toBeFocused();
  await expect(picker.locator(".ens-picker-toggle")).toHaveCount(28);
  await expect(picker.getByRole("region", { name: "Built in" }).locator(".ens-picker-name")).toHaveText([
    "Notes",
    "Events",
    "Todos",
    "Files",
  ]);
  await shoot(page, "ensembles-picker");
  expect(await violations(page, "dialog.ens-picker")).toEqual([]);
  await find.fill("topic");
  const list = picker.locator(".ens-picker-list");
  const edit = picker.getByRole("button", { name: "Edit Topic 20" });
  await edit.scrollIntoViewIfNeeded();
  const top = await list.evaluate((el) => el.scrollTop);
  expect(top).toBeGreaterThan(0);
  for (const action of ["Cancel", "Back", "Save"]) {
    await edit.click();
    await expect(picker.getByLabel("Name", { exact: true })).toBeFocused();
    await picker.getByRole("button", { name: action, exact: true }).click();
    await expect(find).toHaveValue("topic");
    await expect(edit).toBeFocused();
    expect(await list.evaluate((el) => el.scrollTop)).toBe(top);
  }
  await expect(pill("Topic 20")).toHaveAttribute("data-state", "neutral");
  await find.fill("topic 07");
  await expect(picker.locator(".ens-picker-toggle")).toHaveCount(1);
  // Enter switches the one found on; typing changed nothing by itself.
  await expect(picker.locator(".ens-picker-toggle")).toHaveAttribute("aria-pressed", "false");
  await find.press("Enter");
  await expect(picker.locator(".ens-picker-toggle")).toHaveAttribute("aria-pressed", "true");
  await expect(pill("Topic 07")).toHaveAttribute("aria-pressed", "true");
  // Down from the box goes to the row, Up back.
  await find.press("ArrowDown");
  await expect(picker.locator(".ens-picker-toggle")).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(find).toBeFocused();

  // Unpinned, it stays in the row while it is on, and leaves it when off.
  await picker.getByRole("button", { name: "Keep Topic 07 in the row" }).click();
  await expect(picker.getByRole("button", { name: "Keep Topic 07 in the row" })).toHaveAttribute(
    "aria-pressed",
    "false",
  );
  await expect(pill("Topic 07")).toHaveCount(1);
  await picker.locator(".ens-picker-toggle").click();
  await expect(pill("Topic 07")).toHaveAttribute("data-state", "excluded");
  await expect(picker.locator(".ens-picker-name")).toHaveCSS("text-decoration-line", "line-through");
  await picker.locator(".ens-picker-toggle").click();
  await expect(pill("Topic 07")).toHaveCount(0);
  // A built-in one, pinned, comes into the row.
  await find.fill("todo");
  await picker.getByRole("button", { name: "Keep Todos in the row" }).click();
  await expect(pill("Todos")).toHaveCount(1);

  // Escape closes it; the focus is back on its button.
  await page.keyboard.press("Escape");
  await expect(picker).toHaveCount(0);
  await expect(all).toBeFocused();

  // The pins are kept in the settings wave.
  await expect(page.locator(".topbar-saved.is-saved")).toBeVisible();
  await page.reload();
  await expect(pill("Todos")).toBeVisible({ timeout: 15_000 });
  await expect(pill("Topic 06")).toBeVisible();
  await expect(pill("Topic 07")).toHaveCount(0);

  // With so many, a wave's menu stays short: they are in the picker.
  await digest(gamma).locator(".digest-more").click();
  await expect(page.locator('[role=menu] [data-action="ensemble"]')).toHaveCount(0);
  await page.locator('[role=menu] [data-action="ensembles"]').click();
  await page.locator("dialog.ens-picker").getByRole("searchbox").fill("topic 07");
  await page.locator("dialog.ens-picker .ens-picker-toggle").click();
  await expect(page.locator(".toast")).toContainText("Added to Topic 07");
  await expect(digest(gamma).locator(".ens-chip")).toHaveText(/Topic 07/, { timeout: 15_000 });

  expect(problems).toEqual([]);
  await context.close();
});

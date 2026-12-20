// The Agenda and the item editor in Chromium against the real server:
// making an item, when / where / who, the sections, the jump between the
// item and its conversation, reminders ringing, unread waves.

import { type Page, expect, test } from "@playwright/test";

import { type User, createUser, shoot, signIn, signedInPage, watchProblems } from "./support/app";
import { editor, hash, itemText, newItem, realProblems, section, setDate, switchTo, wallIn } from "./support/planner";
import { TestServers } from "./support/servers";

test.describe.configure({ mode: "serial" });

let servers: TestServers;
let alice: User;
let bob: User;
let carol: User;

test.beforeAll(async () => {
  servers = await TestServers.start();
  alice = await createUser(servers, "alice");
  bob = await createUser(servers, "bob");
  carol = await createUser(servers, "carol");
});
test.afterAll(async () => {
  await servers?.stop();
});

async function openAgenda(page: Page, user: User): Promise<void> {
  await page.goto(servers.baseUrl);
  await signIn(page, user);
  await switchTo(page, "agenda");
  await expect(section(page, "events")).toBeVisible();
}

test("an item: made in the Agenda, when, where, who, both sections, as a conversation and back", async ({ page }) => {
  const problems = watchProblems(page);
  await openAgenda(page, alice);
  expect(hash(page)).toBe("#~agenda");
  await expect(section(page, "todos")).toBeVisible();
  await expect(section(page, "unread")).toBeVisible();
  await expect(page.locator(".switcher-top .switcher-item.is-current")).toHaveText("Agenda");

  await newItem(page, "Dinner with Bob");
  expect(hash(page)).toMatch(/^#~agenda:example\.com\/w\+/);
  const waveRef = hash(page).slice("#~agenda:".length);

  // When: tomorrow at 18:00, for an hour and a half.
  const tomorrow = await wallIn(page, 24 * 60);
  await setDate(page, "Date", tomorrow.day, "18:00");
  await editor(page).getByLabel("Hours").fill("1");
  await editor(page).getByLabel("Hours").press("Tab");
  await editor(page).getByLabel("Minutes").fill("30");
  await editor(page).getByLabel("Minutes").press("Tab");
  // To do.
  await editor(page).getByRole("switch", { name: /To do/ }).click();
  await expect(editor(page).getByRole("switch", { name: /To do/ })).toHaveAttribute("aria-checked", "true");
  // Where.
  await editor(page).getByLabel("Place").fill("Cafe X");
  await editor(page).getByLabel("Place").press("Enter");
  // Who: a name and an address.
  await editor(page).getByLabel("Who").fill(`Anna, ${bob.address}`);
  await editor(page).getByLabel("Who").press("Enter");
  await expect(editor(page).locator(".pl-chip.is-address")).toContainText(bob.address);

  // Under Upcoming Events, on its day, with all of it.
  const row = section(page, "events").locator(`.agenda-day[data-day="${tomorrow.day}"] .agenda-row`);
  await expect(row).toHaveCount(1);
  await expect(row.locator(".agenda-when")).toHaveText("18:00");
  await expect(row.locator(".agenda-title")).toContainText("Dinner with Bob");
  await expect(row.locator(".agenda-details").first()).toContainText("1 h 30 min");
  await expect(row.locator(".agenda-details").first()).toContainText("Cafe X");
  await expect(row.locator(".agenda-details").first()).toContainText(`Anna, ${bob.address}`);
  await expect(row).toHaveClass(/is-chosen/);
  // And under Todos.
  await expect(section(page, "todos").locator(".agenda-card")).toContainText("Dinner with Bob");
  // A dated item with no place in the tree gets the "Scheduled" note, once.
  await expect(editor(page).getByLabel("Under which note").locator("option", { hasText: "Scheduled" })).toHaveCount(1);
  await shoot(page, "agenda-item-wide");

  // As a conversation: the same wave in Conversations, and back.
  await page.locator("[data-action=open-as-conversation]").click();
  await expect(page.locator(".wave-title")).toHaveText("Dinner with Bob");
  expect(hash(page)).toBe(`#${waveRef}`);
  await expect(page.locator(".wave-panel")).toContainText("Cafe X");
  await page.locator("[data-action=view-as]").click();
  await page.locator("[data-action=open-as-item]").click();
  expect(hash(page)).toBe(`#~agenda:${waveRef}`);
  await expect(itemText(page)).toContainText("Dinner with Bob");
  await expect(editor(page).getByLabel("Place")).toHaveValue("Cafe X");

  // The server has it: after a reload the link shows the item again.
  await expect(page.locator(".topbar-saved.is-saved")).toBeVisible();
  await page.reload();
  await expect(itemText(page)).toContainText("Dinner with Bob");
  await expect(editor(page).getByLabel("Date", { exact: true })).toHaveValue(tomorrow.day);
  await expect(editor(page).getByLabel("Time", { exact: true })).toHaveValue("18:00");
  await expect(editor(page).locator(".pl-chip")).toHaveCount(2);

  // Done closes it; the list stays.
  await page.locator("[data-action=done]").click();
  expect(hash(page)).toBe("#~agenda");
  await expect(editor(page)).toHaveCount(0);
  await expect(row).toHaveCount(1);

  // Marked done in Todos: it leaves that section and stays an event.
  await section(page, "todos").getByRole("button", { name: "Done: Dinner with Bob" }).click();
  await expect(section(page, "todos").locator(".agenda-card")).toHaveCount(0);
  await expect(row).toHaveCount(1);

  // What the owner wrote is read: the item's wave, and the "Scheduled"
  // note's, are no unread waves, here or in Conversations.
  await expect(page.locator(".topbar-saved.is-saved")).toBeVisible();
  // The planner's items are left out of the inbox until their kind is
  // listed there: the events first, then the notes.
  await switchTo(page, "conversations");
  await page.locator(".ens-all").click();
  const picker = page.locator("dialog.ens-picker");
  const inInbox = (name: string) =>
    picker.locator(".ens-picker-row", { hasText: name }).getByRole("button", { name: "In inbox" });
  await expect(inInbox("Events")).toHaveAttribute("aria-pressed", "false");
  await inInbox("Events").click();
  await expect(page.locator(".digest", { hasText: "Dinner with Bob" })).toBeVisible();
  await expect(page.locator(".digest", { hasText: "Scheduled" })).toHaveCount(0);
  await inInbox("Notes").click();
  await expect(page.locator(".digest", { hasText: "Scheduled" })).toBeVisible();
  // Excluding Events temporarily hides them without changing the inbox preference.
  const events = picker.locator(".ens-picker-toggle", { hasText: "Events" });
  await events.click();
  await expect(page.locator(".digest", { hasText: "Scheduled" })).toHaveCount(0);
  await events.click();
  await expect(events).toHaveAttribute("data-state", "excluded");
  await expect(page.locator(".digest", { hasText: "Scheduled" })).toBeVisible();
  await expect(page.locator(".digest", { hasText: "Dinner with Bob" })).toHaveCount(0);
  await expect(inInbox("Events")).toHaveAttribute("aria-pressed", "true");
  await events.click();
  await expect(page.locator(".digest", { hasText: "Dinner with Bob" })).toBeVisible();
  await picker.getByRole("button", { name: "Done" }).click();
  await expect(picker).toHaveCount(0);
  await expect(async () => {
    await page.locator(".search-form input").first().press("Enter");
    await expect(page.locator(".digest.is-unread")).toHaveCount(0, { timeout: 1000 });
  }).toPass({ timeout: 10_000 });
  await switchTo(page, "agenda");
  await expect(row).toHaveCount(1);
  await expect(section(page, "unread").locator(".agenda-wave")).toHaveCount(0);
  expect(realProblems(problems)).toEqual([]);
});

test("shared event edits and reminders use each participant's local time", async ({ browser }) => {
  const berlin = await browser.newPage({ timezoneId: "Europe/Berlin" });
  const yerevan = await browser.newPage({ timezoneId: "Asia/Yerevan" });
  const guest = await createUser(servers, "guest");
  const row = (p: Page) => section(p, "events").locator(".agenda-row", { hasText: "Team call" });
  const time = (p: Page) => editor(p).getByLabel("Time", { exact: true });
  const check = async (p: Page, expected: string) => {
    await expect(time(p)).toHaveValue(expected);
    await expect(row(p).locator(".agenda-when")).toHaveText(expected);
  };
  for (const p of [berlin, yerevan]) await p.clock.setFixedTime(new Date("2026-12-03T07:00:00Z"));
  await openAgenda(berlin, await createUser(servers, "host"));
  await newItem(berlin, "Team call");
  await setDate(berlin, "Date", "2026-12-04", "10:00");
  await editor(berlin).getByLabel("Hours").fill("1");
  await editor(berlin).getByLabel("Hours").press("Tab");
  await editor(berlin).getByRole("button", { name: "30 min before" }).click();
  await editor(berlin).getByLabel("Who").fill(guest.address);
  await editor(berlin).getByLabel("Who").press("Enter");
  await expect(editor(berlin).locator(".pl-chip.is-address")).toContainText(guest.address);
  await expect(berlin.locator(".topbar-saved.is-saved")).toBeVisible();
  await openAgenda(yerevan, guest);
  await row(yerevan).click();
  await check(yerevan, "13:00");
  await time(yerevan).fill("15:00");
  await time(yerevan).press("Enter");
  await check(yerevan, "15:00");
  await check(berlin, "12:00");
  await expect(editor(yerevan).getByLabel("Hours")).toHaveValue("1");
  await expect(editor(yerevan).getByRole("button", { name: "Remove reminder: 30 min before" })).toBeVisible();

  await setDate(yerevan, "Remind at", "2026-12-04", "01:30");
  await editor(yerevan).getByRole("button", { name: "Remind then" }).click();
  const reminder = (p: Page) => editor(p).getByRole("button", { name: /Remove reminder: .*2026/ });
  await expect(reminder(berlin)).toHaveAccessibleName(/2026-12-03 22:30/);
  for (const p of [berlin, yerevan]) {
    await expect(p.locator(".topbar-saved.is-saved")).toBeVisible();
    await p.reload();
  }
  await check(berlin, "12:00");
  await check(yerevan, "15:00");
  await expect(reminder(yerevan)).toHaveAccessibleName(/2026-12-04 01:30/);
  await time(berlin).fill("23:00");
  await time(berlin).press("Enter");
  await check(yerevan, "02:00");
  const day = editor(yerevan).getByLabel("Date", { exact: true });
  await expect(day).toHaveValue("2026-12-05");
  await editor(yerevan).getByRole("button", { name: "Tomorrow", exact: true }).click();
  await expect(day).toHaveValue("2026-12-04");
  await check(yerevan, "02:00");
  await expect(editor(berlin).getByLabel("Date", { exact: true })).toHaveValue("2026-12-03");
  await check(berlin, "23:00");
  await time(yerevan).clear();
  await time(yerevan).press("Enter");
  await expect(time(berlin)).toHaveValue("");
  await expect(editor(berlin).getByLabel("Date", { exact: true })).toHaveValue("2026-12-04");
  await berlin.close();
  await yerevan.close();
});

test("a new item left empty is removed; the sections fold and stay folded", async ({ page }) => {
  await openAgenda(page, alice);
  const rows = page.locator(".agenda-row, .agenda-card");
  const before = await rows.count();
  await page.locator("[data-action=add-today]").click();
  await expect(itemText(page)).toBeVisible();
  await expect(section(page, "events").locator(".agenda-hero .agenda-row")).toHaveCount(1);
  await page.locator("[data-action=done]").click();
  await expect(rows).toHaveCount(before);
  await expect(section(page, "events").locator(".agenda-hero .agenda-row")).toHaveCount(0);

  const fold = section(page, "todos").locator(".agenda-fold");
  await expect(fold).toHaveAttribute("aria-expanded", "true");
  await fold.click();
  await expect(fold).toHaveAttribute("aria-expanded", "false");
  await expect(section(page, "todos").locator(".agenda-section-body")).toBeHidden();
  // It outlives a switch of projection and a reload.
  await switchTo(page, "conversations");
  await switchTo(page, "agenda");
  await expect(section(page, "todos").locator(".agenda-fold")).toHaveAttribute("aria-expanded", "false");
  await page.reload();
  await expect(section(page, "todos").locator(".agenda-fold")).toHaveAttribute("aria-expanded", "false");
  await section(page, "todos").locator(".agenda-fold").click();
});

test("a reminder rings while the client is open, whatever is shown", async ({ page }) => {
  // Notifications are recorded, and the clock is the test's to move.
  await page.addInitScript(() => {
    const shown: { title: string; body: string; tag: string }[] = [];
    class Recorder {
      static permission = "granted";
      static requestPermission = async () => "granted";
      onclick: ((event: Event) => void) | null = null;
      constructor(title: string, options?: NotificationOptions) {
        shown.push({ title, body: options?.body ?? "", tag: options?.tag ?? "" });
      }
      close(): void {}
    }
    Object.assign(window, { Notification: Recorder, shownNotifications: shown });
    // Settings, Notifications, "When a reminder is due" is on.
    window.localStorage.setItem("resonator.prefs", JSON.stringify({ notifyReminders: true }));
  });
  await page.clock.install();
  await openAgenda(page, alice);
  await newItem(page, "Call the bank");
  const soon = await wallIn(page, 3);
  await setDate(page, "Remind at", soon.day, soon.time);
  await editor(page).getByRole("button", { name: "Remind then" }).click();
  await expect(editor(page).locator(".pl-chip")).toHaveCount(1);
  await page.locator("[data-action=done]").click();
  await expect(page.locator(".topbar-saved.is-saved")).toBeVisible();
  // Not in the Agenda when it rings.
  await switchTo(page, "conversations");
  await expect(page.locator(".app-note")).toHaveCount(0);

  await page.clock.fastForward("04:00");
  await expect(page.locator(".app-note")).toContainText("Call the bank");
  const shown = await page.evaluate(
    () => (window as unknown as { shownNotifications: { title: string; tag: string }[] }).shownNotifications,
  );
  expect(shown).toHaveLength(1);
  expect(shown[0]!.title).toBe("Call the bank");
  expect(shown[0]!.tag).toMatch(/^example\.com\/w\+.+\/reminder\/\d+$/);
  // Once: more time does not ring it again.
  await page.clock.fastForward("01:00");
  expect(
    await page.evaluate(() => (window as unknown as { shownNotifications: unknown[] }).shownNotifications.length),
  ).toBe(1);
  // "Open" shows the item.
  await page.locator("[data-action=note-action]").click();
  await expect(itemText(page)).toContainText("Call the bank");
  expect(hash(page)).toMatch(/^#~agenda:example\.com\/w\+/);
  await expect(page.locator(".app-note")).toHaveCount(0);
});

test("unread waves: listed in the Agenda, opened beside it as a wave", async ({ browser, page }) => {
  await openAgenda(page, carol);
  await expect(section(page, "unread").locator(".agenda-wave")).toHaveCount(0);
  await expect(section(page, "unread")).toContainText("Nothing unread");

  // Alice starts a wave and adds Carol; the feed brings it to Carol's Agenda.
  const a = await signedInPage(browser, servers, alice);
  await a.page.locator("[data-action=new-wave]").click();
  await expect(a.page.locator(".blip-editing .doc[contenteditable=true]")).toBeFocused();
  await a.page.keyboard.type("Lunch plans");
  await a.page.locator(".edit-done").click();
  await a.page.locator(".wave-add-participant").click();
  await a.page.locator("#wave-add-participant-input").fill(carol.address);
  await a.page.locator("#wave-add-participant-input").press("Enter");

  const wave = section(page, "unread").locator(".agenda-wave", { hasText: "Lunch plans" });
  await expect(wave).toBeVisible({ timeout: 20_000 });
  await expect(section(page, "unread").locator(".agenda-count")).toHaveText("1");
  await wave.click();
  expect(hash(page)).toMatch(/^#~agenda:example\.com\/w\+/);
  await expect(page.locator(".app-main .wave-title")).toHaveText("Lunch plans");
  // No jump to an item on a wave that is none.
  await expect(page.locator(".pl-view-as-check")).toHaveCount(0);
  // It opens at its unread message, which is read by that: it leaves the section.
  await expect(page.locator(".blip-focused")).toHaveCount(1);
  await expect(page.locator(".blip-unread")).toHaveCount(0);
  await expect(wave).toHaveCount(0, { timeout: 20_000 });
  await a.context.close();
});

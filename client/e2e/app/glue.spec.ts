// What joins the planner in the client to the node, against the real
// node with `[planner]` on: a due reminder shows as one notification
// though the client and the node both ring; the calendar address and the
// inbox address made in Settings work; and the planner's old address
// `/planator/` leads to the item.

import { type Page, expect, test } from "@playwright/test";

import { type User, createUser, signIn, watchProblems } from "./support/app";
import { editor, hash, itemText, newItem, noteNode, realProblems, section, setDate, switchTo, wallIn } from "./support/planner";
import { TestServers } from "./support/servers";

test.describe.configure({ mode: "serial" });

let servers: TestServers;

test.beforeAll(async () => {
  servers = await TestServers.start({
    // The node itself (`resonator`): it has the embedded client, whose
    // `/planator/` routes the last test asks directly.
    mcp: true,
    config: [
      "[planner]",
      "reminders = true",
      "calendar = true",
      "inbox = true",
      // Items that name no zone: the zone of this machine, as the browser has it.
      `zone = "${Intl.DateTimeFormat().resolvedOptions().timeZone}"`,
      "",
    ].join("\n"),
  });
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

async function openSettings(page: Page): Promise<void> {
  await page.locator(".topbar-settings:visible").click();
  await expect(page.locator("[data-section=integrations]")).toBeVisible();
}

async function saved(page: Page): Promise<void> {
  await page.locator("[data-action=done]").click();
  await expect(page.locator(".topbar-saved.is-saved")).toBeVisible();
}

interface Shown {
  title: string;
  body: string;
  tag: string;
}

test("a due reminder gives exactly one notification, though the client and the node both ring", async ({ page }) => {
  test.setTimeout(180_000);
  const user = await createUser(servers, "ring");
  await page.addInitScript(() => {
    const shown: Shown[] = [];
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
  });
  // The node's notices, as they arrive in the answers of the long poll.
  const fromNode: { kind: string; tag: string; title: string; waveId: string }[] = [];
  page.on("response", (response) => {
    if (!new URL(response.url()).pathname.startsWith("/search/changes")) {
      return;
    }
    void response
      .json()
      .then((body: { finished?: { kind: string; tag: string; title: string; waveId: string }[] }) => {
        fromNode.push(...(body.finished ?? []).filter((notice) => notice.kind === "reminder"));
      })
      .catch(() => undefined);
  });
  await openAgenda(page, user);

  // Settings, Notifications: the switch for reminders, next to the other two.
  await page.locator(".topbar-settings:visible").click();
  const notifications = page.locator("[data-section=notifications]");
  await expect(notifications.locator("input[data-pref=notifyMessages]")).toBeVisible();
  await expect(notifications.locator("input[data-pref=notifyAdded]")).toBeVisible();
  await notifications.locator("input[data-pref=notifyReminders]").check();
  await page.locator(".settings-back").click();
  await switchTo(page, "agenda");

  await newItem(page, "Call the bank");
  const waveId = hash(page).slice("#~agenda:".length);
  // A date, so that the item names its zone and the node reads the
  // reminder's time as the client does.
  const tomorrow = await wallIn(page, 24 * 60);
  await setDate(page, "Date", tomorrow.day, "18:00");
  // Due at the next full minute that is at least 25 seconds away.
  const seconds = await page.evaluate(() => new Date().getSeconds());
  const soon = await wallIn(page, seconds > 35 ? 2 : 1);
  await setDate(page, "Remind at", soon.day, soon.time);
  await editor(page).getByRole("button", { name: "Remind then" }).click();
  await expect(editor(page).locator(".pl-chip")).toHaveCount(1);
  await saved(page);
  // Not in the Agenda when it rings.
  await switchTo(page, "conversations");

  // The node rings: its notice arrives within seconds of the minute.
  await expect.poll(() => fromNode.length, { timeout: 120_000, intervals: [500] }).toBe(1);
  // The client rang by itself too: its note is in the page.
  await expect(page.locator(".app-note")).toContainText("Call the bank");
  const shownNow = (): Promise<Shown[]> =>
    page.evaluate(() => (window as unknown as { shownNotifications: Shown[] }).shownNotifications);
  await expect.poll(async () => (await shownNow()).length).toBe(1);
  // Both had the same tag, so the tab showed one notification, and it stays one.
  await page.waitForTimeout(7000);
  const shown = await shownNow();
  expect(shown).toHaveLength(1);
  expect(shown[0]!.title).toBe("Call the bank");
  expect(shown[0]!.tag).toMatch(/^example\.com\/w\+.+\/reminder\/\d+$/);
  expect(fromNode).toHaveLength(1);
  expect(fromNode[0]!.tag).toBe(shown[0]!.tag);
  expect(fromNode[0]!.waveId).toBe(waveId);
});

test("the calendar address made in Settings serves a calendar file with the item", async ({ page }) => {
  const user = await createUser(servers, "cal");
  const problems = watchProblems(page);
  await openAgenda(page, user);
  await newItem(page, "Dinner with Bob");
  const tomorrow = await wallIn(page, 24 * 60);
  await setDate(page, "Date", tomorrow.day, "18:00");
  await saved(page);

  await openSettings(page);
  const calendar = page.locator("[data-address=calendar]");
  await expect(calendar.locator("[data-testid=calendar-address-state]")).toHaveText("None");
  await calendar.locator("[data-action=calendar-address-make]").click();
  const fresh = calendar.locator("[data-testid=calendar-address-fresh]");
  await expect(fresh).toContainText("It is not shown again");
  const address = (await calendar.locator("[data-testid=calendar-address-url]").textContent())!.trim();
  expect(address).toMatch(new RegExp(`^${servers.baseUrl}/calendar/[A-Za-z0-9_-]{43}\\.ics$`));
  await expect(calendar.locator("[data-testid=calendar-address-state]")).toHaveText(/^Made on /);
  await expect(calendar.locator("[data-action=calendar-address-copy]")).toBeVisible();

  // Anyone with the address reads the file; no sign-in.
  const file = await fetch(address);
  expect(file.status).toBe(200);
  expect(file.headers.get("content-type")).toContain("text/calendar");
  const ics = await file.text();
  expect(ics).toContain("BEGIN:VCALENDAR");
  expect(ics).toContain("SUMMARY:Dinner with Bob");

  // Shown once: after "I have copied it", and after a reload, it is gone.
  await calendar.locator("[data-action=calendar-address-done]").click();
  await expect(calendar.locator("[data-testid=calendar-address-url]")).toHaveCount(0);
  await page.reload();
  await expect(calendar.locator("[data-testid=calendar-address-state]")).toHaveText(/^Made on /);
  await expect(page.locator(".settings-page")).not.toContainText(address.slice(address.lastIndexOf("/") + 1, -4));

  // A new one after the warning: the old address stops working at once.
  await calendar.locator("[data-action=calendar-address-renew]").click();
  await expect(calendar.locator("[data-testid=calendar-address-confirm]")).toContainText("stops working at once");
  await calendar.locator("[data-action=calendar-address-confirm]").click();
  const renewed = (await calendar.locator("[data-testid=calendar-address-url]").textContent())!.trim();
  expect(renewed).not.toBe(address);
  expect((await fetch(address)).status).toBe(404);
  expect((await fetch(renewed)).status).toBe(200);

  // Dropped: none, and the address is dead.
  await calendar.locator("[data-action=calendar-address-drop]").click();
  await calendar.locator("[data-action=calendar-address-confirm]").click();
  await expect(calendar.locator("[data-testid=calendar-address-state]")).toHaveText("None");
  expect((await fetch(renewed)).status).toBe(404);
  expect(realProblems(problems)).toEqual([]);
});

test("a post to the inbox address made in Settings appears in Notes", async ({ page }) => {
  const user = await createUser(servers, "inbox");
  const problems = watchProblems(page);
  await openAgenda(page, user);
  await openSettings(page);
  const inbox = page.locator("[data-address=inbox]");
  await expect(inbox.locator("[data-testid=inbox-recipes]")).toHaveCount(0);
  await inbox.locator("[data-action=inbox-address-make]").click();
  const address = (await inbox.locator("[data-testid=inbox-address-url]").textContent())!.trim();
  expect(address).toMatch(new RegExp(`^${servers.baseUrl}/inbox/[A-Za-z0-9_-]{43}$`));
  // What to do with it is said next to it.
  await expect(inbox.locator("[data-testid=inbox-recipes]")).toContainText(`curl -d 'buy milk' ${address}`);
  await expect(inbox.locator("[data-testid=inbox-recipes]")).toContainText("Get Contents of URL");

  // A script posts a text: no sign-in, the address is the credential.
  const post = await fetch(address, { method: "POST", headers: { "content-type": "text/plain" }, body: "Buy milk\nand bread" });
  expect(post.status).toBe(201);
  expect(await post.json()).toEqual({ ok: true, title: "Buy milk" });

  await inbox.locator("[data-action=inbox-address-done]").click();
  await expect(inbox.locator("[data-testid=inbox-address-url]")).toHaveCount(0);
  await page.locator(".settings-back").click();
  // The new item is a note: the inbox leaves the planner's items out, so
  // it is not among the Agenda's unread waves.
  await switchTo(page, "notes");
  await expect(noteNode(page, "Buy milk")).toBeVisible({ timeout: 20_000 });
  await noteNode(page, "Buy milk").click();
  expect(hash(page)).toMatch(/^#~notes:example\.com\/w\+/);
  // It is an item: the item editor opens, with the posted text.
  await expect(itemText(page)).toContainText("Buy milk");
  await expect(itemText(page)).toContainText("and bread");
  expect(realProblems(problems)).toEqual([]);
});

test("the planner's old address leads to the item, and bare to the Agenda, within the CSP", async ({ page }) => {
  const user = await createUser(servers, "old");
  const problems = watchProblems(page);
  await openAgenda(page, user);
  await newItem(page, "Dentist");
  const waveId = hash(page).slice("#~agenda:".length);
  expect(waveId).toMatch(/^example\.com\/w\+/);
  await saved(page);
  await switchTo(page, "conversations");

  // The link planator wrote into the item's info line.
  await page.goto(`${servers.baseUrl}/planator/#wave=${encodeURIComponent(waveId)}`);
  await expect.poll(() => hash(page)).toBe(`#~agenda:${waveId}`);
  expect(new URL(page.url()).pathname).toBe("/");
  await expect(itemText(page)).toContainText("Dentist");
  // The old address is not in the history: Back leaves the item, not to it again.
  expect(await page.evaluate(() => window.location.pathname)).toBe("/");

  await page.goto(`${servers.baseUrl}/planator/`);
  await expect.poll(() => hash(page)).toBe("#~agenda");
  await expect(section(page, "events")).toBeVisible();
  // Without the slash too.
  await page.goto(`${servers.baseUrl}/planator#wave=${encodeURIComponent(waveId)}`);
  await expect.poll(() => hash(page)).toBe(`#~agenda:${waveId}`);
  // No script was refused by the content security policy, and nothing failed to load.
  expect(realProblems(problems)).toEqual([]);

  // The node's own answers, with the client it has embedded.
  const node = servers.backendUrl;
  const pageAnswer = await fetch(`${node}/planator/`);
  expect(pageAnswer.status, "the node binary must be built after the client (npm run build, then cargo build)").toBe(200);
  expect(pageAnswer.headers.get("content-type")).toContain("text/html");
  expect(pageAnswer.headers.get("content-security-policy")).toContain("default-src 'self'");
  const html = await pageAnswer.text();
  // An external script of the build, and nothing inline.
  const script = /<script type="module" crossorigin src="(\/assets\/planator-[^"]+\.js)"><\/script>/.exec(html);
  expect(script).not.toBeNull();
  expect(html.match(/<script/g)).toHaveLength(1);
  expect(html).not.toMatch(/<style|style=|onload=|javascript:/);
  const scriptAnswer = await fetch(`${node}${script![1]}`);
  expect(scriptAnswer.status).toBe(200);
  expect(scriptAnswer.headers.get("content-type")).toContain("text/javascript");
  expect((await fetch(`${node}/planator/index.html`)).status).toBe(200);
  const bare = await fetch(`${node}/planator`, { redirect: "manual" });
  expect(bare.status).toBe(308);
  expect(bare.headers.get("location")).toBe("/planator/");
  const worker = await fetch(`${node}/planator/service-worker.js`);
  expect(worker.status).toBe(200);
  expect(worker.headers.get("content-type")).toContain("text/javascript");
  expect(worker.headers.get("cache-control")).toBe("no-cache");
  // The old robot's addresses are not kept.
  for (const path of ["/planator/api/push/key", "/planator/api/calendar/abc.ics", "/planator/_app/version.json"]) {
    expect((await fetch(`${node}${path}`)).status, path).toBe(404);
  }
  expect((await fetch(`${node}/planator/api/inbox/abc`, { method: "POST", body: "x" })).status).toBeGreaterThanOrEqual(400);
});

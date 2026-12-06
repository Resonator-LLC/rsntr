// Public waves: a participant makes a wave readable by anyone from the
// Share dialog; whoever opens the address, without an account, reads it
// with names and no addresses, sees new messages by themselves, and
// cannot read it once it is private again.

import AxeBuilder from "@axe-core/playwright";
import { type Browser, type Page, expect, test } from "@playwright/test";

import { type User, createUser, signedInPage } from "./support/app";
import { TestServers } from "./support/servers";

let servers: TestServers;
let alice: User;
let bob: User;

test.beforeAll(async () => {
  servers = await TestServers.start({
    config: ["[public_waves]", "enabled = true", "indexing = true", ""].join("\n"),
  });
  alice = await createUser(servers, "alice");
  bob = await createUser(servers, "bob");
});
test.afterAll(async () => {
  await servers?.stop();
});

const editing = (page: Page) => page.locator(".blip-editing .doc[contenteditable=true]");

async function newWave(page: Page, lines: string[]): Promise<string> {
  await page.locator("[data-action=new-wave]").click();
  await expect(editing(page)).toBeFocused();
  for (const [i, line] of lines.entries()) {
    if (i > 0) {
      await page.keyboard.press("Enter");
    }
    await page.keyboard.type(line);
  }
  await page.locator(".edit-done").click();
  await expect(editing(page)).toHaveCount(0);
  await expect(page.locator(".topbar-saved")).toHaveText("Saved", { timeout: 15_000 });
  return decodeURIComponent(new URL(page.url()).hash.slice(1));
}

/** A page of somebody who is not signed in. */
async function stranger(browser: Browser): Promise<Page> {
  const context = await browser.newContext();
  return context.newPage();
}

const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"];

async function violations(page: Page): Promise<string[]> {
  const result = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  return result.violations.map(
    (v) => `${v.id} (${v.impact}): ${v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join(", ")}`,
  );
}

const choice = (page: Page, mode: string) => page.locator(`.wave-public input[value=${mode}]`);

test("a wave is made public from Share, read by anyone, and private again", async ({ browser }) => {
  const a = await signedInPage(browser, servers, alice);
  const page = a.page;
  const wave = await newWave(page, ["Garden plans", "Tomatoes by the south wall."]);
  const path = `/p/${wave}`;

  // Private: the address answers nobody.
  const visitor = await stranger(browser);
  expect((await visitor.goto(`${servers.baseUrl}${path}`))?.status()).toBe(404);

  // Share: people, the link, and Public, which is off.
  await page.locator(".wave-add-participant").click();
  const dialog = page.locator("dialog");
  await expect(dialog.locator(".dialog-title")).toHaveText("Share");
  await page.locator("#wave-add-participant-input").fill(bob.address);
  await page.locator("#wave-add-participant-input").press("Enter");
  await expect(page.locator(`.wave-participant[data-participant="${bob.address}"]`)).toBeVisible();
  await page.locator(".wave-add-participant").click();
  await expect(dialog.locator("#wave-share-link-input")).toHaveValue(/\/w\+/);
  await expect(dialog.locator(".wave-public")).toHaveAttribute("data-mode", "off");
  await expect(choice(page, "off")).toBeChecked();
  await expect(dialog.locator("#wave-public-input")).toHaveCount(0);

  // Out of private is asked once more; "keep it private" changes nothing.
  await choice(page, "link").check();
  await expect(dialog.locator(".wave-public-confirm")).toBeVisible();
  expect.soft(await violations(page), "share, asking").toEqual([]);
  await dialog.locator("[data-action=public-cancel]").click();
  await expect(choice(page, "off")).toBeChecked();
  expect((await visitor.goto(`${servers.baseUrl}${path}`))?.status()).toBe(404);

  await choice(page, "link").check();
  await dialog.locator("[data-action=public-confirm]").click();
  await expect(dialog.locator(".wave-public")).toHaveAttribute("data-mode", "link");
  await expect(dialog.locator("#wave-public-input")).toHaveValue(`${servers.baseUrl}${path}`);
  expect.soft(await violations(page), "share, public").toEqual([]);
  await dialog.getByRole("button", { name: "Close" }).click();
  // The wave says so to its participants.
  await expect(page.locator(".wave-public-mark")).toHaveText("Public");

  // Anyone reads it: names, no addresses, nothing to write with.
  const response = await visitor.goto(`${servers.baseUrl}${path}`);
  expect(response?.status()).toBe(200);
  expect(response?.headers()["x-robots-tag"]).toBe("noindex, nofollow");
  await expect(visitor.locator("h1")).toHaveText("Garden plans");
  await expect(visitor.locator(".blip .content").first()).toContainText("Tomatoes by the south wall.");
  expect.soft(await violations(visitor), "public page").toEqual([]);
  await visitor.emulateMedia({ colorScheme: "dark" });
  expect.soft(await violations(visitor), "public page, dark").toEqual([]);
  await visitor.emulateMedia({ colorScheme: "light" });
  const html = await visitor.content();
  expect(html).not.toContain("@example.com");
  expect(html).not.toContain(alice.address);
  await expect(visitor.locator("[contenteditable], input, textarea, button")).toHaveCount(0);
  await expect(visitor.locator("link[rel=stylesheet]")).toHaveCount(1);

  // A new message shows by itself: no reload.
  await visitor.evaluate(() => {
    (window as unknown as { marked: boolean }).marked = true;
  });
  await page.locator(".reply-box").click();
  await expect(editing(page)).toBeFocused();
  await page.keyboard.type("Beans along the fence too.");
  await page.locator(".edit-done").click();
  await expect(page.locator(".topbar-saved")).toHaveText("Saved", { timeout: 15_000 });
  // The page asks when it is looked at again, and every quarter of a minute.
  await visitor.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(visitor.locator("main")).toContainText("Beans along the fence too.", { timeout: 20_000 });
  expect(await visitor.evaluate(() => (window as unknown as { marked?: boolean }).marked)).toBe(true);

  // Bob, a participant, sees the mark and can offer it to search engines.
  const b = await signedInPage(browser, servers, bob);
  await b.page.goto(`${servers.baseUrl}/#${wave}`);
  await expect(b.page.locator(".wave-public-mark")).toHaveText("Public");
  await b.page.locator(".wave-public-mark").click();
  await expect(b.page.locator(".wave-public")).toHaveAttribute("data-mode", "link");
  await choice(b.page, "indexed").check();
  await expect(b.page.locator(".wave-public")).toHaveAttribute("data-mode", "indexed");
  const indexed = await visitor.goto(`${servers.baseUrl}${path}`);
  expect(indexed?.headers()["x-robots-tag"]).toBeUndefined();
  const sitemap = await visitor.request.get(`${servers.baseUrl}/sitemap.xml`);
  expect(await sitemap.text()).toContain(path);
  const markdown = await visitor.request.get(`${servers.baseUrl}${path}.md`);
  expect(markdown.status()).toBe(200);
  expect(await markdown.text()).toContain("# Garden plans");

  // Private again: gone for the visitor, and the mark with it.
  await choice(b.page, "off").check();
  await expect(b.page.locator(".wave-public")).toHaveAttribute("data-mode", "off");
  expect((await visitor.goto(`${servers.baseUrl}${path}`))?.status()).toBe(404);
  await b.page.locator("dialog").getByRole("button", { name: "Close" }).click();
  await expect(b.page.locator(".wave-public-mark")).toHaveCount(0);
  await expect(page.locator(".wave-public-mark")).toHaveCount(0);
  expect(a.problems.filter((p) => !p.includes("404"))).toEqual([]);
  await visitor.context().close();
  await a.context.close();
  await b.context.close();
});

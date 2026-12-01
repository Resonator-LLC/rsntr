// Links to waves: a web address of a wave opens within the application,
// and a linked wave the reader may open is previewed under the message.

import { type Page, expect, test } from "@playwright/test";

import { type User, createUser, signedInPage } from "./support/app";
import { TestServers } from "./support/servers";

let servers: TestServers;
let alice: User;
let bob: User;

test.beforeAll(async () => {
  servers = await TestServers.start();
  alice = await createUser(servers, "alice");
  bob = await createUser(servers, "bob");
});
test.afterAll(async () => {
  await servers?.stop();
});

const editing = (page: Page) => page.locator(".blip-editing .doc[contenteditable=true]");

/** Creates a wave of the lines and returns its id. */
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

test("a linked wave is previewed for those who may open it, and opens in place", async ({ browser }) => {
  const a = await signedInPage(browser, servers, alice);
  const page = a.page;
  const secret = await newWave(page, ["Secret notes", "Nobody else reads this."]);
  expect(secret).toMatch(/^example\.com\/w\+/);
  // The address as the browser shows it, and the short link as people write it.
  const reading = await newWave(page, ["Reading list", `First ${servers.baseUrl}/#${secret} then ${secret} again.`]);

  const links = page.locator(".blip-content a.doc-link[data-wave-ref]");
  await expect(links).toHaveCount(2);
  await expect(links.nth(0)).not.toHaveAttribute("target", /.*/);
  // Both links are to one wave: one card.
  const card = page.locator(".wave-card");
  await expect(card).toHaveCount(1);
  await expect(card.locator(".wave-card-title")).toHaveText("Secret notes");
  await expect(card.locator(".wave-card-snippet")).toContainText("Nobody else reads this.");

  // Bob is on the wave with the links, not on the linked wave: links, no card.
  await page.locator(".wave-add-participant").click();
  await page.locator("#wave-add-participant-input").fill(bob.address);
  await page.locator("#wave-add-participant-input").press("Enter");
  await expect(page.locator(`.wave-participant[data-participant="${bob.address}"]`)).toBeVisible();
  await expect(page.locator(".topbar-saved")).toHaveText("Saved", { timeout: 15_000 });
  const b = await signedInPage(browser, servers, bob);
  const asked = b.page.waitForResponse((r) => r.url().includes("/search/") && decodeURIComponent(r.url()).includes("id:"));
  await b.page.goto(`${servers.baseUrl}/#${reading}`);
  await expect(b.page.locator(".wave-title")).toHaveText("Reading list");
  await expect(b.page.locator(".blip-content a.doc-link[data-wave-ref]")).toHaveCount(2);
  expect((await asked).status()).toBe(200);
  await expect(b.page.locator(".wave-card")).toHaveCount(0);

  // The card and the links open the wave without loading the page again.
  await page.evaluate(() => {
    (window as unknown as { stayed: boolean }).stayed = true;
  });
  await card.click();
  await expect(page.locator(".wave-title")).toHaveText("Secret notes");
  await page.goBack();
  await expect(page.locator(".wave-title")).toHaveText("Reading list");
  await page.locator(".blip-content a.doc-link[data-wave-ref]").nth(1).click();
  await expect(page.locator(".wave-title")).toHaveText("Secret notes");
  expect(await page.evaluate(() => (window as unknown as { stayed?: boolean }).stayed)).toBe(true);

  // The short link is a real address of the server.
  await page.goto(`${servers.baseUrl}/${secret.split("/")[1]}`);
  await expect(page.locator(".wave-title")).toHaveText("Secret notes");

  expect(a.problems).toEqual([]);
  expect(b.problems).toEqual([]);
  await a.context.close();
  await b.context.close();
});

test("choosing a wave to link to in the editor; copying the link to a wave", async ({ browser }) => {
  const a = await signedInPage(browser, servers, alice, { permissions: ["clipboard-read", "clipboard-write"] });
  const page = a.page;
  const budget = await newWave(page, ["Budget 2027", "Numbers for next year."]);

  // The link to the wave: the short one, copied when asked for.
  await page.locator('.wave-toolbar [data-action="wave-link"]').click();
  const short = `${servers.baseUrl}/${budget.split("/")[1]}`;
  await expect(page.locator("#wave-link-input")).toHaveValue(short);
  await expect(page.locator(".wave-link-status")).toHaveText("Copied");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(short);
  await page.keyboard.press("Escape");

  // A new wave that links to it: by the toolbar, found by its title.
  await page.locator("[data-action=new-wave]").click();
  await expect(editing(page)).toBeFocused();
  await page.keyboard.type("Planning");
  await page.keyboard.press("Enter");
  await page.keyboard.type("See ");
  await page.locator('.edit-toolbar [data-command="linkWave"]').click();
  const search = page.locator("#wave-link-search");
  await expect(search).toBeFocused();
  // The inbox first; the wave being written is not offered.
  await expect(page.locator(`#wave-link-list [data-wave-id="${budget}"]`)).toBeVisible();
  await search.fill("Budget");
  await expect(page.locator("#wave-link-list [role=option]").first()).toContainText("Budget 2027");
  await expect(page.locator(".suggestions-title")).toHaveText("Matches");
  await search.press("Enter");
  // Back in the editor, after the link.
  await expect(editing(page)).toBeFocused();
  await page.keyboard.type("for details.");
  // And by the keyboard, pasted over nothing: Escape leaves the text alone.
  await page.keyboard.press("Control+Shift+K");
  await expect(search).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(editing(page)).toBeFocused();
  await page.locator(".edit-done").click();
  await expect(editing(page)).toHaveCount(0);

  const content = page.locator(".thread-root > .blip > .blip-main .blip-content").first();
  await expect(content).toContainText("See Budget 2027 for details.");
  const link = content.locator("a.doc-link[data-wave-ref]");
  await expect(link).toHaveText("Budget 2027");
  await expect(link).toHaveAttribute("data-wave-ref", budget);
  await expect(page.locator(".wave-card .wave-card-title")).toHaveText("Budget 2027");
  await link.click();
  await expect(page.locator(".wave-title")).toHaveText("Budget 2027");

  expect(a.problems).toEqual([]);
  await a.context.close();
});

test("a link to a message of the same wave focuses it every time it is clicked", async ({ browser }) => {
  const a = await signedInPage(browser, servers, alice);
  const page = a.page;
  const wave = await newWave(page, ["Agenda", "The first message."]);
  const blips = page.locator(".thread-root > .blip > .blip-main");
  const first = await blips.nth(0).getAttribute("data-blip-id");
  await page.locator(".reply-box").click();
  await expect(editing(page)).toBeFocused();
  await page.keyboard.type(`As said in ${servers.baseUrl}/#${wave}/~/conv+root/${first} above.`);
  await page.locator(".edit-done").click();
  await expect(editing(page)).toHaveCount(0);
  const link = blips.nth(1).locator("a.doc-link[data-wave-ref]");
  await expect(link).toHaveCount(1);

  await link.click();
  await expect(blips.nth(0)).toHaveClass(/blip-focused/);
  // Elsewhere, then the link again: the route is the same, the focus moves all the same.
  await blips.nth(1).locator(".blip-meta .blip-names").click();
  await expect(blips.nth(1)).toHaveClass(/blip-focused/);
  await link.click();
  await expect(blips.nth(0)).toHaveClass(/blip-focused/);
  await expect(blips.nth(1)).not.toHaveClass(/blip-focused/);

  expect(a.problems).toEqual([]);
  await a.context.close();
});

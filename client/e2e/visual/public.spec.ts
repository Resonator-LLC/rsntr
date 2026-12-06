// Screenshots of sharing: the Share dialog with a wave made public, the
// mark of a public wave, and the page anyone reads, at phone and desktop
// sizes in light and dark. Run with `npm run test:visual`.

import { type Page, expect, test } from "@playwright/test";

import { type User, createUser, signIn } from "../app/support/app";
import { TestServers } from "../app/support/servers";

const SIZES = {
  phone: { width: 390, height: 844, mobile: true },
  desktop: { width: 1280, height: 860, mobile: false },
} as const;

let servers: TestServers;
let anna: User;
let ben: User;
let publicUrl = "";

test.beforeAll(async ({ browser }) => {
  servers = await TestServers.start({
    config: ["[public_waves]", "enabled = true", "indexing = true", ""].join("\n"),
  });
  anna = await createUser(servers, "anna", true);
  ben = await createUser(servers, "ben", true);
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  await page.goto(servers.baseUrl);
  await signIn(page, ben);
  await page.locator("[data-action=new-wave]").click();
  await page.keyboard.type("Open evening at the riverside venue");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Doors open at seven on Friday. Everyone is welcome; details are at https://rsntr.net.");
  await page.locator(".edit-done").click();
  await expect(page.locator(".topbar-saved")).toHaveText("Saved", { timeout: 15_000 });
  await page.locator(".wave-add-participant").click();
  await page.locator("#wave-add-participant-input").fill(anna.address);
  await page.locator("#wave-add-participant-input").press("Enter");
  await expect(page.locator(`.wave-participant[data-participant="${anna.address}"]`)).toBeVisible();
  await page.locator(".reply-box").click();
  await page.keyboard.type("Is there parking nearby?");
  await page.keyboard.press("Shift+Enter");
  await expect(page.locator(".topbar-saved")).toHaveText("Saved", { timeout: 15_000 });
  await page.locator(".wave-add-participant").click();
  await page.locator(".wave-public input[value=indexed]").check();
  await page.locator("[data-action=public-confirm]").click();
  await expect(page.locator(".wave-public")).toHaveAttribute("data-mode", "indexed");
  publicUrl = await page.locator("#wave-public-input").inputValue();
  await page.close();
});
test.afterAll(async () => {
  await servers?.stop();
});

/** Times and the addresses of the wave change from run to run: covered. */
const shot = async (page: Page) => {
  await page.evaluate(() => {
    for (const time of document.querySelectorAll("time")) {
      time.textContent = "10:00 AM";
    }
  });
  return { mask: [page.locator("time"), page.locator(".wave-link-row input")] };
};

for (const [size, { width, height, mobile }] of Object.entries(SIZES)) {
  for (const colorScheme of ["light", "dark"] as const) {
    const name = `public-${size}-${colorScheme}`;
    test(`${name}: the Share dialog and the public page`, async ({ browser }) => {
      const context = await browser.newContext({
        viewport: { width, height },
        isMobile: mobile,
        hasTouch: mobile,
        colorScheme,
        reducedMotion: "reduce",
      });
      const page = await context.newPage();
      await page.goto(servers.baseUrl);
      await signIn(page, anna);
      await page.locator(".digest-link").first().click();
      await expect(page.locator(".wave-public-mark")).toBeVisible();
      await page.locator(".wave-public-mark").click();
      await expect(page.locator(".wave-public")).toHaveAttribute("data-mode", "indexed");
      await expect(page.locator("#wave-public-input")).toHaveValue(publicUrl);
      await expect(page).toHaveScreenshot(`${name}-share.png`, await shot(page));

      // What anyone sees: no session.
      const visitor = await (
        await browser.newContext({
          viewport: { width, height },
          isMobile: mobile,
          hasTouch: mobile,
          colorScheme,
          reducedMotion: "reduce",
        })
      ).newPage();
      await visitor.goto(publicUrl);
      await expect(visitor.locator("h1")).toHaveText("Open evening at the riverside venue");
      await expect(visitor).toHaveScreenshot(`${name}-page.png`, { ...(await shot(visitor)), fullPage: true });
      await visitor.context().close();
      await context.close();
    });
  }
}

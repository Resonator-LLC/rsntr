// Pasting and dropping files into a message, and pasting text.

import { type Page, expect, test } from "@playwright/test";

import { createUser, signIn, watchProblems } from "./support/app";
import { TestServers } from "./support/servers";

let servers: TestServers;
test.beforeAll(async () => {
  servers = await TestServers.start();
});
test.afterAll(async () => {
  await servers?.stop();
});

const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC";

const editing = (page: Page) => page.locator(".blip-editing .doc[contenteditable=true]");

interface Pasted {
  files?: { name: string; type: string }[];
  html?: string;
  text?: string;
}

/** A paste event in the message being edited, as the browser sends it. */
async function paste(page: Page, what: Pasted): Promise<void> {
  await page.evaluate(
    ([png, pasted]) => {
      const bytes = Uint8Array.from(atob(png as string), (c) => c.charCodeAt(0));
      const data = new DataTransfer();
      const p = pasted as Pasted;
      for (const file of p.files ?? []) {
        data.items.add(new File([bytes], file.name, { type: file.type }));
      }
      if (p.html !== undefined) data.setData("text/html", p.html);
      if (p.text !== undefined) data.setData("text/plain", p.text);
      const el = document.querySelector(".blip-editing .doc[contenteditable=true]")!;
      el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
    },
    [PNG, what] as const,
  );
}

async function newWave(page: Page, user: string): Promise<void> {
  await page.goto(servers.baseUrl);
  await signIn(page, await createUser(servers, user));
  await page.locator("[data-action=new-wave]").click();
  await page.keyboard.type("Pictures ");
  await expect(editing(page)).toContainText("Pictures");
}

test("a pasted image, and pasted files, become attachments; text stays text", async ({ page }) => {
  const problems = watchProblems(page);
  await newWave(page, "paster");
  const thumbs = page.locator(".blip-editing .doc-image-thumb");

  // A screenshot: an image and nothing else.
  await paste(page, { files: [{ name: "image.png", type: "image/png" }] });
  await expect(thumbs).toHaveCount(1, { timeout: 15_000 });
  await expect.poll(() => thumbs.first().evaluate((img) => (img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);

  // An image copied in a browser: a bare <img> and the image.
  await paste(page, { files: [{ name: "image.png", type: "image/png" }], html: '<img src="https://example.com/a.png">' });
  await expect(thumbs).toHaveCount(2, { timeout: 15_000 });

  // Two files copied in a file manager: their names as text, and the files.
  await paste(page, {
    files: [
      { name: "one.png", type: "image/png" },
      { name: "notes.bin", type: "application/octet-stream" },
    ],
    text: "one.png\nnotes.bin",
  });
  await expect(page.locator(".blip-editing .doc-image")).toHaveCount(4, { timeout: 15_000 });
  await expect(editing(page)).not.toContainText("one.png\nnotes.bin");
  await expect(editing(page)).toContainText("notes");

  // Text with a picture of it (a spreadsheet): the text.
  await paste(page, { files: [{ name: "image.png", type: "image/png" }], html: "<p>Quarterly numbers</p>", text: "Quarterly numbers" });
  await expect(editing(page)).toContainText("Quarterly numbers");
  await expect(page.locator(".blip-editing .doc-image")).toHaveCount(4);

  await page.locator(".blip-done").click();
  await expect(editing(page)).toHaveCount(0);
  await expect(page.locator(".topbar-saved")).toHaveText("Saved", { timeout: 15_000 });
  await page.reload();
  await expect(page.locator(".doc-image")).toHaveCount(4, { timeout: 15_000 });
  expect(problems).toEqual([]);
});

test("dropping files into an existing message inserts them at the drop point", async ({ page }) => {
  const problems = watchProblems(page);
  await newWave(page, "dropper");
  await page.keyboard.press("Enter");
  await page.keyboard.type("After");
  await page.locator(".blip-done").click();
  await page.locator(".blip-actions [data-action=edit]").click();
  await expect(editing(page)).toBeFocused();

  // The caret starts at the end. Drop after the text of the first line.
  await editing(page).locator(".doc-line").first().drop({
    files: [
      { name: "photo.png", mimeType: "image/png", buffer: Buffer.from(PNG, "base64") },
      { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("notes") },
    ],
    data: { "text/plain": "dragged text" },
  });
  const first = page.locator(".blip-content .doc-line").first();
  await expect(first.locator(".doc-image-caption")).toHaveText(["photo.png", "notes.txt"]);
  await expect(first).toHaveText(/^Pictures /);
  await expect(editing(page)).not.toContainText("dragged text");
  await page.locator(".blip-done").click();
  await expect(page.locator(".topbar-saved")).toHaveText("Saved", { timeout: 15_000 });
  await page.reload();
  await expect(first.locator(".doc-image-caption")).toHaveText(["photo.png", "notes.txt"]);
  await expect(page.locator(".blip-content .doc-line").last()).toHaveText("After");
  expect(problems).toEqual([]);
});

test("the Paste button takes an image or text from the clipboard", async ({ page, context, browserName }) => {
  test.skip(browserName !== "chromium", "clipboard permissions are Chromium's");
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const problems = watchProblems(page);
  await newWave(page, "button");
  const button = page.locator('.edit-toolbar [data-command="paste"]');

  await page.evaluate(async (png) => {
    const bytes = Uint8Array.from(atob(png), (c) => c.charCodeAt(0));
    await navigator.clipboard.write([new ClipboardItem({ "image/png": new Blob([bytes], { type: "image/png" }) })]);
  }, PNG);
  await button.click();
  await expect(page.locator(".blip-editing .doc-image-thumb")).toHaveCount(1, { timeout: 15_000 });

  await page.evaluate(() => navigator.clipboard.writeText("from the clipboard"));
  await button.click();
  await expect(editing(page)).toContainText("from the clipboard");
  await expect(page.locator(".blip-editing .doc-image")).toHaveCount(1);
  expect(problems).toEqual([]);
});

import { readFileSync } from "node:fs";
import { type Locator, type Page, expect, test } from "@playwright/test";

import { createUser, signedInPage } from "./support/app";
import { TestServers } from "./support/servers";

let servers: TestServers;
test.beforeAll(async () => {
  servers = await TestServers.start({ config: "[public_waves]\nenabled = true\n" });
});
test.afterAll(async () => {
  await servers?.stop();
});

// Two seconds of solid blue, VP8, 320x180.
const video = {
  name: "sample.webm",
  mimeType: "video/webm",
  buffer: readFileSync(new URL("./support/sample.webm", import.meta.url)),
};

async function picture(page: Page, width: number) {
  const png = await page.evaluate((width) => {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = width / 2;
    const ctx = canvas.getContext("2d")!;
    ctx.fillStyle = "steelblue";
    ctx.fillRect(0, 0, width, width / 2);
    return canvas.toDataURL();
  }, width);
  return { name: "photo.png", mimeType: "image/png", buffer: Buffer.from(png.split(",")[1]!, "base64") };
}

async function checkPlayback(player: Locator) {
  await expect(player).toBeVisible();
  await expect.poll(() => player.evaluate((v: HTMLVideoElement) => v.videoWidth)).toBe(320);
  expect(await player.evaluate(async (v: HTMLVideoElement) => {
    if (!v.controls || !v.paused || !v.playsInline) return false;
    await v.play();
    v.pause();
    v.currentTime = 1;
    return v.currentTime === 1;
  })).toBe(true);
}

test("the attachment chooser inserts every selected file in order", async ({ browser }) => {
  const { page, context } = await signedInPage(browser, servers, await createUser(servers, "multi"));
  await page.locator("[data-action=new-wave]").click();
  await expect(page.locator(".doc-editable")).toBeFocused();
  await page.keyboard.type("Project documents");
  await page.keyboard.press("Enter");
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    page.locator('.edit-toolbar [data-command="attach"]').click(),
  ]);
  expect(chooser.isMultiple()).toBe(true);
  await chooser.setFiles(["first.txt", "second.txt"].map((name) => ({
    name, mimeType: "text/plain", buffer: Buffer.from(name),
  })));
  const files = page.locator(".blip-content .doc-file");
  await expect(files).toContainText(["first.txt", "second.txt"]);
  await page.locator(".blip-done").click();
  await expect(page.locator(".topbar-saved")).toHaveText("Saved");
  await page.reload();
  await expect(files).toHaveCount(2);
  await expect(files).toContainText(["first.txt", "second.txt"]);
  await context.close();
});

test("file drag feedback and original images in messages", async ({ browser }) => {
  const { page, context } = await signedInPage(browser, servers, await createUser(servers, "pictures"));
  await page.locator("[data-action=new-wave]").click();
  const editor = page.locator(".doc-editable");
  await expect(editor).toBeFocused();
  await editor.evaluate((el) => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File(["x"], "example.txt"));
    el.dispatchEvent(new DragEvent("dragover", { dataTransfer, cancelable: true }));
  });
  expect(await editor.evaluate((el) => getComputedStyle(el, "::after").content)).toContain("Drop files here");
  await editor.dispatchEvent("dragleave");
  await expect(editor).not.toHaveClass(/doc-drop-target/);
  await editor.drop({ files: [await picture(page, 400), await picture(page, 1600)] });
  const images = editor.locator(".doc-media img");
  await expect(images).toHaveCount(2);
  await expect(editor).not.toHaveClass(/doc-drop-target/);
  await expect.poll(() => images.first().evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(400);
  expect((await images.first().boundingBox())!.width).toBe(400);
  const info = editor.locator(".doc-media-info").first();
  await page.mouse.move(0, 0);
  await expect(info).toHaveCSS("opacity", "0");
  await images.first().hover();
  await expect(info).toHaveCSS("opacity", "1");
  await expect(info.locator("a[download]")).toHaveText("Download");
  await images.first().click();
  await expect(page.locator(".lightbox-img")).toBeVisible();
  await page.keyboard.press("Escape");
  await page.setViewportSize({ width: 390, height: 844 });
  const width = (await editor.boundingBox())!.width;
  for (const img of await images.all()) {
    const rect = (await img.boundingBox())!;
    expect(rect.width).toBeCloseTo(width, 0);
    expect(rect.height).toBeCloseTo(width / 2, 0);
  }
  await editor.drop({ files: [await picture(page, 8)] });
  const tiny = editor.locator(".doc-media").filter({ has: page.locator('img[width="8"]') });
  await expect(tiny).toHaveCSS("width", "8px");
  await tiny.hover();
  const label = tiny.locator(".doc-media-info");
  await expect(label).toHaveCSS("opacity", "1");
  expect((await label.boundingBox())!.y).toBeGreaterThanOrEqual((await tiny.boundingBox())!.y + 4);
  expect((await label.locator(".doc-image-caption").boundingBox())!.width).toBeGreaterThan(60);
  await page.mouse.move(0, 0);
  await label.locator("a").focus();
  await expect(label).toHaveCSS("opacity", "1");
  await context.close();
});

test("videos play inline and on the public page, and broken files can be downloaded", async ({ browser }) => {
  const { page, context } = await signedInPage(browser, servers, await createUser(servers, "movies"));
  await page.locator("[data-action=new-wave]").click();
  await page.keyboard.type("Screening");
  await page.keyboard.press("Enter");
  await page.locator(".doc-editable").drop({
    files: [video, await picture(page, 400), { ...video, name: "broken.webm", buffer: Buffer.from("broken") }],
  });
  await expect(page.locator(".doc-file")).toContainText("broken.webm");
  await checkPlayback(page.locator(".doc-media video"));
  await page.locator(".blip-done").click();
  await page.locator(".wave-add-participant").click();
  await page.locator(".wave-public input[value=link]").check();
  await page.locator("[data-action=public-confirm]").click();
  await expect(page.locator(".wave-public")).toHaveAttribute("data-mode", "link");
  const visitor = await browser.newPage();
  await visitor.goto(await page.locator("#wave-public-input").inputValue());
  await checkPlayback(visitor.locator(".media video"));
  await visitor.locator(".picture img").click();
  await expect(visitor.locator("dialog img")).toBeVisible();
  await visitor.keyboard.press("Escape");
  await expect(visitor.locator("dialog")).toHaveCount(0);
  await visitor.close();
  await context.close();
});

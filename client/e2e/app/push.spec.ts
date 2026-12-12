// Web Push end to end, as far as a test can go without a real push
// service: the switch in Settings subscribes, the real server pushes an
// encrypted message to a push service inside this test, the test decrypts
// it and hands it to the real service worker (Chromium's DevTools
// protocol), which shows the notification; a click opens the wave.
//
// What is replaced: `PushManager.subscribe` and `getSubscription` in the
// page. Chromium's own would ask Google's push service, and no outside
// service may be contacted. The subscription made here has real keys, so
// the server's encryption is real. Not covered: a real push service
// delivering to a real browser, and iOS.

import { createDecipheriv, createECDH, hkdfSync } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";

import { type Browser, type BrowserContext, type Page, chromium, expect, test } from "@playwright/test";

import { type User, createUser, signIn, watchProblems } from "./support/app";
import { TestServers } from "./support/servers";

test.describe.configure({ mode: "serial" });

interface Pushed {
  readonly path: string;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: Buffer;
}

let servers: TestServers;
// The whole Chromium in its new headless mode. The headless shell that the
// other specs use has no notifications: there the permission is always
// "denied" and `showNotification` fails.
let full: Browser;
let pushService: http.Server;
let pushOrigin: string;
const pushed: Pushed[] = [];
let alice: User;
let bob: User;

test.beforeAll(async () => {
  full = await chromium.launch({ channel: "chromium" });
  pushService = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      pushed.push({ path: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks) });
      res.writeHead(201).end();
    });
  });
  await new Promise<void>((done) => pushService.listen(0, "127.0.0.1", done));
  pushOrigin = `http://127.0.0.1:${(pushService.address() as AddressInfo).port}`;
  servers = await TestServers.start({
    config: ["[web_push]", "enabled = true", 'subject = "mailto:admin@example.com"', "allow_private_endpoints = true", ""].join("\n"),
  });
  alice = await createUser(servers, "alice");
  bob = await createUser(servers, "bob");
});
test.afterAll(async () => {
  await servers?.stop();
  await full?.close();
  pushService?.closeAllConnections();
  await new Promise<void>((done) => pushService.close(() => done()));
});

/**
 * Puts a push manager in the page that subscribes at the test's push
 * service, with real P-256 keys. The subscription is kept in
 * localStorage, as a browser keeps its own across reloads.
 */
function fakePushManager(origin: string): void {
  const KEY = "e2e.pushSubscription";
  const b64 = (bytes: ArrayBuffer | Uint8Array): string => {
    let text = "";
    for (const byte of new Uint8Array(bytes as ArrayBuffer)) {
      text += String.fromCharCode(byte);
    }
    return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  };
  const unb64 = (text: string): Uint8Array => {
    const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
    return Uint8Array.from(binary, (c) => c.charCodeAt(0));
  };
  interface Stored {
    endpoint: string;
    p256dh: string;
    auth: string;
    privateKey: string;
    serverKey: string;
  }
  const revive = (stored: Stored) => ({
    endpoint: stored.endpoint,
    expirationTime: null,
    options: { userVisibleOnly: true, applicationServerKey: unb64(stored.serverKey).buffer },
    toJSON: () => ({ endpoint: stored.endpoint, expirationTime: null, keys: { p256dh: stored.p256dh, auth: stored.auth } }),
    unsubscribe: async () => {
      localStorage.removeItem(KEY);
      return true;
    },
  });
  const read = (): Stored | null => {
    const text = localStorage.getItem(KEY);
    return text === null ? null : (JSON.parse(text) as Stored);
  };
  PushManager.prototype.getSubscription = async function () {
    const stored = read();
    return (stored === null ? null : revive(stored)) as unknown as PushSubscription;
  };
  PushManager.prototype.subscribe = async function (options?: PushSubscriptionOptionsInit) {
    const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
    const stored: Stored = {
      endpoint: `${origin}/push/${crypto.randomUUID()}`,
      p256dh: b64(await crypto.subtle.exportKey("raw", pair.publicKey)),
      auth: b64(crypto.getRandomValues(new Uint8Array(16))),
      privateKey: jwk.d ?? "",
      serverKey: b64(options?.applicationServerKey as Uint8Array),
    };
    localStorage.setItem(KEY, JSON.stringify(stored));
    return revive(stored) as unknown as PushSubscription;
  };
}

interface Keys {
  endpoint: string;
  p256dh: string;
  auth: string;
  privateKey: string;
  serverKey: string;
}

const subscriptionKeys = (page: Page) =>
  page.evaluate(() => {
    const text = localStorage.getItem("e2e.pushSubscription");
    return text === null ? null : (JSON.parse(text) as Keys);
  });

/** Opens a push as a browser does (RFC 8291, `aes128gcm`). */
function decrypt(push: Pushed, keys: Keys): unknown {
  const b = (text: string): Buffer => Buffer.from(text, "base64url");
  const salt = push.body.subarray(0, 16);
  const idLength = push.body.readUInt8(20);
  const serverPublic = push.body.subarray(21, 21 + idLength);
  const sealed = push.body.subarray(21 + idLength);
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(b(keys.privateKey));
  const shared = ecdh.computeSecret(serverPublic);
  const info = Buffer.concat([Buffer.from("WebPush: info\0"), b(keys.p256dh), serverPublic]);
  const ikm = Buffer.from(hkdfSync("sha256", shared, b(keys.auth), info, 32));
  const key = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
  const decipher = createDecipheriv("aes-128-gcm", key, nonce);
  decipher.setAuthTag(sealed.subarray(sealed.length - 16));
  const plain = Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - 16)), decipher.final()]);
  // The last record ends in 0x02 and optional zero padding.
  const end = plain.lastIndexOf(2);
  return JSON.parse(plain.subarray(0, end).toString("utf8"));
}

/** Hands a message to the page's service worker as a push event. */
async function deliver(context: BrowserContext, page: Page, message: unknown): Promise<void> {
  const cdp = await context.newCDPSession(page);
  const registrations: { registrationId: string; scopeURL: string }[] = [];
  cdp.on("ServiceWorker.workerRegistrationUpdated", (event) => registrations.push(...event.registrations));
  await cdp.send("ServiceWorker.enable");
  await expect.poll(() => registrations.length).toBeGreaterThan(0);
  const registration = registrations.find((r) => r.scopeURL === `${servers.baseUrl}/`);
  expect(registration).toBeDefined();
  await cdp.send("ServiceWorker.deliverPushMessage", {
    origin: servers.baseUrl,
    registrationId: registration!.registrationId,
    data: JSON.stringify(message),
  });
  await cdp.detach();
}

interface ShownNotification {
  title: string;
  body: string;
  tag: string;
}

const notifications = (page: Page) =>
  page.evaluate(async () => {
    const registration = await navigator.serviceWorker.getRegistration("/");
    const all = (await registration?.getNotifications()) ?? [];
    return all.map((n) => ({ title: n.title, body: n.body, tag: n.tag }) satisfies ShownNotification);
  });

/** Clicks the newest notification, as far as a test can: the event, in the worker. */
async function clickNotification(context: BrowserContext): Promise<void> {
  const worker = context.serviceWorkers().find((w) => w.url() === `${servers.baseUrl}/sw.js`);
  expect(worker).toBeDefined();
  await worker!.evaluate(async () => {
    const scope = self as unknown as {
      registration: ServiceWorkerRegistration;
      dispatchEvent(event: Event): void;
      NotificationEvent: new (type: string, init: { notification: Notification }) => Event;
    };
    const all = await scope.registration.getNotifications();
    scope.dispatchEvent(new scope.NotificationEvent("notificationclick", { notification: all[all.length - 1]! }));
  });
}

const editing = (page: Page) => page.locator(".blip-editing .doc[contenteditable=true]");

async function open(browser: Browser, user: User, withPush: boolean) {
  const context = await browser.newContext(withPush ? { permissions: ["notifications"] } : {});
  if (withPush) {
    await context.addInitScript(fakePushManager, pushOrigin);
  }
  const page = await context.newPage();
  const problems = watchProblems(page);
  await page.goto(servers.baseUrl);
  await signIn(page, user);
  return { context, page, problems };
}

async function listed(page: Page): Promise<{ id: number; endpoint: string; kinds: string[]; label: string }[]> {
  return page.evaluate(async () => {
    const response = await fetch("/push/web/subscriptions", { credentials: "same-origin" });
    return response.ok ? ((await response.json()) as { subscriptions: never[] }).subscriptions : [];
  });
}

test("the switch subscribes; a push reaches the worker; a click opens the wave; sign-out ends it", async ({ browser }) => {
  // Alice in the usual browser, so the full one holds Bob's worker only.
  const a = await open(browser, alice, false);
  const b = await open(full, bob, true);
  await b.page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  // Headless Chromium loses the first notification after its start on
  // some machines (seen with 1.65) and keeps it on others: show one that
  // does not matter first, and take it away where it was kept.
  await b.page.evaluate(async () => {
    await (await navigator.serviceWorker.getRegistration("/"))?.showNotification("First", { tag: "first" });
  });
  await b.page.waitForTimeout(500);
  await b.page.evaluate(async () => {
    const registration = await navigator.serviceWorker.getRegistration("/");
    for (const shown of (await registration?.getNotifications()) ?? []) shown.close();
  });
  await expect.poll(() => notifications(b.page)).toEqual([]);

  // Off by default. Bob switches it on.
  await b.page.locator(".topbar-settings").click();
  const section = b.page.locator("[data-section=notifications]");
  const box = section.locator("input[data-pref=push]");
  await expect(box).not.toBeChecked();
  expect(await listed(b.page)).toEqual([]);
  await box.click();
  await expect(box).toBeChecked();
  await expect(section.locator("[data-testid=push-subscriptions] > li")).toHaveCount(1);
  await expect(section.locator("[data-testid=push-subscriptions]")).toContainText("(this browser)");
  const keys = (await subscriptionKeys(b.page))!;
  expect(keys.endpoint.startsWith(pushOrigin)).toBe(true);
  // It was made for the server's key.
  const serverKey = await b.page.evaluate(async () => ((await (await fetch("/push/web/key")).json()) as { public_key: string }).public_key);
  expect(keys.serverKey).toBe(serverKey);
  const rows = await listed(b.page);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ endpoint: keys.endpoint, kinds: ["message", "added", "reminder"] });
  expect(rows[0]!.label).not.toBe("");

  // No reminders for this browser: the same endpoint, other kinds.
  await section.locator("input[data-push-kind=reminder]").uncheck();
  await expect.poll(async () => (await listed(b.page))[0]?.kinds).toEqual(["message", "added"]);
  expect(await listed(b.page)).toHaveLength(1);

  // A reload keeps it on, and asks for nothing new.
  await b.page.reload();
  await expect(b.page.locator("input[data-pref=push]")).toBeChecked();
  await expect(b.page.locator("input[data-push-kind=reminder]")).not.toBeChecked();
  await b.page.locator(".settings-back").click();
  await expect(b.page.locator(".app-search")).toBeVisible();

  // Alice starts a wave and adds Bob: the server pushes "added".
  await a.page.locator("[data-action=new-wave]").click();
  await expect(editing(a.page)).toBeFocused();
  await a.page.keyboard.type("Lunch plans");
  await a.page.locator(".edit-done").click();
  await expect(editing(a.page)).toHaveCount(0);
  const waveId = decodeURIComponent(new URL(a.page.url()).hash.slice(1));
  await a.page.locator(".wave-add-participant").click();
  await a.page.locator("#wave-add-participant-input").fill(bob.address);
  await a.page.locator("#wave-add-participant-input").press("Enter");
  await expect.poll(() => pushed.length, { timeout: 20_000 }).toBe(1);
  expect(pushed[0]!.path).toBe(new URL(keys.endpoint).pathname);
  expect(pushed[0]!.headers["content-encoding"]).toBe("aes128gcm");
  expect(pushed[0]!.headers["authorization"]).toMatch(/^vapid /);
  const added = decrypt(pushed[0]!, keys) as Record<string, unknown>;
  expect(added).toMatchObject({ v: 1, kind: "added", title: "Lunch plans", waveId, author: alice.address, tag: `${waveId}/added` });

  // Alice writes a message: pushed when she is done.
  await a.page.locator(".reply-box").click();
  await expect(editing(a.page)).toBeFocused();
  await a.page.keyboard.type("Noon at the square");
  await a.page.keyboard.press("Shift+Enter");
  await expect.poll(() => pushed.length, { timeout: 20_000 }).toBe(2);
  const message = decrypt(pushed[1]!, keys) as Record<string, string>;
  expect(message).toMatchObject({ kind: "message", title: "Lunch plans", snippet: "Noon at the square", waveId });
  expect(message["tag"]).toBe(`${waveId}/${message["blipId"]}`);

  // The worker shows what the push service would deliver.
  await deliver(b.context, b.page, message);
  await expect.poll(() => notifications(b.page)).toHaveLength(1);
  const [shown] = await notifications(b.page);
  expect(shown).toMatchObject({ title: "Lunch plans", tag: message["tag"] });
  expect(shown!.body).toMatch(/: Noon at the square$/);

  // A click sends the open window to the wave and the message.
  await clickNotification(b.context);
  await expect(b.page.locator(".wave-title")).toHaveText("Lunch plans");
  const hash = decodeURIComponent(new URL(b.page.url()).hash);
  expect(hash).toContain(waveId);
  expect(hash).toContain(message["blipId"]);
  await expect.poll(() => notifications(b.page)).toHaveLength(0);

  // Bob is looking at that wave now: a push for it leaves nothing on screen.
  await b.page.bringToFront();
  expect(await b.page.evaluate(() => document.hasFocus())).toBe(true);
  await deliver(b.context, b.page, { ...message, snippet: "See you there" });
  await b.page.waitForTimeout(1500);
  expect(await notifications(b.page)).toEqual([]);
  // A push about another wave is shown as ever.
  await deliver(b.context, b.page, { ...message, waveId: "example.com/w+other", tag: "example.com/w+other/b+1" });
  await expect.poll(() => notifications(b.page)).toHaveLength(1);
  // And one the worker cannot read still shows something.
  await deliver(b.context, b.page, { kind: "from-the-future" });
  await expect.poll(async () => (await notifications(b.page)).map((n) => n.title)).toContain("Resonator");

  // Signing out removes the subscription on the server and in the browser.
  await b.page.locator(".topbar-settings").click();
  await b.page.locator("[data-action=sign-out]").click();
  await expect(b.page.locator(".auth-form")).toBeVisible();
  expect(await subscriptionKeys(b.page)).toBeNull();
  expect(await b.page.evaluate(() => localStorage.getItem("resonator.push"))).toBeNull();
  await signIn(b.page, bob);
  expect(await listed(b.page)).toEqual([]);
  await b.page.locator(".topbar-settings").click();
  await expect(b.page.locator("input[data-pref=push]")).not.toBeChecked();

  expect(a.problems).toEqual([]);
  expect(b.problems).toEqual([]);
  await a.context.close();
  await b.context.close();
});

test("the next person on the same browser starts with push off", async () => {
  const browser = full;
  const b = await open(browser, bob, true);
  await b.page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  await b.page.locator(".topbar-settings").click();
  await b.page.locator("input[data-pref=push]").click();
  await expect(b.page.locator("[data-testid=push-subscriptions] > li")).toHaveCount(1);
  await expect(b.page.locator("input[data-pref=push]")).toBeChecked();
  expect((await subscriptionKeys(b.page))?.endpoint.startsWith(pushOrigin)).toBe(true);

  // Bob's session ends without a sign-out in this browser (the cookie is gone).
  await b.context.clearCookies();
  await b.page.goto(servers.baseUrl);
  await b.page.reload();
  await signIn(b.page, alice);
  // The browser's subscription was Bob's: ended, and nothing made for Alice.
  await expect.poll(() => subscriptionKeys(b.page)).toBeNull();
  expect(await listed(b.page)).toEqual([]);
  await b.page.locator(".topbar-settings").click();
  await expect(b.page.locator("input[data-pref=push]")).not.toBeChecked();
  await b.context.close();
});

test("a browser without the permission is told so, and nothing is subscribed", async ({ browser }) => {
  const context = await browser.newContext();
  await context.addInitScript(fakePushManager, pushOrigin);
  // The headless shell refuses the question, as a person who blocks it does.
  const page = await context.newPage();
  await page.goto(servers.baseUrl);
  await signIn(page, alice);
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  await page.locator(".topbar-settings").click();
  const box = page.locator("input[data-pref=push]");
  await box.click();
  await expect(page.locator("[data-testid=push-problem]")).toContainText("blocked");
  await expect(box).not.toBeChecked();
  expect(await subscriptionKeys(page)).toBeNull();
  expect(await listed(page)).toEqual([]);
  await context.close();
});

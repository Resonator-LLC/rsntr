// What the service worker does on each of its events, over an
// environment that `sw.ts` fills from the worker's globals and tests fill
// with fakes.

import { type NewSubscription, PushApi, decodeBase64Url } from "../push/api";
import type { Requester } from "../request";
import {
  type ClientLike,
  PAGE_KEY,
  cacheName,
  cacheRule,
  cacheable,
  notificationData,
  notificationFor,
  parsePush,
  pickClient,
  staleCaches,
  watchedWave,
} from "./logic";

/** A window of the client, as the worker sees it. */
export interface WindowClientLike extends ClientLike {
  focus(): Promise<unknown>;
  postMessage(message: unknown): void;
}

export interface NotificationLike {
  close(): void;
}

/** The part of a `PushSubscription` used here. */
export interface SubscriptionLike {
  readonly endpoint: string;
  toJSON(): unknown;
}

export interface SwEnv {
  /** The name of the build; it names the cache. */
  readonly version: string;
  /** The paths kept at install: `/` and the build's files under `/assets/`. */
  readonly precache: readonly string[];
  readonly origin: string;
  readonly caches: CacheStorage;
  readonly fetch: typeof fetch;
  /** Requests to the server's API with the session cookie. */
  readonly request: Requester;
  windows(): Promise<readonly WindowClientLike[]>;
  openWindow(url: string): Promise<unknown>;
  claim(): Promise<void>;
  skipWaiting(): Promise<void>;
  showNotification(title: string, options: object): Promise<void>;
  notifications(tag: string): Promise<readonly NotificationLike[]>;
  /** Asks a window something; resolves with its answer, or null when none comes in time. */
  ask(client: WindowClientLike, message: unknown, timeoutMs: number): Promise<unknown>;
  subscription(): Promise<SubscriptionLike | null>;
  subscribe(applicationServerKey: Uint8Array<ArrayBuffer>): Promise<SubscriptionLike>;
  /** Resolves after `ms`; used for the page's network timeout. */
  wait(ms: number): Promise<void>;
}

/** The messages between the worker and a page (`page.ts`). */
export const OPEN_MESSAGE = "resonator:open";
export const WATCHING_MESSAGE = "resonator:watching";

/** How long a navigation waits for the network before the kept page is shown. */
export const PAGE_TIMEOUT_MS = 3000;
/** How long a window has to say whether it shows a wave. */
export const WATCHING_TIMEOUT_MS = 400;

// Cache storage can be missing or full (private windows): never fatal.
async function openCache(env: SwEnv): Promise<Cache | null> {
  try {
    return await env.caches.open(cacheName(env.version));
  } catch {
    return null;
  }
}

async function keep(env: SwEnv, key: string | Request, response: Response): Promise<void> {
  const cache = await openCache(env);
  try {
    await cache?.put(key, response);
  } catch {
    // Full or unavailable.
  }
}

async function kept(env: SwEnv, key: string | Request): Promise<Response | null> {
  try {
    return (await env.caches.match(key)) ?? null;
  } catch {
    return null;
  }
}

/** `install`: keeps the build's files. One missing file does not stop the rest. */
export async function onInstall(env: SwEnv): Promise<void> {
  const cache = await openCache(env);
  if (cache !== null) {
    await Promise.allSettled(
      env.precache.map(async (path) => {
        // The page is not immutable: ask the server, not the HTTP cache.
        const response = await env.fetch(path, path === PAGE_KEY ? { cache: "no-cache" } : {});
        if (cacheable(response)) {
          await cache.put(path, response);
        }
      }),
    );
  }
  // A new build's worker takes over at once: pages reload onto the new
  // build anyway (`app/updateCheck.ts`).
  await env.skipWaiting();
}

/** `activate`: drops the caches of builds before the last, and takes the open pages. */
export async function onActivate(env: SwEnv): Promise<void> {
  try {
    const names = await env.caches.keys();
    await Promise.all(staleCaches(names, cacheName(env.version)).map((name) => env.caches.delete(name)));
  } catch {
    // No cache storage: nothing to clean.
  }
  await env.claim();
}

/**
 * `fetch`: the answer to a request, or null to leave it to the browser.
 * `background` is given work that goes on after the answer.
 */
export function onFetch(env: SwEnv, request: Request, background: (work: Promise<unknown>) => void): Promise<Response> | null {
  const rule = cacheRule(request, env.origin);
  if (rule === "asset") {
    return answerAsset(env, request);
  }
  if (rule === "page") {
    return answerPage(env, request, background);
  }
  return null;
}

async function answerAsset(env: SwEnv, request: Request): Promise<Response> {
  const hit = await kept(env, request);
  if (hit !== null) {
    return hit;
  }
  const response = await env.fetch(request);
  if (cacheable(response)) {
    await keep(env, request, response.clone());
  }
  return response;
}

async function answerPage(env: SwEnv, request: Request, background: (work: Promise<unknown>) => void): Promise<Response> {
  // Network first: a new deploy's page is taken as soon as the server is
  // reached. The kept page is for no network, a slow one, and a server
  // that is down.
  const network = env.fetch(request).then(async (response) => {
    if (cacheable(response)) {
      await keep(env, PAGE_KEY, response.clone());
    }
    return response;
  });
  const slow = env.wait(PAGE_TIMEOUT_MS).then(() => null);
  let first: Response | null;
  try {
    first = await Promise.race([network, slow]);
  } catch {
    first = null;
  }
  if (first !== null && (first.ok || first.type === "opaqueredirect")) {
    return first;
  }
  const page = await kept(env, PAGE_KEY);
  if (page !== null) {
    // The request goes on and renews the kept page for the next time.
    background(network.catch(() => undefined));
    return page;
  }
  return first ?? network;
}

/**
 * `push`: shows the notification. Every push shows one: browsers demand
 * it (`userVisibleOnly`) and Safari ends a subscription that stays silent.
 *
 * If a window that is visible and has the focus shows that very wave, the
 * person is reading the message already. The notification is then shown
 * without sound and closed at once, so the rule is kept and nobody is
 * disturbed. The open client skips its own notification in the same case.
 *
 * A reminder is always shown. Its tag is that of the open client's own
 * notification of the same reminder, so the two show as one.
 */
export async function onPush(env: SwEnv, data: unknown): Promise<void> {
  const message = parsePush(data);
  const shown = notificationFor(message);
  const wave = watchedWave(message);
  const watched = wave !== null && (await isWatched(env, wave));
  await env.showNotification(shown.title, watched ? { ...shown.options, silent: true } : shown.options);
  if (watched && shown.options.tag !== undefined) {
    try {
      for (const notification of await env.notifications(shown.options.tag)) {
        notification.close();
      }
    } catch {
      // It stays; the tab's own notification replaces it by the tag.
    }
  }
}

async function isWatched(env: SwEnv, waveId: string): Promise<boolean> {
  try {
    const attended = (await env.windows()).filter((c) => c.focused && c.visibilityState === "visible");
    const answers = await Promise.all(
      attended.map((client) => env.ask(client, { type: WATCHING_MESSAGE, waveId }, WATCHING_TIMEOUT_MS).catch(() => null)),
    );
    return answers.some((answer) => answer === true);
  } catch {
    return false;
  }
}

/** `notificationclick`: brings a window forward at the wave or item, or opens one. */
export async function onNotificationClick(env: SwEnv, notification: NotificationLike & { readonly data?: unknown }): Promise<void> {
  notification.close();
  const { url } = notificationData(notification.data);
  let client: WindowClientLike | null = null;
  try {
    client = pickClient(await env.windows(), env.origin);
  } catch {
    client = null;
  }
  if (client === null) {
    await env.openWindow(url);
    return;
  }
  try {
    await client.focus();
  } catch {
    // The browser may refuse to focus; the window still goes to the place.
  }
  client.postMessage({ type: OPEN_MESSAGE, url });
}

/**
 * `pushsubscriptionchange`: the browser replaced the subscription. The
 * new one is posted with the kinds and label of the old one, and the old
 * entry is removed. If nobody is signed in the requests fail; the page
 * repairs it at its next start (`PushStore.sessionStarted`).
 */
export async function onSubscriptionChange(
  env: SwEnv,
  oldSubscription: SubscriptionLike | null,
  newSubscription: SubscriptionLike | null,
): Promise<void> {
  const api = new PushApi(env.request);
  const list = await api.list();
  const old = oldSubscription === null ? undefined : list.find((s) => s.endpoint === oldSubscription.endpoint);
  let subscription = newSubscription ?? (await env.subscription());
  if (subscription === null) {
    const key = await api.key();
    if (key === null) {
      return;
    }
    subscription = await env.subscribe(decodeBase64Url(key));
  }
  const what: NewSubscription = {
    subscription: subscription.toJSON(),
    ...(old !== undefined ? { kinds: old.kinds, label: old.label } : {}),
  };
  await api.add(what);
  if (old !== undefined && old.endpoint !== subscription.endpoint) {
    await api.remove(old.id);
  }
}

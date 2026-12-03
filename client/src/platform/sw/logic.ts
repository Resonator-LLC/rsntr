// The decisions of the service worker, as pure functions: what a push
// shows, where a tap leads, which requests it answers from its cache, and
// which caches it drops. `handlers.ts` binds them to the worker's events.

import { DEFAULT_PROJECTION, formatFragment, projectionRoute } from "../../app/route";

/** The message of a `push` event (docs/web-push.md). */
export interface PushMessage {
  readonly kind: "message" | "added" | "reminder";
  readonly title: string;
  readonly snippet: string;
  readonly author: string | null;
  readonly authorName: string | null;
  readonly waveId: string | null;
  readonly waveletId: string | null;
  readonly blipId: string | null;
  readonly route: string | null;
  readonly tag: string;
  readonly time: number;
}

const text = (value: unknown): string => (typeof value === "string" ? value : "");
const textOrNull = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);

/** The message of a push; null if it is malformed or of a kind not known here. */
export function parsePush(value: unknown): PushMessage | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const r = value as Record<string, unknown>;
  const kind = r["kind"];
  if (kind !== "message" && kind !== "added" && kind !== "reminder") {
    return null;
  }
  const waveId = textOrNull(r["waveId"]);
  if (kind !== "reminder" && waveId === null) {
    return null;
  }
  return {
    kind,
    title: text(r["title"]),
    snippet: text(r["snippet"]),
    author: textOrNull(r["author"]),
    authorName: textOrNull(r["authorName"]),
    waveId,
    waveletId: textOrNull(r["waveletId"]),
    blipId: textOrNull(r["blipId"]),
    route: textOrNull(r["route"]),
    tag: text(r["tag"]),
    time: typeof r["time"] === "number" ? r["time"] : 0,
  };
}

/**
 * The projection a planner item opens in: `ITEM_PLACE` of
 * `planner/stores/services.ts`, which this folder may not import. A build
 * without that projection opens its home instead (`Navigation`).
 */
export const ITEM_PROJECTION = "agenda";

/** The address in the client a tap opens: a path of this origin. */
export function urlForPush(message: PushMessage | null): string {
  if (message === null) {
    return "/";
  }
  if (message.kind === "reminder") {
    if (message.waveId !== null) {
      try {
        // The item in the planner, as `planner.routeOf` gives it.
        const wave = { waveId: message.waveId, waveletId: null, blipId: null };
        return `/#${formatFragment(projectionRoute(ITEM_PROJECTION, [], wave))}`;
      } catch {
        // An id the route cannot hold: the server's own path below.
      }
    }
    // A path of this server only: `//host` would lead elsewhere.
    const route = message.route;
    return route !== null && route.startsWith("/") && !route.startsWith("//") && !route.includes("\\") ? route : "/";
  }
  if (message.waveId === null) {
    return "/";
  }
  try {
    const fragment = formatFragment(
      projectionRoute(DEFAULT_PROJECTION, [], {
        waveId: message.waveId,
        waveletId: message.waveletId,
        blipId: message.blipId,
      }),
    );
    return `/#${fragment}`;
  } catch {
    // Ids the model refuses: open the app at least.
    return "/";
  }
}

/** What a tap needs, kept in the notification. */
export interface NotificationData {
  readonly url: string;
  readonly waveId: string | null;
}

/**
 * The wave whose reader needs no notification of this push, or null. A
 * reminder is about a time, not about news in the wave: it is shown also
 * to someone who looks at its wave.
 */
export function watchedWave(message: PushMessage | null): string | null {
  return message === null || message.kind === "reminder" ? null : message.waveId;
}

export interface ShownPush {
  readonly title: string;
  readonly options: {
    readonly body: string;
    readonly tag?: string;
    readonly icon: string;
    readonly timestamp?: number;
    readonly data: NotificationData;
  };
}

export const NOTIFICATION_ICON = "/icon-192.png";

/**
 * The notification of a push. The text is that of the open client's own
 * notification (`Notifier.text` in `app/notifier.ts`), and the tag is the
 * same, so the two replace each other. A push that cannot be read still
 * gives a notification: browsers end a subscription that stays silent.
 */
export function notificationFor(message: PushMessage | null): ShownPush {
  const data: NotificationData = { url: urlForPush(message), waveId: message?.waveId ?? null };
  if (message === null) {
    return { title: "Resonator", options: { body: "Something is new.", icon: NOTIFICATION_ICON, data } };
  }
  const snippet = message.snippet.trim();
  let title: string;
  let body: string;
  if (message.kind === "reminder") {
    title = message.title.trim() === "" ? "Reminder" : message.title.trim();
    body = snippet;
  } else {
    const name = message.authorName ?? message.author ?? "Someone";
    title = message.title.trim() === "" ? "Untitled wave" : message.title.trim();
    if (message.kind === "added") {
      body = snippet === "" ? `${name} added you` : `${name} added you\n${snippet}`;
    } else {
      body = snippet === "" ? name : `${name}: ${snippet}`;
    }
  }
  return {
    title,
    options: {
      body,
      ...(message.tag !== "" ? { tag: message.tag } : {}),
      icon: NOTIFICATION_ICON,
      ...(message.time > 0 ? { timestamp: message.time } : {}),
      data,
    },
  };
}

/** The data of a clicked notification; anything else opens the app. */
export function notificationData(value: unknown): NotificationData {
  if (typeof value === "object" && value !== null) {
    const r = value as Record<string, unknown>;
    const url = r["url"];
    if (typeof url === "string" && url.startsWith("/") && !url.startsWith("//")) {
      return { url, waveId: textOrNull(r["waveId"]) };
    }
  }
  return { url: "/", waveId: null };
}

/** The part of a window client the worker looks at. */
export interface ClientLike {
  readonly url: string;
  readonly focused: boolean;
  readonly visibilityState: string;
}

/** The window a tap brings forward: the focused one, else a visible one, else any. */
export function pickClient<C extends ClientLike>(clients: readonly C[], origin: string): C | null {
  const mine = clients.filter((c) => {
    try {
      return new URL(c.url).origin === origin;
    } catch {
      return false;
    }
  });
  return mine.find((c) => c.focused) ?? mine.find((c) => c.visibilityState === "visible") ?? mine[0] ?? null;
}

// ---- cache ----

/** The caches of the app's files are named `resonator-app-<build>`. */
export const CACHE_PREFIX = "resonator-app-";

export function cacheName(version: string): string {
  return `${CACHE_PREFIX}${version}`;
}

/** The key of the page (`index.html`) in the cache. */
export const PAGE_KEY = "/";

/**
 * What the worker does with a request:
 * - `asset`: a file under `/assets/`. Its name has a content hash, so the
 *   cached copy is always right. Cache first.
 * - `page`: a navigation to `/`. Network first, the cached page when the
 *   network fails or is slow.
 * - `null`: not the worker's business. The browser asks the server as if
 *   there were no worker. Every API path, the socket, wave links, `/?token=`
 *   and all that is not a GET end here, so nothing of them is ever cached.
 */
export type CacheRule = "asset" | "page" | null;

export function cacheRule(request: { readonly method: string; readonly url: string; readonly mode: string }, origin: string): CacheRule {
  if (request.method !== "GET") {
    return null;
  }
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return null;
  }
  if (url.origin !== origin) {
    return null;
  }
  if (url.pathname.startsWith("/assets/")) {
    return "asset";
  }
  if (url.pathname === "/" && url.search === "" && request.mode === "navigate") {
    return "page";
  }
  return null;
}

/**
 * The caches to delete when a new worker takes over: every app cache
 * except its own and the newest older one, which tabs still on the build
 * before may be using. `names` is in the order of creation.
 */
export function staleCaches(names: readonly string[], current: string): string[] {
  const older = names.filter((n) => n.startsWith(CACHE_PREFIX) && n !== current);
  const keep = older[older.length - 1];
  return older.filter((n) => n !== keep);
}

/** Whether a response may be kept: a full answer of this origin. */
export function cacheable(response: { readonly status: number; readonly type: string }): boolean {
  return response.status === 200 && (response.type === "basic" || response.type === "default");
}

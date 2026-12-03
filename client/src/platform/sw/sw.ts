// The service worker of the installed web app: the entry of `dist/sw.js`.
// It keeps the app's own files so the app opens at once, and shows the
// pushes of the server (docs/web-push.md). It keeps no waves and no API
// answers. The logic is in `logic.ts` and `handlers.ts`; this file only
// binds it to the worker's globals.
//
// Built as one classic script by the `serviceWorker` plugin in
// `vite.config.ts`, which also fills in the two constants below.

import { fetchRequester } from "../request";
import {
  type NotificationLike,
  type SubscriptionLike,
  type SwEnv,
  type WindowClientLike,
  onActivate,
  onFetch,
  onInstall,
  onNotificationClick,
  onPush,
  onSubscriptionChange,
} from "./handlers";

declare const __SW_VERSION__: string;
declare const __SW_PRECACHE__: readonly string[];

// The page's TypeScript has the DOM types, not the worker's: the parts of
// the worker scope used here are spelled out.
interface ExtendableEventLike {
  waitUntil(work: Promise<unknown>): void;
}

interface WorkerScope {
  readonly location: { readonly origin: string };
  readonly caches: CacheStorage;
  readonly registration: ServiceWorkerRegistration;
  readonly clients: {
    matchAll(options: { type: "window"; includeUncontrolled: boolean }): Promise<WindowClientLike[]>;
    openWindow(url: string): Promise<unknown>;
    claim(): Promise<void>;
  };
  skipWaiting(): Promise<void>;
  fetch: typeof fetch;
  addEventListener(type: string, listener: (event: never) => void): void;
}

const scope = self as unknown as WorkerScope;

const env: SwEnv = {
  version: __SW_VERSION__,
  precache: __SW_PRECACHE__,
  origin: scope.location.origin,
  caches: scope.caches,
  fetch: (input, init) => scope.fetch(input, init),
  request: fetchRequester((input, init) => scope.fetch(input, init)),
  windows: () => scope.clients.matchAll({ type: "window", includeUncontrolled: true }),
  openWindow: (url) => scope.clients.openWindow(url),
  claim: () => scope.clients.claim(),
  skipWaiting: () => scope.skipWaiting(),
  showNotification: (title, options) => scope.registration.showNotification(title, options as NotificationOptions),
  notifications: (tag) => scope.registration.getNotifications({ tag }),
  ask: (client, message, timeoutMs) =>
    new Promise((resolve) => {
      const channel = new MessageChannel();
      const timer = setTimeout(() => resolve(null), timeoutMs);
      channel.port1.onmessage = (event: MessageEvent) => {
        clearTimeout(timer);
        resolve(event.data);
      };
      (client as unknown as { postMessage(message: unknown, transfer: Transferable[]): void }).postMessage(message, [
        channel.port2,
      ]);
    }),
  subscription: () => scope.registration.pushManager.getSubscription(),
  subscribe: (applicationServerKey) =>
    scope.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey }),
  wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

scope.addEventListener("install", (event: ExtendableEventLike) => {
  event.waitUntil(onInstall(env));
});

scope.addEventListener("activate", (event: ExtendableEventLike) => {
  event.waitUntil(onActivate(env));
});

scope.addEventListener(
  "fetch",
  (event: ExtendableEventLike & { readonly request: Request; respondWith(response: Promise<Response>): void }) => {
    const answer = onFetch(env, event.request, (work) => event.waitUntil(work));
    if (answer !== null) {
      // A failure in the worker must not break the page: ask the server.
      event.respondWith(answer.catch(() => scope.fetch(event.request)));
    }
  },
);

scope.addEventListener("push", (event: ExtendableEventLike & { readonly data: { json(): unknown } | null }) => {
  let data: unknown = null;
  try {
    data = event.data?.json() ?? null;
  } catch {
    // Not JSON: a notification is shown all the same.
  }
  event.waitUntil(onPush(env, data));
});

scope.addEventListener(
  "notificationclick",
  (event: ExtendableEventLike & { readonly notification: NotificationLike & { readonly data?: unknown } }) => {
    event.waitUntil(onNotificationClick(env, event.notification));
  },
);

scope.addEventListener(
  "pushsubscriptionchange",
  (
    event: ExtendableEventLike & {
      readonly oldSubscription?: SubscriptionLike | null;
      readonly newSubscription?: SubscriptionLike | null;
    },
  ) => {
    event.waitUntil(
      onSubscriptionChange(env, event.oldSubscription ?? null, event.newSubscription ?? null).catch(() => undefined),
    );
  },
);

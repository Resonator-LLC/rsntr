// Web Push of this browser for the signed-in account: the switch of
// Settings, the list of the account's subscribed browsers, and the upkeep
// that docs/web-push.md asks of the client ("What the client does").
//
// Off by default per person. A subscription of this browser belongs to
// the account that switched it on here; that address is remembered in the
// browser. Another account signing in finds the switch off.

import { type Signal, batch, signal } from "@preact/signals";

import { RequestError } from "../request";
import { PUSH_KINDS, type PushApi, type PushKind, type PushSubscriptionInfo, decodeBase64Url, madeForKey } from "./api";
import type { PushSupport } from "./support";

/** The part of a `PushSubscription` used here. */
export interface BrowserSubscription {
  readonly endpoint: string;
  readonly options?: { readonly applicationServerKey?: ArrayBuffer | null };
  toJSON(): unknown;
  unsubscribe(): Promise<boolean>;
}

/** The part of a `PushManager` used here. */
export interface PushManagerLike {
  getSubscription(): Promise<BrowserSubscription | null>;
  subscribe(options: { userVisibleOnly: boolean; applicationServerKey: Uint8Array<ArrayBuffer> }): Promise<BrowserSubscription>;
}

export interface PushEnv {
  readonly support: PushSupport;
  /** The push manager of the service worker's registration; null without one. */
  manager(): Promise<PushManagerLike | null>;
  permission(): NotificationPermission;
  requestPermission(): Promise<NotificationPermission>;
  /** Who switched push on in this browser, kept across visits. */
  readonly memory: { get(): string | null; set(value: string | null): void };
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/** What the session says, at each sign-in. */
export interface PushSession {
  readonly address: string;
  /** `/session` has `web_push: true`. */
  readonly webPush: boolean;
  /** A device node: never Web Push. */
  readonly device: boolean;
}

interface Remembered {
  readonly address: string;
  readonly kinds: readonly PushKind[];
}

function parseRemembered(text: string | null): Remembered | null {
  if (text === null) {
    return null;
  }
  try {
    const value = JSON.parse(text) as { address?: unknown; kinds?: unknown };
    if (typeof value.address !== "string") {
      return null;
    }
    const kinds = Array.isArray(value.kinds)
      ? PUSH_KINDS.filter((kind) => (value.kinds as unknown[]).includes(kind))
      : [...PUSH_KINDS];
    return { address: value.address, kinds };
  } catch {
    return null;
  }
}

/** After the session ended, the subscription of this browser is ended this much later. */
export const SIGNED_OUT_GRACE_MS = 10_000;
/** Sign-out does not wait longer than this for the server. */
export const SIGN_OUT_WAIT_MS = 4_000;

export const PUSH_TEXT = {
  blocked: "Notifications are blocked for this site. Allow them in the browser's site settings.",
  full: "This account has the most browsers it may have. Remove one below, then try again.",
  failed: "Could not switch notifications on. Try again.",
  offFailed: "Could not reach the server. Try again.",
  noWorker: "Reload the page and try again.",
} as const;

export class PushStore {
  /** Whether to show anything: the server has Web Push and the browser can take it (or could, on iOS). */
  readonly available: Signal<boolean> = signal(false);
  /** This browser is subscribed for the signed-in account. */
  readonly on: Signal<boolean> = signal(false);
  readonly busy: Signal<boolean> = signal(false);
  /** The kinds this browser gets. */
  readonly kinds: Signal<readonly PushKind[]> = signal<readonly PushKind[]>([...PUSH_KINDS]);
  /** The account's subscribed browsers; null until loaded. */
  readonly subscriptions: Signal<readonly PushSubscriptionInfo[] | null> = signal<readonly PushSubscriptionInfo[] | null>(null);
  /** The endpoint of this browser's subscription, to mark it in the list. */
  readonly ownEndpoint: Signal<string | null> = signal<string | null>(null);
  readonly problem: Signal<string | null> = signal<string | null>(null);

  private session: PushSession | null = null;
  private graceTimer: unknown = null;

  constructor(
    private readonly api: PushApi,
    private readonly env: PushEnv,
  ) {}

  get support(): PushSupport {
    return this.env.support;
  }

  private cancelGrace(): void {
    if (this.graceTimer !== null) {
      this.env.clearTimeout(this.graceTimer);
      this.graceTimer = null;
    }
  }

  private remember(kinds: readonly PushKind[]): void {
    if (this.session !== null) {
      this.env.memory.set(JSON.stringify({ address: this.session.address, kinds }));
    }
  }

  private reset(): void {
    batch(() => {
      this.on.value = false;
      this.busy.value = false;
      this.kinds.value = [...PUSH_KINDS];
      this.subscriptions.value = null;
      this.ownEndpoint.value = null;
      this.problem.value = null;
    });
  }

  /**
   * This browser's subscription, if it remembers having one. A browser
   * that never switched push on is not asked at all: nothing is gained,
   * and some WebKit builds without a push service never answer.
   */
  private async current(): Promise<BrowserSubscription | null> {
    if (this.env.support !== "ok" || this.env.memory.get() === null) {
      return null;
    }
    const manager = await this.env.manager();
    return manager === null ? null : manager.getSubscription();
  }

  /** Ends this browser's subscription and forgets whose it was. Never rejects. */
  private async dropLocal(): Promise<void> {
    try {
      await (await this.current())?.unsubscribe();
    } catch {
      // Nothing to end.
    }
    this.env.memory.set(null);
    batch(() => {
      this.on.value = false;
      this.ownEndpoint.value = null;
    });
  }

  /**
   * Somebody signed in. If this browser has a subscription, it is checked
   * (steps 5 of "What the client does"): one that is not this account's
   * is ended; one made for another server key is made again; one the
   * server no longer lists is posted again. Without a subscription this
   * asks the server nothing.
   */
  async sessionStarted(session: PushSession): Promise<void> {
    this.cancelGrace();
    this.session = session;
    this.reset();
    const serverOn = session.webPush && !session.device;
    this.available.value = serverOn && this.env.support !== "none";
    if (this.env.support !== "ok" || this.env.memory.get() === null) {
      return;
    }
    try {
      const manager = await this.env.manager();
      let subscription = (await manager?.getSubscription()) ?? null;
      if (manager === null || manager === undefined || subscription === null) {
        return;
      }
      const remembered = parseRemembered(this.env.memory.get());
      if (!serverOn || remembered === null || remembered.address !== session.address) {
        await this.dropLocal();
        return;
      }
      const key = await this.api.key();
      if (key === null) {
        this.available.value = false;
        await this.dropLocal();
        return;
      }
      const list = await this.api.list();
      let mine = list.find((s) => s.endpoint === subscription?.endpoint);
      if (!madeForKey(subscription.options?.applicationServerKey, key)) {
        // The server lost its key file: this subscription is dead.
        await subscription.unsubscribe();
        if (mine !== undefined) {
          await this.api.remove(mine.id);
          mine = undefined;
        }
        subscription = await manager.subscribe({ userVisibleOnly: true, applicationServerKey: decodeBase64Url(key) });
      }
      let kinds = remembered.kinds;
      if (mine === undefined) {
        // The server removed it (the push service called it gone), or it is new.
        await this.api.add({ subscription: subscription.toJSON(), kinds });
      } else {
        kinds = mine.kinds;
      }
      if (this.session !== session) {
        return;
      }
      this.remember(kinds);
      batch(() => {
        this.on.value = true;
        this.kinds.value = kinds;
        this.ownEndpoint.value = subscription?.endpoint ?? null;
      });
    } catch {
      // Unreachable server: the next start checks again. The switch shows
      // what the browser has.
      if (this.session === session) {
        const subscription = await this.current().catch(() => null);
        batch(() => {
          this.on.value = subscription !== null;
          this.ownEndpoint.value = subscription?.endpoint ?? null;
        });
      }
    }
  }

  /**
   * The session ended. After a sign-out the subscription is gone already
   * (`beforeSignOut`). If the server ended the session, the browser's
   * subscription is ended a little later, unless the same person is back
   * by then (a refused connection signs in again by itself).
   */
  sessionEnded(): void {
    this.session = null;
    this.reset();
    this.available.value = false;
    if (this.env.support !== "ok" || this.env.memory.get() === null || this.graceTimer !== null) {
      return;
    }
    this.graceTimer = this.env.setTimeout(() => {
      this.graceTimer = null;
      if (this.session === null) {
        void this.dropLocal();
      }
    }, SIGNED_OUT_GRACE_MS);
  }

  /** Settings is shown: the list of the account's browsers. */
  async load(): Promise<void> {
    if (!this.available.value || this.env.support !== "ok" || this.session === null) {
      return;
    }
    try {
      const [list, subscription] = await Promise.all([this.api.list(), this.current()]);
      const mine = subscription === null ? undefined : list.find((s) => s.endpoint === subscription.endpoint);
      batch(() => {
        this.subscriptions.value = list;
        this.ownEndpoint.value = subscription?.endpoint ?? null;
        if (mine !== undefined && this.on.value) {
          this.kinds.value = mine.kinds;
        }
      });
    } catch (error) {
      if (error instanceof RequestError && error.status === 404) {
        this.available.value = false;
      }
    }
  }

  /** The switch, on. Asks for permission; call it from the click. */
  async enable(): Promise<void> {
    const session = this.session;
    if (session === null || this.busy.value || this.env.support !== "ok") {
      return;
    }
    batch(() => {
      this.busy.value = true;
      this.problem.value = null;
    });
    try {
      let permission = this.env.permission();
      if (permission !== "granted") {
        permission = await this.env.requestPermission();
      }
      if (permission !== "granted") {
        this.problem.value = PUSH_TEXT.blocked;
        return;
      }
      const key = await this.api.key();
      if (key === null) {
        this.available.value = false;
        return;
      }
      const manager = await this.env.manager();
      if (manager === null) {
        this.problem.value = PUSH_TEXT.noWorker;
        return;
      }
      let subscription = await manager.getSubscription();
      if (subscription !== null && !madeForKey(subscription.options?.applicationServerKey, key)) {
        await subscription.unsubscribe();
        subscription = null;
      }
      subscription ??= await manager.subscribe({ userVisibleOnly: true, applicationServerKey: decodeBase64Url(key) });
      const kinds = this.kinds.value;
      try {
        await this.api.add({ subscription: subscription.toJSON(), kinds });
      } catch (error) {
        // Not stored: do not leave a subscription nobody pushes to.
        await subscription.unsubscribe().catch(() => false);
        this.problem.value = error instanceof RequestError && error.status === 409 ? PUSH_TEXT.full : PUSH_TEXT.failed;
        return;
      }
      this.remember(kinds);
      batch(() => {
        this.on.value = true;
        this.ownEndpoint.value = subscription.endpoint;
      });
    } catch {
      this.problem.value = this.env.permission() === "denied" ? PUSH_TEXT.blocked : PUSH_TEXT.failed;
    } finally {
      this.busy.value = false;
    }
    await this.load();
  }

  /** Removes the server's entry of this browser, then ends the subscription. */
  private async turnOff(): Promise<void> {
    const subscription = await this.current();
    if (subscription !== null) {
      const mine = (await this.api.list()).find((s) => s.endpoint === subscription.endpoint);
      if (mine !== undefined) {
        await this.api.remove(mine.id);
      }
    }
    await this.dropLocal();
  }

  /** The switch, off. */
  async disable(): Promise<void> {
    if (this.busy.value) {
      return;
    }
    batch(() => {
      this.busy.value = true;
      this.problem.value = null;
    });
    try {
      await this.turnOff();
    } catch {
      this.problem.value = PUSH_TEXT.offFailed;
    } finally {
      this.busy.value = false;
    }
    await this.load();
  }

  /**
   * Before the session cookie is given up: the same as switching off, so
   * that the next person on this browser does not get this person's
   * notifications. It does not hold the sign-out up for long; if the
   * server cannot be reached the browser's subscription is ended anyway,
   * and the server drops its entry at the next push.
   */
  async beforeSignOut(): Promise<void> {
    if (this.env.support !== "ok" || this.env.memory.get() === null) {
      return;
    }
    let timer: unknown = null;
    const late = new Promise<void>((resolve) => {
      timer = this.env.setTimeout(resolve, SIGN_OUT_WAIT_MS);
    });
    try {
      await Promise.race([this.turnOff(), late]);
    } catch {
      await this.dropLocal();
    } finally {
      this.env.clearTimeout(timer);
    }
  }

  /** One kind on or off for this browser. */
  async setKind(kind: PushKind, wanted: boolean): Promise<void> {
    const kinds = PUSH_KINDS.filter((k) => (k === kind ? wanted : this.kinds.value.includes(k)));
    const before = this.kinds.value;
    this.kinds.value = kinds;
    if (!this.on.value) {
      return;
    }
    try {
      const subscription = await this.current();
      if (subscription === null) {
        return;
      }
      // Posting the same endpoint again changes its kinds.
      await this.api.add({ subscription: subscription.toJSON(), kinds });
      this.remember(kinds);
      this.problem.value = null;
    } catch {
      batch(() => {
        this.kinds.value = before;
        this.problem.value = PUSH_TEXT.offFailed;
      });
    }
    await this.load();
  }

  /** Removes one of the account's browsers from the list. */
  async remove(id: number): Promise<void> {
    const entry = this.subscriptions.value?.find((s) => s.id === id);
    if (entry !== undefined && entry.endpoint === this.ownEndpoint.value) {
      await this.disable();
      return;
    }
    try {
      await this.api.remove(id);
      this.problem.value = null;
    } catch {
      this.problem.value = PUSH_TEXT.offFailed;
    }
    await this.load();
  }
}

/** The store for this page. `ready` resolves with the worker's registration. */
export function browserPushEnv(support: PushSupport): PushEnv {
  const KEY = "resonator.push";
  return {
    support,
    manager: async () => {
      const registration = await navigator.serviceWorker.getRegistration("/");
      if (registration === undefined) {
        return null;
      }
      if (registration.active === null) {
        // Installing: subscribing needs an active worker.
        await navigator.serviceWorker.ready;
      }
      return registration.pushManager as unknown as PushManagerLike;
    },
    permission: () => Notification.permission,
    requestPermission: () => Notification.requestPermission(),
    memory: {
      get: () => {
        try {
          return localStorage.getItem(KEY);
        } catch {
          return null;
        }
      },
      set: (value) => {
        try {
          if (value === null) {
            localStorage.removeItem(KEY);
          } else {
            localStorage.setItem(KEY, value);
          }
        } catch {
          // No storage: the next start ends a subscription it cannot place.
        }
      },
    },
    setTimeout: (callback, ms) => setTimeout(callback, ms),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  };
}

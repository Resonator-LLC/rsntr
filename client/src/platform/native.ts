// The bridge to the Resonator apps (apps/ios, apps/android): local
// notifications for reminders and notices, and "opened from a notification".
// The protocol is in docs/native-bridge.md.
//
// In a plain browser, in an app older than the bridge, or in an app that
// speaks another version of the protocol, the bridge is "not available":
// every call resolves to a harmless value and nothing throws.

import { inResonatorApp } from "../app/appShell";

/** The protocol version this client speaks (the `v` of every message). */
export const NATIVE_PROTOCOL_VERSION = 1;

/** iOS keeps at most 64 pending local notifications for one app. */
export const MAX_PENDING = 64;

/** A reminder to ring as a local notification. */
export interface Reminder {
  /** Stable for the reminder: the same id replaces, and `cancel` takes it. */
  readonly id: string;
  /** When to ring: milliseconds since the epoch. */
  readonly at: number;
  readonly title: string;
  readonly body: string;
  /** Where a tap leads: a URL fragment (`~agenda:example.com/w+abc`), with or without `#`. */
  readonly route: string;
}

/** A notice to show at once, such as a new message. */
export interface NativeNotice {
  /** The same id replaces an earlier notice. */
  readonly id: string;
  readonly title: string;
  readonly body: string;
  /** Where a tap leads: a URL fragment. */
  readonly route: string;
}

/** `default`: not asked yet. `unavailable`: no bridge. */
export type NativePermission = "granted" | "denied" | "default" | "unavailable";

/** The wire to the app: text out, text in. */
export interface NativePort {
  post(text: string): void;
  /** Sets the one receiver of the app's messages. */
  listen(receive: (text: string) => void): void;
}

type Json = Record<string, unknown>;

/** What the app said about itself in its answer to `hello`. */
interface Hello {
  readonly platform: string;
  readonly maxPending: number;
}

interface Waiting {
  readonly resolve: (reply: Json | null) => void;
  readonly timer: ReturnType<typeof setTimeout> | null;
}

export interface NativeBridgeOptions {
  /** How long to wait for an answer, in milliseconds. */
  readonly timeoutMs?: number;
  readonly now?: () => number;
}

const TITLE_MAX = 200;
const BODY_MAX = 500;
const ROUTE_MAX = 2000;
const ID_MAX = 200;

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clip(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) : text;
}

/** A fragment without its `#`. */
function bareRoute(route: string): string {
  return clip(route.startsWith("#") ? route.slice(1) : route, ROUTE_MAX);
}

function permissionOf(value: unknown): NativePermission {
  return value === "granted" || value === "denied" || value === "default" ? value : "unavailable";
}

export class NativeBridge {
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private readonly waiting = new Map<number, Waiting>();
  private readonly openedListeners = new Set<(route: string) => void>();
  private readonly wakeListeners = new Set<() => void>();
  private readonly permissionListeners = new Set<(permission: NativePermission) => void>();
  /** A route opened before anyone listened. */
  private openedEarly: string | null = null;
  private hello: Promise<Hello | null> | null = null;
  private nextId = 1;

  /** `port` is null where there is no app around the page. */
  constructor(
    private readonly port: NativePort | null,
    options: NativeBridgeOptions = {},
  ) {
    this.timeoutMs = options.timeoutMs ?? 5000;
    this.now = options.now ?? Date.now;
    port?.listen((text) => this.receive(text));
  }

  /** Whether the app answers and speaks this protocol version. */
  async available(): Promise<boolean> {
    return (await this.connect()) !== null;
  }

  /** `ios` or `android`; null if not available. */
  async platform(): Promise<string | null> {
    return (await this.connect())?.platform ?? null;
  }

  /** Whether the app may show notifications. Never asks the person. */
  async permissionStatus(): Promise<NativePermission> {
    const reply = await this.call("permissionStatus", {});
    return reply === null ? "unavailable" : permissionOf(reply["permission"]);
  }

  /** Asks the person (once; the system remembers the answer). Call it from a tap. */
  async requestPermission(): Promise<NativePermission> {
    // The system's question stays up as long as the person likes.
    const reply = await this.call("requestPermission", {}, 0);
    const permission = reply === null ? "unavailable" : permissionOf(reply["permission"]);
    for (const listener of [...this.permissionListeners]) {
      listener(permission);
    }
    return permission;
  }

  /**
   * Replaces the whole schedule by `reminders`. Those already due are left
   * out; of the rest the soonest are kept, as many as the app holds (64 on
   * iOS). Returns how many the app scheduled; 0 if not available.
   */
  async schedule(reminders: readonly Reminder[]): Promise<number> {
    const hello = await this.connect();
    if (hello === null) {
      return 0;
    }
    const reply = await this.call("schedule", { reminders: this.soonest(reminders, hello.maxPending) });
    const scheduled = reply?.["scheduled"];
    return typeof scheduled === "number" && Number.isFinite(scheduled) ? scheduled : 0;
  }

  /** The soonest `limit` reminders still to come, one per id, as sent to the app. */
  soonest(reminders: readonly Reminder[], limit: number = MAX_PENDING): Reminder[] {
    const now = this.now();
    const byId = new Map<string, Reminder>();
    for (const reminder of reminders) {
      if (reminder.id === "" || !Number.isFinite(reminder.at) || reminder.at <= now) {
        continue;
      }
      byId.set(clip(reminder.id, ID_MAX), {
        id: clip(reminder.id, ID_MAX),
        at: Math.floor(reminder.at),
        title: clip(reminder.title, TITLE_MAX),
        body: clip(reminder.body, BODY_MAX),
        route: bareRoute(reminder.route),
      });
    }
    return [...byId.values()].sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1)).slice(0, Math.max(0, limit));
  }

  /** Takes one reminder out of the schedule. */
  async cancel(id: string): Promise<void> {
    await this.call("cancel", { reminderId: clip(id, ID_MAX) });
  }

  /**
   * Shows a notice at once. The app shows it only while it is not in
   * front. Returns whether it was shown.
   */
  async notify(notice: NativeNotice): Promise<boolean> {
    const reply = await this.call("notify", {
      notice: {
        id: clip(notice.id, ID_MAX),
        title: clip(notice.title, TITLE_MAX),
        body: clip(notice.body, BODY_MAX),
        route: bareRoute(notice.route),
      },
    });
    return reply?.["shown"] === true;
  }

  /**
   * Calls back with the route (a fragment without `#`) of a notification
   * the person tapped: at once if the app was started by the tap, and
   * later for each tap. Returns a function that stops it.
   */
  onOpened(listener: (route: string) => void): () => void {
    this.openedListeners.add(listener);
    if (this.openedEarly !== null) {
      const route = this.openedEarly;
      this.openedEarly = null;
      listener(route);
    }
    // The answer to `hello` carries the route the app was started with.
    void this.connect();
    return () => {
      this.openedListeners.delete(listener);
    };
  }

  /** Calls back when a silent push woke the app (iOS). */
  onWake(listener: () => void): () => void {
    this.wakeListeners.add(listener);
    return () => {
      this.wakeListeners.delete(listener);
    };
  }

  /** Calls back with the answer each time the person was asked for permission. */
  onPermission(listener: (permission: NativePermission) => void): () => void {
    this.permissionListeners.add(listener);
    return () => {
      this.permissionListeners.delete(listener);
    };
  }

  // The handshake, done once. An app that does not answer, or answers
  // with another version, stays "not available" for the life of the page.
  private connect(): Promise<Hello | null> {
    this.hello ??= this.send("hello", {}, this.timeoutMs).then((reply) => {
      if (reply === null || reply["ok"] !== true || reply["v"] !== NATIVE_PROTOCOL_VERSION) {
        return null;
      }
      const max = reply["maxPending"];
      const opened = reply["opened"];
      if (typeof opened === "string") {
        this.opened(opened);
      }
      return {
        platform: typeof reply["platform"] === "string" ? reply["platform"] : "",
        maxPending: typeof max === "number" && max >= 1 ? Math.min(Math.floor(max), MAX_PENDING) : MAX_PENDING,
      };
    });
    return this.hello;
  }

  /** A request after the handshake; null if not available or refused. */
  private async call(type: string, payload: Json, timeoutMs: number = this.timeoutMs): Promise<Json | null> {
    if ((await this.connect()) === null) {
      return null;
    }
    const reply = await this.send(type, payload, timeoutMs);
    return reply !== null && reply["ok"] === true ? reply : null;
  }

  /** Posts one request; resolves with its answer, or null. `timeoutMs` 0 waits for ever. */
  private send(type: string, payload: Json, timeoutMs: number): Promise<Json | null> {
    const port = this.port;
    if (port === null) {
      return Promise.resolve(null);
    }
    const id = this.nextId++;
    return new Promise((resolve) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.waiting.delete(id);
              resolve(null);
            }, timeoutMs)
          : null;
      this.waiting.set(id, { resolve, timer });
      try {
        port.post(JSON.stringify({ ...payload, v: NATIVE_PROTOCOL_VERSION, id, type }));
      } catch {
        this.settle(id, null);
      }
    });
  }

  private settle(id: number, reply: Json | null): void {
    const waiting = this.waiting.get(id);
    if (waiting === undefined) {
      return;
    }
    this.waiting.delete(id);
    if (waiting.timer !== null) {
      clearTimeout(waiting.timer);
    }
    waiting.resolve(reply);
  }

  private opened(route: string): void {
    const bare = bareRoute(route);
    if (this.openedListeners.size === 0) {
      this.openedEarly = bare;
      return;
    }
    for (const listener of [...this.openedListeners]) {
      listener(bare);
    }
  }

  /** A message of the app: an answer (`re`) or an event (`event`). */
  private receive(text: string): void {
    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    if (!isObject(message)) {
      return;
    }
    if (typeof message["re"] === "number") {
      this.settle(message["re"], message);
      return;
    }
    if (message["v"] !== NATIVE_PROTOCOL_VERSION) {
      return;
    }
    if (message["event"] === "opened" && typeof message["route"] === "string") {
      this.opened(message["route"]);
    } else if (message["event"] === "wake") {
      for (const listener of [...this.wakeListeners]) {
        listener();
      }
    }
  }
}

/** The window as the apps prepare it. */
interface AppWindow {
  /** iOS: a `WKScriptMessageHandler` named `resonatorNative`. */
  webkit?: { messageHandlers?: { resonatorNative?: { postMessage(text: string): void } } };
  /** iOS answers and events arrive here (`evaluateJavaScript`). */
  __resonatorNativeReceive?: (text: string) => void;
  /** Android: a `WebMessageListener` object. */
  resonatorNative?: { postMessage(text: string): void; onmessage: ((event: { data: unknown }) => void) | null };
  navigator?: { userAgent?: string };
}

/** The app's port in this window; null in a browser or an app without the bridge. */
export function findNativePort(win: unknown = globalThis): NativePort | null {
  const app = win as AppWindow;
  if (!inResonatorApp(app.navigator?.userAgent ?? "")) {
    return null;
  }
  const ios = app.webkit?.messageHandlers?.resonatorNative;
  if (ios !== undefined && typeof ios.postMessage === "function") {
    return {
      post: (text) => ios.postMessage(text),
      listen: (receive) => {
        app.__resonatorNativeReceive = receive;
      },
    };
  }
  const android = app.resonatorNative;
  if (android !== undefined && android !== null && typeof android.postMessage === "function") {
    return {
      post: (text) => android.postMessage(text),
      listen: (receive) => {
        android.onmessage = (event) => {
          if (typeof event.data === "string") {
            receive(event.data);
          }
        };
      },
    };
  }
  return null;
}

const bridges = new WeakMap<object, NativeBridge>();

/**
 * The bridge of a window: one per window, made at the first call. In a
 * plain browser it is a bridge that is not available.
 */
export function nativeBridge(win: object = globalThis): NativeBridge {
  let bridge = bridges.get(win);
  if (bridge === undefined) {
    bridge = new NativeBridge(findNativePort(win));
    bridges.set(win, bridge);
  }
  return bridge;
}

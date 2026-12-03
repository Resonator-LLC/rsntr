import { describe, expect, it } from "vitest";

import type { Answer } from "../request";
import { PushApi, decodeBase64Url, madeForKey } from "./api";
import {
  type BrowserSubscription,
  PUSH_TEXT,
  type PushEnv,
  type PushManagerLike,
  PushStore,
  SIGNED_OUT_GRACE_MS,
  SIGN_OUT_WAIT_MS,
} from "./pushStore";
import { type BrowserFacts, type PushSupport, isIos, pushSupport } from "./support";

/** Base64url of the bytes 1, 2, 3. */
const KEY = "AQID";
const OTHER_KEY = "BAUG";

class FakeSubscription implements BrowserSubscription {
  ended = false;
  readonly options: { applicationServerKey: ArrayBuffer };

  constructor(
    readonly endpoint: string,
    key: string,
  ) {
    this.options = { applicationServerKey: decodeBase64Url(key).buffer };
  }

  toJSON(): unknown {
    return { endpoint: this.endpoint, expirationTime: null, keys: { p256dh: "p", auth: "a" } };
  }

  async unsubscribe(): Promise<boolean> {
    this.ended = true;
    return true;
  }
}

/** A push manager that hands out endpoints `.../1`, `.../2`... */
class FakeManager implements PushManagerLike {
  current: FakeSubscription | null = null;
  made = 0;
  refuses = false;
  /** How often the browser was asked for its subscription. */
  asked = 0;

  async getSubscription(): Promise<FakeSubscription | null> {
    this.asked++;
    return this.current !== null && !this.current.ended ? this.current : null;
  }

  async subscribe(options: { userVisibleOnly: boolean; applicationServerKey: Uint8Array }): Promise<FakeSubscription> {
    if (this.refuses) {
      throw new Error("AbortError");
    }
    expect(options.userVisibleOnly).toBe(true);
    this.made++;
    const key = [...options.applicationServerKey].join(",") === "1,2,3" ? KEY : OTHER_KEY;
    this.current = new FakeSubscription(`https://push.example/${this.made}`, key);
    return this.current;
  }
}

interface Row {
  id: number;
  endpoint: string;
  label: string;
  kinds: string[];
  created_at: number;
  last_success_at: null;
}

/** The server's side of `/push/web/*`, in memory. */
class FakeServer {
  key: string | null = KEY;
  rows: Row[] = [];
  nextId = 1;
  max = 10;
  down = false;
  /** Requests never answer. */
  hangs = false;
  readonly calls: string[] = [];

  request = async (path: string, options: { method?: string; json?: unknown } = {}): Promise<Answer> => {
    const method = options.method ?? "GET";
    this.calls.push(`${method} ${path}`);
    if (this.hangs) {
      return new Promise<Answer>(() => {});
    }
    if (this.down) {
      throw new Error("network");
    }
    if (this.key === null) {
      return { status: 404, text: "" };
    }
    if (path === "/push/web/key") {
      return { status: 200, text: JSON.stringify({ public_key: this.key }) };
    }
    if (path === "/push/web/subscriptions" && method === "GET") {
      return { status: 200, text: JSON.stringify({ subscriptions: this.rows }) };
    }
    if (path === "/push/web/subscriptions" && method === "POST") {
      const body = options.json as { endpoint: string; kinds?: string[]; label?: string };
      const existing = this.rows.find((r) => r.endpoint === body.endpoint);
      if (existing !== undefined) {
        existing.kinds = body.kinds ?? ["message", "added", "reminder"];
        return { status: 200, text: JSON.stringify(existing) };
      }
      if (this.rows.length >= this.max) {
        return { status: 409, text: '{"status":"FAILED","message":"Too many"}' };
      }
      const row: Row = {
        id: this.nextId++,
        endpoint: body.endpoint,
        label: body.label ?? "Firefox on Linux",
        kinds: body.kinds ?? ["message", "added", "reminder"],
        created_at: 1,
        last_success_at: null,
      };
      this.rows.push(row);
      return { status: 201, text: JSON.stringify(row) };
    }
    const id = /^\/push\/web\/subscriptions\/(\d+)$/.exec(path);
    if (id !== null && method === "DELETE") {
      const before = this.rows.length;
      this.rows = this.rows.filter((r) => r.id !== Number(id[1]));
      return before === this.rows.length ? { status: 404, text: '{"message":"No such subscription"}' } : { status: 204, text: "" };
    }
    return { status: 500, text: "" };
  };
}

function setup(support: PushSupport = "ok") {
  const server = new FakeServer();
  const manager = new FakeManager();
  const timers: { callback: () => void; ms: number; cleared: boolean }[] = [];
  const state = {
    permission: "default" as NotificationPermission,
    answer: "granted" as NotificationPermission,
    asked: 0,
    memory: null as string | null,
    hasWorker: true,
  };
  const env: PushEnv = {
    support,
    manager: async () => (state.hasWorker ? manager : null),
    permission: () => state.permission,
    requestPermission: async () => {
      state.asked++;
      state.permission = state.answer;
      return state.answer;
    },
    memory: { get: () => state.memory, set: (value) => void (state.memory = value) },
    setTimeout: (callback, ms) => {
      const timer = { callback, ms, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimeout: (handle) => {
      if (handle !== null) {
        (handle as { cleared: boolean }).cleared = true;
      }
    },
  };
  const store = new PushStore(new PushApi(server.request), env);
  const fire = (ms: number): void => {
    for (const timer of timers.filter((t) => t.ms === ms && !t.cleared)) {
      timer.cleared = true;
      timer.callback();
    }
  };
  return { store, server, manager, state, timers, fire };
}

const ALICE = { address: "alice@example.com", webPush: true, device: false };
const BOB = { address: "bob@example.com", webPush: true, device: false };

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) {
    await Promise.resolve();
  }
}

describe("pushSupport", () => {
  const desktop: BrowserFacts = {
    userAgent: "Mozilla/5.0 (X11; Linux x86_64) Chrome/140",
    maxTouchPoints: 0,
    standalone: false,
    hasServiceWorker: true,
    hasPushManager: true,
    hasNotification: true,
    inApp: false,
  };
  const iphoneTab: BrowserFacts = {
    ...desktop,
    userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) Version/17.4 Mobile/15E148 Safari/604.1",
    maxTouchPoints: 5,
    hasPushManager: false,
    hasNotification: false,
  };

  it("is ok where the browser has all three parts", () => {
    expect(pushSupport(desktop)).toBe("ok");
    // An iPhone web app on the Home Screen has them.
    expect(pushSupport({ ...iphoneTab, standalone: true, hasPushManager: true, hasNotification: true })).toBe("ok");
  });

  it("asks an iPhone or iPad tab to be added to the Home Screen first", () => {
    expect(pushSupport(iphoneTab)).toBe("install");
    const ipad = { ...iphoneTab, userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Version/17.4 Safari/605.1.15" };
    expect(isIos(ipad)).toBe(true);
    expect(pushSupport(ipad)).toBe("install");
    // A Mac without touch is a Mac.
    expect(isIos({ ...ipad, maxTouchPoints: 0 })).toBe(false);
  });

  it("offers nothing on an old iOS already on the Home Screen, elsewhere without push, and in the apps", () => {
    expect(pushSupport({ ...iphoneTab, standalone: true })).toBe("none");
    expect(pushSupport({ ...desktop, hasPushManager: false })).toBe("none");
    expect(pushSupport({ ...desktop, inApp: true })).toBe("none");
    expect(pushSupport({ ...iphoneTab, inApp: true })).toBe("none");
  });
});

describe("madeForKey", () => {
  it("compares the subscription's key with the server's", () => {
    expect(madeForKey(decodeBase64Url(KEY).buffer, KEY)).toBe(true);
    expect(madeForKey(decodeBase64Url(KEY).buffer, OTHER_KEY)).toBe(false);
    expect(madeForKey(null, KEY)).toBe(true);
    expect([...decodeBase64Url("-_8=")]).toEqual([251, 255]);
  });
});

describe("PushStore", () => {
  it("is off by default and asks the server nothing at sign-in", async () => {
    const { store, server } = setup();
    await store.sessionStarted(ALICE);
    expect(store.available.value).toBe(true);
    expect(store.on.value).toBe(false);
    expect(server.calls).toEqual([]);
  });

  it("never asks a browser that did not switch push on for its subscription", async () => {
    const { store, server, manager, timers } = setup();
    await store.sessionStarted(ALICE);
    await store.load();
    await store.beforeSignOut();
    store.sessionEnded();
    expect(manager.asked).toBe(0);
    expect(timers).toEqual([]);
    expect(server.calls).toEqual(["GET /push/web/subscriptions"]);
  });

  it("shows nothing when the server has no Web Push, on a device, or without support", async () => {
    const off = setup();
    await off.store.sessionStarted({ ...ALICE, webPush: false });
    expect(off.store.available.value).toBe(false);
    const device = setup();
    await device.store.sessionStarted({ ...ALICE, device: true });
    expect(device.store.available.value).toBe(false);
    const none = setup("none");
    await none.store.sessionStarted(ALICE);
    expect(none.store.available.value).toBe(false);
    // An iPhone tab: shown, to say how to install.
    const install = setup("install");
    await install.store.sessionStarted(ALICE);
    expect(install.store.available.value).toBe(true);
    await install.store.enable();
    expect(install.server.calls).toEqual([]);
  });

  it("switches on: permission, subscribe with the server's key, post", async () => {
    const { store, server, manager, state } = setup();
    await store.sessionStarted(ALICE);
    await store.enable();
    expect(state.asked).toBe(1);
    expect(manager.current?.endpoint).toBe("https://push.example/1");
    expect(server.rows).toMatchObject([{ endpoint: "https://push.example/1", kinds: ["message", "added", "reminder"] }]);
    expect(store.on.value).toBe(true);
    expect(store.ownEndpoint.value).toBe("https://push.example/1");
    expect(store.subscriptions.value).toHaveLength(1);
    expect(store.subscriptions.value?.[0]?.label).toBe("Firefox on Linux");
    expect(JSON.parse(state.memory ?? "{}")).toEqual({ address: "alice@example.com", kinds: ["message", "added", "reminder"] });
    expect(server.calls.slice(0, 2)).toEqual(["GET /push/web/key", "POST /push/web/subscriptions"]);
  });

  it("does not ask again when permission was granted, and stays off when it is refused", async () => {
    const granted = setup();
    granted.state.permission = "granted";
    await granted.store.sessionStarted(ALICE);
    await granted.store.enable();
    expect(granted.state.asked).toBe(0);
    expect(granted.store.on.value).toBe(true);

    const refused = setup();
    refused.state.answer = "denied";
    await refused.store.sessionStarted(ALICE);
    await refused.store.enable();
    expect(refused.store.on.value).toBe(false);
    expect(refused.store.problem.value).toBe(PUSH_TEXT.blocked);
    expect(refused.server.calls).toEqual([]);
    expect(refused.manager.made).toBe(0);
  });

  it("leaves no subscription behind when the server refuses it", async () => {
    const { store, server, manager } = setup();
    server.max = 0;
    await store.sessionStarted(ALICE);
    await store.enable();
    expect(store.on.value).toBe(false);
    expect(store.problem.value).toBe(PUSH_TEXT.full);
    expect(await manager.getSubscription()).toBeNull();
  });

  it("says so when the browser cannot subscribe or has no worker", async () => {
    const browser = setup();
    browser.manager.refuses = true;
    await browser.store.sessionStarted(ALICE);
    await browser.store.enable();
    expect(browser.store.problem.value).toBe(PUSH_TEXT.failed);
    expect(browser.store.busy.value).toBe(false);

    const noWorker = setup();
    noWorker.state.hasWorker = false;
    await noWorker.store.sessionStarted(ALICE);
    await noWorker.store.enable();
    expect(noWorker.store.problem.value).toBe(PUSH_TEXT.noWorker);
  });

  it("hides itself when the key route says Web Push is off after all", async () => {
    const { store, server } = setup();
    server.key = null;
    await store.sessionStarted(ALICE);
    await store.enable();
    expect(store.available.value).toBe(false);
    expect(store.on.value).toBe(false);
  });

  it("switches off: removes the server's entry, then unsubscribes", async () => {
    const { store, server, manager, state } = setup();
    await store.sessionStarted(ALICE);
    await store.enable();
    const subscription = manager.current;
    server.calls.length = 0;
    await store.disable();
    expect(server.calls.slice(0, 2)).toEqual(["GET /push/web/subscriptions", "DELETE /push/web/subscriptions/1"]);
    expect(server.rows).toEqual([]);
    expect(subscription?.ended).toBe(true);
    expect(store.on.value).toBe(false);
    expect(state.memory).toBeNull();
  });

  it("stays on when the server cannot be reached to switch off", async () => {
    const { store, server, manager } = setup();
    await store.sessionStarted(ALICE);
    await store.enable();
    server.down = true;
    await store.disable();
    expect(store.on.value).toBe(true);
    expect(store.problem.value).toBe(PUSH_TEXT.offFailed);
    expect(manager.current?.ended).toBe(false);
  });

  it("changes the kinds by posting the same endpoint again", async () => {
    const { store, server, state } = setup();
    await store.sessionStarted(ALICE);
    await store.enable();
    await store.setKind("reminder", false);
    expect(server.rows).toHaveLength(1);
    expect(server.rows[0]?.kinds).toEqual(["message", "added"]);
    expect(store.kinds.value).toEqual(["message", "added"]);
    expect(JSON.parse(state.memory ?? "{}").kinds).toEqual(["message", "added"]);
    await store.setKind("reminder", true);
    expect(server.rows[0]?.kinds).toEqual(["message", "added", "reminder"]);
  });

  it("lists the account's browsers and removes another one", async () => {
    const { store, server } = setup();
    server.rows.push({ id: 40, endpoint: "https://push.example/phone", label: "Safari on iPhone", kinds: ["message"], created_at: 1, last_success_at: null });
    server.nextId = 41;
    await store.sessionStarted(ALICE);
    await store.enable();
    expect(store.subscriptions.value?.map((s) => s.label)).toEqual(["Safari on iPhone", "Firefox on Linux"]);
    await store.remove(40);
    expect(store.subscriptions.value?.map((s) => s.id)).toEqual([41]);
    expect(store.on.value).toBe(true);
    // Removing this browser's entry is switching off.
    await store.remove(41);
    expect(store.on.value).toBe(false);
    expect(server.rows).toEqual([]);
  });

  it("on sign-out removes the subscription on the server and in the browser", async () => {
    const { store, server, manager, state } = setup();
    await store.sessionStarted(ALICE);
    await store.enable();
    const subscription = manager.current;
    await store.beforeSignOut();
    expect(server.rows).toEqual([]);
    expect(subscription?.ended).toBe(true);
    expect(state.memory).toBeNull();
    store.sessionEnded();
    expect(store.on.value).toBe(false);
    expect(store.available.value).toBe(false);
  });

  it("does not hold a sign-out up when the server does not answer or fails", async () => {
    const hanging = setup();
    await hanging.store.sessionStarted(ALICE);
    await hanging.store.enable();
    hanging.server.hangs = true;
    const done = hanging.store.beforeSignOut();
    await settle();
    hanging.fire(SIGN_OUT_WAIT_MS);
    await done;
    // The entry stays on the server; the browser's end comes with the session's.
    hanging.store.sessionEnded();
    hanging.fire(SIGNED_OUT_GRACE_MS);
    await settle();
    expect(hanging.manager.current?.ended).toBe(true);

    const failing = setup();
    await failing.store.sessionStarted(ALICE);
    await failing.store.enable();
    failing.server.down = true;
    await failing.store.beforeSignOut();
    expect(failing.manager.current?.ended).toBe(true);
    expect(failing.state.memory).toBeNull();
  });

  it("ends the browser's subscription a while after the server ended the session", async () => {
    const { store, manager, fire } = setup();
    await store.sessionStarted(ALICE);
    await store.enable();
    store.sessionEnded();
    expect(manager.current?.ended).toBe(false);
    fire(SIGNED_OUT_GRACE_MS);
    await settle();
    expect(manager.current?.ended).toBe(true);
  });

  it("keeps it when the same person is back in time", async () => {
    const { store, server, manager, fire } = setup();
    await store.sessionStarted(ALICE);
    await store.enable();
    store.sessionEnded();
    await store.sessionStarted(ALICE);
    fire(SIGNED_OUT_GRACE_MS);
    await settle();
    expect(manager.current?.ended).toBe(false);
    expect(store.on.value).toBe(true);
    expect(server.rows).toHaveLength(1);
  });

  it("is off for the next person on this browser", async () => {
    const { store, server, manager, state } = setup();
    await store.sessionStarted(ALICE);
    await store.enable();
    const alices = manager.current;
    // Alice's session ended without a sign-out here; Bob signs in.
    server.calls.length = 0;
    await store.sessionStarted(BOB);
    expect(alices?.ended).toBe(true);
    expect(store.on.value).toBe(false);
    expect(state.memory).toBeNull();
    // Nothing was posted for Bob.
    expect(server.calls).toEqual([]);
  });

  it("at start keeps a good subscription and takes the kinds from the server", async () => {
    const { store, server, manager, state } = setup();
    await store.sessionStarted(ALICE);
    await store.enable();
    await store.setKind("added", false);
    // A new page: a new store over the same browser and server.
    const again = new PushStore(new PushApi(server.request), {
      support: "ok",
      manager: async () => manager,
      permission: () => "granted",
      requestPermission: async () => "granted",
      memory: { get: () => state.memory, set: (value) => void (state.memory = value) },
      setTimeout: () => null,
      clearTimeout: () => {},
    });
    server.calls.length = 0;
    await again.sessionStarted(ALICE);
    expect(again.on.value).toBe(true);
    expect(again.kinds.value).toEqual(["message", "reminder"]);
    expect(server.calls).toEqual(["GET /push/web/key", "GET /push/web/subscriptions"]);
    expect(manager.made).toBe(1);
  });

  it("at start posts the subscription again when the server no longer lists it", async () => {
    const { store, server } = setup();
    await store.sessionStarted(ALICE);
    await store.enable();
    await store.setKind("reminder", false);
    // The push service called it gone once, and the node removed it.
    server.rows = [];
    await store.sessionStarted(ALICE);
    expect(server.rows).toMatchObject([{ endpoint: "https://push.example/1", kinds: ["message", "added"] }]);
    expect(store.on.value).toBe(true);
    expect(store.kinds.value).toEqual(["message", "added"]);
  });

  it("at start subscribes again when the server has a new key", async () => {
    const { store, server, manager } = setup();
    await store.sessionStarted(ALICE);
    await store.enable();
    const old = manager.current;
    server.key = OTHER_KEY;
    await store.sessionStarted(ALICE);
    expect(old?.ended).toBe(true);
    expect(manager.current?.endpoint).toBe("https://push.example/2");
    expect(madeForKey(manager.current?.options.applicationServerKey, OTHER_KEY)).toBe(true);
    expect(server.rows.map((r) => r.endpoint)).toEqual(["https://push.example/2"]);
    expect(store.on.value).toBe(true);
    expect(store.ownEndpoint.value).toBe("https://push.example/2");
  });

  it("at start ends a subscription when the server turned Web Push off", async () => {
    const { store, manager } = setup();
    await store.sessionStarted(ALICE);
    await store.enable();
    await store.sessionStarted({ ...ALICE, webPush: false });
    expect(manager.current?.ended).toBe(true);
    expect(store.on.value).toBe(false);
    expect(store.available.value).toBe(false);
  });

  it("at start shows what the browser has when the server cannot be reached", async () => {
    const { store, server, manager } = setup();
    await store.sessionStarted(ALICE);
    await store.enable();
    server.down = true;
    await store.sessionStarted(ALICE);
    expect(store.on.value).toBe(true);
    expect(manager.current?.ended).toBe(false);
  });
});

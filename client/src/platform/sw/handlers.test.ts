import { describe, expect, it } from "vitest";

import type { Answer, RequestInitLike } from "../request";
import {
  OPEN_MESSAGE,
  PAGE_TIMEOUT_MS,
  type SubscriptionLike,
  type SwEnv,
  WATCHING_MESSAGE,
  type WindowClientLike,
  onActivate,
  onFetch,
  onInstall,
  onNotificationClick,
  onPush,
  onSubscriptionChange,
} from "./handlers";
import { cacheName } from "./logic";

const ORIGIN = "https://example.com";

function keyOf(key: string | Request | URL): string {
  const text = typeof key === "string" ? key : key instanceof URL ? key.href : key.url;
  return new URL(text, ORIGIN).pathname;
}

/** Cache storage in memory, keyed by path. */
class FakeCaches {
  readonly stores = new Map<string, Map<string, Response>>();

  async open(name: string): Promise<Cache> {
    let store = this.stores.get(name);
    if (store === undefined) {
      store = new Map();
      this.stores.set(name, store);
    }
    const map = store;
    return {
      put: async (key: string | Request, response: Response) => {
        map.set(keyOf(key), response);
      },
    } as unknown as Cache;
  }

  async match(key: string | Request): Promise<Response | undefined> {
    for (const store of this.stores.values()) {
      const hit = store.get(keyOf(key));
      if (hit !== undefined) {
        return hit.clone();
      }
    }
    return undefined;
  }

  async keys(): Promise<string[]> {
    return [...this.stores.keys()];
  }

  async delete(name: string): Promise<boolean> {
    return this.stores.delete(name);
  }

  paths(version: string): string[] {
    return [...(this.stores.get(cacheName(version))?.keys() ?? [])].sort();
  }
}

interface Shown {
  title: string;
  options: Record<string, unknown>;
  closed: boolean;
}

class FakeWindow implements WindowClientLike {
  focusedCalls = 0;
  readonly messages: unknown[] = [];
  /** What it answers when asked whether it shows a wave. */
  watches: string | null = null;
  refusesFocus = false;

  constructor(
    readonly url: string,
    readonly focused: boolean,
    readonly visibilityState: string,
  ) {}

  async focus(): Promise<void> {
    this.focusedCalls++;
    if (this.refusesFocus) {
      throw new Error("not allowed");
    }
  }

  postMessage(message: unknown): void {
    this.messages.push(message);
  }
}

interface Fake {
  env: SwEnv;
  caches: FakeCaches;
  /** What the server has: path to body; a missing path is a 404. */
  server: Map<string, string>;
  fetched: string[];
  offline: boolean;
  /** The network never answers until the test lets it. */
  stall: Promise<void> | null;
  windows: FakeWindow[];
  opened: string[];
  shown: Shown[];
  asked: unknown[];
  api: { method: string; path: string; json: unknown }[];
  apiAnswer: (path: string, options: RequestInitLike) => Answer;
  claimed: number;
  skipped: number;
  /** Ends the page timeout. */
  elapse: () => void;
  subscribedWith: Uint8Array | null;
  current: SubscriptionLike | null;
}

function fake(version = "v1", precache: readonly string[] = ["/", "/assets/app-1.js", "/assets/app-1.css"]): Fake {
  const caches = new FakeCaches();
  let elapse: () => void = () => {};
  const f: Fake = {
    caches,
    server: new Map([
      ["/", "<html>v1</html>"],
      ["/assets/app-1.js", "js"],
      ["/assets/app-1.css", "css"],
    ]),
    fetched: [],
    offline: false,
    stall: null,
    windows: [],
    opened: [],
    shown: [],
    asked: [],
    api: [],
    apiAnswer: () => ({ status: 200, text: "{}" }),
    claimed: 0,
    skipped: 0,
    elapse: () => elapse(),
    subscribedWith: null,
    current: null,
    env: undefined as unknown as SwEnv,
  };
  f.env = {
    version,
    precache,
    origin: ORIGIN,
    caches: caches as unknown as CacheStorage,
    fetch: (async (input: string | Request | URL) => {
      const path = keyOf(input);
      f.fetched.push(path);
      if (f.stall !== null) {
        await f.stall;
      }
      if (f.offline) {
        throw new TypeError("Failed to fetch");
      }
      const body = f.server.get(path);
      return body === undefined ? new Response("no", { status: 404 }) : new Response(body, { status: 200 });
    }) as typeof fetch,
    request: async (path, options = {}) => {
      f.api.push({ method: options.method ?? "GET", path, json: options.json });
      return f.apiAnswer(path, options);
    },
    windows: async () => f.windows,
    openWindow: async (url) => {
      f.opened.push(url);
    },
    claim: async () => {
      f.claimed++;
    },
    skipWaiting: async () => {
      f.skipped++;
    },
    showNotification: async (title, options) => {
      f.shown.push({ title, options: options as Record<string, unknown>, closed: false });
    },
    notifications: async (tag) =>
      f.shown
        .filter((n) => n.options["tag"] === tag && !n.closed)
        .map((n) => ({
          close: () => {
            n.closed = true;
          },
        })),
    ask: async (client, message) => {
      f.asked.push(message);
      const window = client as FakeWindow;
      return window.watches === (message as { waveId: string }).waveId;
    },
    subscription: async () => f.current,
    subscribe: async (key) => {
      f.subscribedWith = key;
      f.current = subscription("https://push.example/new");
      return f.current;
    },
    wait: () =>
      new Promise((resolve) => {
        elapse = resolve;
      }),
  };
  return f;
}

function subscription(endpoint: string): SubscriptionLike {
  return { endpoint, toJSON: () => ({ endpoint, keys: { p256dh: "p", auth: "a" } }) };
}

function request(path: string, mode = "cors", method = "GET"): Request {
  // Node's Request refuses the mode "navigate": the handlers only read these fields.
  return { url: `${ORIGIN}${path}`, method, mode } as unknown as Request;
}

const noBackground = (): void => {};

const MESSAGE = {
  v: 1,
  kind: "message",
  title: "Lunch plans",
  snippet: "Noon at the square",
  author: "alice@example.com",
  authorName: "Alice",
  waveId: "example.com/w+abc",
  waveletId: "example.com/conv+root",
  blipId: "b+x1",
  route: null,
  tag: "example.com/w+abc/b+x1",
  time: 1795702683000,
};

describe("install and activate", () => {
  it("keeps the page and the build's files, and takes over at once", async () => {
    const f = fake();
    await onInstall(f.env);
    expect(f.caches.paths("v1")).toEqual(["/", "/assets/app-1.css", "/assets/app-1.js"]);
    expect(f.skipped).toBe(1);
  });

  it("goes on when one file is missing", async () => {
    const f = fake("v1", ["/", "/assets/app-1.js", "/assets/gone.js"]);
    await onInstall(f.env);
    expect(f.caches.paths("v1")).toEqual(["/", "/assets/app-1.js"]);
    expect(f.skipped).toBe(1);
  });

  it("cleans caches older than the build before, and claims the pages", async () => {
    const f = fake("v3");
    await f.caches.open(cacheName("v1"));
    await f.caches.open(cacheName("v2"));
    await f.caches.open("someone-elses");
    await onInstall(f.env);
    await onActivate(f.env);
    expect(await f.caches.keys()).toEqual([cacheName("v2"), "someone-elses", cacheName("v3")]);
    expect(f.claimed).toBe(1);
  });

  it("works without cache storage", async () => {
    const f = fake();
    const broken = { open: async () => Promise.reject(new Error("no")), keys: async () => Promise.reject(new Error("no")) };
    const env = { ...f.env, caches: broken as unknown as CacheStorage };
    await onInstall(env);
    await onActivate(env);
    expect(f.skipped).toBe(1);
    expect(f.claimed).toBe(1);
  });
});

describe("fetch", () => {
  it("does not answer API requests, and so never caches them", async () => {
    const f = fake();
    await onInstall(f.env);
    f.fetched.length = 0;
    for (const path of ["/session", "/fetch/x", "/search/?query=in:inbox", "/ledger/balance", "/push/web/key", "/attachment/a1", "/socket", "/?token=t"]) {
      expect(onFetch(f.env, request(path, path === "/?token=t" ? "navigate" : "cors"), noBackground), path).toBeNull();
    }
    expect(onFetch(f.env, request("/assets/app-1.js", "cors", "POST"), noBackground)).toBeNull();
    expect(f.fetched).toEqual([]);
    expect(f.caches.paths("v1")).toEqual(["/", "/assets/app-1.css", "/assets/app-1.js"]);
  });

  it("serves the build's files from the cache without the network", async () => {
    const f = fake();
    await onInstall(f.env);
    f.fetched.length = 0;
    f.offline = true;
    const response = await onFetch(f.env, request("/assets/app-1.js"), noBackground);
    expect(await response?.text()).toBe("js");
    expect(f.fetched).toEqual([]);
  });

  it("fetches a file it does not have, and keeps it", async () => {
    const f = fake();
    await onInstall(f.env);
    f.server.set("/assets/app-2.js", "js2");
    expect(await (await onFetch(f.env, request("/assets/app-2.js"), noBackground))?.text()).toBe("js2");
    f.offline = true;
    expect(await (await onFetch(f.env, request("/assets/app-2.js"), noBackground))?.text()).toBe("js2");
    // A missing file is passed on, not kept.
    f.offline = false;
    expect((await onFetch(f.env, request("/assets/nope.js"), noBackground))?.status).toBe(404);
    expect(f.caches.paths("v1")).not.toContain("/assets/nope.js");
  });

  it("takes the page from the network, so a new build is seen at once", async () => {
    const f = fake();
    await onInstall(f.env);
    f.server.set("/", "<html>v2</html>");
    const response = await onFetch(f.env, request("/", "navigate"), noBackground);
    expect(await response?.text()).toBe("<html>v2</html>");
    // And the kept page is now the new one.
    f.offline = true;
    expect(await (await onFetch(f.env, request("/", "navigate"), noBackground))?.text()).toBe("<html>v2</html>");
  });

  it("shows the kept page when there is no network", async () => {
    const f = fake();
    await onInstall(f.env);
    f.offline = true;
    const background: Promise<unknown>[] = [];
    const response = await onFetch(f.env, request("/", "navigate"), (work) => background.push(work));
    expect(await response?.text()).toBe("<html>v1</html>");
    await Promise.all(background);
  });

  it("shows the kept page when the server answers with an error", async () => {
    const f = fake();
    await onInstall(f.env);
    f.server.delete("/");
    expect(await (await onFetch(f.env, request("/", "navigate"), noBackground))?.text()).toBe("<html>v1</html>");
  });

  it("shows the kept page when the network is slow, and renews it behind", async () => {
    const f = fake();
    await onInstall(f.env);
    f.server.set("/", "<html>v2</html>");
    let release: () => void = () => {};
    f.stall = new Promise((resolve) => {
      release = resolve;
    });
    const background: Promise<unknown>[] = [];
    const answer = onFetch(f.env, request("/", "navigate"), (work) => background.push(work));
    await Promise.resolve();
    f.elapse();
    expect(await (await answer)?.text()).toBe("<html>v1</html>");
    expect(PAGE_TIMEOUT_MS).toBeGreaterThan(0);
    release();
    await Promise.all(background);
    f.stall = null;
    f.offline = true;
    expect(await (await onFetch(f.env, request("/", "navigate"), noBackground))?.text()).toBe("<html>v2</html>");
  });

  it("fails as the network does when nothing is kept", async () => {
    const f = fake();
    f.offline = true;
    await expect(onFetch(f.env, request("/", "navigate"), noBackground)).rejects.toThrow("Failed to fetch");
  });
});

describe("push", () => {
  it("shows a notification with the tag for every push", async () => {
    const f = fake();
    await onPush(f.env, MESSAGE);
    await onPush(f.env, { ...MESSAGE, kind: "added", tag: "example.com/w+abc/added" });
    await onPush(f.env, { nonsense: true });
    await onPush(f.env, null);
    expect(f.shown.map((n) => [n.title, n.options["body"], n.options["tag"]])).toEqual([
      ["Lunch plans", "Alice: Noon at the square", "example.com/w+abc/b+x1"],
      ["Lunch plans", "Alice added you\nNoon at the square", "example.com/w+abc/added"],
      ["Resonator", "Something is new.", undefined],
      ["Resonator", "Something is new.", undefined],
    ]);
    expect(f.shown.every((n) => !n.closed)).toBe(true);
  });

  it("shows it while a window is open on another wave or in the background", async () => {
    const f = fake();
    const other = new FakeWindow(`${ORIGIN}/`, true, "visible");
    other.watches = "example.com/w+other";
    const hidden = new FakeWindow(`${ORIGIN}/`, false, "hidden");
    hidden.watches = "example.com/w+abc";
    f.windows = [other, hidden];
    await onPush(f.env, MESSAGE);
    expect(f.shown).toHaveLength(1);
    expect(f.shown[0]?.closed).toBe(false);
    expect(f.shown[0]?.options["silent"]).toBeUndefined();
    // Only the attended window was asked.
    expect(f.asked).toEqual([{ type: WATCHING_MESSAGE, waveId: "example.com/w+abc" }]);
  });

  it("shows it silently and closes it when the person is looking at that wave", async () => {
    const f = fake();
    const watching = new FakeWindow(`${ORIGIN}/`, true, "visible");
    watching.watches = "example.com/w+abc";
    f.windows = [watching];
    await onPush(f.env, MESSAGE);
    expect(f.shown).toHaveLength(1);
    expect(f.shown[0]?.options["silent"]).toBe(true);
    expect(f.shown[0]?.closed).toBe(true);
  });

  it("shows a reminder also to someone who looks at its wave", async () => {
    const f = fake();
    const watching = new FakeWindow(`${ORIGIN}/`, true, "visible");
    watching.watches = "example.com/w+abc";
    f.windows = [watching];
    await onPush(f.env, { ...MESSAGE, kind: "reminder", title: "Dentist", snippet: "At 3", tag: "example.com/w+abc/reminder/5" });
    expect(f.asked).toEqual([]);
    expect(f.shown[0]).toMatchObject({ title: "Dentist", closed: false });
    expect(f.shown[0]?.options["silent"]).toBeUndefined();
    expect(f.shown[0]?.options["tag"]).toBe("example.com/w+abc/reminder/5");
  });

  it("never asks a window about a reminder", async () => {
    const f = fake();
    f.windows = [new FakeWindow(`${ORIGIN}/`, true, "visible")];
    await onPush(f.env, { ...MESSAGE, kind: "reminder", title: "Dentist", snippet: "At 3", waveId: null, route: "/#~agenda", tag: "r1" });
    expect(f.asked).toEqual([]);
    expect(f.shown[0]).toMatchObject({ title: "Dentist", closed: false });
  });
});

describe("notificationclick", () => {
  const clicked = (data: unknown) => {
    const notification = { data, closed: false, close: () => void (notification.closed = true) };
    return notification;
  };

  it("brings an open window forward and sends it to the message", async () => {
    const f = fake();
    const hidden = new FakeWindow(`${ORIGIN}/`, false, "hidden");
    const visible = new FakeWindow(`${ORIGIN}/#settings`, false, "visible");
    f.windows = [hidden, visible];
    const notification = clicked({ url: "/#example.com/w+abc/~/conv+root/b+x1", waveId: "example.com/w+abc" });
    await onNotificationClick(f.env, notification);
    expect(notification.closed).toBe(true);
    expect(visible.focusedCalls).toBe(1);
    expect(visible.messages).toEqual([{ type: OPEN_MESSAGE, url: "/#example.com/w+abc/~/conv+root/b+x1" }]);
    expect(hidden.messages).toEqual([]);
    expect(f.opened).toEqual([]);
  });

  it("still sends the window there when the browser refuses the focus", async () => {
    const f = fake();
    const window = new FakeWindow(`${ORIGIN}/`, false, "visible");
    window.refusesFocus = true;
    f.windows = [window];
    await onNotificationClick(f.env, clicked({ url: "/#~agenda", waveId: null }));
    expect(window.messages).toEqual([{ type: OPEN_MESSAGE, url: "/#~agenda" }]);
  });

  it("opens a window when none is open", async () => {
    const f = fake();
    await onNotificationClick(f.env, clicked({ url: "/#example.com/w+abc", waveId: "example.com/w+abc" }));
    await onNotificationClick(f.env, clicked(undefined));
    expect(f.opened).toEqual(["/#example.com/w+abc", "/"]);
  });
});

describe("pushsubscriptionchange", () => {
  const listed = (entries: object[]): Answer => ({ status: 200, text: JSON.stringify({ subscriptions: entries }) });

  it("posts the new subscription with the old kinds and label, and removes the old entry", async () => {
    const f = fake();
    f.apiAnswer = (path, options) =>
      path === "/push/web/subscriptions" && (options.method ?? "GET") === "GET"
        ? listed([{ id: 7, endpoint: "https://push.example/old", label: "Work laptop", kinds: ["message"], created_at: 1 }])
        : { status: options.method === "DELETE" ? 204 : 201, text: "{}" };
    await onSubscriptionChange(f.env, subscription("https://push.example/old"), subscription("https://push.example/new"));
    expect(f.api.slice(1)).toEqual([
      {
        method: "POST",
        path: "/push/web/subscriptions",
        json: { endpoint: "https://push.example/new", keys: { p256dh: "p", auth: "a" }, kinds: ["message"], label: "Work laptop" },
      },
      { method: "DELETE", path: "/push/web/subscriptions/7", json: undefined },
    ]);
  });

  it("subscribes again with the server's key when the browser gives no new subscription", async () => {
    const f = fake();
    f.apiAnswer = (path, options) => {
      if (path === "/push/web/key") {
        return { status: 200, text: JSON.stringify({ public_key: "AQID" }) };
      }
      return (options.method ?? "GET") === "GET" ? listed([]) : { status: 201, text: "{}" };
    };
    await onSubscriptionChange(f.env, null, null);
    expect([...(f.subscribedWith ?? [])]).toEqual([1, 2, 3]);
    expect(f.api.at(-1)).toMatchObject({ method: "POST", json: { endpoint: "https://push.example/new" } });
    expect((f.api.at(-1)?.json as Record<string, unknown>)["kinds"]).toBeUndefined();
  });

  it("gives up when nobody is signed in", async () => {
    const f = fake();
    f.apiAnswer = () => ({ status: 401, text: '{"status":"FAILED","message":"Not logged in"}' });
    await expect(onSubscriptionChange(f.env, null, subscription("https://push.example/new"))).rejects.toThrow("Not logged in");
    expect(f.api).toHaveLength(1);
  });
});

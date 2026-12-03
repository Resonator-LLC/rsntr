import { describe, expect, test, vi } from "vitest";

import { MAX_PENDING, NativeBridge, type NativePort, type Reminder, findNativePort, nativeBridge } from "./native";

type Json = Record<string, unknown>;

/** An app on the other side of the port. */
class FakeApp implements NativePort {
  readonly requests: Json[] = [];
  private receive: (text: string) => void = () => undefined;
  version = 1;
  maxPending = 64;
  permission = "default";
  afterAsk = "granted";
  opened: string | null = null;
  silent = false;

  post(text: string): void {
    const request = JSON.parse(text) as Json;
    this.requests.push(request);
    if (this.silent) {
      return;
    }
    queueMicrotask(() => this.receive(JSON.stringify(this.answer(request))));
  }

  listen(receive: (text: string) => void): void {
    this.receive = receive;
  }

  emit(message: Json): void {
    this.receive(JSON.stringify(message));
  }

  raw(text: string): void {
    this.receive(text);
  }

  of(type: string): Json[] {
    return this.requests.filter((request) => request["type"] === type);
  }

  private answer(request: Json): Json {
    const re = request["id"];
    if (request["v"] !== this.version) {
      return { v: this.version, re, ok: false, error: "version" };
    }
    switch (request["type"]) {
      case "hello": {
        const opened = this.opened;
        this.opened = null;
        return { v: 1, re, ok: true, platform: "ios", maxPending: this.maxPending, opened };
      }
      case "permissionStatus":
        return { v: 1, re, ok: true, permission: this.permission };
      case "requestPermission":
        this.permission = this.afterAsk;
        return { v: 1, re, ok: true, permission: this.permission };
      case "schedule":
        return { v: 1, re, ok: true, scheduled: (request["reminders"] as unknown[]).length };
      case "cancel":
        return { v: 1, re, ok: true };
      case "notify":
        return { v: 1, re, ok: true, shown: true };
      default:
        return { v: 1, re, ok: false, error: "unknown" };
    }
  }
}

function reminder(id: string, at: number): Reminder {
  return { id, at, title: `Title ${id}`, body: "Body", route: `~agenda:example.com/w+${id}` };
}

const NOW = 1_800_000_000_000;

function bridgeOn(app: NativePort | null, timeoutMs = 50): NativeBridge {
  return new NativeBridge(app, { timeoutMs, now: () => NOW });
}

describe("NativeBridge in a browser", () => {
  test("everything is a no-op that reports unavailable", async () => {
    const bridge = bridgeOn(null);
    const opened = vi.fn();
    bridge.onOpened(opened);
    expect(await bridge.available()).toBe(false);
    expect(await bridge.platform()).toBe(null);
    expect(await bridge.permissionStatus()).toBe("unavailable");
    expect(await bridge.requestPermission()).toBe("unavailable");
    expect(await bridge.schedule([reminder("a", NOW + 1000)])).toBe(0);
    await bridge.cancel("a");
    expect(await bridge.notify({ id: "n", title: "T", body: "B", route: "" })).toBe(false);
    expect(opened).not.toHaveBeenCalled();
  });

  test("a window without the app's user agent has no port", () => {
    const post = vi.fn();
    expect(findNativePort({ navigator: { userAgent: "Mozilla/5.0 Safari" }, resonatorNative: { postMessage: post } })).toBe(null);
    expect(findNativePort({})).toBe(null);
  });

  test("one bridge per window", () => {
    const win = {};
    expect(nativeBridge(win)).toBe(nativeBridge(win));
    expect(nativeBridge({})).not.toBe(nativeBridge(win));
  });
});

describe("NativeBridge with an app", () => {
  test("says hello once and is available", async () => {
    const app = new FakeApp();
    const bridge = bridgeOn(app);
    expect(await bridge.available()).toBe(true);
    expect(await bridge.available()).toBe(true);
    expect(await bridge.platform()).toBe("ios");
    expect(app.of("hello")).toHaveLength(1);
    expect(app.requests[0]).toMatchObject({ v: 1, type: "hello" });
  });

  test("an app that speaks another version is not available", async () => {
    const app = new FakeApp();
    app.version = 2;
    const bridge = bridgeOn(app);
    expect(await bridge.available()).toBe(false);
    expect(await bridge.schedule([reminder("a", NOW + 1000)])).toBe(0);
    expect(await bridge.permissionStatus()).toBe("unavailable");
    expect(app.of("schedule")).toHaveLength(0);
  });

  test("an app that does not answer is not available", async () => {
    const app = new FakeApp();
    app.silent = true;
    const bridge = bridgeOn(app, 10);
    expect(await bridge.available()).toBe(false);
  });

  test("a port that throws is not available", async () => {
    const bridge = bridgeOn({
      post: () => {
        throw new Error("gone");
      },
      listen: () => undefined,
    });
    expect(await bridge.available()).toBe(false);
  });

  test("permission: status, then ask", async () => {
    const app = new FakeApp();
    const bridge = bridgeOn(app);
    const heard = vi.fn();
    bridge.onPermission(heard);
    expect(await bridge.permissionStatus()).toBe("default");
    expect(heard).not.toHaveBeenCalled();
    expect(await bridge.requestPermission()).toBe("granted");
    expect(heard).toHaveBeenCalledWith("granted");
    expect(await bridge.permissionStatus()).toBe("granted");
  });

  test("schedule sends the soonest, sorted, without those already due", async () => {
    const app = new FakeApp();
    const bridge = bridgeOn(app);
    const many = Array.from({ length: 100 }, (_, i) => reminder(`r${i}`, NOW + (100 - i) * 60_000));
    const count = await bridge.schedule([...many, reminder("past", NOW - 1), reminder("now", NOW), reminder("bad", Number.NaN)]);
    expect(count).toBe(MAX_PENDING);
    const sent = app.of("schedule")[0]?.["reminders"] as Reminder[];
    expect(sent).toHaveLength(64);
    expect(sent[0]?.id).toBe("r99");
    expect(sent[63]?.id).toBe("r36");
    expect(sent.every((r, i) => i === 0 || (sent[i - 1]?.at ?? 0) <= r.at)).toBe(true);
  });

  test("schedule keeps to the app's own limit, one reminder per id, routes without #", async () => {
    const app = new FakeApp();
    app.maxPending = 2;
    const bridge = bridgeOn(app);
    await bridge.schedule([
      reminder("a", NOW + 3000),
      { ...reminder("a", NOW + 1000), route: "#~agenda" },
      reminder("b", NOW + 2000),
      reminder("c", NOW + 5000),
    ]);
    const sent = app.of("schedule")[0]?.["reminders"] as Reminder[];
    expect(sent.map((r) => r.id)).toEqual(["a", "b"]);
    expect(sent[0]).toMatchObject({ at: NOW + 1000, route: "~agenda" });
  });

  test("an empty schedule clears", async () => {
    const app = new FakeApp();
    const bridge = bridgeOn(app);
    expect(await bridge.schedule([])).toBe(0);
    expect(app.of("schedule")[0]?.["reminders"]).toEqual([]);
  });

  test("long texts are cut", async () => {
    const app = new FakeApp();
    const bridge = bridgeOn(app);
    await bridge.schedule([{ id: "a", at: NOW + 1, title: "t".repeat(1000), body: "b".repeat(1000), route: "" }]);
    const sent = (app.of("schedule")[0]?.["reminders"] as Reminder[])[0];
    expect(sent?.title).toHaveLength(200);
    expect(sent?.body).toHaveLength(500);
  });

  test("cancel and notify", async () => {
    const app = new FakeApp();
    const bridge = bridgeOn(app);
    await bridge.cancel("a");
    expect(app.of("cancel")[0]).toMatchObject({ reminderId: "a" });
    expect(await bridge.notify({ id: "n", title: "Alice", body: "Hello", route: "#example.com/w+abc" })).toBe(true);
    expect(app.of("notify")[0]?.["notice"]).toEqual({ id: "n", title: "Alice", body: "Hello", route: "example.com/w+abc" });
  });

  test("a refused request is harmless", async () => {
    const app = new FakeApp();
    const bridge = bridgeOn(app);
    expect(await bridge.available()).toBe(true);
    // The fake refuses what it does not know, as an older app would.
    const answered = await (bridge as unknown as { call(type: string, payload: Json): Promise<Json | null> }).call("later", {});
    expect(answered).toBe(null);
  });

  test("the route the app was started with arrives with hello", async () => {
    const app = new FakeApp();
    app.opened = "~agenda:example.com/w+abc";
    const bridge = bridgeOn(app);
    const opened = vi.fn();
    bridge.onOpened(opened);
    await bridge.available();
    expect(opened).toHaveBeenCalledExactlyOnceWith("~agenda:example.com/w+abc");
  });

  test("a route opened before anyone listens is kept for the first listener", async () => {
    const app = new FakeApp();
    app.opened = "#settings";
    const bridge = bridgeOn(app);
    await bridge.available();
    const opened = vi.fn();
    bridge.onOpened(opened);
    expect(opened).toHaveBeenCalledExactlyOnceWith("settings");
    const second = vi.fn();
    bridge.onOpened(second);
    expect(second).not.toHaveBeenCalled();
  });

  test("opened and wake events reach their listeners until they stop", async () => {
    const app = new FakeApp();
    const bridge = bridgeOn(app);
    const opened = vi.fn();
    const wake = vi.fn();
    const stop = bridge.onOpened(opened);
    bridge.onWake(wake);
    await bridge.available();
    app.emit({ v: 1, event: "opened", route: "~notes" });
    app.emit({ v: 1, event: "wake" });
    expect(opened).toHaveBeenCalledExactlyOnceWith("~notes");
    expect(wake).toHaveBeenCalledOnce();
    stop();
    app.emit({ v: 1, event: "opened", route: "~agenda" });
    expect(opened).toHaveBeenCalledOnce();
  });

  test("garbage and events of another version are ignored", async () => {
    const app = new FakeApp();
    const bridge = bridgeOn(app);
    const opened = vi.fn();
    bridge.onOpened(opened);
    await bridge.available();
    app.raw("not json");
    app.raw("[1]");
    app.raw("null");
    app.emit({ v: 2, event: "opened", route: "~notes" });
    app.emit({ v: 1, event: "opened", route: 7 });
    app.emit({ v: 1, event: "later" });
    app.emit({ v: 1, re: 999, ok: true });
    expect(opened).not.toHaveBeenCalled();
  });
});

describe("findNativePort", () => {
  const userAgent = "Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 ResonatorApp/0.4.1";

  test("iOS: the script message handler and the receive function", async () => {
    const win: Record<string, unknown> = { navigator: { userAgent } };
    win["webkit"] = {
      messageHandlers: {
        resonatorNative: {
          postMessage: (text: string) => {
            const request = JSON.parse(text) as Json;
            queueMicrotask(() =>
              (win["__resonatorNativeReceive"] as (text: string) => void)(
                JSON.stringify({ v: 1, re: request["id"], ok: true, platform: "ios", maxPending: 64, opened: null }),
              ),
            );
          },
        },
      },
    };
    const port = findNativePort(win);
    expect(port).not.toBe(null);
    const bridge = bridgeOn(port);
    expect(await bridge.platform()).toBe("ios");
  });

  test("Android: the message listener object", async () => {
    const object = {
      onmessage: null as ((event: { data: unknown }) => void) | null,
      postMessage(text: string) {
        const request = JSON.parse(text) as Json;
        queueMicrotask(() => {
          object.onmessage?.({ data: 7 });
          object.onmessage?.({
            data: JSON.stringify({ v: 1, re: request["id"], ok: true, platform: "android", maxPending: 64, opened: null }),
          });
        });
      },
    };
    const bridge = bridgeOn(findNativePort({ navigator: { userAgent }, resonatorNative: object }));
    expect(await bridge.platform()).toBe("android");
  });

  test("an app without the bridge has no port", () => {
    expect(findNativePort({ navigator: { userAgent } })).toBe(null);
  });
});

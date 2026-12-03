import { describe, expect, it } from "vitest";

import { API_PATHS } from "../../../vite.config";
import { Notifier } from "../../app/notifier";
import { parseFragment } from "../../app/route";
import {
  cacheName,
  cacheRule,
  cacheable,
  notificationData,
  notificationFor,
  parsePush,
  pickClient,
  staleCaches,
  urlForPush,
} from "./logic";

const ORIGIN = "https://example.com";

/** The example of docs/web-push.md. */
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

describe("parsePush", () => {
  it("reads the three kinds and ignores unknown fields", () => {
    expect(parsePush({ ...MESSAGE, later: "field" })).toMatchObject({ kind: "message", waveId: "example.com/w+abc", blipId: "b+x1" });
    expect(parsePush({ ...MESSAGE, kind: "added", blipId: null })).toMatchObject({ kind: "added", blipId: null });
    expect(
      parsePush({ ...MESSAGE, kind: "reminder", waveId: null, waveletId: null, blipId: null, author: null, authorName: null, route: "/#~agenda" }),
    ).toMatchObject({ kind: "reminder", waveId: null, route: "/#~agenda" });
  });

  it("gives null for a kind it does not know and for garbage", () => {
    expect(parsePush({ ...MESSAGE, kind: "poll" })).toBeNull();
    expect(parsePush({ ...MESSAGE, waveId: null })).toBeNull();
    expect(parsePush(null)).toBeNull();
    expect(parsePush("text")).toBeNull();
  });
});

describe("notificationFor", () => {
  it("shows a message as the open client does, with the same tag", () => {
    const shown = notificationFor(parsePush(MESSAGE));
    const notice = { ...MESSAGE, kind: "message" as const };
    expect(shown.title).toBe("Lunch plans");
    expect(shown.options.body).toBe("Alice: Noon at the square");
    expect({ title: shown.title, body: shown.options.body }).toEqual(Notifier.text(notice, "Alice"));
    expect(shown.options.tag).toBe(Notifier.tag(notice));
    expect(shown.options.timestamp).toBe(1795702683000);
    expect(shown.options.data).toEqual({ url: "/#example.com/w+abc/~/conv+root/b+x1", waveId: "example.com/w+abc" });
  });

  it("shows being added, with and without the adder's message", () => {
    const added = { ...MESSAGE, kind: "added", tag: "example.com/w+abc/added" };
    expect(notificationFor(parsePush(added)).options.body).toBe("Alice added you\nNoon at the square");
    expect(notificationFor(parsePush({ ...added, snippet: "", blipId: null })).options.body).toBe("Alice added you");
    expect(notificationFor(parsePush(added)).options.tag).toBe("example.com/w+abc/added");
  });

  it("falls back for an empty title and a missing name", () => {
    const shown = notificationFor(parsePush({ ...MESSAGE, title: " ", authorName: null }));
    expect(shown.title).toBe("Untitled wave");
    expect(shown.options.body).toBe("alice@example.com: Noon at the square");
  });

  it("shows a reminder with its own title and text, and its route", () => {
    const shown = notificationFor(
      parsePush({ ...MESSAGE, kind: "reminder", title: "Dentist", snippet: "At 3", waveId: null, route: "/#~agenda:example.com/w+r1", tag: "r1" }),
    );
    expect(shown).toMatchObject({ title: "Dentist", options: { body: "At 3", tag: "r1" } });
    expect(shown.options.data.url).toBe("/#~agenda:example.com/w+r1");
  });

  it("still shows something for a push it cannot read", () => {
    const shown = notificationFor(null);
    expect(shown.title).toBe("Resonator");
    expect(shown.options.data.url).toBe("/");
    expect(shown.options.tag).toBeUndefined();
  });
});

describe("urlForPush", () => {
  it("builds a fragment the router reads back", () => {
    const url = urlForPush(parsePush(MESSAGE));
    expect(parseFragment(url.slice(1))).toEqual({
      place: "conversations",
      path: [],
      wave: { waveId: "example.com/w+abc", waveletId: "example.com/conv+root", blipId: "b+x1" },
    });
    expect(urlForPush(parsePush({ ...MESSAGE, kind: "added", blipId: null, waveletId: null }))).toBe("/#example.com/w+abc");
  });

  it("opens a reminder's item in the planner, and its route when it names no wave", () => {
    const reminder = { ...MESSAGE, kind: "reminder", waveletId: null, blipId: null, route: "/waveref/example.com/w+abc" };
    const url = urlForPush(parsePush(reminder));
    expect(url).toBe("/#~agenda:example.com/w+abc");
    expect(parseFragment(url.slice(1))).toEqual({
      place: "agenda",
      path: [],
      wave: { waveId: "example.com/w+abc", waveletId: null, blipId: null },
    });
    expect(urlForPush(parsePush({ ...reminder, waveId: null }))).toBe("/waveref/example.com/w+abc");
    expect(urlForPush(parsePush({ ...reminder, waveId: "not a wave id" }))).toBe("/waveref/example.com/w+abc");
  });

  it("opens the app when the ids or the route are not usable", () => {
    expect(urlForPush(parsePush({ ...MESSAGE, waveId: "not a wave id" }))).toBe("/");
    const reminder = { ...MESSAGE, kind: "reminder", waveId: null };
    expect(urlForPush(parsePush({ ...reminder, route: "//evil.example/x" }))).toBe("/");
    expect(urlForPush(parsePush({ ...reminder, route: "https://evil.example/" }))).toBe("/");
    expect(urlForPush(parsePush({ ...reminder, route: null }))).toBe("/");
  });
});

describe("notificationData", () => {
  it("takes a path of this server only", () => {
    expect(notificationData({ url: "/#settings", waveId: null })).toEqual({ url: "/#settings", waveId: null });
    expect(notificationData({ url: "//evil.example" })).toEqual({ url: "/", waveId: null });
    expect(notificationData(undefined)).toEqual({ url: "/", waveId: null });
  });
});

describe("pickClient", () => {
  const client = (url: string, focused: boolean, visibilityState: string) => ({ url, focused, visibilityState });

  it("prefers the focused window, then a visible one, then any", () => {
    const hidden = client(`${ORIGIN}/`, false, "hidden");
    const visible = client(`${ORIGIN}/#settings`, false, "visible");
    const focused = client(`${ORIGIN}/`, true, "visible");
    expect(pickClient([hidden, visible, focused], ORIGIN)).toBe(focused);
    expect(pickClient([hidden, visible], ORIGIN)).toBe(visible);
    expect(pickClient([hidden], ORIGIN)).toBe(hidden);
    expect(pickClient([], ORIGIN)).toBeNull();
  });

  it("never picks a window of another origin", () => {
    expect(pickClient([client("https://other.example/", true, "visible")], ORIGIN)).toBeNull();
  });
});

describe("cacheRule", () => {
  const get = (path: string, mode = "cors") => cacheRule({ method: "GET", url: `${ORIGIN}${path}`, mode }, ORIGIN);

  it("answers the build's files and the page", () => {
    expect(get("/assets/index-B3h3E6m_.js")).toBe("asset");
    expect(get("/assets/index-Ab1.css", "no-cors")).toBe("asset");
    expect(get("/", "navigate")).toBe("page");
  });

  it("leaves every API path to the server", () => {
    const paths = [...API_PATHS, "/socket", "/ledger", "/push", "/version", "/mcp", "/robot/x", "/e2e/x"];
    expect(API_PATHS).toContain("/session");
    for (const path of paths) {
      for (const tail of ["", "/", "/x/y", "?a=b"]) {
        for (const mode of ["cors", "same-origin", "navigate"]) {
          expect(get(`${path}${tail}`, mode), `${path}${tail} ${mode}`).toBeNull();
        }
      }
    }
    expect(get("/ledger/balance")).toBeNull();
    expect(get("/ledger/entries?limit=50")).toBeNull();
    expect(get("/push/web/subscriptions")).toBeNull();
    expect(get("/attachment/abc")).toBeNull();
    expect(get("/w+abc", "navigate")).toBeNull();
  });

  it("leaves the device sign-in, other pages and the worker itself alone", () => {
    expect(get("/?token=secret", "navigate")).toBeNull();
    expect(get("/?auth=register", "navigate")).toBeNull();
    // Not a navigation: a fetch of `/` by a script.
    expect(get("/")).toBeNull();
    expect(get("/sw.js")).toBeNull();
    expect(get("/manifest.webmanifest")).toBeNull();
  });

  it("leaves what is not a GET or not this origin", () => {
    expect(cacheRule({ method: "POST", url: `${ORIGIN}/assets/x.js`, mode: "cors" }, ORIGIN)).toBeNull();
    expect(cacheRule({ method: "GET", url: "https://tiles.example/assets/x.png", mode: "no-cors" }, ORIGIN)).toBeNull();
    expect(cacheRule({ method: "GET", url: "data:text/plain,x", mode: "cors" }, ORIGIN)).toBeNull();
  });
});

describe("staleCaches", () => {
  it("drops app caches older than the one before, and nothing else", () => {
    const names = ["other-cache", cacheName("a"), cacheName("b"), cacheName("c"), cacheName("d")];
    expect(staleCaches(names, cacheName("d"))).toEqual([cacheName("a"), cacheName("b")]);
    expect(staleCaches([cacheName("a"), cacheName("b")], cacheName("b"))).toEqual([]);
    expect(staleCaches([cacheName("a")], cacheName("a"))).toEqual([]);
  });
});

describe("cacheable", () => {
  it("keeps only full answers of this origin", () => {
    expect(cacheable({ status: 200, type: "basic" })).toBe(true);
    expect(cacheable({ status: 404, type: "basic" })).toBe(false);
    expect(cacheable({ status: 0, type: "opaque" })).toBe(false);
    expect(cacheable({ status: 206, type: "basic" })).toBe(false);
  });
});

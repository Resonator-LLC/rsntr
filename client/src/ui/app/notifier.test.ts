import { describe, expect, it } from "vitest";

import { type FinishedNotice, type NotificationApi, Notifier, parseNotices } from "./notifier";

interface Shown {
  title: string;
  options: NotificationOptions | undefined;
  onclick: ((event: Event) => void) | null;
  closed: boolean;
  close(): void;
}

function fakeApi(permission: NotificationPermission = "granted") {
  const shown: Shown[] = [];
  const api = function (this: Shown, title: string, options?: NotificationOptions) {
    this.title = title;
    this.options = options;
    this.onclick = null;
    this.closed = false;
    this.close = () => (this.closed = true);
    shown.push(this);
  } as unknown as NotificationApi;
  Object.assign(api, { permission, requestPermission: async () => permission });
  return { api, shown };
}

const message: FinishedNotice = {
  kind: "message",
  waveId: "example.com/w+1",
  waveletId: "example.com/conv+root",
  blipId: "b+2",
  author: "alice@example.com",
  title: "Plans",
  snippet: "Lunch at noon?",
  time: 10,
};
const added: FinishedNotice = { ...message, kind: "added", author: "bob@example.com", blipId: null, snippet: "" };

function notifier(api: NotificationApi | null, overrides: Partial<ConstructorParameters<typeof Notifier>[0]> = {}) {
  const opened: FinishedNotice[] = [];
  let focused = 0;
  const n = new Notifier({
    api,
    viewer: () => "me@example.com",
    wanted: () => true,
    watching: () => false,
    name: (address) => (address === "alice@example.com" ? "Alice" : address),
    open: (notice) => opened.push(notice),
    focus: () => focused++,
    ...overrides,
  });
  return { n, opened, focused: () => focused };
}

describe("notifier", () => {
  it("shows a finished message with the wave title, the author and the text", () => {
    const { api, shown } = fakeApi();
    const { n, opened, focused } = notifier(api);
    n.add([message]);
    expect(shown).toHaveLength(1);
    expect(shown[0]!.title).toBe("Plans");
    expect(shown[0]!.options).toEqual({ body: "Alice: Lunch at noon?", tag: "example.com/w+1/b+2" });
    // Clicking opens the message.
    shown[0]!.onclick!(new Event("click"));
    expect(opened).toEqual([message]);
    expect(focused()).toBe(1);
    expect(shown[0]!.closed).toBe(true);
    // Never twice.
    n.add([message]);
    expect(shown).toHaveLength(1);
  });

  it("says who added one, with their message if any", () => {
    const { api, shown } = fakeApi();
    const { n } = notifier(api);
    n.add([added, { ...added, waveId: "example.com/w+2", title: "", snippet: "Welcome" }]);
    expect(shown.map((s) => [s.title, s.options?.body, s.options?.tag])).toEqual([
      ["Plans", "bob@example.com added you", "example.com/w+1/added"],
      ["Untitled wave", "bob@example.com added you\nWelcome", "example.com/w+2/added"],
    ]);
  });

  it("skips one's own, unwanted kinds and the wave one is looking at", () => {
    const { api, shown } = fakeApi();
    const { n } = notifier(api, {
      viewer: () => "alice@example.com",
      wanted: (kind) => kind === "added",
      watching: (waveId) => waveId === "example.com/w+3",
    });
    n.add([message, { ...added, waveId: "example.com/w+3" }, added]);
    expect(shown.map((s) => s.options?.tag)).toEqual(["example.com/w+1/added"]);
  });

  it("shows nothing without the API or the permission", () => {
    notifier(null).n.add([message]);
    const { api, shown } = fakeApi("default");
    notifier(api).n.add([message]);
    expect(shown).toHaveLength(0);
  });

  it("reads the notices of an answer, dropping malformed ones", () => {
    expect(parseNotices(undefined)).toEqual([]);
    expect(
      parseNotices([
        { kind: "message", waveId: "example.com/w+1", waveletId: "example.com/conv+root", blipId: "b+2", author: "alice@example.com", title: "Plans", snippet: "Lunch at noon?", time: 10 },
        { kind: "added", waveId: "example.com/w+1", blipId: null, author: "bob@example.com", title: "Plans", snippet: "", time: 10 },
        { kind: "other", waveId: "example.com/w+1" },
        { kind: "message" },
        "junk",
      ]),
    ).toEqual([message, { ...added, waveletId: null }]);
  });
});

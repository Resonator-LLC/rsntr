import { describe, expect, it } from "vitest";

import { type FinishedNotice, type NotificationApi, Notifier, parseNotices, reminderTag } from "./notifier";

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

  const reminder: FinishedNotice = {
    kind: "reminder",
    waveId: "example.com/w+9",
    waveletId: "example.com/conv+root",
    blipId: null,
    author: null,
    title: " Dinner ",
    snippet: "Fri 2026-11-27 18:00, 1 h (Asia/Yerevan) \u00b7 Cafe X",
    time: 1795786200000,
    itemId: "mx7nkf9r0fvnm",
    route: "/waveref/example.com/w+9",
    tag: "example.com/w+9/reminder/1795786200000",
  };

  it("shows a reminder with its title, its line and the documented tag, also for the wave one looks at", () => {
    const { api, shown } = fakeApi();
    // nobody is signed in by name, the wave is open: a reminder is neither one's own nor news of the wave
    const { n, opened, focused } = notifier(api, { viewer: () => null, watching: () => true });
    n.add([reminder]);
    expect(shown).toHaveLength(1);
    expect(shown[0]!.title).toBe("Dinner");
    expect(shown[0]!.options).toEqual({
      body: "Fri 2026-11-27 18:00, 1 h (Asia/Yerevan) \u00b7 Cafe X",
      tag: "example.com/w+9/reminder/1795786200000",
    });
    shown[0]!.onclick!(new Event("click"));
    expect(opened).toEqual([reminder]);
    expect(focused()).toBe(1);
    // once, also when the server tells it again
    n.add([reminder]);
    expect(shown).toHaveLength(1);
  });

  it("makes the tag of a reminder that came without one, and names an untitled one", () => {
    expect(Notifier.tag({ ...reminder, tag: null })).toBe("example.com/w+9/reminder/1795786200000");
    expect(reminderTag("example.com/w+9", 5)).toBe("example.com/w+9/reminder/5");
    expect(Notifier.text({ ...reminder, title: "", snippet: "" }, "")).toEqual({ title: "Reminder", body: "" });
  });

  it("has a switch of its own for reminders", () => {
    const { api, shown } = fakeApi();
    const { n } = notifier(api, { wanted: (kind) => kind !== "reminder" });
    n.add([reminder, message]);
    expect(shown.map((s) => s.options?.tag)).toEqual(["example.com/w+1/b+2"]);
    expect(n.show({ title: "Dinner", body: "", tag: "t", open: () => {} })).toBe(false);
    expect(shown).toHaveLength(1);
  });

  it("shows a reminder once whether the client or the server rang first", () => {
    const tag = "example.com/w+9/reminder/1795786200000";
    const first = fakeApi();
    const a = notifier(first.api).n;
    expect(a.show({ title: "Dinner", body: "", tag, open: () => {} })).toBe(true);
    a.add([reminder]);
    expect(first.shown).toHaveLength(1);
    const second = fakeApi();
    const b = notifier(second.api).n;
    b.add([reminder]);
    expect(b.show({ title: "Dinner", body: "", tag, open: () => {} })).toBe(true);
    expect(second.shown).toHaveLength(1);
    // another reminder of the same item is another notification
    b.add([{ ...reminder, time: 5, tag: "example.com/w+9/reminder/5" }]);
    expect(second.shown).toHaveLength(2);
  });

  it("reads a reminder notice with its item, route and tag", () => {
    const raw = { ...reminder, author: null, blipId: null, extra: 1 };
    expect(parseNotices([raw])).toEqual([reminder]);
    expect(parseNotices([{ kind: "reminder", waveId: "example.com/w+9", time: 7 }])).toEqual([
      { kind: "reminder", waveId: "example.com/w+9", waveletId: null, blipId: null, author: null, title: "", snippet: "", time: 7, itemId: null, route: null, tag: null },
    ]);
  });

  it("hands messages and additions to the app where there is no API, under the same switches", () => {
    const taken: { title: string; body: string; tag: string }[] = [];
    let rings = true;
    const { n } = notifier(null, {
      viewer: () => "carol@example.com",
      wanted: (kind) => kind !== "added",
      watching: (waveId) => waveId === "example.com/w+3",
      elsewhere: (note) => {
        if (rings) {
          taken.push({ title: note.title, body: note.body, tag: note.tag });
        }
        return rings;
      },
    });
    n.add([
      message,
      added,
      { ...message, waveId: "example.com/w+3" },
      { ...message, author: "carol@example.com", blipId: "b+own" },
      reminder,
    ]);
    // not the unwanted kind, the watched wave, one's own, or a reminder: the phone rings for those itself
    expect(taken).toEqual([{ title: "Plans", body: "Alice: Lunch at noon?", tag: "example.com/w+1/b+2" }]);
    // once
    n.add([message]);
    expect(taken).toHaveLength(1);
    // a notice the app did not take is offered again
    rings = false;
    const later = { ...message, blipId: "b+later" };
    n.add([later]);
    rings = true;
    n.add([later]);
    expect(taken.map((t) => t.tag)).toEqual(["example.com/w+1/b+2", "example.com/w+1/b+later"]);
  });

  it("prefers the browser's own notifications where it has them", () => {
    const { api, shown } = fakeApi();
    let asked = 0;
    const { n } = notifier(api, { elsewhere: () => (asked++, true) });
    n.add([message]);
    expect(shown).toHaveLength(1);
    expect(asked).toBe(0);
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

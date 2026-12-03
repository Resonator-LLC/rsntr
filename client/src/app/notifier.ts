// Desktop notifications of finished messages, of being added to a wave,
// and of reminders that are due.
//
// The server lists them in the answers of `/search/changes` (see
// docs/notifications.md and docs/reminders.md); the changes feed hands
// them here. `show` is for what the client raises itself (the planner's
// reminders).
// Shown with the browser's Notification API (the desktop app puts its own
// behind it) unless the preference is off, the notice is the viewer's
// own, or the viewer is looking at that wave right now. A reminder is
// about a time, not about news in the wave: it is shown also while the
// viewer looks at its wave.
//
// The Resonator apps have no Notification API. There the notices of
// messages and of being added go to the app (`elsewhere`), under the same
// switches; the app shows them while it is not in front.
//
// One reminder can arrive three ways: the client rings by itself (`show`),
// the server sends a notice (`add`), and the service worker shows a push.
// All three use the tag `<waveId>/reminder/<due ms>` (`reminderTag`), so
// the browser shows one notification, and this tab shows it once.

/** A notice as `/search/changes` lists it under `finished`. */
export interface FinishedNotice {
  readonly kind: "message" | "added" | "reminder";
  readonly waveId: string;
  readonly waveletId: string | null;
  readonly blipId: string | null;
  /** Null for a reminder: nobody wrote it. */
  readonly author: string | null;
  readonly title: string;
  readonly snippet: string;
  /** For a reminder: when it was due. */
  readonly time: number;
  /** A reminder's planner item. */
  readonly itemId?: string | null;
  /** A reminder's path on the server that opens the item's wave. */
  readonly route?: string | null;
  /** A reminder's tag, as the server made it. */
  readonly tag?: string | null;
}

/** The tag of a reminder's notification: its wave and the moment it is due. */
export const reminderTag = (waveId: string, at: number): string => `${waveId}/reminder/${at}`;

/** The notices of an answer of `/search/changes`; malformed ones are dropped. */
export function parseNotices(value: unknown): FinishedNotice[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const text = (v: unknown): string => (typeof v === "string" ? v : "");
  const notices: FinishedNotice[] = [];
  for (const item of value as unknown[]) {
    if (typeof item !== "object" || item === null) {
      continue;
    }
    const r = item as Record<string, unknown>;
    if (
      (r.kind !== "message" && r.kind !== "added" && r.kind !== "reminder") ||
      typeof r.waveId !== "string" ||
      r.waveId === ""
    ) {
      continue;
    }
    const common = {
      waveId: r.waveId,
      waveletId: typeof r.waveletId === "string" ? r.waveletId : null,
      title: text(r.title),
      snippet: text(r.snippet),
      time: typeof r.time === "number" ? r.time : 0,
    };
    if (r.kind === "reminder") {
      notices.push({
        kind: r.kind,
        ...common,
        blipId: null,
        author: null,
        itemId: typeof r.itemId === "string" && r.itemId !== "" ? r.itemId : null,
        route: typeof r.route === "string" && r.route !== "" ? r.route : null,
        tag: typeof r.tag === "string" && r.tag !== "" ? r.tag : null,
      });
      continue;
    }
    notices.push({
      kind: r.kind,
      ...common,
      blipId: typeof r.blipId === "string" ? r.blipId : null,
      author: text(r.author),
    });
  }
  return notices;
}

/** The part of a shown notification the notifier uses. */
export interface ShownNotification {
  onclick: ((event: Event) => void) | null;
  close(): void;
}

/** The part of the `Notification` constructor the notifier uses. */
export interface NotificationApi {
  readonly permission: NotificationPermission;
  requestPermission(): Promise<NotificationPermission>;
  new (title: string, options?: NotificationOptions): ShownNotification;
}

/** The browser's Notification API, or null where there is none (phone webviews). */
export function browserNotifications(): NotificationApi | null {
  return typeof window !== "undefined" && "Notification" in window
    ? (window.Notification as unknown as NotificationApi)
    : null;
}

export interface NotifierOptions {
  readonly api: NotificationApi | null;
  /** The signed-in address, or null. */
  readonly viewer: () => string | null;
  /** Whether notices of this kind are wanted. */
  readonly wanted: (kind: FinishedNotice["kind"]) => boolean;
  /** Whether the viewer is looking at this wave right now. */
  readonly watching: (waveId: string) => boolean;
  /** The name to show for an address. */
  readonly name: (address: string) => string;
  /** Opens the wave (and the blip, if given). */
  readonly open: (notice: FinishedNotice) => void;
  /** Brings the window to the front. */
  readonly focus: () => void;
  /**
   * Shows a notice where there is no Notification API to show it with:
   * the Resonator apps, through their bridge. Returns whether it took the
   * notice. A reminder is never given to it: the phone rings for those
   * with a notification scheduled ahead.
   */
  readonly elsewhere?: (note: OutsideNote) => boolean;
}

/** A notice as it is handed to `elsewhere`. */
export interface OutsideNote {
  readonly title: string;
  readonly body: string;
  /** Copies with the same tag replace each other. */
  readonly tag: string;
  readonly notice: FinishedNotice;
}

/** A notification that is not a notice of the server (a reminder). */
export interface LocalNote {
  readonly title: string;
  readonly body: string;
  /** Copies with the same tag replace each other. */
  readonly tag: string;
  /** Called when the notification is clicked, after the window came to the front. */
  readonly open: () => void;
}

/** Notices remembered per tab, so that one is never shown twice. */
const SEEN_LIMIT = 200;

export class Notifier {
  private readonly seen = new Set<string>();

  constructor(private readonly options: NotifierOptions) {}

  /** The text of a notice: title and body. `name` is the author's; a reminder has none. */
  static text(notice: FinishedNotice, name: string): { title: string; body: string } {
    const snippet = notice.snippet.trim();
    if (notice.kind === "reminder") {
      return { title: notice.title.trim() === "" ? "Reminder" : notice.title.trim(), body: snippet };
    }
    const title = notice.title.trim() === "" ? "Untitled wave" : notice.title.trim();
    const body =
      notice.kind === "added"
        ? snippet === ""
          ? `${name} added you`
          : `${name} added you\n${snippet}`
        : snippet === ""
          ? name
          : `${name}: ${snippet}`;
    return { title, body };
  }

  /** The tag of a notice: copies in other tabs replace each other. */
  static tag(notice: FinishedNotice): string {
    if (notice.kind === "reminder") {
      // The server's tag is the same, but for a wave id too long for a
      // tag; then only the server's fits its push.
      return notice.tag ?? reminderTag(notice.waveId, notice.time);
    }
    return notice.kind === "added" ? `${notice.waveId}/added` : `${notice.waveId}/${notice.blipId ?? ""}`;
  }

  /** What tells a notice from every other: a reminder's tag names its moment already. */
  private static key(notice: FinishedNotice): string {
    return notice.kind === "reminder" ? Notifier.tag(notice) : `${Notifier.tag(notice)}/${notice.time}`;
  }

  add = (notices: readonly FinishedNotice[]): void => {
    const { api, elsewhere } = this.options;
    const here = api !== null && api.permission === "granted";
    if (!here && elsewhere === undefined) {
      return;
    }
    for (const notice of notices) {
      const key = Notifier.key(notice);
      const reminder = notice.kind === "reminder";
      if (
        this.seen.has(key) ||
        (notice.author !== null && notice.author === this.options.viewer()) ||
        !this.options.wanted(notice.kind) ||
        (!reminder && this.options.watching(notice.waveId))
      ) {
        continue;
      }
      const { title, body } = Notifier.text(notice, notice.author === null ? "" : this.options.name(notice.author));
      if (!here) {
        if (!reminder && elsewhere?.({ title, body, tag: Notifier.tag(notice), notice }) === true) {
          this.remember(key);
        }
        continue;
      }
      this.remember(key);
      let shown: ShownNotification;
      try {
        shown = new api(title, { body, tag: Notifier.tag(notice) });
      } catch {
        // Some browsers allow notifications only from a service worker.
        return;
      }
      shown.onclick = (event: Event) => {
        event.preventDefault?.();
        this.options.focus();
        this.options.open(notice);
        shown.close();
      };
    }
  };

  /**
   * Shows a notification of the client's own (a reminder), if the browser
   * allows notifications and reminders are wanted. False when it is not
   * shown. A reminder the server's notice already showed in this tab is
   * not shown again: it is there.
   */
  show = (note: LocalNote): boolean => {
    const { api } = this.options;
    if (api === null || api.permission !== "granted" || !this.options.wanted("reminder")) {
      return false;
    }
    if (this.seen.has(note.tag)) {
      return true;
    }
    this.remember(note.tag);
    let shown: ShownNotification;
    try {
      shown = new api(note.title, { body: note.body, tag: note.tag });
    } catch {
      // Some browsers allow notifications only from a service worker.
      return false;
    }
    shown.onclick = (event: Event) => {
      event.preventDefault?.();
      this.options.focus();
      note.open();
      shown.close();
    };
    return true;
  };

  private remember(key: string): void {
    this.seen.add(key);
    if (this.seen.size > SEEN_LIMIT) {
      const oldest = this.seen.values().next().value;
      if (oldest !== undefined) {
        this.seen.delete(oldest);
      }
    }
  }
}

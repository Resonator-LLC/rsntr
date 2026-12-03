// Desktop notifications of finished messages and of being added to a wave.
//
// The server lists them in the answers of `/search/changes` (see
// docs/notifications.md); the changes feed hands them here. `show` is for
// what the client raises itself (the planner's reminders).
// Shown with the browser's Notification API (the desktop app puts its own
// behind it) unless the preference is off, the notice is the viewer's
// own, or the viewer is looking at that wave right now.

/** A notice as `/search/changes` lists it under `finished`. */
export interface FinishedNotice {
  readonly kind: "message" | "added";
  readonly waveId: string;
  readonly waveletId: string | null;
  readonly blipId: string | null;
  readonly author: string;
  readonly title: string;
  readonly snippet: string;
  readonly time: number;
}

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
    if ((r.kind !== "message" && r.kind !== "added") || typeof r.waveId !== "string" || r.waveId === "") {
      continue;
    }
    notices.push({
      kind: r.kind,
      waveId: r.waveId,
      waveletId: typeof r.waveletId === "string" ? r.waveletId : null,
      blipId: typeof r.blipId === "string" ? r.blipId : null,
      author: text(r.author),
      title: text(r.title),
      snippet: text(r.snippet),
      time: typeof r.time === "number" ? r.time : 0,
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

  /** The text of a notice: title and body. */
  static text(notice: FinishedNotice, name: string): { title: string; body: string } {
    const title = notice.title.trim() === "" ? "Untitled wave" : notice.title.trim();
    const snippet = notice.snippet.trim();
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
    return notice.kind === "added" ? `${notice.waveId}/added` : `${notice.waveId}/${notice.blipId ?? ""}`;
  }

  add = (notices: readonly FinishedNotice[]): void => {
    const { api } = this.options;
    if (api === null || api.permission !== "granted") {
      return;
    }
    for (const notice of notices) {
      const key = `${Notifier.tag(notice)}/${notice.time}`;
      if (
        this.seen.has(key) ||
        notice.author === this.options.viewer() ||
        !this.options.wanted(notice.kind) ||
        this.options.watching(notice.waveId)
      ) {
        continue;
      }
      this.remember(key);
      const { title, body } = Notifier.text(notice, this.options.name(notice.author));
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
   * allows notifications. False when it was not shown.
   */
  show = (note: LocalNote): boolean => {
    const { api } = this.options;
    if (api === null || api.permission !== "granted") {
      return false;
    }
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

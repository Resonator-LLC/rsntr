// Reminders while the client is open: at the moment a reminder of an item
// is due, `ring` is called once. Ported from planator's reminders.
//
// `nextReminders(n)` is the seam for what rings while the client is closed:
// the native apps schedule local notifications from it, and a node job
// sends "reminder" notices and pushes. All use the tag
// `<waveId>/reminder/<due ms>` (docs/reminders.md), so one reminder shows
// once however it arrived.
import { reminderInstants, summaryHere, type Item } from "../model/item";

/** One reminder of one item, at one moment. */
export interface DueReminder {
  readonly itemId: string;
  /** The wave the item is. */
  readonly waveId: string;
  /** When it rings, ms since the epoch. */
  readonly at: number;
  /** The item's title, or "Reminder". */
  readonly title: string;
  /** When, where and with whom, as this device shows it; may be empty. */
  readonly body: string;
  /** The same for the same reminder on every path it may arrive by. */
  readonly tag: string;
}

/**
 * The tag of a reminder: its wave and its moment. The node makes the same
 * for its notice and its push (`tag` in `planner/job.rs`), and
 * `app/notifier.ts` for a notice without one. For a wave id so long that
 * the tag would pass 200 bytes the node puts a hash in place of the wave
 * id; this side does not, so such a reminder may show twice.
 */
export const reminderTag = (waveId: string, at: number): string => `${waveId}/reminder/${at}`;

/** A reminder that passed while the client was closed still rings within this. */
export const LATE_MS = 12 * 3600_000;
/** A look now and then for what a refresh brought. */
export const CHECK_EVERY_MS = 15_000;

export interface ReminderTimers {
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

/** Where what rang is remembered, so a reload does not ring it again. */
export interface ReminderMemory {
  read(): string | null;
  write(value: string): void;
}

export interface RemindersOptions {
  /** The items now. */
  readonly items: () => readonly Item[];
  /** Called once for each reminder that is due. */
  readonly ring: (reminder: DueReminder) => void;
  readonly now?: () => number;
  readonly timers?: ReminderTimers;
  readonly memory?: ReminderMemory | null;
}

function describe(item: Item, at: number): DueReminder | null {
  if (item.waveId === undefined) {
    return null;
  }
  return {
    itemId: item.id,
    waveId: item.waveId,
    at,
    title: item.title.trim() || "Reminder",
    body: summaryHere(item) || (item.note.split("\n").find((line) => line.trim()) ?? ""),
    tag: reminderTag(item.waveId, at),
  };
}

/** The soonest `n` reminders after `now`, soonest first. Pure. */
export function upcomingReminders(items: readonly Item[], now: number, n: number): DueReminder[] {
  const out: DueReminder[] = [];
  for (const item of items) {
    for (const at of reminderInstants(item)) {
      if (at <= now) {
        continue;
      }
      const due = describe(item, at);
      if (due !== null) {
        out.push(due);
      }
    }
  }
  out.sort((a, b) => a.at - b.at || (a.itemId < b.itemId ? -1 : 1));
  return out.slice(0, Math.max(0, n));
}

export class Reminders {
  private readonly now: () => number;
  private readonly timers: ReminderTimers;
  private checked = 0;
  private fired: Record<string, number> = {};
  private timer: unknown = null;
  private running = false;

  constructor(private readonly options: RemindersOptions) {
    this.now = options.now ?? Date.now;
    this.timers = options.timers ?? {
      setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
      clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    };
  }

  /**
   * The soonest `n` reminder instants still to come, soonest first. For
   * scheduling outside the page: iOS keeps at most 64 pending local
   * notifications, so pass what fits and ask again after each change.
   */
  nextReminders(n: number): DueReminder[] {
    return upcomingReminders(this.options.items(), this.now(), n);
  }

  /**
   * Starts ringing. Call it when the list of items is whole: what passed
   * while the client was closed rings then, if it is not too late.
   */
  start(): void {
    if (this.running) {
      return;
    }
    this.running = true;
    this.checked = this.now();
    this.fired = {};
    try {
      const kept = JSON.parse(this.options.memory?.read() ?? "null") as { checked?: unknown; fired?: unknown } | null;
      if (kept !== null && typeof kept.checked === "number") {
        this.checked = Math.min(kept.checked, this.now());
      }
      if (kept !== null && typeof kept.fired === "object" && kept.fired !== null) {
        this.fired = kept.fired as Record<string, number>;
      }
    } catch {
      // Nothing kept: only what is due from now on rings.
    }
    this.plan();
  }

  stop(): void {
    this.running = false;
    if (this.timer !== null) {
      this.timers.clearTimeout(this.timer);
    }
    this.timer = null;
  }

  /**
   * Looks for due reminders now: after the items changed, and when the
   * page is shown again.
   */
  check = (): void => {
    if (!this.running) {
      return;
    }
    const now = this.now();
    let next = Number.POSITIVE_INFINITY;
    for (const item of this.options.items()) {
      for (const at of reminderInstants(item)) {
        if (at > now) {
          next = Math.min(next, at);
          continue;
        }
        const key = `${item.id}|${at}`;
        if (at <= this.checked || at < now - LATE_MS || this.fired[key] !== undefined) {
          continue;
        }
        this.fired[key] = now;
        const due = describe(item, at);
        if (due !== null) {
          try {
            this.options.ring(due);
          } catch (error) {
            console.error("reminders: could not ring", error);
          }
        }
      }
    }
    this.checked = now;
    for (const key of Object.keys(this.fired)) {
      if ((this.fired[key] ?? 0) < now - 2 * LATE_MS) {
        delete this.fired[key];
      }
    }
    try {
      this.options.memory?.write(JSON.stringify({ checked: this.checked, fired: this.fired }));
    } catch {
      // No room or no storage: a reload may ring a late one again.
    }
    this.plan(next - now);
  };

  // the next reminder exactly, and a look now and then for what a refresh brought
  private plan(wait = 0): void {
    if (this.timer !== null) {
      this.timers.clearTimeout(this.timer);
    }
    this.timer = this.timers.setTimeout(
      () => {
        this.timer = null;
        this.check();
      },
      Math.max(250, Math.min(CHECK_EVERY_MS, wait)),
    );
  }
}

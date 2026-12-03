// Keeps the app's schedule of local notifications topped up from the
// client's reminders. The app holds a bounded number (64 on iOS), so the
// client hands over the soonest ones again and again: when they change,
// at launch, when the page is shown again, when a silent push wakes the
// app, and now and then while the page lives.
//
// Nothing here knows the planner. The planner (or anything else) gives a
// function that returns the reminders to come.

import { effect } from "@preact/signals";

import { MAX_PENDING, type NativeBridge, type Reminder } from "./native";

/**
 * The reminders still to come, soonest first, at most `n` of them. More
 * than `n`, unsorted or already due ones do no harm: the bridge sorts and
 * cuts. It may read signals: the schedule is renewed when they change.
 */
export type NextReminders = (n: number) => readonly Reminder[] | Promise<readonly Reminder[]>;

/** The part of the page the scheduler listens to. */
export interface SchedulerPage {
  readonly visibilityState: string;
  addEventListener(type: "visibilitychange", listener: () => void): void;
  removeEventListener(type: "visibilitychange", listener: () => void): void;
}

export interface ReminderSchedulerOptions {
  /**
   * For reminders that are not in signals: subscribes to "the reminders
   * may have changed" and returns a function that unsubscribes.
   */
  readonly onChange?: (listener: () => void) => () => void;
  /** The page, for "shown again". Default: `document`, if there is one. */
  readonly page?: SchedulerPage | null;
  /** Changes within this many milliseconds are handed over together. Default 500. */
  readonly debounceMs?: number;
  /** The schedule is renewed this often while the page lives. Default 15 minutes; 0 for never. */
  readonly everyMs?: number;
}

export interface ReminderScheduler {
  /** Hands the reminders over now. Resolves when the app has them. */
  refresh(): Promise<void>;
  /** Stops listening. The reminders already scheduled stay and ring. */
  dispose(): void;
}

/**
 * Starts keeping the app's local notifications in step with
 * `nextReminders`. Call it once per session, after sign-in; call
 * `dispose` at sign-out. Where the bridge is not available (a browser)
 * it does nothing.
 *
 * It never asks for the permission: do that from a tap, with
 * `bridge.requestPermission()`; the schedule is handed over again when
 * the person answers.
 */
export function startReminderScheduler(
  bridge: NativeBridge,
  nextReminders: NextReminders,
  options: ReminderSchedulerOptions = {},
): ReminderScheduler {
  const debounceMs = options.debounceMs ?? 500;
  const everyMs = options.everyMs ?? 15 * 60 * 1000;
  const page = options.page === undefined ? (typeof document === "undefined" ? null : document) : options.page;

  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  /** What the app holds, as sent. */
  let sent: string | null = null;
  /** One hand-over at a time, in order. */
  let chain: Promise<void> = Promise.resolve();

  const handOver = async (force: boolean): Promise<void> => {
    if (disposed || !(await bridge.available())) {
      return;
    }
    let reminders: readonly Reminder[];
    try {
      reminders = await nextReminders(MAX_PENDING);
    } catch {
      // The reminders could not be read; what is scheduled stays.
      return;
    }
    if (disposed) {
      return;
    }
    const soonest = bridge.soonest(reminders);
    const text = JSON.stringify(soonest);
    if (!force && text === sent) {
      return;
    }
    await bridge.schedule(soonest);
    sent = text;
  };

  const run = (force: boolean): Promise<void> => {
    chain = chain.then(() => handOver(force)).catch(() => undefined);
    return chain;
  };

  const soon = (): void => {
    if (disposed || timer !== null) {
      return;
    }
    timer = setTimeout(() => {
      timer = null;
      void run(false);
    }, debounceMs);
  };

  // Signals read by `nextReminders` are followed. The first run is the
  // hand-over at launch.
  let first = true;
  const stopEffect = effect(() => {
    try {
      const read = nextReminders(MAX_PENDING);
      if (read instanceof Promise) {
        read.catch(() => undefined);
      }
    } catch {
      // Read again at the next change.
    }
    if (first) {
      first = false;
      void run(true);
    } else {
      soon();
    }
  });
  const stopChange = options.onChange?.(soon);
  const onVisible = (): void => {
    if (page?.visibilityState === "visible") {
      void run(false);
    }
  };
  page?.addEventListener("visibilitychange", onVisible);
  const stopWake = bridge.onWake(() => void run(false));
  const stopPermission = bridge.onPermission(() => void run(true));
  const interval = everyMs > 0 ? setInterval(() => void run(false), everyMs) : null;

  return {
    refresh: () => run(true),
    dispose: () => {
      disposed = true;
      stopEffect();
      stopChange?.();
      stopWake();
      stopPermission();
      page?.removeEventListener("visibilitychange", onVisible);
      if (timer !== null) {
        clearTimeout(timer);
      }
      if (interval !== null) {
        clearInterval(interval);
      }
    },
  };
}

// The Resonator apps (apps/ios, apps/android) as a service of the shell:
// `services.native`. It keeps the app's local notifications in step with
// the planner's reminders for as long as someone is signed in, knows
// whether the phone allows notifications, and asks when a person says so.
//
// `start.tsx` makes the bridge (`platform/native.ts`) and hands it in. In
// a browser the bridge is "not available" and nothing here does anything.

import { type ReadonlySignal, type Signal, effect, signal, untracked } from "@preact/signals";

import type { NativeBridge, NativeNotice, NativePermission, Reminder } from "../platform/native";
import { type ReminderScheduler, type ReminderSchedulerOptions, startReminderScheduler } from "../platform/reminderScheduler";
import { type Route, formatFragment } from "./route";

/** A reminder as the planner gives it (`DueReminder` in `planner/stores/reminders.ts`). */
export interface PlannedReminder {
  readonly itemId: string;
  readonly waveId: string;
  readonly at: number;
  readonly title: string;
  readonly body: string;
}

/** The part of `services.planner` the link reads. */
export interface ReminderSource {
  readonly store: { readonly ready: ReadonlySignal<boolean>; readonly items: ReadonlySignal<unknown> };
  readonly reminders: { nextReminders(n: number): readonly PlannedReminder[] };
  routeOf(waveId: string): Route | null;
}

/** The part of the session the link follows. */
export interface SessionPhases {
  readonly phase: ReadonlySignal<string>;
  readonly epoch: ReadonlySignal<number>;
}

/** The page, for "shown again". */
export interface LinkPage {
  readonly visibilityState: string;
  addEventListener(type: "visibilitychange", listener: () => void): void;
  removeEventListener(type: "visibilitychange", listener: () => void): void;
}

export interface NativeLinkOptions {
  readonly bridge: NativeBridge;
  readonly session: SessionPhases;
  readonly planner: ReminderSource;
  /** For tests: the scheduler's timing. */
  readonly scheduler?: ReminderSchedulerOptions;
  /** Default: `document`, if there is one. */
  readonly page?: LinkPage | null;
}

/**
 * The planner's reminders as the app takes them. The id is the item and
 * the moment: the same reminder keeps its id from one hand-over to the
 * next, and a moved one gets a new id. A tap opens the item.
 */
export function nativeReminders(due: readonly PlannedReminder[], routeOf: (waveId: string) => Route | null): Reminder[] {
  const out: Reminder[] = [];
  for (const reminder of due) {
    const route = routeOf(reminder.waveId);
    if (route === null) {
      continue;
    }
    let fragment: string;
    try {
      fragment = formatFragment(route);
    } catch {
      // A wave id the route cannot hold: nothing a tap could open.
      continue;
    }
    out.push({
      id: `${reminder.itemId}/${reminder.at}`,
      at: reminder.at,
      title: reminder.title,
      body: reminder.body,
      route: fragment,
    });
  }
  return out;
}

export class NativeLink {
  /** Whether an app with the bridge is around the page. False until it answered. */
  readonly available: ReadonlySignal<boolean>;
  /** Whether the phone lets the app show notifications. */
  readonly permission: ReadonlySignal<NativePermission>;

  private readonly isAvailable: Signal<boolean> = signal(false);
  private readonly permissionNow: Signal<NativePermission> = signal<NativePermission>("unavailable");
  private readonly stops: (() => void)[] = [];
  private scheduler: ReminderScheduler | null = null;
  private wasSignedIn = false;

  constructor(private readonly options: NativeLinkOptions) {
    this.available = this.isAvailable;
    this.permission = this.permissionNow;
    const { bridge, session, planner } = options;
    const next = (n: number): Reminder[] => {
      // Read as a signal: the scheduler hands over again when the items change.
      void planner.store.items.value;
      return nativeReminders(planner.reminders.nextReminders(n), (waveId) => planner.routeOf(waveId));
    };
    this.stops.push(
      bridge.onPermission((permission) => {
        this.permissionNow.value = permission;
      }),
      // One scheduler per signed-in session, from the moment the list of
      // items is whole. Before that the app's schedule stays as it is.
      effect(() => {
        const phase = session.phase.value;
        void session.epoch.value;
        const ready = planner.store.ready.value;
        untracked(() => {
          if (phase === "signedIn" && ready) {
            this.wasSignedIn = true;
            this.scheduler ??= startReminderScheduler(bridge, next, options.scheduler);
            return;
          }
          this.scheduler?.dispose();
          this.scheduler = null;
          if (phase === "signedOut" && this.wasSignedIn) {
            // Nobody's reminders ring on a phone they signed out of.
            this.wasSignedIn = false;
            void bridge.schedule([]);
          }
        });
      }),
    );
    const page = options.page === undefined ? (typeof document === "undefined" ? null : document) : options.page;
    if (page !== null) {
      // The person may have changed the permission in the system settings.
      const shown = (): void => {
        if (page.visibilityState === "visible") {
          void this.refresh();
        }
      };
      page.addEventListener("visibilitychange", shown);
      this.stops.push(() => page.removeEventListener("visibilitychange", shown));
    }
    void this.refresh();
  }

  /** Asks the app again whether it is there and what the phone allows. Never asks the person. */
  refresh = async (): Promise<void> => {
    const { bridge } = this.options;
    const available = await bridge.available();
    this.isAvailable.value = available;
    this.permissionNow.value = available ? await bridge.permissionStatus() : "unavailable";
  };

  /** Shows the system's question. Call it from a tap. */
  ask = async (): Promise<NativePermission> => {
    const permission = await this.options.bridge.requestPermission();
    this.permissionNow.value = permission;
    return permission;
  };

  /** Whether the app rings on this phone: it is there and may show notifications. */
  rings(): boolean {
    return this.isAvailable.peek() && this.permissionNow.peek() === "granted";
  }

  /**
   * Shows a notice through the app, which shows it only while it is not
   * in front. False where the app does not ring; the notice is then not
   * shown.
   */
  notify(notice: NativeNotice): boolean {
    if (!this.rings()) {
      return false;
    }
    void this.options.bridge.notify(notice);
    return true;
  }

  dispose(): void {
    this.stops.forEach((stop) => stop());
    this.stops.length = 0;
    this.scheduler?.dispose();
    this.scheduler = null;
  }
}

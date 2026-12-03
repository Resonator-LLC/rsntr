// The planner as a service of the application: `services.planner`.
//
// Made once in `createServices`. It loads the items when a session begins
// and clears them when it ends, reads again when the changes feed says so,
// rings reminders, and knows how an item is opened: through the route.
import { effect, untracked } from "@preact/signals";

import type { ChangesFeed } from "../../app/changesFeed";
import type { Navigation } from "../../app/navigation";
import type { Notifier } from "../../app/notifier";
import type { Route, WaveTarget } from "../../app/route";
import type { ShellState } from "../../app/services";
import type { SessionStore } from "../../app/session";
import type { WaveClient } from "../../client";
import type { Item, Role } from "../model/item";
import type { NewItem } from "../sync/planner";
import type { WaveHolder } from "../sync/waves";
import { PlannerStore, type PlannerStoreOptions } from "./plannerStore";
import { type DueReminder, type ReminderTimers, Reminders } from "./reminders";
import { type PlannerStorage, PlannerUi } from "./ui";

/** The projection a planner item opens in when nothing says otherwise. */
export const ITEM_PLACE = "agenda";

/** The account of planator's robot: on old item waves, never a person of an item. */
export const OLD_ROBOT = "planator";

export interface PlannerServicesOptions {
  readonly client: WaveClient;
  readonly session: SessionStore;
  readonly changes: ChangesFeed;
  readonly waves: WaveHolder;
  readonly nav: Navigation;
  readonly shell: ShellState;
  readonly notifier: Notifier;
  /** Where folds and rung reminders are kept; null keeps nothing. */
  readonly storage?: PlannerStorage | null;
  readonly now?: () => number;
  readonly timers?: ReminderTimers;
  readonly makeSync?: PlannerStoreOptions["makeSync"];
  /**
   * Whether something else rings for this person's reminders here, so the
   * open client stays silent: in the Resonator apps the phone's local
   * notifications do.
   */
  readonly quiet?: () => boolean;
}

const target = (waveId: string): WaveTarget => ({ waveId, waveletId: null, blipId: null });

export class PlannerServices {
  /** The items and how to change them. */
  readonly store: PlannerStore;
  /** Reminders ringing while the client is open; `nextReminders(n)`. */
  readonly reminders: Reminders;
  /** Filter words and folds: what outlives a switch of projection. */
  readonly ui: PlannerUi;

  private readonly stops: (() => void)[] = [];

  constructor(private readonly options: PlannerServicesOptions) {
    const { session, changes, shell } = options;
    const storage = options.storage ?? null;
    this.ui = new PlannerUi(storage);
    this.store = new PlannerStore({
      client: options.client,
      waves: options.waves,
      onProblem: (text) => shell.report(text),
      ...(options.makeSync !== undefined ? { makeSync: options.makeSync } : {}),
    });
    const memoryKey = (): string => `resonator.planner.reminders.${session.address ?? ""}`;
    this.reminders = new Reminders({
      items: () => this.store.items.peek(),
      ring: this.ring,
      memory:
        storage === null
          ? null
          : { read: () => storage.getItem(memoryKey()), write: (value) => storage.setItem(memoryKey(), value) },
      ...(options.now !== undefined ? { now: options.now } : {}),
      ...(options.timers !== undefined ? { timers: options.timers } : {}),
    });

    this.stops.push(
      // The items belong to the session.
      effect(() => {
        const signedIn = session.phase.value === "signedIn";
        void session.epoch.value;
        untracked(() => {
          const info = session.info.peek();
          const address = info?.address ?? null;
          if (signedIn && address !== null) {
            const domain = info?.domain ?? address.slice(address.indexOf("@") + 1);
            this.store.load(address, [`${OLD_ROBOT}@${domain}`]);
          } else {
            this.store.clear();
          }
        });
      }),
      // Reminders ring once the list is whole, and look again when it changes.
      effect(() => {
        const ready = this.store.ready.value;
        void this.store.items.value;
        untracked(() => {
          if (!ready) {
            this.reminders.stop();
          } else {
            this.reminders.start();
            this.reminders.check();
          }
        });
      }),
      changes.onChange(() => void this.store.refresh().catch(() => undefined)),
    );
    if (typeof document !== "undefined") {
      const shown = (): void => {
        if (document.visibilityState === "visible") {
          this.reminders.check();
        }
      };
      document.addEventListener("visibilitychange", shown);
      this.stops.push(() => document.removeEventListener("visibilitychange", shown));
    }
  }

  dispose(): void {
    this.stops.forEach((stop) => stop());
    this.stops.length = 0;
    this.reminders.stop();
    this.store.clear();
  }

  // ---- items and the route ----

  /** The route that shows an item in a projection (default: the Agenda). */
  routeOf(item: Item | string, place: string = ITEM_PLACE): Route | null {
    const waveId = typeof item === "string" ? item : item.waveId;
    return waveId === undefined ? null : { place, path: [], wave: target(waveId) };
  }

  /** The item the route shows, if its wave is one. */
  itemOfRoute(route: Route): Item | undefined {
    return route.wave === null ? undefined : this.store.itemOfWave(route.wave.waveId);
  }

  /** Opens an item in the item editor of the current place. */
  openItem = (item: Item): void => {
    if (item.waveId !== undefined) {
      this.options.nav.showWave(target(item.waveId));
    }
  };

  /** Closes the item or wave shown in the current place. */
  closeItem = (): void => {
    this.options.nav.showWave(null);
  };

  /** Shows an item's wave as a conversation (in Conversations). */
  openAsConversation = (item: Item): void => {
    if (item.waveId !== undefined) {
      this.options.nav.openWave(item.waveId);
    }
  };

  /** Shows a wave that is an item in the item editor (in the Agenda). */
  openAsItem = (waveId: string): void => {
    const route = this.routeOf(waveId);
    if (route !== null) {
      this.options.nav.go(route);
    }
  };

  /**
   * "New": makes an item and opens it in the current place. Left with
   * nothing written, it is removed again. With a role it goes into the
   * home of its kind ("scheduled" for one made on a day, "map" for a pin).
   * Null when it could not be made; the user was told.
   */
  newItem = async (fields: NewItem = {}, role?: Role): Promise<Item | null> => {
    const { session, shell } = this.options;
    const epoch = session.epoch.peek();
    try {
      const item = await this.store.draft(fields, role);
      if (session.phase.peek() === "signedIn" && session.epoch.peek() === epoch) {
        this.openItem(item);
      }
      return item;
    } catch {
      if (session.phase.peek() === "signedIn") {
        shell.report(
          session.connection.peek() === "connected"
            ? "The item could not be made. Please try again."
            : "The item could not be made while offline. Try again when the connection is back.",
        );
      }
      return null;
    }
  };

  // ---- reminders ----

  private ring = (due: DueReminder): void => {
    if (this.options.quiet?.() === true) {
      // The phone rang, or rings now, with a notification of its own.
      return;
    }
    const open = (): void => this.openAsItem(due.waveId);
    this.options.shell.say(due.body === "" ? due.title : `${due.title}: ${due.body}`, { label: "Open", run: open });
    this.options.notifier.show({ title: due.title, body: due.body, tag: due.tag, open });
  };
}

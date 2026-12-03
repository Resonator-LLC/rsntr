// The services of the application: one object, made once at start, given
// to the shell and to every projection. What several projections share
// lives here; what one projection alone needs lives in its own folder.

import { type Signal, effect, signal, untracked } from "@preact/signals";

import type { WaveClient } from "../client";
import { PlannerServices, type PlannerServicesOptions } from "../planner/stores/services";
import type { PlannerStorage } from "../planner/stores/ui";
import type { NativeBridge } from "../platform/native";
import type { PushStore } from "../platform/push/pushStore";
import type { ProfileStore } from "../shared/profiles/profileStore";
import { type SharedWaves, sharedWaves } from "../shared/wave/sharedWaves";
import { ChangesFeed, type ChangesRequest } from "./changesFeed";
import { NativeLink } from "./nativeLink";
import { type BrowserLocation, Navigation } from "./navigation";
import { type NotificationApi, Notifier } from "./notifier";
import type { PrefsStore } from "./prefs";
import type { Projection } from "./projection";
import { ProjectionRegistry } from "./registry";
import { DEFAULT_ROUTE, formatFragment, withWave } from "./route";
import { type AppTimers, SessionStore } from "./session";
import type { UpdateCheck } from "./updateCheck";

/** A note of the shell: a line of text and what can be done about it. */
export interface ShellNote {
  readonly text: string;
  readonly action?: { readonly label: string; readonly run: () => void };
}

/** What the shell itself shows over or around the places. */
export class ShellState {
  /** A problem to tell the user about, above the place. */
  readonly problem: Signal<string | null> = signal<string | null>(null);
  /** The keyboard shortcuts dialog ("?"). */
  readonly shortcutsOpen: Signal<boolean> = signal(false);
  /** A note to the user over the place, with at most one action (a reminder). */
  readonly note: Signal<ShellNote | null> = signal<ShellNote | null>(null);

  /** Shows a note until it is dismissed or its action is taken; null clears it. */
  say = (text: string | null, action?: ShellNote["action"]): void => {
    this.note.value = text === null ? null : { text, ...(action !== undefined ? { action } : {}) };
  };

  /** Shows a problem above the place until it is dismissed; null clears it. */
  report = (problem: string | null): void => {
    this.problem.value = problem;
  };

  dismissProblem = (): void => {
    this.problem.value = null;
  };
}

export interface AppServices {
  /** The one connection to the server. Never make a second `WaveClient`. */
  readonly client: WaveClient;
  /** Who is signed in, the connection, the saved state. */
  readonly session: SessionStore;
  /** Names and avatars by address. */
  readonly profiles: ProfileStore;
  /** Display and accessibility preferences of this device, if kept. */
  readonly prefs: PrefsStore | null;
  /** Shows the notices of `/search/changes`; see `notifier.ts`. */
  readonly notifier: Notifier;
  /** The Notification API, or null where there is none. */
  readonly notifications: NotificationApi | null;
  /** The route and the ways to change it. */
  readonly nav: Navigation;
  /** The projections of this build. */
  readonly projections: ProjectionRegistry;
  /** Asks the server for a newer client build, if it is checked. */
  readonly update: UpdateCheck | null;
  /** Web Push of this browser; null where there is none (tests, no browser). */
  readonly push: PushStore | null;
  /** The Resonator app around the page; null where none was handed in (tests). */
  readonly native: NativeLink | null;
  /** The problem line, notes and the shortcuts dialog. */
  readonly shell: ShellState;
  /** Tells when the account's waves changed; see `changesFeed.ts`. */
  readonly changes: ChangesFeed;
  /** Who holds which wave open; take and release waves here. */
  readonly waves: SharedWaves;
  /** The planner: items, reminders, how an item opens. */
  readonly planner: PlannerServices;
  /** Stops timers and subscriptions (tests). */
  dispose(): void;
}

export interface ServicesOptions {
  client: WaveClient;
  profiles: ProfileStore;
  location: BrowserLocation;
  /** In the order of the switcher; the first is home. */
  projections: readonly Projection[];
  timers?: AppTimers;
  clock?: () => number;
  update?: UpdateCheck;
  prefs?: PrefsStore;
  /** The Notification API for desktop notifications; none if absent. */
  notifications?: NotificationApi | null;
  /** Whether the page is shown and has the focus (for notifications). */
  attended?: () => boolean;
  /** Asks `/search/changes`; without it there is no changes feed (tests). */
  changesRequest?: ChangesRequest | null;
  /** Where the planner keeps folds and rung reminders; none if absent. */
  storage?: PlannerStorage | null;
  /** Makes the planner's sync of a session (tests: `planner/stores/testing.ts`). */
  plannerSync?: PlannerServicesOptions["makeSync"];
  /** Web Push of this browser; see `platform/push/pushStore.ts`. */
  push?: PushStore | null;
  /** The bridge to the Resonator apps; see `nativeLink.ts`. */
  native?: NativeBridge | null;
  /** Leaves the page for another path of this server (a reminder's `route`). */
  leave?: (path: string) => void;
}

export function createServices(options: ServicesOptions): AppServices {
  const { client, profiles, location } = options;
  const projections = new ProjectionRegistry(options.projections);
  const nav = new Navigation(location, projections);
  const shell = new ShellState();
  const prefs = options.prefs ?? null;
  const update = options.update ?? null;
  const notifications = options.notifications ?? null;
  const attended = options.attended ?? (() => false);
  const push = options.push ?? null;
  const session = new SessionStore({
    client,
    profiles,
    update,
    href: () => location.href(),
    // The fragment may have been there before the sign-in: a deep link.
    onEnter: nav.sync,
    onLeave: () => {
      shell.report(null);
      shell.say(null);
    },
    beforeSignOut: async () => {
      await push?.beforeSignOut();
    },
    timers: options.timers,
    clock: options.clock,
  });
  // Made after the planner; the notifier and the planner ask it later.
  let native: NativeLink | null = null;
  const notifier = new Notifier({
    api: notifications,
    viewer: () => session.address,
    wanted: (kind) => {
      const now = prefs?.prefs.value;
      return kind === "reminder"
        ? now?.notifyReminders === true
        : kind === "added"
          ? now?.notifyAdded === true
          : now?.notifyMessages === true;
    },
    watching: (waveId) => attended() && nav.route.value.wave?.waveId === waveId,
    name: (address) => profiles.get(address).name,
    open: (notice) => {
      if (notice.kind !== "reminder") {
        nav.openWave({ waveId: notice.waveId, waveletId: notice.waveletId, blipId: notice.blipId });
        return;
      }
      // The item, where this build shows items; else the server's own path to the wave.
      const route = planner.routeOf(notice.waveId);
      if (route !== null && projections.has(route.place)) {
        nav.go(route);
      } else if (notice.route != null && options.leave !== undefined) {
        options.leave(notice.route);
      } else {
        nav.openWave(notice.waveId);
      }
    },
    focus: () => {
      try {
        window.focus();
      } catch {
        // Not in a browser.
      }
    },
    // In the apps: a local notification, shown while the app is not in front.
    elsewhere: (note) => {
      if (native === null) {
        return false;
      }
      const { waveId, waveletId, blipId } = note.notice;
      let route: string;
      try {
        route = formatFragment(withWave(DEFAULT_ROUTE, { waveId, waveletId, blipId }));
      } catch {
        // Ids the route cannot hold: a tap opens the app at least.
        route = "";
      }
      return native.notify({ id: note.tag, title: note.title, body: note.body, route });
    },
  });
  const changes = new ChangesFeed({ request: options.changesRequest ?? null, onNotices: notifier.add });
  // The feed runs while someone is signed in, whatever is shown.
  const stopFeed = effect(() => {
    if (session.phase.value === "signedIn") {
      changes.start();
    } else {
      changes.stop();
    }
  });
  const waves = sharedWaves(client);
  const planner = new PlannerServices({
    client,
    session,
    changes,
    waves,
    nav,
    shell,
    notifier,
    quiet: () => native?.rings() === true,
    storage: options.storage ?? null,
    ...(options.clock !== undefined ? { now: options.clock } : {}),
    ...(options.timers !== undefined ? { timers: options.timers } : {}),
    ...(options.plannerSync !== undefined ? { makeSync: options.plannerSync } : {}),
  });
  // In the apps the phone rings for reminders: see `nativeLink.ts`.
  native = options.native != null ? new NativeLink({ bridge: options.native, session, planner }) : null;
  // Push follows the session: checked at each sign-in, ended with it.
  const stopPush =
    push === null
      ? (): void => {}
      : effect(() => {
          session.epoch.value;
          const phase = session.phase.value;
          const info = session.info.peek();
          if (phase === "signedIn" && info !== null && info.address !== null) {
            const started = { address: info.address, webPush: info.webPush === true, device: info.device !== undefined };
            untracked(() => void push.sessionStarted(started));
          } else if (phase === "signedOut") {
            untracked(() => push.sessionEnded());
          }
        });
  return {
    client,
    session,
    profiles,
    prefs,
    notifier,
    notifications,
    nav,
    projections,
    update,
    push,
    native,
    shell,
    changes,
    waves,
    planner,
    dispose: () => {
      native?.dispose();
      planner.dispose();
      stopFeed();
      changes.stop();
      stopPush();
      session.dispose();
      nav.dispose();
    },
  };
}

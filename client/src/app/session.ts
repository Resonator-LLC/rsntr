// The session: who is signed in, the connection and the saved state, as
// signals, with the actions that change them.
//
// Stands where `WebClient`, `Session` and `SavedStateIndicator` of the
// Apache Wave web client stand (Apache License 2.0).

import { type Signal, batch, signal } from "@preact/signals";

import type { WaveClient } from "../client";
import type { ConnectionState, SessionInfo } from "../net";
import type { RpcFatalError } from "../net/errors";
import type { Unsubscribe } from "../util/events";
import type { ProfileStore } from "../shared/profiles/profileStore";
import { wantsRegister } from "./appShell";
import { MESSAGES, authErrorMessage, normaliseAddress } from "./auth/authMessages";
import type { UpdateCheck } from "./updateCheck";

export interface AppTimers {
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

const PROFILE_REFRESH_MS = 15 * 60 * 1000;

const DEFAULT_TIMERS: AppTimers = {
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * `loading`: the session is being read. `unreachable`: that failed.
 * `signedOut`: the sign-in (or registration) screen. `signedIn`: the shell.
 */
export type Phase = "loading" | "unreachable" | "signedOut" | "signedIn";

/** What the top bar says about the connection (`WebClientMessages`). */
export type NetStatus = "online" | "offline" | "connecting";

export const NET_STATUS_TEXT: Record<NetStatus, string> = {
  online: "Online",
  offline: "Offline",
  connecting: "Connecting...",
};

/** `SavedStateMessages`. */
export const SAVED_TEXT = "Saved";
export const UNSAVED_TEXT = "Unsaved...";

/** `WebClient.setupConnectionIndicator` over the states of the channel. */
export function netStatus(state: ConnectionState): NetStatus {
  switch (state) {
    case "connected":
      return "online";
    case "connecting":
    case "authenticating":
    case "waiting":
      return "connecting";
    case "idle":
    case "offline":
    case "closed":
      return "offline";
  }
}

/** A message above the sign-in form. */
export interface AuthNotice {
  readonly kind: "info" | "error";
  readonly text: string;
}

/** `SavedStateIndicator.UPDATE_DELAY_MS`: "Saved" is shown with this delay. */
export const SAVED_DELAY_MS = 300;

/** A second forced session end within this time is not retried. */
const SESSION_RETRY_WINDOW_MS = 30_000;

export interface SessionStoreOptions {
  client: WaveClient;
  profiles: ProfileStore;
  /** The URL of the page (`?auth=register` opens the registration screen). */
  href: () => string;
  /** Called when a session begins, before the shell is shown. */
  onEnter?: () => void;
  /** Called when the session ends. */
  onLeave?: () => void;
  /**
   * Awaited by `signOut` while the session is still good, for what must
   * be undone on the server first (the push subscription). It must not
   * take long and must not reject.
   */
  beforeSignOut?: () => Promise<void>;
  timers?: AppTimers;
  clock?: () => number;
  /** Asks the server for a newer client build; see `updateCheck.ts`. */
  update?: UpdateCheck | null;
}

export class SessionStore {
  readonly phase: Signal<Phase> = signal<Phase>("loading");
  /** What the server said about the session; `address` is null while signed out. */
  readonly info: Signal<SessionInfo | null> = signal<SessionInfo | null>(null);
  /** Which of the two screens is shown while signed out. */
  readonly authScreen: Signal<"signIn" | "register"> = signal<"signIn" | "register">("signIn");
  readonly authNotice: Signal<AuthNotice | null> = signal<AuthNotice | null>(null);
  readonly connection: Signal<ConnectionState> = signal<ConnectionState>("idle");
  /** Whether the indicator shows "Unsaved..." (the original's delay applied). */
  readonly unsavedShown: Signal<boolean> = signal(false);
  /**
   * How many changes the server keeps for a host it cannot reach now
   * (another server, or another device of the person): "waiting for host".
   */
  readonly awaitingHost: Signal<number> = signal(0);
  /** Bumped at each sign-in: what belongs to a session starts afresh. */
  readonly epoch: Signal<number> = signal(0);

  private readonly client: WaveClient;
  private readonly profiles: ProfileStore;
  private readonly update: UpdateCheck | null;
  private readonly href: () => string;
  private readonly onEnter: () => void;
  private readonly onLeave: () => void;
  private readonly beforeSignOut: () => Promise<void>;
  private readonly timers: AppTimers;
  private readonly clock: () => number;
  private readonly subscriptions: Unsubscribe[] = [];
  private savedTimer: unknown = null;
  private profilesTimer: unknown = null;
  private lastForcedEnd = Number.NEGATIVE_INFINITY;
  private disposed = false;
  /** The connection was up once: a later "connected" is a reconnect. */
  private wasConnected = false;

  constructor(options: SessionStoreOptions) {
    this.client = options.client;
    this.profiles = options.profiles;
    this.update = options.update ?? null;
    this.href = options.href;
    this.onEnter = options.onEnter ?? (() => {});
    this.onLeave = options.onLeave ?? (() => {});
    this.beforeSignOut = options.beforeSignOut ?? (async () => {});
    this.timers = options.timers ?? DEFAULT_TIMERS;
    this.clock = options.clock ?? Date.now;
    this.refreshProfilesLater();
    this.subscriptions.push(
      this.client.events.on("connection", ({ state }) => {
        this.connection.value = state;
        if (state === "connected") {
          if (this.wasConnected) {
            this.update?.onReconnected();
            // Back from sleep or the background: names and avatars may
            // have changed meanwhile.
            this.profiles.refreshAll();
          }
          this.wasConnected = true;
        }
      }),
      this.client.events.on("unsaved", (state) => this.onUnsaved(state.unacknowledged !== 0)),
      this.client.events.on("awaitingHost", (count) => {
        this.awaitingHost.value = count;
      }),
      this.client.events.on("signedOut", ({ error }) => this.onSignedOut(error)),
    );
  }

  dispose(): void {
    this.disposed = true;
    this.subscriptions.forEach((off) => off());
    this.subscriptions.length = 0;
    if (this.savedTimer !== null) {
      this.timers.clearTimeout(this.savedTimer);
    }
    if (this.profilesTimer !== null) {
      this.timers.clearTimeout(this.profilesTimer);
    }
  }

  /** The signed-in address, or null. */
  get address(): string | null {
    return this.info.value?.address ?? null;
  }

  /** Device mode: the app around the node signed in; there is no sign-out. */
  get onDevice(): boolean {
    return this.info.value?.device !== undefined;
  }

  /** Fetches the names and avatars shown again every 15 minutes. */
  private refreshProfilesLater(): void {
    this.profilesTimer = this.timers.setTimeout(() => {
      if (!this.disposed) {
        this.profiles.refreshAll();
        this.refreshProfilesLater();
      }
    }, PROFILE_REFRESH_MS);
  }

  /** Reads the session; with one, the connection starts. */
  async start(): Promise<void> {
    this.phase.value = "loading";
    try {
      const session = await this.client.start();
      if (this.disposed) {
        return;
      }
      this.enter(session);
      if (session.address === null && session.registrationEnabled && wantsRegister(this.href())) {
        this.authScreen.value = "register";
      }
    } catch {
      if (!this.disposed) {
        this.phase.value = "unreachable";
      }
    }
  }

  private enter(session: SessionInfo): void {
    batch(() => {
      this.info.value = session;
      this.connection.value = this.client.connectionState;
      if (session.address !== null) {
        this.authNotice.value = null;
        this.authScreen.value = "signIn";
        this.onEnter();
        this.epoch.value++;
        this.phase.value = "signedIn";
      } else {
        if (!session.registrationEnabled) {
          this.authScreen.value = "signIn";
        }
        this.phase.value = "signedOut";
      }
    });
  }

  /** Resolves with null, or with the message of the failure. */
  async signIn(address: string, password: string): Promise<string | null> {
    try {
      const session = await this.client.signIn(normaliseAddress(address), password);
      this.enter(session);
      return null;
    } catch (error) {
      return authErrorMessage(error);
    }
  }

  /**
   * Creates the account and signs in with it. (The original's page says
   * "Registration complete." and links to the sign-in page; if the sign-in
   * fails here, that is what happens.) Resolves with null, or with the
   * message of the failure.
   */
  async register(address: string, password: string): Promise<string | null> {
    const name = normaliseAddress(address);
    try {
      await this.client.register(name, password);
    } catch (error) {
      return authErrorMessage(error);
    }
    try {
      this.enter(await this.client.signIn(name, password));
    } catch {
      batch(() => {
        this.authScreen.value = "signIn";
        this.authNotice.value = {
          kind: "info",
          text: `${MESSAGES.registrationComplete} ${MESSAGES.pleaseSignIn}`,
        };
      });
    }
    return null;
  }

  showAuthScreen(screen: "signIn" | "register"): void {
    batch(() => {
      this.authNotice.value = null;
      this.authScreen.value = screen;
    });
  }

  async signOut(): Promise<void> {
    try {
      await this.beforeSignOut();
    } catch {
      // Signing out goes on whatever happened.
    }
    try {
      // Emits `signedOut` with no error.
      await this.client.signOut();
    } catch {
      // The session is forgotten here whatever the server said.
    }
    if (this.phase.value === "signedIn") {
      this.leave(null);
    }
    await this.readSession();
  }

  private onSignedOut(error: RpcFatalError | null): void {
    if (this.disposed) {
      return;
    }
    if (error === null) {
      this.leave(null);
      return;
    }
    // The server ended the session, or refused the connection's credential.
    const text = error.kind === "signedOut" ? MESSAGES.signedOutElsewhere : MESSAGES.sessionEnded;
    const now = this.clock();
    const retry = now - this.lastForcedEnd > SESSION_RETRY_WINDOW_MS;
    this.lastForcedEnd = now;
    this.leave({ kind: "error", text });
    void this.readSession(retry);
  }

  /** To the sign-in screen. */
  private leave(notice: AuthNotice | null): void {
    batch(() => {
      this.phase.value = "signedOut";
      this.authScreen.value = "signIn";
      this.authNotice.value = notice;
      this.connection.value = "idle";
      this.awaitingHost.value = 0;
      this.setUnsavedShown(false);
      const session = this.info.value;
      if (session !== null) {
        this.info.value = { ...session, address: null, socketToken: null };
      }
      this.onLeave();
    });
    this.profiles.clear();
  }

  /**
   * Reads the session again after it ended: the server may have changed
   * its mind about registration, and if the cookie is still good (only the
   * connection was refused) the user is signed in again, once.
   */
  private async readSession(mayReenter = false): Promise<void> {
    try {
      const session = await this.client.api.getSession();
      if (this.disposed || this.phase.value !== "signedOut") {
        return;
      }
      if (session.address !== null && mayReenter) {
        this.enter(await this.client.start());
        return;
      }
      this.info.value = { ...session, address: null, socketToken: null };
      if (!session.registrationEnabled) {
        this.authScreen.value = "signIn";
      }
    } catch {
      // The sign-in screen stays as it is.
    }
  }

  // ---- saved state ----

  private onUnsaved(unsaved: boolean): void {
    if (this.savedTimer !== null) {
      this.timers.clearTimeout(this.savedTimer);
      this.savedTimer = null;
    }
    if (unsaved) {
      this.unsavedShown.value = true;
    } else if (this.unsavedShown.value) {
      this.savedTimer = this.timers.setTimeout(() => {
        this.savedTimer = null;
        this.unsavedShown.value = false;
      }, SAVED_DELAY_MS);
    }
  }

  private setUnsavedShown(shown: boolean): void {
    if (this.savedTimer !== null) {
      this.timers.clearTimeout(this.savedTimer);
      this.savedTimer = null;
    }
    this.unsavedShown.value = shown;
  }

  /** Whether leaving the page now would lose work. */
  hasUnsavedWork(): boolean {
    return this.phase.value === "signedIn" && this.client.unsavedState.unacknowledged !== 0;
  }

  // ---- connection ----

  reconnect = (): void => {
    this.client.reconnectNow();
  };

  /**
   * The page is shown again (the app or tab was in the background, the
   * phone asleep): a connection that is not up is tried again now rather
   * than after its backoff, and an attempt begun before the sleep (whose
   * socket the system may have dropped silently) is started afresh.
   */
  resumed = (): void => {
    const net = netStatus(this.connection.value);
    if (net === "online") {
      return;
    }
    if (net === "connecting") {
      this.client.dropConnection();
    }
    this.client.reconnectNow();
  };
}

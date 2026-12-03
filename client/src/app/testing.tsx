// Stand-ins for unit tests of the shell and of projections: a location
// with a history, a client that talks to nobody, and the services over
// them. Not used by the application.

import type { ComponentType } from "preact";

import type { WaveClient, WaveClientEvents } from "../client";
import type { SessionInfo } from "../net";
import { ProfileStore } from "../shared/profiles/profileStore";
import { Emitter } from "../util/events";
import type { BrowserLocation } from "./navigation";
import type { Projection, ProjectionProps } from "./projection";
import { type AppServices, type ServicesOptions, createServices } from "./services";

/** A location with a history, as a browser tab keeps one. */
export interface FakeLocation extends BrowserLocation {
  /** The fragments of the history entries, oldest first. */
  readonly entries: string[];
  /** The browser's Back; tells the listeners. */
  back(): void;
  /** The user edits the fragment or follows a link; tells the listeners. */
  visit(fragment: string): void;
}

export function fakeLocation(fragment = "", base = "https://example.com/"): FakeLocation {
  const entries = [fragment.replace(/^#/, "")];
  const listeners = new Set<() => void>();
  const tell = (): void => listeners.forEach((listener) => listener());
  const current = (): string => entries[entries.length - 1] ?? "";
  return {
    entries,
    fragment: () => (current() === "" ? "" : `#${current()}`),
    push: (next) => {
      entries.push(next);
    },
    onChange: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    href: () => (current() === "" ? base : `${base}#${current()}`),
    back: () => {
      if (entries.length > 1) {
        entries.pop();
        tell();
      }
    },
    visit: (next) => {
      entries.push(next.replace(/^#/, ""));
      tell();
    },
  };
}

export const TEST_SESSION: SessionInfo = {
  domain: "example.com",
  address: "me@example.com",
  idSeed: "seed",
  websocketAddress: "example.com:443",
  registrationEnabled: true,
  socketToken: null,
};

/** A client that reaches no server. `start()` resolves with `session`. */
export function fakeClient(session: SessionInfo = TEST_SESSION): {
  client: WaveClient;
  events: Emitter<WaveClientEvents>;
} {
  const events = new Emitter<WaveClientEvents>();
  const client = {
    events,
    connectionState: "idle",
    unsavedState: { unacknowledged: 0 },
    start: async () => session,
    signIn: async () => session,
    register: async () => {},
    signOut: async () => {
      events.emit("signedOut", { error: null });
    },
    reconnectNow: () => {},
    dropConnection: () => {},
    openWaves: () => [],
    wave: () => null,
    search: async () => ({ query: "", totalResults: 0, digests: [] }),
    fetchProfiles: async () => ({ profiles: [] }),
    avatarUrl: (address: string) => `/iniavatars/${address}`,
    api: {
      getSession: async () => ({ ...session, address: null, socketToken: null }),
      resolve: (path: string) => path,
    },
  };
  return { client: client as unknown as WaveClient, events };
}

/** A projection that draws its route's path in its main element. */
export function testProjection(id: string, name = id): Projection {
  const Icon: ComponentType = () => (
    <svg class="icon" viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="12" cy="12" r="7" />
    </svg>
  );
  const View: ComponentType<ProjectionProps> = ({ route }) => (
    <main class="app-body" id="main" data-projection={id}>
      {route.path.join("/")}
    </main>
  );
  return { id, name, icon: Icon, component: View };
}

export interface TestServices {
  readonly services: AppServices;
  readonly location: FakeLocation;
  /** Emits what the client would: `connection`, `signedOut`... */
  readonly events: Emitter<WaveClientEvents>;
}

/**
 * The services over a fake location and client. The session is not
 * started: `await services.session.start()` signs in as `TEST_SESSION`.
 */
export function testServices(
  projections: readonly Projection[],
  options: { fragment?: string; session?: SessionInfo } & Partial<ServicesOptions> = {},
): TestServices {
  const { fragment, session, ...rest } = options;
  const location = fakeLocation(fragment);
  const { client, events } = fakeClient(session);
  const services = createServices({
    client,
    profiles: new ProfileStore(client),
    location,
    projections,
    // No profile refresh timer left behind.
    timers: { setTimeout: () => null, clearTimeout: () => {} },
    ...rest,
  });
  return { services, location, events };
}

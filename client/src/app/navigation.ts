// Where the application is: the route as a signal, bound to the URL
// fragment and the browser history. `route.ts` has the fragment forms.

import { type ReadonlySignal, type Signal, signal } from "@preact/signals";

import type { Unsubscribe } from "../util/events";
import type { ProjectionRegistry } from "./registry";
import {
  type Route,
  SETTINGS_PLACE,
  SETTINGS_ROUTE,
  type WaveTarget,
  formatFragment,
  parseFragment,
  sameRoute,
  urlForRoute,
  waveRoute,
  withWave,
} from "./route";

/** The part of the browser the routing uses. */
export interface BrowserLocation {
  /** The fragment of the page's URL, with or without `#`. */
  fragment(): string;
  /** Makes a new history entry with this fragment (empty: none). */
  push(fragment: string): void;
  /** Calls back when the fragment changed by navigation (back, forward, a link, an edit). */
  onChange(listener: () => void): Unsubscribe;
  /** The URL of the page. */
  href(): string;
}

export class Navigation {
  private readonly current: Signal<Route>;
  private readonly off: Unsubscribe;

  constructor(
    private readonly location: BrowserLocation,
    private readonly registry: ProjectionRegistry,
  ) {
    this.current = signal(this.read());
    this.off = location.onChange(() => this.sync());
  }

  dispose(): void {
    this.off();
  }

  /** The current route. Its place is a registered projection or settings. */
  get route(): ReadonlySignal<Route> {
    return this.current;
  }

  /** A route to a place this build does not have leads home. */
  private resolve(route: Route): Route {
    return route.place === SETTINGS_PLACE || this.registry.has(route.place) ? route : this.registry.homeRoute;
  }

  private read(): Route {
    return this.resolve(parseFragment(this.location.fragment()));
  }

  /** Reads the route from the URL again (after sign-in: a deep link). */
  sync = (): void => {
    const route = this.read();
    if (!sameRoute(route, this.current.peek())) {
      this.current.value = route;
    }
  };

  /** Goes to a route, with a new history entry. */
  go = (to: Route): void => {
    const route = this.resolve(to);
    if (sameRoute(route, this.current.peek())) {
      return;
    }
    let fragment: string;
    try {
      fragment = formatFragment(route);
    } catch {
      return;
    }
    this.location.push(fragment);
    this.current.value = route;
  };

  /** To the top of the home projection. */
  goHome = (): void => {
    this.go(this.registry.homeRoute);
  };

  /** To the top of a projection. */
  goToProjection = (id: string): void => {
    this.go({ place: id, path: [], wave: null });
  };

  /** Opens a wave in the default projection (Conversations). */
  openWave = (wave: string | WaveTarget): void => {
    this.go(typeof wave === "string" ? waveRoute(wave) : withWave(waveRoute(wave.waveId), wave));
  };

  /** Shows another wave in the current place, or none: back to its list. */
  showWave = (wave: WaveTarget | null): void => {
    this.go(withWave(this.current.peek(), wave));
  };

  openSettings = (): void => {
    this.go(SETTINGS_ROUTE);
  };

  /** Whether the settings page is shown. */
  get inSettings(): boolean {
    return this.current.value.place === SETTINGS_PLACE;
  }

  /** The absolute URL of a route. */
  linkFor = (route: Route): string => {
    try {
      return urlForRoute(route, this.location.href());
    } catch {
      return this.location.href();
    }
  };

  /** The fragment link of a route (`#...`), for an `href`. */
  hrefFor = (route: Route): string => {
    try {
      return `#${formatFragment(route)}`;
    } catch {
      return "#";
    }
  };
}

/** The routing of a browser window. */
export function windowLocation(win: Window = window): BrowserLocation {
  return {
    fragment: () => win.location.hash,
    push: (fragment) => {
      if (fragment === "") {
        // Not `location.hash = ""`, which leaves a dangling `#`.
        win.history.pushState(null, "", win.location.pathname + win.location.search);
      } else {
        win.history.pushState(null, "", `#${fragment}`);
      }
    },
    onChange: (listener) => {
      win.addEventListener("hashchange", listener);
      win.addEventListener("popstate", listener);
      return () => {
        win.removeEventListener("hashchange", listener);
        win.removeEventListener("popstate", listener);
      };
    },
    href: () => win.location.href,
  };
}

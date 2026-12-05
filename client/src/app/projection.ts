// A projection: a view over the user's waves. Conversations, Agenda,
// Calendar, Notes, Map and Files are projections. The shell shows one at a time,
// between the top bar and the tab bar, and lists them all in the switcher.
//
// This is the contract between the shell (`app/`) and `projections/<id>/`.
// Add optional fields only: projections are written against it.

import type { ComponentType } from "preact";

import type { SessionInfo } from "../net/http";
import type { Route } from "./route";
import type { AppServices } from "./services";

/** What the shell gives the component of the projection it shows. */
export interface ProjectionProps {
  /** The session, the one `WaveClient`, profiles, navigation and the rest. */
  readonly services: AppServices;
  /** The current route. `route.place` is this projection's id. */
  readonly route: Route;
  /**
   * An element in the top bar for the projection's own controls (a search
   * box, a "new" button), filled with `createPortal`. Null until the top
   * bar is drawn.
   */
  readonly topBarSlot: HTMLElement | null;
}

export interface Projection {
  /**
   * The id in routes (`#~<id>`) and in `projections/<id>/`: lower-case
   * letters, digits and dashes, starting with a letter; not `settings`.
   */
  readonly id: string;
  /** The name in the switcher: one short word. */
  readonly name: string;
  /** The icon in the switcher: an `<svg class="icon">` with no text. */
  readonly icon: ComponentType;
  /**
   * The view. It is mounted while the projection is shown and unmounted
   * when another one is; state that must outlive that belongs in a store.
   * It renders one root element, `<main class="app-body" id="main">`.
   */
  readonly component: ComponentType<ProjectionProps>;
  /**
   * Whether the server of this session has what the projection needs.
   * Where it says no, the switcher leaves the projection out. Absent: it
   * is always there.
   */
  readonly available?: (info: SessionInfo) => boolean;
}

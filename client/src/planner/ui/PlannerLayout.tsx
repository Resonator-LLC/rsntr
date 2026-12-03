// The frame of a planner projection: the view, and beside it the item or
// wave the route names (`ItemPane`). At phone width one of the two shows:
// the view while nothing is open, the item otherwise, as in Conversations.
import type { ComponentChildren } from "preact";

import "./planner.css";

import type { AppServices } from "../../app/services";
import type { Route } from "../../app/route";
import { ItemPane } from "./ItemPane";

export interface PlannerLayoutProps {
  readonly services: AppServices;
  readonly route: Route;
  /** The view: a list, a calendar, a tree, a map. It scrolls by itself. */
  readonly children: ComponentChildren;
  /**
   * `list` (default): the view is a column at the left and the item takes
   * the rest (Agenda, Notes). `wide`: the view takes the room and the item
   * opens in a column at the right, which is not there while nothing is
   * open (Calendar, Map).
   */
  readonly shape?: "list" | "wide";
  /** The accessible name of the view's region. */
  readonly label: string;
  /** Shown in the item's place while nothing is open (`list` shape). */
  readonly empty?: string;
  /** See `ItemPaneProps.onWaveChanged`. */
  readonly onWaveChanged?: () => void;
}

export function PlannerLayout({
  services,
  route,
  children,
  shape = "list",
  label,
  empty,
  onWaveChanged,
}: PlannerLayoutProps) {
  const open = route.wave !== null;
  return (
    <main
      class={`app-body pl-body ${open ? "app-body-wave" : "app-body-list"}${shape === "wide" ? " pl-body-wide" : ""}`}
      id="main"
      data-projection={route.place}
    >
      <section class="app-search pl pl-view" aria-label={label}>
        {children}
      </section>
      <div class="app-main">
        <ItemPane
          services={services}
          route={route}
          {...(empty !== undefined ? { empty } : {})}
          {...(onWaveChanged !== undefined ? { onWaveChanged } : {})}
        />
      </div>
    </main>
  );
}

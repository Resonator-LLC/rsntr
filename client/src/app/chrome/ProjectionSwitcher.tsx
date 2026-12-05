// The projection switcher: one link per projection. The shell draws it
// twice and the CSS shows one: in the top bar on wide screens, as a tab
// bar at the bottom at phone width (`switcher.css`), there in the reverse
// order, so the first one is under the thumb. With one projection
// there is nothing to switch and nothing is drawn.

import { projectionRoute } from "../route";
import type { AppServices } from "../services";

export function ProjectionSwitcher({ services, where }: { services: AppServices; where: "top" | "bottom" }) {
  // Without what a projection needs of the server, it is not listed.
  const info = services.session.info.value;
  const all = services.projections.all.filter(
    (projection) => projection.available === undefined || (info !== null && projection.available(info)),
  );
  if (all.length < 2) {
    return null;
  }
  const route = services.nav.route.value;
  // A phone shows a wave (or item) on the whole screen: no tab bar there.
  const detail = where === "bottom" && route.wave !== null;
  // At the bottom the order is turned round: the first place, the
  // conversations, is at the right, under the thumb.
  const shown = where === "bottom" ? [...all].reverse() : all;
  return (
    <nav class={`switcher switcher-${where}${detail ? " is-detail" : ""}`} aria-label="Views">
      {shown.map((projection) => {
        const current = route.place === projection.id;
        const Icon = projection.icon;
        return (
          <a
            key={projection.id}
            class={`switcher-item${current ? " is-current" : ""}`}
            href={services.nav.hrefFor(projectionRoute(projection.id))}
            aria-current={current ? "page" : undefined}
            data-projection={projection.id}
            title={projection.name}
            onClick={(event) => {
              if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button !== 0) {
                // A new tab or window: the browser's.
                return;
              }
              event.preventDefault();
              // On the current one: back to its top.
              services.nav.goToProjection(projection.id);
            }}
          >
            <Icon />
            <span class="switcher-name">{projection.name}</span>
          </a>
        );
      })}
    </nav>
  );
}

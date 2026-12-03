// The Map projection: the items that have a place, on a map. The map code
// and Leaflet are in their own chunk, loaded when the map is first opened.
import type { ComponentType } from "preact";
import { useEffect, useState } from "preact/hooks";

import type { Projection, ProjectionProps } from "../../app/projection";
import { PlannerLayout, iconPath } from "../../planner/ui";

function MapIcon() {
  return (
    <svg class="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d={iconPath("pin")} />
    </svg>
  );
}

type View = ComponentType<ProjectionProps>;

// The loaded view, so that a second opening does not flash "Loading".
// The browser keeps the module anyway; this only spares a frame.
let loadedView: View | null = null;

function MapProjection(props: ProjectionProps) {
  // a function given to useState is called, so the view is wrapped
  const [view, setView] = useState<View | null>(() => loadedView);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (view !== null) return;
    let gone = false;
    import("./MapView").then(
      (module) => {
        loadedView = module.MapView;
        if (!gone) setView(() => module.MapView);
      },
      () => {
        if (!gone) setFailed(true);
      },
    );
    return () => {
      gone = true;
    };
  }, [view]);

  if (view !== null) {
    const Loaded = view;
    return <Loaded {...props} />;
  }
  return (
    <PlannerLayout services={props.services} route={props.route} label="Map" shape="wide">
      <div class="pl-view-inner">
        {failed ? (
          <p class="pl-hint" role="alert">
            The map could not be loaded. Check the connection and{" "}
            <button type="button" class="pl-link" onClick={() => location.reload()}>
              reload
            </button>
            .
          </p>
        ) : (
          <p class="pl-hint" role="status">
            Loading the map...
          </p>
        )}
      </div>
    </PlannerLayout>
  );
}

export const map: Projection = { id: "map", name: "Map", icon: MapIcon, component: MapProjection };

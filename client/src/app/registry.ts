// The projections of this build, in the order of the switcher. The first
// one is home: where the app lands and where unknown places lead.
//
// The production list is `projections/index.ts`. Tests make registries of
// their own.

import type { Projection } from "./projection";
import { type Route, isProjectionId, projectionRoute } from "./route";

export class ProjectionRegistry {
  /** In the order of the switcher. */
  readonly all: readonly Projection[];
  /** The first projection. */
  readonly home: Projection;
  private readonly byId = new Map<string, Projection>();

  /** Throws on an empty list, a malformed or reserved id, or a duplicate. */
  constructor(projections: readonly Projection[]) {
    const home = projections[0];
    if (home === undefined) {
      throw new Error("no projections");
    }
    for (const projection of projections) {
      if (!isProjectionId(projection.id)) {
        throw new Error(`not a projection id: ${projection.id}`);
      }
      if (this.byId.has(projection.id)) {
        throw new Error(`projection registered twice: ${projection.id}`);
      }
      this.byId.set(projection.id, projection);
    }
    this.all = [...projections];
    this.home = home;
  }

  get(id: string): Projection | undefined {
    return this.byId.get(id);
  }

  has(id: string): boolean {
    return this.byId.has(id);
  }

  /** The top of the home projection. */
  get homeRoute(): Route {
    return projectionRoute(this.home.id);
  }

  /** The projection a route belongs to; undefined for the settings page. */
  of(route: Route): Projection | undefined {
    return this.byId.get(route.place);
  }
}

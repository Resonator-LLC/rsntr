// Where an old planner address leads. The planner was a web app of its
// own at `/planator/`, and the info lines it wrote into item waves link to
// `/planator/#wave=<wave id>`. Those links must keep working: they are in
// people's waves for good.
//
// A fragment never reaches the server, so the server cannot redirect by
// it. It serves a small page at `/planator/` instead (`planator/index.html`
// of the client), whose script (`planator.ts`) reads the fragment and
// replaces the address:
//
//   /planator/#wave=example.com%2Fw%2Babc  ->  /#~agenda:example.com/w+abc
//   /planator/  (or any other fragment)    ->  /#~agenda

import { formatFragment, projectionRoute } from "../app/route";
import { LEGACY_LINK_PREFIX, legacyLinkWave } from "../planner/sync/card";

/**
 * The projection an item opens in: `ITEM_PLACE` of
 * `planner/stores/services.ts`, which would pull the whole planner into
 * this page. A test holds the two together.
 */
export const ITEM_PROJECTION = "agenda";

/** The path the old planner was served at, with its slash. */
export const LEGACY_PATH = LEGACY_LINK_PREFIX.slice(0, LEGACY_LINK_PREFIX.indexOf("#"));

/**
 * The address in the client for the fragment of an old planner address
 * (with or without its `#`). Always a path of this origin that starts
 * with `/#`: whatever the fragment holds, it cannot lead elsewhere.
 */
export function legacyTarget(fragment: string): string {
  const hash = fragment.startsWith("#") ? fragment : `#${fragment}`;
  const waveId = legacyLinkWave(`${LEGACY_PATH}${hash}`);
  if (waveId !== null && waveId !== "") {
    try {
      const wave = { waveId, waveletId: null, blipId: null };
      return `/#${formatFragment(projectionRoute(ITEM_PROJECTION, [], wave))}`;
    } catch {
      // Not a wave id: the Agenda itself.
    }
  }
  return `/#${formatFragment(projectionRoute(ITEM_PROJECTION))}`;
}

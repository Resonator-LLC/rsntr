// The projections of the production build, in the order of the switcher.
// The first is home. To add one, see client/ARCHITECTURE.md.

import type { Projection } from "../app/projection";
import { agenda } from "./agenda";
import { conversations } from "./conversations";
import { map } from "./map";

export const PROJECTIONS: readonly Projection[] = [conversations, agenda, map];

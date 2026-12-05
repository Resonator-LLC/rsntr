// The projections of the production build, in the order of the switcher.
// The first is home. To add one, see client/ARCHITECTURE.md.

import type { Projection } from "../app/projection";
import { agenda } from "./agenda";
import { calendar } from "./calendar";
import { conversations } from "./conversations";
import { files } from "./files";
import { map } from "./map";
import { notes } from "./notes";

export const PROJECTIONS: readonly Projection[] = [conversations, agenda, calendar, notes, map, files];

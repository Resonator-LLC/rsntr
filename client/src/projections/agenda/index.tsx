// The Agenda projection: upcoming events, todos and unread waves.

import type { Projection } from "../../app/projection";
import { iconPath } from "../../planner/ui";
import { Agenda } from "./Agenda";

function AgendaIcon() {
  return (
    <svg class="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d={iconPath("agenda")} />
    </svg>
  );
}

export const agenda: Projection = { id: "agenda", name: "Agenda", icon: AgendaIcon, component: Agenda };

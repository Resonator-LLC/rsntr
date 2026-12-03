// The Calendar projection: a day, a week, a month or a year of days.

import type { Projection } from "../../app/projection";
import { iconPath } from "../../planner/ui";
import { Calendar } from "./Calendar";

function CalendarIcon() {
  return (
    <svg class="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d={iconPath("calendar")} />
    </svg>
  );
}

export const calendar: Projection = { id: "calendar", name: "Calendar", icon: CalendarIcon, component: Calendar };

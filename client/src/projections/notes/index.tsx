// The Notes projection: every item as a tree of notes.

import type { Projection } from "../../app/projection";
import { iconPath } from "../../planner/ui";
import { Notes } from "./Notes";

function NotesIcon() {
  return (
    <svg class="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d={iconPath("tree")} />
    </svg>
  );
}

export const notes: Projection = { id: "notes", name: "Notes", icon: NotesIcon, component: Notes };

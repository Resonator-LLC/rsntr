// The Conversations projection: the waves as an inbox with the open
// wave next to it. Bare wave links (`#example.com/w+abc`) open here.

import type { Projection } from "../../app/projection";
import { DEFAULT_PROJECTION } from "../../app/route";
import { Conversations } from "./Conversations";

function ConversationsIcon() {
  return (
    <svg class="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d="M4.5 5.5h15v10h-8l-4 3.5v-3.5h-3z" />
    </svg>
  );
}

export const conversations: Projection = {
  id: DEFAULT_PROJECTION,
  name: "Conversations",
  icon: ConversationsIcon,
  component: Conversations,
};

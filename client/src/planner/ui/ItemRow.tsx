// One item as a row of a list: when, what, and small marks for a
// reminder, attachments and being shared. A click opens the item.
import type { Item } from "../model/item";
import { Icon } from "./icons";
import { firstLine, itemDetails, itemTitle, itemWhen } from "./when";

export interface ItemRowProps {
  readonly item: Item;
  /** Opens the item; usually `services.planner.openItem`. */
  readonly onOpen: (item: Item) => void;
  /** Show the day with the time ("Fri 2026-11-27 18:00"), not the time alone. */
  readonly day?: boolean;
  /** The item is the one shown in the editor. */
  readonly chosen?: boolean;
}

/** The marks at the end of a row: reminder, attachments, shared. */
export function ItemMarks({ item }: { item: Item }) {
  return (
    <span class="pl-row-marks">
      {item.reminders.length > 0 ? (
        <span title="Has a reminder">
          <Icon name="bell" />
        </span>
      ) : null}
      {item.assets.length > 0 ? (
        <span title="Has pictures or files">
          <Icon name="clip" />
        </span>
      ) : null}
      {item.participants.some((p) => p.address) ? (
        <span title="Shared">
          <Icon name="people" />
        </span>
      ) : null}
    </span>
  );
}

export function ItemRow({ item, onOpen, day = false, chosen = false }: ItemRowProps) {
  const when = itemWhen(item, day);
  const details = itemDetails(item);
  const note = firstLine(item);
  return (
    <button
      type="button"
      class={`pl-row${chosen ? " is-chosen" : ""}`}
      data-item={item.id}
      aria-current={chosen ? "true" : undefined}
      onClick={() => onOpen(item)}
    >
      {item.todo ? (
        <span class="pl-row-todo" title="To do">
          <Icon name="todo" />
        </span>
      ) : null}
      {when ? <span class="pl-row-when">{when}</span> : null}
      <span class="pl-row-what">
        <span class="pl-row-title">{itemTitle(item)}</span>
        {details ? <span class="pl-row-details">{details}</span> : null}
        {item.title && note ? <span class="pl-row-details pl-row-note">{note}</span> : null}
      </span>
      <ItemMarks item={item} />
    </button>
  );
}

// The emoji picker: a search field, the emoji used last, then every
// emoji by group. Shown as a popup next to what opened it.

import { useEffect, useMemo, useState } from "preact/hooks";

import { Popup } from "../wave/Popup";
import { type EmojiEntry, type EmojiGroup, loadEmoji, recentEmoji, rememberEmoji, searchEmoji } from "./emoji";

export interface EmojiPickerProps {
  readonly anchor: HTMLElement;
  readonly onPick: (emoji: string) => void;
  readonly onClose: () => void;
}

export function EmojiPicker({ anchor, onPick, onClose }: EmojiPickerProps) {
  const [groups, setGroups] = useState<readonly EmojiGroup[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [query, setQuery] = useState("");
  const recent = useMemo(() => recentEmoji(), []);
  const touch = useMemo(
    () => typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches,
    [],
  );
  useEffect(() => {
    let live = true;
    loadEmoji().then(
      (loaded) => {
        if (live) {
          setGroups(loaded);
        }
      },
      () => {
        if (live) {
          setFailed(true);
        }
      },
    );
    return () => {
      live = false;
    };
  }, []);

  const names = useMemo(() => {
    const map = new Map<string, string>();
    for (const group of groups ?? []) {
      for (const entry of group.emoji) {
        map.set(entry.emoji, entry.name);
      }
    }
    return map;
  }, [groups]);
  const found = useMemo(
    () => (groups === null || query.trim() === "" ? null : searchEmoji(groups, query)),
    [groups, query],
  );

  const pick = (emoji: string): void => {
    rememberEmoji(emoji);
    onPick(emoji);
    onClose();
  };
  const button = (emoji: string, name: string) => (
    <button
      key={emoji}
      type="button"
      class="emoji-btn"
      data-emoji={emoji}
      title={name}
      aria-label={name}
      tabIndex={-1}
      onClick={() => pick(emoji)}
    >
      {emoji}
    </button>
  );
  const grid = (list: readonly EmojiEntry[]) => <div class="emoji-grid">{list.map((e) => button(e.emoji, e.name))}</div>;

  // The arrow keys move among the emoji; from the field, down goes to the first.
  const onKeyDown = (event: KeyboardEvent): void => {
    const root = event.currentTarget as HTMLElement;
    const buttons = [...root.querySelectorAll<HTMLElement>(".emoji-btn")];
    const active = document.activeElement as HTMLElement | null;
    const at = active === null ? -1 : buttons.indexOf(active);
    let to = -1;
    if (at < 0) {
      if (event.key === "ArrowDown") {
        to = 0;
      } else if (event.key === "Enter" && found !== null && found.length > 0) {
        event.preventDefault();
        pick(found[0]!.emoji);
        return;
      }
    } else if (event.key === "ArrowRight") {
      to = at + 1;
    } else if (event.key === "ArrowLeft") {
      to = at - 1;
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      // The nearest button of the row below or above.
      const here = active!.getBoundingClientRect();
      const down = event.key === "ArrowDown";
      let best = Infinity;
      for (let i = down ? at + 1 : at - 1; i >= 0 && i < buttons.length; i += down ? 1 : -1) {
        const rect = buttons[i]!.getBoundingClientRect();
        if (Math.abs(rect.top - here.top) < 2) {
          continue;
        }
        const distance = Math.abs(rect.top - here.top) * 1000 + Math.abs(rect.left - here.left);
        if (distance < best) {
          best = distance;
          to = i;
        } else if (to >= 0 && Math.abs(rect.top - buttons[to]!.getBoundingClientRect().top) > 2) {
          break;
        }
      }
      if (to < 0 && !down) {
        event.preventDefault();
        root.querySelector<HTMLElement>(".emoji-search")?.focus();
        return;
      }
    }
    if (to >= 0 && to < buttons.length) {
      event.preventDefault();
      buttons[to]!.focus();
    }
  };

  return (
    // With a keyboard the search field has the focus from the start; on a
    // touch screen it would bring the keyboard up over the emoji.
    <Popup anchor={anchor} onClose={onClose} role="dialog" label="Choose an emoji" class="emoji-picker" steady={touch}>
      <div class="emoji-picker-body" onKeyDown={onKeyDown}>
        <input
          type="search"
          class="emoji-search"
          placeholder="Search emoji"
          aria-label="Search emoji"
          value={query}
          onInput={(event) => setQuery((event.currentTarget as HTMLInputElement).value)}
        />
        <div class="emoji-scroll">
          {found !== null ? (
            found.length === 0 ? (
              <p class="emoji-empty">No emoji found.</p>
            ) : (
              grid(found)
            )
          ) : (
            <>
              <section class="emoji-group" data-group="recent">
                <h3 class="emoji-group-name">Recent</h3>
                <div class="emoji-grid">{recent.map((emoji) => button(emoji, names.get(emoji) ?? emoji))}</div>
              </section>
              {failed ? <p class="emoji-empty">The emoji could not be loaded.</p> : null}
              {groups === null && !failed ? <p class="emoji-empty">Loading...</p> : null}
              {(groups ?? []).map((group) => (
                <section key={group.name} class="emoji-group">
                  <h3 class="emoji-group-name">{group.name}</h3>
                  {grid(group.emoji)}
                </section>
              ))}
            </>
          )}
        </div>
      </div>
    </Popup>
  );
}

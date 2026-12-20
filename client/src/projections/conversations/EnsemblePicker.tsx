// All the ensembles in one place: a dialog with a box to find one by name
// and a row for each. The row of pills in the search panel shows only the
// pinned and the active ones; this lists every one, also the built-in
// Notes, Events and Todos, so that tens of ensembles stay easy to reach.
//
// A filter cycles through neutral, included and excluded. Beside it:
// the pin, which keeps the ensemble in the row of pills; for a built-in,
// whether its waves are listed in the inbox; and the editor. Typing never
// changes what is on. Up and Down move between the rows, Enter in the box
// switches the first one found, Escape closes.

import type { ComponentChildren } from "preact";
import { useLayoutEffect, useRef, useState } from "preact/hooks";

import { CheckIcon, PinIcon, PlusIcon, SearchIcon } from "../../shared/icons";
import { type Ensemble, isPinned } from "../../shared/search/ensembles";
import { Dialog } from "../../shared/wave/Dialog";
import { EditIcon } from "../../shared/wave/icons";

/** Shared by the filter row and picker. Wave labelling stays a two-state toggle. */
export function filterButton(ensemble: Ensemble, on: boolean, excluded: boolean, count?: number) {
  const state = excluded ? "excluded" : on ? "included" : "neutral";
  const next = excluded ? "Clear filter" : on ? "Exclude" : "Include";
  const unread = count ? ` ${count} unread` : "";
  const query = ensemble.kind || !ensemble.query ? "" : ` (${ensemble.query})`;
  return {
    "aria-pressed": on,
    "aria-label": `${ensemble.name}${unread}, ${state}`,
    "data-state": state,
    title: `${ensemble.name}${query}${unread} · ${state} · ${next}`,
  };
}

/** Keep the name and number separate in plain text as well as visually. */
export function EnsembleBadge({ count }: { count?: number }) {
  return count ? <span class="badge-unread ens-unread">{` ${count}`}</span> : null;
}

export interface EnsemblePickerProps {
  readonly title: string;
  readonly counts?: ReadonlyMap<number, number>;
  readonly editor?: ComponentChildren;
  readonly notice?: ComponentChildren;
  /** The user's own ensembles, in their order. */
  readonly ensembles: readonly Ensemble[];
  /** The built-in ones; none where they have no place (labelling a wave). */
  readonly builtins: readonly Ensemble[];
  readonly isOn: (ensemble: Ensemble) => boolean;
  readonly isExcluded?: (ensemble: Ensemble) => boolean;
  readonly onToggle: (ensemble: Ensemble) => void;
  /** With these the rows have a pin, an inbox switch and an edit button. */
  readonly onPin?: (ensemble: Ensemble, pinned: boolean) => void;
  readonly onInbox?: (ensemble: Ensemble, shown: boolean) => void;
  readonly onEdit?: (ensemble: Ensemble) => void;
  readonly onNew?: () => void;
  readonly onClose: () => void;
}

export function EnsemblePicker({
  title,
  counts,
  editor,
  notice,
  ensembles,
  builtins,
  isOn,
  isExcluded,
  onToggle,
  onPin,
  onInbox,
  onEdit,
  onNew,
  onClose,
}: EnsemblePickerProps) {
  const [words, setWords] = useState("");
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  // Keep the list mounted under the editor, including its search and
  // position. The initiating row can disappear after a rename or delete.
  const resume = useRef<{ button: HTMLButtonElement; top: number } | null>(null);
  const remember = (button: HTMLButtonElement): void => {
    resume.current = { button, top: listRef.current?.scrollTop ?? 0 };
  };
  const editing = editor != null;
  useLayoutEffect(() => {
    if (!editing && resume.current !== null) {
      const { button, top } = resume.current;
      resume.current = null;
      if (listRef.current) listRef.current.scrollTop = top;
      (button.isConnected ? button : inputRef.current)?.focus({ preventScroll: true });
    }
  }, [editing]);
  const wanted = words.trim().toLowerCase();
  const match = (ensemble: Ensemble): boolean => wanted === "" || ensemble.name.toLowerCase().includes(wanted);
  const groups = [
    { name: "Yours", list: ensembles.filter(match) },
    { name: "Built in", list: builtins.filter(match) },
  ].filter((group) => group.list.length > 0);
  const first = groups[0]?.list[0];

  // Up and Down: from the box to the first row, between rows, and back.
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") {
      return;
    }
    const rows = Array.from(listRef.current?.querySelectorAll<HTMLElement>(".ens-picker-toggle") ?? []);
    const index = rows.indexOf(document.activeElement as HTMLElement);
    const to = index + (event.key === "ArrowDown" ? 1 : -1);
    event.preventDefault();
    if (to < 0) {
      inputRef.current?.focus();
    } else {
      rows[Math.min(to, rows.length - 1)]?.focus();
    }
  };

  return (
    <Dialog title={title} onClose={onClose} class="ens-picker">
      {editor}
      {/* biome-ignore lint: arrow keys between the rows */}
      <div class="ens-picker-body" hidden={editing} onKeyDown={onKeyDown}>
        <label class="search-box ens-picker-find">
          <SearchIcon />
          <span class="visually-hidden">Find an ensemble</span>
          <input
            ref={inputRef}
            class="search-input"
            type="search"
            value={words}
            placeholder="Find an ensemble"
            autoComplete="off"
            spellcheck={false}
            autofocus
            onInput={(e) => setWords(e.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && first !== undefined) {
                event.preventDefault();
                onToggle(first);
              }
            }}
          />
        </label>
        <div class="ens-picker-list" ref={listRef}>
          {groups.map((group) => (
            <section key={group.name} aria-label={group.name}>
              <h3 class="ens-picker-group">{group.name}</h3>
              <ul>
                {group.list.map((ensemble) => {
                  const on = isOn(ensemble);
                  const excluded = isExcluded?.(ensemble) ?? false;
                  const count = counts?.get(ensemble.id);
                  const pinned = isPinned(ensemble);
                  return (
                    <li key={ensemble.id} class={`ens-picker-row ens-c${ensemble.colour}`}>
                      <button
                        type="button"
                        class="ens-picker-toggle"
                        {...(isExcluded ? filterButton(ensemble, on, excluded, count) : { "aria-pressed": on })}
                        onClick={() => onToggle(ensemble)}
                      >
                        <span class="ens-picker-check" aria-hidden="true">{excluded ? "−" : on ? <CheckIcon /> : null}</span>
                        <span class="ens-dot" aria-hidden="true" />
                        <span class="ens-picker-name">{ensemble.name}</span>
                        <EnsembleBadge count={count} />
                      </button>
                      {onInbox !== undefined && ensemble.kind !== undefined ? (
                        <button
                          type="button"
                          class="ens-picker-inbox"
                          aria-pressed={ensemble.inbox === true}
                          title={`List ${ensemble.name.toLowerCase()} in the inbox with the other waves`}
                          onClick={() => onInbox(ensemble, ensemble.inbox !== true)}
                        >
                          In inbox
                        </button>
                      ) : null}
                      {onEdit !== undefined && ensemble.kind === undefined ? (
                        <button
                          type="button"
                          class="icon-btn ens-picker-edit"
                          aria-label={`Edit ${ensemble.name}`}
                          title={`Edit ${ensemble.name}`}
                          onClick={(event) => {
                            remember(event.currentTarget);
                            onEdit(ensemble);
                          }}
                        >
                          <EditIcon />
                        </button>
                      ) : null}
                      {onPin !== undefined ? (
                        <button
                          type="button"
                          class="icon-btn ens-picker-pin"
                          aria-pressed={pinned}
                          aria-label={`Keep ${ensemble.name} in the row`}
                          title={pinned ? "In the row; press to take it out" : "Keep in the row"}
                          onClick={() => onPin(ensemble, !pinned)}
                        >
                          <PinIcon />
                        </button>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
          {groups.length === 0 ? (
            <p class="ens-picker-none" role="status">
              {wanted === "" ? "No ensembles yet." : "No ensemble has that name."}
            </p>
          ) : null}
        </div>
      </div>
      <div class="dialog-actions" hidden={editing}>
        {onNew !== undefined ? (
          <button
            type="button"
            class="btn btn-ghost ens-picker-new"
            onClick={(event) => {
              remember(event.currentTarget);
              onNew();
            }}
          >
            <PlusIcon />
            New ensemble
          </button>
        ) : null}
        <button type="button" class="btn btn-primary" data-action="done" onClick={onClose}>
          Done
        </button>
      </div>
      {notice}
    </Dialog>
  );
}

// All the ensembles in one place: a dialog with a box to find one by name
// and a row for each. The row of pills in the search panel shows only the
// pinned and the active ones; this lists every one, also the built-in
// Notes, Events and Todos, so that tens of ensembles stay easy to reach.
//
// A row switches its ensemble on or off (several can be on). Beside it:
// the pin, which keeps the ensemble in the row of pills; for a built-in,
// whether its waves are listed in the inbox; and the editor. Typing never
// changes what is on. Up and Down move between the rows, Enter in the box
// switches the first one found, Escape closes.

import { useRef, useState } from "preact/hooks";

import { CheckIcon, PinIcon, PlusIcon, SearchIcon } from "../../shared/icons";
import { type Ensemble, isPinned } from "../../shared/search/ensembles";
import { Dialog } from "../../shared/wave/Dialog";
import { EditIcon } from "../../shared/wave/icons";

export interface EnsemblePickerProps {
  readonly title: string;
  /** The user's own ensembles, in their order. */
  readonly ensembles: readonly Ensemble[];
  /** The built-in ones; none where they have no place (labelling a wave). */
  readonly builtins: readonly Ensemble[];
  readonly isOn: (ensemble: Ensemble) => boolean;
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
  ensembles,
  builtins,
  isOn,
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
      {/* biome-ignore lint: arrow keys between the rows */}
      <div class="ens-picker-body" onKeyDown={onKeyDown}>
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
                  const pinned = isPinned(ensemble);
                  return (
                    <li key={ensemble.id} class={`ens-picker-row ens-c${ensemble.colour}`}>
                      <button
                        type="button"
                        class="ens-picker-toggle"
                        aria-pressed={on}
                        onClick={() => onToggle(ensemble)}
                      >
                        <span class="ens-picker-check">{on ? <CheckIcon /> : null}</span>
                        <span class="ens-dot" aria-hidden="true" />
                        <span class="ens-picker-name">{ensemble.name}</span>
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
                          onClick={() => onEdit(ensemble)}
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
      <div class="dialog-actions">
        {onNew !== undefined ? (
          <button type="button" class="btn btn-ghost ens-picker-new" onClick={onNew}>
            <PlusIcon />
            New ensemble
          </button>
        ) : null}
        <button type="button" class="btn btn-primary" data-action="done" onClick={onClose}>
          Done
        </button>
      </div>
    </Dialog>
  );
}

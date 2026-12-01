// Choosing a wave to link to from the blip being edited: the waves of the
// inbox, or those a search finds. The choice becomes a `link/wave` over
// the selection, or the wave's title so linked at the caret.

import { useContext, useEffect, useState } from "preact/hooks";

import type { Digest } from "../../wire/search";
import { Avatar } from "../profiles/Avatar";
import { WaveUiContext } from "./context";
import { Dialog } from "./Dialog";

/** How long typing must pause before the server is asked. */
const SEARCH_DELAY_MS = 150;
const LIST_ID = "wave-link-list";

/** What a link to the wave says where nothing is selected. */
export function waveLinkText(digest: Digest): string {
  const title = digest.title.trim();
  return title === "" ? "(untitled)" : title;
}

export function WaveLinkDialog({ onClose }: { onClose: () => void }) {
  const ui = useContext(WaveUiContext);
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<{ readonly query: string; readonly digests: readonly Digest[] } | null>(null);
  const [failed, setFailed] = useState(false);
  const [active, setActive] = useState(0);
  const search = ui?.searchWaves ?? null;
  const own = ui?.waveId ?? null;

  useEffect(() => {
    if (search === null) {
      return;
    }
    let current = true;
    const timer = setTimeout(
      () => {
        search(query).then(
          (digests) => {
            if (current) {
              setFailed(false);
              setFound({ query, digests: digests.filter((digest) => digest.waveId !== own) });
              setActive(0);
            }
          },
          () => {
            if (current) {
              setFailed(true);
              setFound({ query, digests: [] });
            }
          },
        );
      },
      query === "" ? 0 : SEARCH_DELAY_MS,
    );
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [search, query, own]);

  if (ui === null) {
    return null;
  }
  const digests = found?.digests ?? [];
  const index = digests.length === 0 ? 0 : Math.min(active, digests.length - 1);
  const pick = (digest: Digest): void => {
    // Closing gives the focus back to the editor, whose selection is as it was left.
    onClose();
    ui.store.editingView.peek()?.exec({ type: "linkWave", waveRef: digest.waveId, text: waveLinkText(digest) });
  };
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.isComposing || digests.length === 0) {
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      setActive((index + (event.key === "ArrowDown" ? 1 : -1) + digests.length) % digests.length);
    } else if (event.key === "Enter") {
      event.preventDefault();
      pick(digests[index]!);
    }
  };
  const waiting = found === null || found.query !== query;
  return (
    <Dialog title="Link to a wave" onClose={onClose}>
      <div class="dialog-body">
        <div class="field">
          <label for="wave-link-search">Find the wave by its title or text:</label>
          <input
            id="wave-link-search"
            class="input"
            type="text"
            autocomplete="off"
            spellcheck={false}
            aria-controls={LIST_ID}
            aria-activedescendant={digests.length > 0 ? `${LIST_ID}-${index}` : undefined}
            value={query}
            ref={(el) => {
              if (el !== null && document.activeElement !== el && found === null) {
                el.focus();
              }
            }}
            onInput={(event) => setQuery((event.currentTarget as HTMLInputElement).value)}
            onKeyDown={onKeyDown}
          />
        </div>
        <div class="suggestions">
          <div class="suggestions-title" id="wave-link-list-title">
            {query.trim() === "" ? "In your inbox" : "Matches"}
          </div>
          {digests.length === 0 ? (
            <div class="suggestions-empty" role="status">
              {waiting ? "Looking…" : failed ? "The search did not answer." : "No wave found."}
            </div>
          ) : (
            <ul id={LIST_ID} class="suggestion-list" role="listbox" aria-labelledby="wave-link-list-title">
              {digests.map((digest, i) => (
                <li
                  key={digest.waveId}
                  id={`${LIST_ID}-${i}`}
                  class={i === index ? "suggestion wave-choice wave-choice-active" : "suggestion wave-choice"}
                  role="option"
                  aria-selected={i === index}
                  data-wave-id={digest.waveId}
                  onClick={() => pick(digest)}
                  onPointerEnter={(event) => {
                    if (event.pointerType === "mouse") {
                      setActive(i);
                    }
                  }}
                >
                  {digest.author === "" ? null : (
                    <Avatar profiles={ui.profiles} address={digest.author} size="sm" decorative />
                  )}
                  <span class="suggestion-text">
                    <span class="suggestion-name">{waveLinkText(digest)}</span>
                    <span class="suggestion-address">{digest.snippet}</span>
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
      <div class="dialog-actions">
        <button type="button" class="btn" onClick={onClose}>
          Cancel
        </button>
      </div>
    </Dialog>
  );
}

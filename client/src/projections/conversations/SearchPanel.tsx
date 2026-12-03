// The search panel (`SearchPanelWidget`, `DigestDomImpl`, `SearchPresenter`
// of Apache Wave): the query box, folder shortcuts, "New wave", the digest
// list with avatars, title, snippet, time and unread count, and per-wave Archive / Inbox / Mute actions.
//
// Freshness: the store's 15 s poll (the original's), plus a long poll of
// `/search/changes` that refreshes soon after the server's search index
// changed; if that endpoint fails, the poll alone remains.
//
// Paging: no "show more" button (the original's); the next 20 come when the
// end of the list scrolls into view, and again while it stays in view.
//
// Ensembles (not in the original, see `ensembles.ts`): a row of coloured
// pills under Inbox / Archive / Muted. A pill shows its ensemble's waves in
// the chosen box; a pill dragged onto a wave (or the wave added from its
// menu, on a touch screen) gives that wave the ensemble's label.

import { createPortal } from "preact/compat";
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";

import type { OpenWave, WaveClient } from "../../client";
import type { Digest } from "../../wire/search";
import { TRASH_FOLDER } from "../../model/supplement";
import { ArchiveIcon, InboxIcon, MuteIcon, PlusIcon, RestoreIcon, SearchIcon, TrashIcon } from "../../shared/icons";
import { type FinishedNotice, parseNotices } from "../../app/notifier";
import { ConfirmDialog } from "../../shared/wave/Dialog";
import { CheckAllIcon, CloseIcon, EditIcon } from "../../shared/wave/icons";
import { Avatar } from "../../shared/profiles/Avatar";
import type { ProfileStore } from "../../shared/profiles/profileStore";
import { MoreIcon } from "../../shared/wave/icons";
import { Popup } from "../../shared/wave/Popup";
import { formatFullDateTime, formatPastDate } from "../../shared/search/dates";
import { OpenWaveDigests } from "../../shared/search/liveDigest";
import {
  type Box,
  COLOURS,
  type Ensemble,
  EnsembleStore,
  ensembleQuery,
  isSqlQuery,
  nextLabel,
} from "../../shared/search/ensembles";
import { DEFAULT_SEARCH, SearchStore, hasMore, resultRange } from "../../shared/search/searchStore";

const FOLDERS: readonly (readonly [string, string, Box])[] = [
  ["Inbox", "in:inbox", "inbox"],
  ["Archive", "in:archive", "archive"],
  ["Muted", "in:mute", "mute"],
  ["Trash", "in:trash", "trash"],
];

/** The type of an ensemble pill being dragged onto a wave in the list. */
const ENSEMBLE_DRAG_TYPE = "application/x-resonator-ensemble";

/**
 * Long-polls the search change signal; calls `changed` after each change,
 * and `finished` with the notices of finished messages it lists.
 */
function watchChanges(changed: () => void, finished: (notices: FinishedNotice[]) => void): () => void {
  let stopped = false;
  let controller: AbortController | null = null;
  let since: string | null = null;
  let failures = 0;
  const loop = async (): Promise<void> => {
    while (!stopped) {
      controller = new AbortController();
      try {
        const query = since === null ? "" : `?since=${encodeURIComponent(since)}&timeout=30`;
        const response = await fetch(`/search/changes${query}`, {
          credentials: "same-origin",
          signal: controller.signal,
        });
        if (!response.ok) {
          throw new Error(`status ${response.status}`);
        }
        const body = (await response.json()) as { generation?: unknown; changed?: unknown; finished?: unknown };
        const generation = typeof body.generation === "string" ? body.generation : since;
        const notices = parseNotices(body.finished);
        if (notices.length > 0) {
          finished(notices);
        }
        if (since !== null && generation !== since) {
          changed();
        }
        if (generation === since && body.changed !== false) {
          throw new Error("no generation");
        }
        since = generation;
        failures = 0;
      } catch {
        if (stopped) {
          return;
        }
        failures++;
        // Back off; the store's own poll keeps the list fresh meanwhile.
        await new Promise((resolve) => setTimeout(resolve, Math.min(60_000, 2000 * 2 ** failures)));
      }
    }
  };
  void loop();
  return () => {
    stopped = true;
    controller?.abort();
  };
}

/** Changes the user's folder state of a wave, opening it for a moment if needed. */
async function withWave(client: WaveClient, waveId: string, change: (wave: OpenWave) => void): Promise<void> {
  const open = client.openWaves().find((w) => w.waveId.serialise() === waveId);
  if (open !== undefined) {
    change(open);
    return;
  }
  const wave = await client.openWave(waveId);
  try {
    change(wave);
    await wave.whenSaved();
  } finally {
    wave.close();
  }
}

function folderOf(query: string): string | null {
  const q = query.trim();
  return FOLDERS.find(([, value]) => value === q)?.[1] ?? null;
}

function DigestItem({
  digest,
  profiles,
  selected,
  folder,
  onSelect,
  onAction,
  onMenu,
  menuOpen,
  ensembles,
  onLabel,
  onUnlabel,
}: {
  digest: Digest;
  profiles: ProfileStore;
  selected: boolean;
  folder: string | null;
  onSelect: (waveId: string) => void;
  onAction: (waveId: string, action: WaveAction) => void;
  onMenu: (waveId: string, anchor: HTMLElement) => void;
  menuOpen: boolean;
  ensembles: ReadonlyMap<number, Ensemble>;
  onLabel: (waveId: string, ensemble: Ensemble) => void;
  onUnlabel: (waveId: string, ensemble: Ensemble) => void;
}) {
  const [dropping, setDropping] = useState(false);
  const labels = (digest.labels ?? []).flatMap((id) => {
    const ensemble = ensembles.get(id);
    return ensemble === undefined ? [] : [ensemble];
  });
  const unread = digest.unreadCount;
  const people = [digest.author, ...digest.participants].filter((p) => p !== "").slice(0, 4);
  const time = Number(digest.lastModified);
  const title = digest.title.trim() === "" ? "(untitled)" : digest.title;
  const href = `#${digest.waveId}`;
  // Swipe left in the inbox: archive (a shortcut; the menu has it too).
  const swipe = useRef<{ x: number; y: number; dx: number; sideways: boolean | null } | null>(null);
  const linkRef = useRef<HTMLAnchorElement>(null);
  const canSwipe = folder === "in:inbox";
  const slide = (dx: number): void => {
    const link = linkRef.current;
    if (link !== null) {
      link.style.transform = dx === 0 ? "" : `translateX(${dx}px)`;
    }
  };
  const onTouchStart = (event: TouchEvent): void => {
    const t = event.touches[0];
    swipe.current = canSwipe && t !== undefined && event.touches.length === 1 ? { x: t.clientX, y: t.clientY, dx: 0, sideways: null } : null;
  };
  const onTouchMove = (event: TouchEvent): void => {
    const s = swipe.current;
    const t = event.touches[0];
    if (s === null || t === undefined) {
      return;
    }
    const dx = t.clientX - s.x;
    const dy = t.clientY - s.y;
    if (s.sideways === null && Math.abs(dx) + Math.abs(dy) > 10) {
      s.sideways = Math.abs(dx) > Math.abs(dy) * 1.5;
    }
    if (s.sideways === true) {
      s.dx = Math.min(0, dx);
      slide(s.dx);
    }
  };
  const onTouchEnd = (): void => {
    const s = swipe.current;
    swipe.current = null;
    slide(0);
    if (s?.sideways === true && s.dx < -SWIPE_PX) {
      onAction(digest.waveId, "archive");
    }
  };
  return (
    <li
      class={`digest ${selected ? "is-selected" : ""} ${unread > 0 ? "is-unread" : ""} ${dropping ? "is-drop" : ""}`}
      data-wave-id={digest.waveId}
      onDragOver={(event) => {
        if (event.dataTransfer?.types.includes(ENSEMBLE_DRAG_TYPE)) {
          event.preventDefault();
          event.dataTransfer.dropEffect = "link";
          setDropping(true);
        }
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setDropping(false);
        }
      }}
      onDrop={(event) => {
        setDropping(false);
        const id = Number(event.dataTransfer?.getData(ENSEMBLE_DRAG_TYPE) ?? "");
        const ensemble = ensembles.get(id);
        if (ensemble !== undefined) {
          event.preventDefault();
          onLabel(digest.waveId, ensemble);
        }
      }}
      onTouchStart={onTouchStart}
      onTouchMove={onTouchMove}
      onTouchEnd={onTouchEnd}
      onTouchCancel={onTouchEnd}
    >
      <a
        ref={linkRef}
        class="digest-link"
        href={href}
        aria-current={selected ? "true" : undefined}
        onClick={(event) => {
          if (event.button === 0 && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
            event.preventDefault();
            onSelect(digest.waveId);
          }
        }}
      >
        <span class="digest-avatars" aria-hidden="true">
          {people.map((p) => (
            <Avatar key={p} profiles={profiles} address={p} size="sm" decorative />
          ))}
        </span>
        <span class="digest-main">
          <span class="digest-title">{title}</span>
          <span class="digest-snippet">{digest.snippet}</span>
        </span>
        <span class="digest-info">
          <time class="digest-time" dateTime={new Date(time).toISOString()} title={formatFullDateTime(time)}>
            {formatPastDate(time)}
          </time>
          {unread > 0 ? (
            <span class="badge-unread digest-count" title={`${unread} unread of ${digest.blipCount}`}>
              {unread}
              <span class="visually-hidden"> unread</span>
            </span>
          ) : (
            <span class="digest-count digest-count-read" title={`${digest.blipCount} messages`}>
              {digest.blipCount}
              <span class="visually-hidden"> messages</span>
            </span>
          )}
        </span>
      </a>
      {labels.length > 0 ? (
        <span class="digest-labels">
          {labels.map((ensemble) => (
            <span key={ensemble.id} class={`ens-chip ens-c${ensemble.colour}`}>
              <span class="ens-dot" aria-hidden="true" />
              {ensemble.name}
              <button
                type="button"
                class="ens-chip-x"
                aria-label={`Take “${title}” out of ${ensemble.name}`}
                title={`Take out of ${ensemble.name}`}
                onClick={() => onUnlabel(digest.waveId, ensemble)}
              >
                <CloseIcon />
              </button>
            </span>
          ))}
        </span>
      ) : null}
      <button
        type="button"
        class="icon-btn digest-more"
        aria-label={`Actions for “${title}”`}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        data-action="digest-menu"
        onClick={(event) => onMenu(digest.waveId, event.currentTarget)}
      >
        <MoreIcon />
      </button>
    </li>
  );
}

type WaveAction = "archive" | "inbox" | "mute" | "read" | "trash" | "restore" | "delete";

/** How far a row is swiped left to archive it. */
const SWIPE_PX = 96;
/** How long the note after an action (with Undo) stays. */
const TOAST_MS = 8000;

const DONE_TEXT: Record<WaveAction, string> = {
  archive: "Archived",
  inbox: "Moved to the inbox",
  mute: "Muted",
  read: "Marked as read",
  trash: "Moved to the trash",
  restore: "Restored",
  delete: "Deleted forever",
};

export interface SearchPanelProps {
  readonly client: WaveClient;
  readonly profiles: ProfileStore;
  /** The wave shown in the wave panel, for the selection highlight. */
  readonly selectedWaveId: string | null;
  readonly onSelect: (waveId: string) => void;
  /** Creates a wave and opens it. */
  readonly onNewWave: () => void;
  /**
   * Incremented by the owner when the result may be stale (see
   * `WavePanelProps.onWaveChanged`); the panel then searches again.
   */
  readonly refreshToken: number;
  /** Receives the notices of finished messages the change signal lists. */
  readonly onFinished?: (notices: FinishedNotice[]) => void;
  /** A wave was deleted for good from the list; the owner closes it if shown. */
  readonly onWaveDeleted?: (waveId: string) => void;
  /**
   * Where the search box and New wave go (the top bar); in the panel
   * while there is none.
   */
  readonly headSlot?: HTMLElement | null;
}

export function SearchPanel({
  client,
  profiles,
  selectedWaveId,
  onSelect,
  onNewWave,
  refreshToken,
  onFinished,
  headSlot,
  onWaveDeleted,
}: SearchPanelProps) {
  // The latest handler, without restarting the long poll when it changes.
  const onFinishedRef = useRef(onFinished);
  onFinishedRef.current = onFinished;
  const live = useMemo(() => new OpenWaveDigests(client), [client]);
  const store = useMemo(
    () => new SearchStore({ search: (q, i, n) => client.search(q, i, n), live }),
    [client, live],
  );
  const ensembleStore = useMemo(() => new EnsembleStore(client), [client]);
  const [draft, setDraft] = useState(store.query.peek());
  /** The box shown with an ensemble. */
  const [box, setBox] = useState<Box>("inbox");
  const [activeId, setActiveId] = useState<number | null>(null);
  const [editing, setEditing] = useState<Ensemble | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ waveId: string; anchor: HTMLElement } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [toast, setToast] = useState<{ text: string; undo: (() => void) | null } | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (toastTimer.current !== null) {
      clearTimeout(toastTimer.current);
    }
  }, []);
  const listRef = useRef<HTMLUListElement>(null);

  useEffect(() => {
    store.start();
    const onVisibility = (): void => store.setVisible(document.visibilityState !== "hidden");
    document.addEventListener("visibilitychange", onVisibility);
    const stopWatching = watchChanges(
      () => store.refreshSoon(),
      (notices) => onFinishedRef.current?.(notices),
    );
    const offConnection = client.events.on("connection", ({ state }) => {
      if (state === "connected") {
        store.refresh();
      }
    });
    return () => {
      store.stop();
      live.dispose();
      stopWatching();
      offConnection();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [store, live, client]);

  useEffect(() => {
    ensembleStore.start().catch((error: unknown) => {
      console.error("search: cannot load the ensembles", error);
    });
    return () => ensembleStore.dispose();
  }, [ensembleStore]);

  const firstToken = useRef(refreshToken);
  useEffect(() => {
    if (refreshToken !== firstToken.current) {
      store.refreshSoon();
    }
  }, [refreshToken, store]);

  const query = store.query.value;
  const ensembles = ensembleStore.list.value;
  const byId = useMemo(() => new Map(ensembles.map((e) => [e.id, e])), [ensembles]);
  const active = activeId === null ? null : (byId.get(activeId) ?? null);
  const folder = active !== null ? `in:${box}` : folderOf(query);
  // The active ensemble's query follows its edits, also from another device.
  const activeQuery = active === null ? null : ensembleQuery(active, box);
  useEffect(() => {
    if (activeQuery !== null && store.query.peek() !== activeQuery) {
      setDraft(activeQuery);
      store.setQuery(activeQuery);
    }
  }, [activeQuery, store]);
  const result = store.result.value;
  const status = store.status.value;
  const digests = store.digests.value;

  // The end of the list in view (or near it) asks for more: checked after
  // each render and on any scroll or resize, from where the end is now.
  const endRef = useRef<HTMLLIElement>(null);
  const more = status === "ready" && digests.length > 0 && hasMore(result);
  const loadingMore = store.loadingMore.value;
  const failed = store.failed.value;
  useEffect(() => {
    const end = endRef.current;
    const list = listRef.current;
    if (!more || loadingMore || failed || end === null || list === null) {
      return;
    }
    let done = false;
    const check = (): void => {
      if (done || end.getClientRects().length === 0) {
        return; // asked already, or the list is hidden
      }
      const bottom = Math.min(list.getBoundingClientRect().bottom, window.innerHeight);
      if (end.getBoundingClientRect().top <= bottom + 300) {
        done = true;
        store.showMore();
      }
    };
    check();
    document.addEventListener("scroll", check, { capture: true, passive: true });
    window.addEventListener("resize", check);
    return () => {
      done = true;
      document.removeEventListener("scroll", check, { capture: true });
      window.removeEventListener("resize", check);
    };
  }, [more, loadingMore, failed, digests.length, store]);

  const submit = (event: Event): void => {
    event.preventDefault();
    const q = draft.trim() === "" ? DEFAULT_SEARCH : draft.trim();
    setActiveId(null);
    setDraft(q);
    store.setQuery(q);
  };
  const showQuery = (q: string): void => {
    setDraft(q);
    store.setQuery(q);
  };
  const goFolder = (q: string, to: Box): void => {
    setBox(to);
    if (active === null) {
      showQuery(q);
    }
  };
  const goEnsemble = (ensemble: Ensemble): void => {
    if (activeId === ensemble.id) {
      setActiveId(null);
      showQuery(`in:${box}`);
      return;
    }
    setActiveId(ensemble.id);
  };
  const showToast = (text: string, undo: (() => void) | null): void => {
    if (toastTimer.current !== null) {
      clearTimeout(toastTimer.current);
    }
    setToast({ text, undo });
    toastTimer.current = setTimeout(() => setToast(null), TOAST_MS);
  };
  const act = async (waveId: string, action: WaveAction, undoable = true): Promise<void> => {
    setBusy(waveId);
    try {
      if (action === "delete") {
        // Closed first, so that nothing of it is written back.
        for (const open of client.openWaves()) {
          if (open.waveId.serialise() === waveId) {
            open.close();
          }
        }
        onWaveDeleted?.(waveId);
        await client.api.deleteWave(waveId);
        showToast(DONE_TEXT[action], null);
        return;
      }
      await withWave(client, waveId, (wave) => {
        if (action === "read") {
          wave.markRead();
          return;
        }
        wave.writeSupplement((s) => {
          if (action === "trash") {
            // Not moveToFolder: that would take the wave out of its ensembles.
            s.primitive.addFolder(TRASH_FOLDER);
          } else if (action === "restore") {
            s.primitive.removeFolder(TRASH_FOLDER);
          } else if (action === "archive") {
            s.archive();
          } else if (action === "inbox") {
            s.follow();
            s.inbox();
          } else {
            s.unfollow();
          }
        });
      });
      const undo = !undoable
        ? null
        : action === "trash"
          ? () => {
              setToast(null);
              void act(waveId, "restore", false);
            }
          : (action === "archive" || action === "mute") && folder === "in:inbox"
            ? () => {
                setToast(null);
                void act(waveId, "inbox", false);
              }
            : null;
      showToast(DONE_TEXT[action], undo);
    } catch (error) {
      console.error("search: the action failed", error);
      showToast("That did not work. Try again.", null);
    } finally {
      setBusy(null);
      store.refreshSoon();
    }
  };

  /** Puts an ensemble's label on a wave, or takes it off. */
  const label = async (waveId: string, ensemble: Ensemble, on: boolean, undoable = true): Promise<void> => {
    setBusy(waveId);
    try {
      await withWave(client, waveId, (wave) => {
        wave.writeSupplement((s) => {
          if (on) {
            s.primitive.addFolder(ensemble.id);
          } else {
            s.primitive.removeFolder(ensemble.id);
          }
        });
      });
      showToast(
        on ? `Added to ${ensemble.name}` : `Taken out of ${ensemble.name}`,
        undoable
          ? () => {
              setToast(null);
              void label(waveId, ensemble, !on, false);
            }
          : null,
      );
    } catch (error) {
      console.error("search: the label change failed", error);
      showToast("That did not work. Try again.", null);
    } finally {
      setBusy(null);
      store.refreshSoon();
    }
  };
  const countSearch = useCallback((q: string, n: number) => client.search(q, 0, n), [client]);
  const saveEnsemble = (ensemble: Ensemble): void => {
    try {
      ensembleStore.save(ensemble);
      setEditing(null);
      setActiveId(ensemble.id);
    } catch (error) {
      console.error("search: cannot save the ensemble", error);
      showToast("The ensemble was not saved. Try again.", null);
    }
  };
  const deleteEnsemble = (ensemble: Ensemble): void => {
    try {
      ensembleStore.remove(ensemble.id);
      setEditing(null);
      showToast(`Deleted ${ensemble.name}`, () => {
        setToast(null);
        saveEnsemble(ensemble);
      });
      if (activeId === ensemble.id) {
        setActiveId(null);
        showQuery(`in:${box}`);
      }
    } catch (error) {
      console.error("search: cannot delete the ensemble", error);
      showToast("The ensemble was not deleted. Try again.", null);
    }
  };

  // Up/Down move between digests (the original's list keys), Home/End to
  // the first and last.
  const onListKey = (event: KeyboardEvent): void => {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key) || event.altKey || event.ctrlKey || event.metaKey) {
      return;
    }
    const links = Array.from(listRef.current?.querySelectorAll<HTMLElement>(".digest-link") ?? []);
    const row = (document.activeElement as HTMLElement | null)?.closest(".digest");
    const index = links.findIndex((l) => l.closest(".digest") === row);
    const to =
      event.key === "Home" ? 0 : event.key === "End" ? links.length - 1 : index + (event.key === "ArrowDown" ? 1 : -1);
    const next = links[Math.max(0, Math.min(links.length - 1, to))];
    if (next !== undefined) {
      event.preventDefault();
      next.focus();
    }
  };

  // The search box and New wave: in the top bar when the shell has one.
  const head = (
    <div class="search-head">
      <form class="search-form" role="search" onSubmit={submit}>
        <label class="search-box">
          <SearchIcon />
          <span class="visually-hidden">Search waves</span>
          <input
            class="search-input"
            type="search"
            value={draft}
            placeholder="Search waves"
            enterKeyHint="search"
            autoComplete="off"
            spellcheck={false}
            onInput={(e) => setDraft(e.currentTarget.value)}
          />
        </label>
      </form>
      <button type="button" class="btn btn-primary search-new" data-action="new-wave" onClick={onNewWave}>
        <PlusIcon />
        <span class="search-new-text">New wave</span>
      </button>
    </div>
  );

  return (
    <section class="search" aria-labelledby="search-heading">
      <h2 class="visually-hidden" id="search-heading">Waves</h2>
      {headSlot !== undefined && headSlot !== null ? createPortal(head, headSlot) : head}
      <nav class="search-folders" aria-label="Folders">
        {FOLDERS.map(([name, value, to]) => (
          <button
            type="button"
            key={value}
            class="search-folder"
            aria-pressed={active !== null ? box === to : query.trim() === value}
            onClick={() => goFolder(value, to)}
          >
            {name}
          </button>
        ))}
        <span class="search-range" role="status" aria-live="polite">
          {resultRange(result, status)}
        </span>
      </nav>
      <nav class="ens-row" aria-label="Ensembles">
        {ensembles.map((ensemble) => (
          <button
            type="button"
            key={ensemble.id}
            class={`ens-pill ens-c${ensemble.colour}`}
            aria-pressed={activeId === ensemble.id}
            title={ensemble.query === "" ? ensemble.name : `${ensemble.name}: ${ensemble.query}`}
            onClick={() => goEnsemble(ensemble)}
            draggable
            onDragStart={(event) => {
              event.dataTransfer?.setData(ENSEMBLE_DRAG_TYPE, String(ensemble.id));
              event.dataTransfer?.setData("text/plain", ensemble.name);
              if (event.dataTransfer !== null) {
                event.dataTransfer.effectAllowed = "link";
              }
            }}
          >
            <span class="ens-dot" aria-hidden="true" />
            {ensemble.name}
          </button>
        ))}
        {active !== null ? (
          <button
            type="button"
            class="icon-btn ens-edit"
            aria-label={`Edit ${active.name}`}
            title={`Edit ${active.name}`}
            onClick={() => setEditing(active)}
          >
            <EditIcon />
          </button>
        ) : null}
        <button
          type="button"
          class="ens-pill ens-new"
          disabled={!ensembleStore.ready.value}
          onClick={() =>
            setEditing({
              id: nextLabel(ensembles),
              name: "",
              colour: (ensembles.length % COLOURS) + 1,
              query: active === null && folderOf(query) === null ? query : "",
            })
          }
        >
          <PlusIcon />
          Ensemble
        </button>
      </nav>
      {editing !== null ? (
        <EnsembleEditor
          key={editing.id}
          ensemble={editing}
          isNew={!byId.has(editing.id)}
          box={box}
          search={countSearch}
          onSave={saveEnsemble}
          onDelete={deleteEnsemble}
          onCancel={() => setEditing(null)}
        />
      ) : null}
      {store.failed.value ? (
        <div class="notice notice-error search-failed" role="alert">
          <span>The search failed.</span>
          <button type="button" class="btn btn-ghost" onClick={() => store.refresh()}>
            Retry
          </button>
        </div>
      ) : null}
      {/* biome-ignore lint: arrow keys between the links of the list */}
      <ul class="search-list" ref={listRef} onKeyDown={onListKey} aria-busy={status === "searching"}>
        {digests.map((digest) => (
          <DigestItem
            key={digest.waveId}
            digest={digest}
            profiles={profiles}
            selected={digest.waveId === selectedWaveId}
            folder={folder}
            onSelect={onSelect}
            onAction={(id, action) => {
              if (busy === null) {
                void act(id, action);
              }
            }}
            menuOpen={menu?.waveId === digest.waveId}
            onMenu={(waveId, anchor) => setMenu(menu?.waveId === waveId ? null : { waveId, anchor })}
            ensembles={byId}
            onLabel={(waveId, ensemble) => {
              if (busy === null) {
                void label(waveId, ensemble, true);
              }
            }}
            onUnlabel={(waveId, ensemble) => {
              if (busy === null) {
                void label(waveId, ensemble, false);
              }
            }}
          />
        ))}
        <li class="search-end" ref={endRef} aria-hidden={!loadingMore}>
          {loadingMore ? "Loading..." : null}
        </li>
      </ul>
      {status === "ready" && digests.length === 0 ? (
        <p class="search-empty">
          {folder === "in:inbox"
            ? "Your inbox is empty. Start a new wave!"
            : folder === "in:trash"
              ? "The trash is empty."
              : "No waves match this search."}
        </p>
      ) : null}
      {menu !== null ? <DigestMenu
        digest={digests.find((d) => d.waveId === menu.waveId) ?? null}
        anchor={menu.anchor}
        folder={folder}
        ensembles={ensembles}
        onLabel={(ensemble, on) => {
          const waveId = menu.waveId;
          setMenu(null);
          menu.anchor.focus();
          if (busy === null) {
            void label(waveId, ensemble, on);
          }
        }}
        onClose={() => setMenu(null)}
        onAction={(action) => {
          const waveId = menu.waveId;
          setMenu(null);
          menu.anchor.focus();
          if (action === "delete") {
            setConfirmDelete(waveId);
          } else if (busy === null) {
            void act(waveId, action);
          }
        }}
      /> : null}
      {confirmDelete !== null ? (
        <ConfirmDialog
          title="Delete forever"
          message={
            "Delete this wave for good? You leave it and nothing of it is kept for you. " +
            "Others on it keep their wave; once nobody is left, it is deleted from the server."
          }
          confirm="Delete forever"
          danger
          onConfirm={() => {
            if (busy === null) {
              void act(confirmDelete, "delete");
            }
          }}
          onClose={() => setConfirmDelete(null)}
        />
      ) : null}
      <div class="search-toast-region" role="status">
        {toast !== null ? (
          <div class="toast">
            <span>{toast.text}</span>
            {toast.undo !== null ? (
              <button type="button" class="btn btn-ghost toast-action" data-action="undo" onClick={toast.undo}>
                Undo
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </section>
  );
}

/** The actions of one wave in the list: a menu at its "..." button. */
function DigestMenu({
  digest,
  anchor,
  folder,
  ensembles,
  onLabel,
  onClose,
  onAction,
}: {
  digest: Digest | null;
  anchor: HTMLElement;
  folder: string | null;
  ensembles: readonly Ensemble[];
  onLabel: (ensemble: Ensemble, on: boolean) => void;
  onClose: () => void;
  onAction: (action: WaveAction) => void;
}) {
  if (digest === null) {
    return null;
  }
  if (folder === "in:trash") {
    return (
      <Popup anchor={anchor} onClose={onClose} role="menu" label="Wave actions">
        <button type="button" class="menu-item" role="menuitem" data-action="restore" onClick={() => onAction("restore")}>
          <RestoreIcon />
          Restore
        </button>
        <button type="button" class="menu-item menu-item-danger" role="menuitem" data-action="delete" onClick={() => onAction("delete")}>
          <TrashIcon />
          Delete forever
        </button>
      </Popup>
    );
  }
  return (
    <Popup anchor={anchor} onClose={onClose} role="menu" label="Wave actions">
      {folder === "in:inbox" ? (
        <button type="button" class="menu-item" role="menuitem" data-action="archive" onClick={() => onAction("archive")}>
          <ArchiveIcon />
          Archive
        </button>
      ) : (
        <button type="button" class="menu-item" role="menuitem" data-action="inbox" onClick={() => onAction("inbox")}>
          <InboxIcon />
          Move to inbox
        </button>
      )}
      {folder !== "in:mute" ? (
        <button type="button" class="menu-item" role="menuitem" data-action="mute" onClick={() => onAction("mute")}>
          <MuteIcon />
          Mute
        </button>
      ) : null}
      {digest.unreadCount > 0 ? (
        <button type="button" class="menu-item" role="menuitem" data-action="read" onClick={() => onAction("read")}>
          <CheckAllIcon />
          Mark as read
        </button>
      ) : null}
      <button type="button" class="menu-item" role="menuitem" data-action="trash" onClick={() => onAction("trash")}>
        <TrashIcon />
        Move to trash
      </button>
      {ensembles.map((ensemble) => {
        const on = (digest.labels ?? []).includes(ensemble.id);
        return (
          <button
            type="button"
            key={ensemble.id}
            class={`menu-item ens-c${ensemble.colour}`}
            role="menuitemcheckbox"
            aria-checked={on}
            data-action="ensemble"
            onClick={() => onLabel(ensemble, !on)}
          >
            <span class="ens-dot" aria-hidden="true" />
            {on ? `In ${ensemble.name}` : `Add to ${ensemble.name}`}
          </button>
        );
      })}
    </Popup>
  );
}

/** How many results the editor asks for to count a query's waves. */
const COUNT_LIMIT = 100;

/** Creates or changes an ensemble: name, colour, query with a live count. */
function EnsembleEditor({
  ensemble,
  isNew,
  box,
  search,
  onSave,
  onDelete,
  onCancel,
}: {
  ensemble: Ensemble;
  isNew: boolean;
  box: Box;
  search: (query: string, numResults: number) => Promise<{ totalResults: number; digests: readonly Digest[]; error?: string }>;
  onSave: (ensemble: Ensemble) => void;
  onDelete: (ensemble: Ensemble) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState(ensemble.name);
  const [colour, setColour] = useState(ensemble.colour);
  const [query, setQuery] = useState(ensemble.query);
  const [check, setCheck] = useState<{ text: string; error: boolean } | null>(null);
  // The live count: the ensemble's waves in the box, a moment after typing.
  useEffect(() => {
    let current = true;
    const timer = setTimeout(() => {
      const q = ensembleQuery({ ...ensemble, query }, box);
      search(q, COUNT_LIMIT).then(
        (answer) => {
          if (!current) {
            return;
          }
          if (answer.error !== undefined) {
            setCheck({ text: answer.error, error: true });
            return;
          }
          const n = answer.totalResults < 0 ? `${COUNT_LIMIT}+` : String(answer.digests.length);
          setCheck({ text: `${n} ${n === "1" ? "wave" : "waves"} in ${box === "mute" ? "muted" : box}`, error: false });
        },
        () => current && setCheck({ text: "Cannot check the query now.", error: true }),
      );
    }, 400);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [query, box, ensemble, search]);
  const trimmed = name.trim();
  return (
    <form
      class="ens-editor"
      aria-label={isNew ? "New ensemble" : `Edit ${ensemble.name}`}
      onSubmit={(event) => {
        event.preventDefault();
        if (trimmed !== "") {
          onSave({ id: ensemble.id, name: trimmed, colour, query: query.trim() });
        }
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          onCancel();
        }
      }}
    >
      <label class="ens-field">
        <span>Name</span>
        <input
          class="input"
          value={name}
          maxLength={60}
          autoFocus
          required
          onInput={(e) => setName(e.currentTarget.value)}
        />
      </label>
      <fieldset class="ens-colours">
        <legend>Colour</legend>
        {Array.from({ length: COLOURS }, (_, i) => i + 1).map((c) => (
          <label key={c} class={`ens-swatch ens-c${c}`}>
            <input
              type="radio"
              name="ens-colour"
              value={c}
              checked={colour === c}
              onChange={() => setColour(c)}
            />
            <span class="ens-dot" />
            <span class="visually-hidden">Colour {c}</span>
          </label>
        ))}
      </fieldset>
      <label class="ens-field">
        <span>Query</span>
        <textarea
          class={`input ens-query ${isSqlQuery(query) ? "is-sql" : ""}`}
          rows={isSqlQuery(query) ? 4 : 2}
          value={query}
          spellcheck={false}
          placeholder="relay with:bob@example.com OR title:lease"
          onInput={(e) => setQuery(e.currentTarget.value)}
        />
      </label>
      <p class="ens-hint">
        Waves you drag the ensemble onto are always in it. Words, <code>title:</code>, <code>with:</code>,{" "}
        <code>creator:</code>, <code>after:YYYY-MM-DD</code>, <code>-word</code> and <code>OR</code> work; so does SQL
        starting with <code>SELECT wave_id</code>.
      </p>
      <p class={`ens-check ${check?.error === true ? "is-error" : ""}`} role="status" aria-live="polite">
        {check?.text ?? ""}
      </p>
      <div class="ens-actions">
        {!isNew ? (
          <button type="button" class="btn btn-ghost ens-delete" onClick={() => onDelete(ensemble)}>
            Delete
          </button>
        ) : null}
        <button type="button" class="btn btn-ghost" onClick={onCancel}>
          Cancel
        </button>
        <button type="submit" class="btn btn-primary" disabled={trimmed === ""}>
          {isNew ? "Create" : "Save"}
        </button>
      </div>
    </form>
  );
}

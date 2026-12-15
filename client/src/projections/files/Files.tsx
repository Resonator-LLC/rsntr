// The Files projection: folders and files, as in a file manager. At the
// left a tree: the inbox and the ensembles, which fill by themselves with
// the waves that have files, then the user's own folders. At the right
// what the chosen place holds, as a list with details or as icons.
//
// A folder of the user's own is a wave (a planner item marked `folder`);
// its files are the wave's attachments. See docs/files.md.
import { createPortal } from "preact/compat";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";

import "./files.css";

import type { ProjectionProps } from "../../app/projection";
import { projectionRoute } from "../../app/route";
import { type Item, person } from "../../planner";
import { Icon, ItemPane } from "../../planner/ui";
import { openLightbox } from "../../shared/editor/lightbox";
import { PlusIcon } from "../../shared/icons";
import { type Ensemble, sharedEnsembleStore } from "../../shared/search/ensembles";
import { ConfirmDialog, Dialog } from "../../shared/wave/Dialog";
import { FileIcon, FolderIcon } from "./FileIcon";
import { formatSize, kindLabel } from "./fileKind";
import {
  type Entry,
  type FileView,
  type Place,
  type Sort,
  type SortBy,
  type TreeRow,
  ROOT,
  autoEntries,
  autoKey,
  autoQuery,
  canMoveFolder,
  crumbs,
  folderEntries,
  folderName,
  pathOfPlace,
  ancestors,
  isNote,
  ownItems,
  placeKey,
  placeOfPath,
  rootEntries,
  sortEntries,
  summary,
  treeRows,
  waveEntries,
} from "./filesModel";
import { FilesStore } from "./filesStore";

const VIEW_KEY = "resonator.files.view";
type ViewMode = "list" | "grid";

function readView(): ViewMode {
  try {
    return window.localStorage.getItem(VIEW_KEY) === "grid" ? "grid" : "list";
  } catch {
    return "list";
  }
}

const day = (ms: number): string =>
  ms > 0 ? new Date(ms).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }) : "";

/** What is being dragged inside the view. */
type Dragged =
  | { readonly type: "folder"; readonly id: string }
  | { readonly type: "files"; readonly from: string | null; readonly files: readonly FileView[] };

interface MenuItem {
  readonly label: string;
  readonly action: string;
  readonly danger?: boolean;
  readonly run: () => void;
}

interface MenuState {
  readonly x: number;
  readonly y: number;
  readonly items: readonly MenuItem[];
  /** Gets the focus back when the menu closes. */
  readonly from: HTMLElement | null;
}

/** A menu at a point of the window: of a row, or of the empty room under the rows. */
function Menu({ menu, onClose }: { menu: MenuState; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el === null) return;
    const width = document.documentElement.clientWidth;
    const height = document.documentElement.clientHeight;
    el.style.left = `${Math.max(8, Math.min(menu.x, width - el.offsetWidth - 8))}px`;
    el.style.top = `${Math.max(8, Math.min(menu.y, height - el.offsetHeight - 8))}px`;
    el.querySelector<HTMLElement>("button")?.focus();
    const outside = (event: Event): void => {
      if (!el.contains(event.target as Node)) onClose();
    };
    window.addEventListener("pointerdown", outside, true);
    window.addEventListener("resize", onClose);
    window.addEventListener("scroll", onClose, true);
    return () => {
      window.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("resize", onClose);
      window.removeEventListener("scroll", onClose, true);
      if (menu.from?.isConnected && (document.activeElement === null || document.activeElement === document.body)) {
        menu.from.focus({ preventScroll: true });
      }
    };
  }, [menu]);
  const onKey = (event: KeyboardEvent): void => {
    const buttons = [...(ref.current?.querySelectorAll<HTMLElement>("button") ?? [])];
    const at = buttons.indexOf(document.activeElement as HTMLElement);
    if (event.key === "Escape" || event.key === "Tab") onClose();
    else if (event.key === "ArrowDown") buttons[(at + 1) % buttons.length]?.focus();
    else if (event.key === "ArrowUp") buttons[(at - 1 + buttons.length) % buttons.length]?.focus();
    else if (event.key === "Home") buttons[0]?.focus();
    else if (event.key === "End") buttons[buttons.length - 1]?.focus();
    else return;
    event.preventDefault();
    event.stopPropagation();
  };
  return (
    <div ref={ref} class="menu files-menu" role="menu" aria-label="Actions" onKeyDown={onKey}>
      {menu.items.map((item) => (
        <button
          key={item.action}
          type="button"
          role="menuitem"
          class={`menu-item${item.danger ? " menu-item-danger" : ""}`}
          data-action={item.action}
          onClick={() => {
            onClose();
            item.run();
          }}
        >
          {item.label}
        </button>
      ))}
    </div>
  );
}

/** The name of a row as a field, while it is renamed. */
function NameField({ value, onDone }: { value: string; onDone: (name: string | null) => void }) {
  const ref = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  useEffect(() => {
    const input = ref.current;
    if (input === null) return;
    input.focus();
    // the name without its ending, as file managers do
    const dot = value.lastIndexOf(".");
    input.setSelectionRange(0, dot > 0 ? dot : value.length);
  }, []);
  const finish = (name: string | null): void => {
    if (done.current) return;
    done.current = true;
    onDone(name);
  };
  return (
    <input
      ref={ref}
      class="files-rename"
      type="text"
      value={value}
      aria-label="New name"
      autoComplete="off"
      spellcheck={false}
      onClick={(event) => event.stopPropagation()}
      onDblClick={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Enter") finish(event.currentTarget.value);
        else if (event.key === "Escape") finish(null);
      }}
      onBlur={(event) => finish(event.currentTarget.value)}
    />
  );
}

const Indent = ({ depth }: { depth: number }) => (
  <>
    {Array.from({ length: depth }, (_, i) => (
      <span key={i} class="files-indent" />
    ))}
  </>
);

/**
 * Who a folder is shared with. A folder is a wave: sharing it is adding
 * people to the wave, and they get the folder with all its files.
 */
function ShareFolder({
  item,
  me,
  onChange,
  onClose,
}: {
  item: Item;
  me: string;
  onChange: (people: Item["participants"]) => void;
  onClose: () => void;
}) {
  const [who, setWho] = useState("");
  const [said, setSaid] = useState("");
  const people = item.participants.filter((p) => p.address !== undefined && p.address !== me);
  const add = (): void => {
    const names = who
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (names.length === 0) return;
    const made = names.map(person);
    const bad = made.filter((p) => p.address === undefined);
    if (bad.length > 0) {
      setSaid(`${bad[0]!.text} is not an address. Write it like anna@example.com.`);
      return;
    }
    setWho("");
    setSaid("");
    const have = new Set(item.participants.map((p) => p.text));
    const fresh = made.filter((p) => !have.has(p.text));
    if (fresh.length > 0) onChange([...item.participants, ...fresh]);
  };
  return (
    <Dialog title={`Share ${item.title.trim() || "the folder"}`} onClose={onClose} class="files-share">
      <div class="dialog-body">
        <p>Whoever you add gets this folder with its files, and can add, rename and delete files in it.</p>
        {people.length === 0 ? (
          <p class="pl-hint" data-share="none">
            It is shared with nobody.
          </p>
        ) : (
          <div class="pl-chips" role="list" aria-label="Shared with">
            {people.map((p) => (
              <span key={p.text} class="pl-chip is-address" role="listitem" data-share={p.address}>
                {p.text}
                <button
                  type="button"
                  aria-label={`Stop sharing with ${p.text}`}
                  onClick={() => onChange(item.participants.filter((x) => x.text !== p.text))}
                >
                  &times;
                </button>
              </span>
            ))}
          </div>
        )}
        <div class="pl-line files-share-add">
          <input
            class="pl-input pl-grow"
            placeholder="An address like anna@example.com"
            aria-label="Share with"
            autoComplete="off"
            autoCapitalize="off"
            value={who}
            onInput={(event) => setWho(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === ",") {
                event.preventDefault();
                add();
              }
            }}
          />
          <button type="button" class="btn" data-action="share-add" onClick={add}>
            Add
          </button>
        </div>
        <p class="pl-hint" role="status">
          {said}
        </p>
        <p class="pl-hint">The folders in it are waves of their own: share each one that others should see.</p>
      </div>
      <div class="dialog-actions">
        <button type="button" class="btn btn-primary" onClick={onClose}>
          Done
        </button>
      </div>
    </Dialog>
  );
}

/** Where something goes: a list of the user's folders to pick from. */
function PickFolder({
  title,
  rows,
  allowTop,
  allowed,
  onPick,
  onClose,
}: {
  title: string;
  rows: readonly TreeRow[];
  allowTop: boolean;
  allowed: (id: string | undefined) => boolean;
  onPick: (id: string | undefined) => void;
  onClose: () => void;
}) {
  const pick = (id: string | undefined): void => {
    onClose();
    onPick(id);
  };
  return (
    <Dialog title={title} onClose={onClose} class="files-pick">
      <div class="dialog-body files-pick-list">
        {allowTop ? (
          <button type="button" class="files-pick-row" disabled={!allowed(undefined)} onClick={() => pick(undefined)}>
            <FolderIcon open />
            <span>Files (the top)</span>
          </button>
        ) : null}
        {rows.map((row) => (
          <button
            key={row.key}
            type="button"
            class="files-pick-row"
            data-folder={row.id}
            disabled={!allowed(row.id)}
            onClick={() => pick(row.id)}
          >
            <Indent depth={row.depth + (allowTop ? 1 : 0)} />
            <FolderIcon />
            <span>{row.name}</span>
          </button>
        ))}
        {rows.length === 0 ? <p class="pl-hint">There are no folders yet. Make one with New folder.</p> : null}
      </div>
      <div class="dialog-actions">
        <button type="button" class="btn" onClick={onClose}>
          Cancel
        </button>
      </div>
    </Dialog>
  );
}

type Asking =
  | { readonly kind: "delete-files"; readonly folder: string; readonly files: readonly FileView[] }
  | { readonly kind: "delete-folder"; readonly item: Item }
  | { readonly kind: "move-files"; readonly from: string | null; readonly files: readonly FileView[] }
  | { readonly kind: "move-folder"; readonly id: string }
  | { readonly kind: "share"; readonly id: string };

export function Files({ services, route, topBarSlot }: ProjectionProps) {
  const { client, planner, nav, shell, session } = services;
  const info = session.info.value;
  const on = info?.files === true;

  const ensembleStore = useMemo(() => sharedEnsembleStore(client), [client]);
  useEffect(() => {
    ensembleStore.start().catch((error: unknown) => console.error("files: cannot load the ensembles", error));
    return () => ensembleStore.dispose();
  }, [ensembleStore]);
  const store = useMemo(
    () => new FilesStore({ client, planner: planner.store, report: shell.report }),
    [client, planner, shell],
  );
  useEffect(() => () => store.dispose(), [store]);

  // Notes, Events and Todos first: the inbox leaves the planner's items
  // out, so their files show there. The built-in Files is the folders
  // themselves.
  const builtins = ensembleStore.builtins.value;
  const own = ensembleStore.list.value;
  const ensembles = useMemo(() => [...builtins.filter((builtin) => builtin.kind !== "folder"), ...own], [builtins, own]);
  // Folders and notes as one list: a note sits next to folders, opens as a
  // document, and holds the notes under it and its files as a folder does.
  const onlyFolders = planner.store.folders.value;
  const notes = planner.store.items.value;
  const folders = useMemo(() => ownItems(onlyFolders, notes), [onlyFolders, notes]);
  const ready = planner.store.ready.value;
  const closed = planner.ui.closed.value;
  const known = store.known.value;
  const autos = store.auto.value;
  const transfers = store.transfers.value;

  const placeId = route.path.join("/");
  const place = useMemo(() => placeOfPath(route.path), [placeId]);
  const go = (to: Place): void => nav.go(projectionRoute("files", pathOfPlace(to)));

  const folder = place.kind === "folder" ? folders.find((item) => item.id === place.id) : undefined;
  const ensemble: Ensemble | undefined =
    place.kind === "ensemble" ? ensembles.find((e) => e.id === place.id) : undefined;
  const auto = autoKey(place);
  const autoState = auto !== null ? autos.get(auto) : undefined;
  const waveId = place.kind === "inbox" || place.kind === "ensemble" ? place.waveId : undefined;
  const wave = waveId !== undefined ? autoState?.waves.find((w) => w.waveId === waveId) : undefined;

  // ---- reading what the place holds ----

  const query = auto === null || !on ? null : place.kind === "inbox" ? autoQuery(null) : ensemble ? autoQuery(ensemble) : null;
  useEffect(() => {
    if (auto === null || query === null) return;
    void store.loadAuto(auto, query);
    return services.changes.onChange(() => void store.loadAuto(auto, query));
  }, [store, auto, query]);
  const assets = folder?.assets.join(" ");
  useEffect(() => {
    if (folder !== undefined && on) store.loadFolder(folder);
  }, [store, folder?.id, assets, on]);

  const [sort, setSort] = useState<Sort>({ by: "name", down: false });
  const [mode, setMode] = useState<ViewMode>(readView);
  const entries = useMemo(() => {
    let raw: Entry[];
    if (place.kind === "root") raw = rootEntries(ensembles, folders);
    else if (place.kind === "folder") raw = folder ? folderEntries(folders, folder, known) : [];
    else if (waveId !== undefined) raw = wave ? waveEntries(wave) : [];
    else raw = autoEntries(place, autoState?.waves ?? []);
    // the top keeps its order: the automatic folders first
    return place.kind === "root" && sort.by === "name" && !sort.down ? raw : sortEntries(raw, sort);
  }, [place, ensembles, folders, folder, known, wave, autoState, sort]);
  const rows = useMemo(() => treeRows(ensembles, folders, closed), [ensembles, folders, closed]);
  const ownRows = useMemo(() => treeRows([], folders, new Set()).slice(1), [folders]);
  const path = crumbs(place, ensembles, folders, wave?.title);

  // ---- what is chosen ----

  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const [anchor, setAnchor] = useState<string | null>(null);
  const [focused, setFocused] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [asking, setAsking] = useState<Asking | null>(null);
  const [said, setSaid] = useState("");
  const paneRef = useRef<HTMLDivElement>(null);
  const treeRef = useRef<HTMLDivElement>(null);
  // a new folder is renamed as soon as it shows
  const fresh = useRef<string | null>(null);

  useEffect(() => {
    setChosen(new Set());
    setAnchor(null);
    setFocused(null);
    setRenaming(null);
    setMenu(null);
  }, [placeId]);

  useEffect(() => {
    const key = fresh.current;
    if (key !== null && entries.some((entry) => entry.key === key)) {
      fresh.current = null;
      setChosen(new Set([key]));
      setFocused(key);
      setRenaming(key);
    }
  }, [entries]);

  const current = entries.find((e) => e.key === focused)?.key ?? entries[0]?.key;
  const focusEntry = (key: string | undefined): void => {
    if (key === undefined) return;
    setFocused(key);
    paneRef.current?.querySelector<HTMLElement>(`[data-entry="${CSS.escape(key)}"]`)?.focus();
  };
  const chosenEntries = entries.filter((entry) => chosen.has(entry.key));
  const filesOf = (list: readonly Entry[]): FileView[] =>
    list.flatMap((entry) => (entry.type === "file" ? [entry.file] : []));

  const choose = (key: string, how: "one" | "toggle" | "range"): void => {
    if (how === "range" && anchor !== null) {
      const from = entries.findIndex((e) => e.key === anchor);
      const to = entries.findIndex((e) => e.key === key);
      if (from >= 0 && to >= 0) {
        setChosen(new Set(entries.slice(Math.min(from, to), Math.max(from, to) + 1).map((e) => e.key)));
        return;
      }
    }
    if (how === "toggle") {
      const next = new Set(chosen);
      if (!next.delete(key)) next.add(key);
      setChosen(next);
    } else {
      setChosen(new Set([key]));
    }
    setAnchor(key);
  };

  // ---- doing things ----

  const ownId = folder?.id;
  const writable = ownId !== undefined;

  const download = (file: FileView): void => {
    const link = document.createElement("a");
    link.href = client.api.attachments.attachmentUrl(file.id);
    link.download = file.name;
    link.hidden = true;
    document.body.append(link);
    link.click();
    link.remove();
  };

  const openEntry = (entry: Entry): void => {
    if (entry.type === "folder") {
      // a note is a document: it opens in the editor
      const note = entry.icon === "note" ? folders.find((item) => item.id === entry.id) : undefined;
      if (note !== undefined) planner.openItem(note);
      else go(entry.place);
      return;
    }
    const { file } = entry;
    const video = file.mimeType.startsWith("video/") || (!file.mimeType && file.kind === "video");
    if (file.image || video || file.mimeType.startsWith("image/")) {
      const src = client.api.attachments.attachmentUrl(file.id);
      openLightbox(document, {
        src,
        kind: video ? "video" : "image",
        ...(file.image ? { placeholder: client.api.attachments.thumbnailUrl(file.id) } : {}),
        alt: file.name,
        fileName: file.name,
        ...(file.size >= 0 ? { meta: formatSize(file.size) } : {}),
        downloadHref: src,
      });
    } else {
      download(file);
    }
  };

  const newFolder = async (): Promise<void> => {
    const parent = place.kind === "folder" ? ownId : undefined;
    if (place.kind === "folder" && parent === undefined) return;
    const made = await store.createFolder(parent);
    if (made === null) return;
    fresh.current = `f/${made.id}`;
    if (parent !== undefined) planner.ui.fold(parent, false);
    if (place.kind !== "folder" && place.kind !== "root") go(ROOT);
  };

  // A note in the open folder or note. The top has none: a note in no
  // folder is in Notes.
  const newNote = (): void => {
    if (place.kind !== "folder" || ownId === undefined) return;
    planner.ui.fold(ownId, false);
    void planner.newItem({ parent: ownId });
  };

  const uploadTo = (target: string, files: readonly File[]): void => {
    if (files.length === 0) return;
    void store.upload(target, files).then((added) => {
      if (added > 0) setSaid(added === 1 ? "1 file was added." : `${added} files were added.`);
    });
  };

  const chooseFiles = (): void => {
    if (ownId === undefined) return;
    const target = ownId;
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    input.hidden = true;
    input.setAttribute("aria-label", "Files to upload");
    input.addEventListener("change", () => {
      const files = [...(input.files ?? [])];
      input.remove();
      uploadTo(target, files);
    });
    input.addEventListener("cancel", () => input.remove());
    document.body.append(input);
    input.click();
  };

  const rename = (entry: Entry, name: string | null): void => {
    setRenaming(null);
    focusEntry(entry.key);
    if (name === null) return;
    if (entry.type === "folder" && entry.id !== undefined) void store.renameFolder(entry.id, name);
    else if (entry.type === "file" && ownId !== undefined && name.trim() !== entry.file.name) {
      void store.renameFile(ownId, entry.file.id, name);
    }
  };

  const canRename = (entry: Entry): boolean =>
    entry.type === "folder" ? entry.id !== undefined : writable && entry.file.size >= 0;

  const askDelete = (list: readonly Entry[]): void => {
    const first = list[0];
    if (first === undefined) return;
    if (first.type === "folder") {
      const item = folders.find((f) => f.id === first.id);
      if (item !== undefined) setAsking({ kind: "delete-folder", item });
    } else if (ownId !== undefined) {
      setAsking({ kind: "delete-files", folder: ownId, files: filesOf(list) });
    }
  };

  const itemsFor = (entry: Entry): MenuItem[] => {
    // the menu of a chosen row is of everything chosen
    const group = chosen.has(entry.key) && chosen.size > 1 ? chosenEntries : [entry];
    const files = filesOf(group);
    const items: MenuItem[] = [];
    if (group.length === 1) items.push({ label: "Open", action: "open", run: () => openEntry(entry) });
    if (group.length === 1 && entry.type === "folder" && entry.icon === "note") {
      items.push({ label: "Show what is in it", action: "inside", run: () => go(entry.place) });
    }
    if (files.length > 0 && files.length === group.length) {
      items.push({ label: "Download", action: "download", run: () => files.forEach(download) });
    }
    if (group.length === 1 && canRename(entry)) {
      items.push({ label: "Rename", action: "rename", run: () => setRenaming(entry.key) });
    }
    if (entry.type === "folder" && entry.id !== undefined && group.length === 1) {
      const id = entry.id;
      items.push({ label: "Share...", action: "share", run: () => setAsking({ kind: "share", id }) });
      items.push({ label: "Move to...", action: "move", run: () => setAsking({ kind: "move-folder", id }) });
      items.push({ label: "Delete", action: "delete", danger: true, run: () => askDelete(group) });
    } else if (files.length > 0 && files.length === group.length) {
      const from = ownId ?? null;
      items.push({
        label: writable ? "Move to..." : "Copy to...",
        action: "move",
        run: () => setAsking({ kind: "move-files", from, files }),
      });
      if (writable) items.push({ label: "Delete", action: "delete", danger: true, run: () => askDelete(group) });
    }
    if (entry.type === "folder" && group.length === 1) {
      // a wave of the inbox or an ensemble, or the wave a folder of one's own is
      const id =
        entry.icon === "wave" && "waveId" in entry.place
          ? entry.place.waveId
          : folders.find((folder) => folder.id === entry.id)?.waveId;
      if (id) items.push({ label: "Show the wave", action: "wave", run: () => nav.openWave(id) });
    }
    return items;
  };

  const openMenu = (entry: Entry | null, x: number, y: number, from: HTMLElement | null): void => {
    let items: MenuItem[];
    if (entry !== null) {
      if (!chosen.has(entry.key)) choose(entry.key, "one");
      items = itemsFor(entry);
    } else {
      items = [];
      if (place.kind === "root" || writable) {
        items.push({ label: "New folder", action: "new-folder", run: () => void newFolder() });
      }
      if (writable) items.push({ label: "Upload files...", action: "upload", run: chooseFiles });
    }
    if (items.length > 0) setMenu({ x, y, items, from });
  };

  // The menu of a row of the tree: what the row itself can do, whatever
  // the pane shows.
  const openTreeMenu = (row: TreeRow, x: number, y: number, from: HTMLElement | null, here = false): void => {
    const items: MenuItem[] = here ? [] : [{ label: "Open", action: "open", run: () => go(row.place) }];
    const id = row.id;
    const item = id !== undefined ? folders.find((folder) => folder.id === id) : undefined;
    if (item !== undefined && isNote(item)) {
      items.push({ label: "Open the note", action: "open-note", run: () => planner.openItem(item) });
    }
    if (id !== undefined && item !== undefined) {
      const key = `f/${id}`;
      const above: Place = row.parent !== undefined ? { kind: "folder", id: row.parent } : ROOT;
      items.push({
        label: "Rename",
        action: "rename",
        run: () => {
          // it is renamed where it is listed: in the folder it sits in
          if (placeKey(above) === placeId) {
            setChosen(new Set([key]));
            setFocused(key);
            setRenaming(key);
          } else {
            fresh.current = key;
            go(above);
          }
        },
      });
      items.push({ label: "Share...", action: "share", run: () => setAsking({ kind: "share", id }) });
      items.push({ label: "Move to...", action: "move", run: () => setAsking({ kind: "move-folder", id }) });
      items.push({
        label: "Delete",
        action: "delete",
        danger: true,
        run: () => setAsking({ kind: "delete-folder", item }),
      });
      const waveId = item.waveId;
      if (waveId) items.push({ label: "Show the wave", action: "wave", run: () => nav.openWave(waveId) });
    }
    if (items.length > 0) setMenu({ x, y, items, from });
  };

  // The buttons above the list do what the menus do, for where there is
  // no right click: on what is chosen, else on the folder that is open.
  const headShare =
    chosenEntries.length === 1
      ? chosenEntries[0]!.type === "folder"
        ? chosenEntries[0]!.id
        : undefined
      : chosenEntries.length === 0
        ? ownId
        : undefined;
  const openHeadMenu = (from: HTMLElement): void => {
    const box = from.getBoundingClientRect();
    const x = Math.max(8, box.right - 200);
    const y = box.bottom + 2;
    const first = chosenEntries[0];
    if (first !== undefined) {
      openMenu(first, x, y, from);
      return;
    }
    // a note that holds nothing is not in the tree: its row is made here
    const up = folder !== undefined ? ancestors(folders, folder.id).at(-1)?.id : undefined;
    const row: TreeRow | undefined =
      folder === undefined
        ? undefined
        : (treeRows(ensembles, folders, new Set()).find((r) => r.id === folder.id) ?? {
            key: placeKey(place),
            place,
            name: folderName(folder),
            icon: isNote(folder) ? "note" : "folder",
            depth: 0,
            kids: 0,
            id: folder.id,
            ...(up !== undefined ? { parent: up } : {}),
            pos: 1,
            size: 1,
          });
    if (row !== undefined) openTreeMenu(row, x, y, from, true);
    else openMenu(null, x, y, from);
  };
  const headMenuHas = chosenEntries.length > 0 || ownId !== undefined || place.kind === "root";

  // ---- dragging: rows of the view, and files from outside ----

  const dragged = useRef<Dragged | null>(null);
  // What pressed last. The click itself is not asked: after a tap WebKit
  // says it came from a mouse.
  const pressedWith = useRef("");
  const [over, setOver] = useState<string | null>(null);

  const startDrag = (event: DragEvent, entry: Entry): void => {
    if (renaming !== null) {
      event.preventDefault();
      return;
    }
    let payload: Dragged | null = null;
    if (entry.type === "folder") {
      if (entry.id !== undefined) payload = { type: "folder", id: entry.id };
    } else {
      const group = chosen.has(entry.key) ? filesOf(chosenEntries) : [entry.file];
      payload = { type: "files", from: ownId ?? null, files: group };
    }
    if (payload === null || event.dataTransfer === null) {
      event.preventDefault();
      return;
    }
    dragged.current = payload;
    event.dataTransfer.effectAllowed = "copyMove";
    event.dataTransfer.setData("text/plain", entry.type === "folder" ? entry.name : entry.file.name);
  };

  const fromOutside = (event: DragEvent): boolean =>
    dragged.current === null && [...(event.dataTransfer?.types ?? [])].includes("Files");

  /** Whether what is dragged may go into a folder of the user's own (undefined: the top). */
  const takes = (event: DragEvent, target: string | undefined): boolean => {
    const what = dragged.current;
    if (what === null) return fromOutside(event) && target !== undefined;
    if (what.type === "folder") return canMoveFolder(folders, what.id, target);
    return target !== undefined && target !== what.from;
  };

  const dropProps = (key: string, target: string | undefined) => ({
    onDragOver: (event: DragEvent) => {
      if (!takes(event, target)) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.dataTransfer !== null) {
        event.dataTransfer.dropEffect = dragged.current?.type === "files" && dragged.current.from === null ? "copy" : "move";
        if (dragged.current === null) event.dataTransfer.dropEffect = "copy";
      }
      if (over !== key) setOver(key);
    },
    onDragLeave: (event: DragEvent) => {
      const to = event.relatedTarget as Node | null;
      if (over === key && (to === null || !(event.currentTarget as Node).contains(to))) setOver(null);
    },
    onDrop: (event: DragEvent) => {
      if (!takes(event, target)) return;
      event.preventDefault();
      event.stopPropagation();
      setOver(null);
      const what = dragged.current;
      dragged.current = null;
      if (what === null) {
        if (target !== undefined) uploadTo(target, [...(event.dataTransfer?.files ?? [])]);
      } else if (what.type === "folder") {
        if (target !== undefined) planner.ui.fold(target, false);
        void store.moveFolder(what.id, target);
      } else if (target !== undefined) {
        if (what.from !== null) void store.moveFiles(what.from, what.files, target);
        else void store.copyFiles(what.files, target);
      }
    },
  });

  const endDrag = (): void => {
    dragged.current = null;
    setOver(null);
  };

  // ---- keys ----

  const onEntryKey = (event: KeyboardEvent, entry: Entry, at: number): void => {
    if (event.target !== event.currentTarget) return;
    const step = (by: number): void => {
      const next = entries[Math.max(0, Math.min(entries.length - 1, at + by))];
      if (next === undefined) return;
      focusEntry(next.key);
      choose(next.key, event.shiftKey ? "range" : "one");
    };
    const mod = event.ctrlKey || event.metaKey;
    let done = true;
    if (event.key === "ArrowDown" || (mode === "grid" && event.key === "ArrowRight")) step(1);
    else if (event.key === "ArrowUp" || (mode === "grid" && event.key === "ArrowLeft")) step(-1);
    else if (event.key === "Home") step(-entries.length);
    else if (event.key === "End") step(entries.length);
    else if (event.key === "Enter") openEntry(entry);
    else if (event.key === " ") choose(entry.key, mod ? "toggle" : "one");
    else if (event.key === "F2" && canRename(entry)) setRenaming(entry.key);
    else if (event.key === "Delete") askDelete(chosen.has(entry.key) ? chosenEntries : [entry]);
    else if (event.key === "Backspace" && path.length > 1) go(path[path.length - 2]!.place);
    else if (event.key === "Escape") setChosen(new Set());
    else if (mod && event.key.toLowerCase() === "a") setChosen(new Set(entries.map((e) => e.key)));
    else if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
      openMenu(entry, box.left + 24, box.bottom - 4, event.currentTarget as HTMLElement);
    } else done = false;
    if (done) event.preventDefault();
  };

  const [treeFocus, setTreeFocus] = useState<string | null>(null);
  const hereKey = placeKey(
    place.kind === "inbox" ? { kind: "inbox" } : place.kind === "ensemble" ? { kind: "ensemble", id: place.id } : place,
  );
  const treeCurrent = rows.find((r) => r.key === treeFocus)?.key ?? rows.find((r) => r.key === hereKey)?.key ?? rows[0]?.key;
  const focusTree = (key: string | undefined): void => {
    if (key === undefined) return;
    setTreeFocus(key);
    treeRef.current?.querySelector<HTMLElement>(`[data-tree="${CSS.escape(key)}"]`)?.focus();
  };
  const onTreeKey = (event: KeyboardEvent, row: TreeRow, at: number): void => {
    if (event.target !== event.currentTarget || event.altKey || event.ctrlKey || event.metaKey) return;
    const isClosed = row.id !== undefined && closed.has(row.id);
    let done = true;
    if (event.key === "ArrowDown") focusTree(rows[at + 1]?.key);
    else if (event.key === "ArrowUp") focusTree(rows[at - 1]?.key);
    else if (event.key === "Home") focusTree(rows[0]?.key);
    else if (event.key === "End") focusTree(rows[rows.length - 1]?.key);
    else if (event.key === "ArrowRight") {
      if (row.kids > 0 && isClosed && row.id !== undefined) planner.ui.fold(row.id, false);
      else if (row.kids > 0) focusTree(rows[at + 1]?.key);
    } else if (event.key === "ArrowLeft") {
      if (row.kids > 0 && !isClosed && row.id !== undefined) planner.ui.fold(row.id, true);
      else if (row.parent !== undefined) focusTree(`f/${row.parent}`);
    } else if (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey)) {
      const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
      openTreeMenu(row, box.left + 24, box.bottom - 4, event.currentTarget as HTMLElement);
    } else if (event.key === "Enter" || event.key === " ") go(row.place);
    else done = false;
    if (done) event.preventDefault();
  };

  // ---- drawing ----

  const entryIcon = (entry: Entry, large: boolean) => {
    if (entry.type === "folder") {
      return <FolderIcon kind={entry.icon} large={large} {...(entry.colour !== undefined ? { colour: entry.colour } : {})} />;
    }
    const { file } = entry;
    return file.image ? (
      <img
        class={`files-thumb${large ? " is-large" : ""}`}
        src={client.api.attachments.thumbnailUrl(file.id)}
        alt=""
        loading="lazy"
        draggable={false}
      />
    ) : (
      <FileIcon kind={file.kind} name={file.name} large={large} />
    );
  };

  const entryName = (entry: Entry): string => (entry.type === "folder" ? entry.name : entry.file.name);
  const entryKind = (entry: Entry): string =>
    entry.type === "file"
      ? kindLabel(entry.file.kind, entry.file.name)
      : entry.icon === "wave"
        ? "Wave"
        : entry.icon === "folder"
          ? "Folder"
          : entry.icon === "note"
            ? "Note"
            : entry.icon === "inbox"
            ? "Inbox"
            : "Ensemble";
  const entrySize = (entry: Entry): string =>
    entry.type === "file"
      ? entry.file.size >= 0
        ? formatSize(entry.file.size)
        : ""
      : entry.count === undefined
        ? ""
        : entry.count === 1
          ? "1 item"
          : `${entry.count} items`;
  const entryDate = (entry: Entry): string => day(entry.type === "file" ? entry.file.created : (entry.modified ?? 0));

  const entryProps = (entry: Entry, at: number) => {
    const target = entry.type === "folder" ? entry.id : undefined;
    const isChosen = chosen.has(entry.key);
    return {
      "data-entry": entry.key,
      "data-type": entry.type,
      "aria-selected": isChosen,
      tabIndex: entry.key === current ? 0 : -1,
      draggable: entry.type === "file" || entry.id !== undefined,
      class: `${isChosen ? " is-chosen" : ""}${over === entry.key ? " is-over" : ""}`,
      onPointerDown: (event: PointerEvent) => {
        pressedWith.current = event.pointerType;
      },
      onClick: (event: MouseEvent) => {
        setFocused(entry.key);
        const touch = (pressedWith.current || (event as PointerEvent).pointerType) === "touch";
        pressedWith.current = "";
        if (touch && !event.shiftKey && !event.ctrlKey && !event.metaKey) openEntry(entry);
        else choose(entry.key, event.shiftKey ? "range" : event.ctrlKey || event.metaKey ? "toggle" : "one");
      },
      onDblClick: () => openEntry(entry),
      onContextMenu: (event: MouseEvent) => {
        event.preventDefault();
        event.stopPropagation();
        openMenu(entry, event.clientX, event.clientY, event.currentTarget as HTMLElement);
      },
      onKeyDown: (event: KeyboardEvent) => onEntryKey(event, entry, at),
      onFocus: (event: FocusEvent) => {
        if (event.target === event.currentTarget) setFocused(entry.key);
      },
      onDragStart: (event: DragEvent) => startDrag(event, entry),
      onDragEnd: endDrag,
      ...(target !== undefined ? dropProps(entry.key, target) : {}),
    };
  };

  const nameCell = (entry: Entry) =>
    renaming === entry.key ? (
      <NameField value={entryName(entry)} onDone={(name) => rename(entry, name)} />
    ) : (
      <span class="files-name">{entryName(entry)}</span>
    );

  const sortButton = (by: SortBy, label: string) => (
    <div
      role="columnheader"
      class={`files-col files-col-${by}`}
      aria-sort={sort.by === by ? (sort.down ? "descending" : "ascending") : "none"}
    >
      <button
        type="button"
        class="files-sort"
        data-sort={by}
        onClick={() => setSort({ by, down: sort.by === by ? !sort.down : by === "date" || by === "size" })}
      >
        {label}
        {sort.by === by ? <Icon name={sort.down ? "down" : "up"} size={0.75} /> : null}
      </button>
    </div>
  );

  const list = (
    <div class="files-list" role="grid" aria-label={path[path.length - 1]!.name} aria-multiselectable="true" aria-rowcount={entries.length + 1}>
      <div class="files-row files-list-head" role="row">
        {sortButton("name", "Name")}
        {sortButton("size", "Size")}
        {sortButton("kind", "Kind")}
        {sortButton("date", "Date")}
        <div role="columnheader" class="files-col files-col-more">
          <span class="visually-hidden">Actions</span>
        </div>
      </div>
      {entries.map((entry, at) => {
        const props = entryProps(entry, at);
        return (
          <div key={entry.key} role="row" {...props} class={`files-row${props.class}`}>
            <div role="gridcell" class="files-col files-col-name">
              {entryIcon(entry, false)}
              {nameCell(entry)}
            </div>
            <div role="gridcell" class="files-col files-col-size">
              {entrySize(entry)}
            </div>
            <div role="gridcell" class="files-col files-col-kind">
              {entryKind(entry)}
            </div>
            <div role="gridcell" class="files-col files-col-date">
              {entryDate(entry)}
            </div>
            <div role="gridcell" class="files-col files-col-more">
              <button
                type="button"
                class="files-more"
                tabIndex={-1}
                aria-label={`Actions for ${entryName(entry)}`}
                onClick={(event) => {
                  event.stopPropagation();
                  const box = event.currentTarget.getBoundingClientRect();
                  openMenu(entry, box.right - 180, box.bottom + 2, event.currentTarget);
                }}
                onDblClick={(event) => event.stopPropagation()}
              >
                <svg class="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                  <path d="M5 12h.01 M12 12h.01 M19 12h.01" />
                </svg>
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );

  const grid = (
    <div class="files-grid" role="listbox" aria-label={path[path.length - 1]!.name} aria-multiselectable="true">
      {entries.map((entry, at) => {
        const props = entryProps(entry, at);
        return (
          <div key={entry.key} role="option" {...props} class={`files-tile${props.class}`} title={entryName(entry)}>
            {entryIcon(entry, true)}
            {nameCell(entry)}
            <span class="files-tile-more">{entrySize(entry)}</span>
          </div>
        );
      })}
    </div>
  );

  let hint: string | null = null;
  let retry = false;
  if (!on) hint = "Files is not switched on on this server.";
  else if (place.kind === "folder" && folder === undefined) hint = ready ? "This folder is gone." : "Opening...";
  else if (auto !== null && entries.length === 0) {
    if (place.kind === "ensemble" && ensemble === undefined) {
      hint = ensembleStore.ready.value ? "This ensemble is gone." : "Opening...";
    } else if (autoState === undefined || autoState.loading) hint = "Looking for files...";
    else if (autoState.failed) {
      hint = "The files could not be read.";
      retry = true;
    } else hint = waveId !== undefined ? "This wave has no files any more." : "No waves with files here.";
  } else if (place.kind === "root" && !ready && folders.length === 0) hint = null;

  const inNote = folder !== undefined && isNote(folder);

  const head = on ? (
    <div class="search-head files-head">
      <button
        type="button"
        class="btn btn-primary search-new"
        data-action="new-folder"
        disabled={!ready || (place.kind === "folder" && !writable) || inNote}
        title={inNote ? "A folder is made in a folder or at the top, not in a note" : undefined}
        onClick={() => void newFolder()}
      >
        <PlusIcon />
        <span class="search-new-text">New folder</span>
      </button>
      <button
        type="button"
        class="btn search-new"
        data-action="new-note"
        disabled={!ready || !writable}
        title={writable ? undefined : "Open one of your folders to make a note in it"}
        onClick={newNote}
      >
        <PlusIcon />
        <span class="search-new-text">New note</span>
      </button>
      <button
        type="button"
        class="btn search-new"
        data-action="upload"
        disabled={!writable}
        title={writable ? "Upload files into this folder" : "Open one of your folders to upload into it"}
        onClick={chooseFiles}
      >
        <Icon name="up" size={1} />
        <span class="search-new-text">Upload</span>
      </button>
    </div>
  ) : null;

  const paneDrop = place.kind === "folder" ? dropProps("pane", ownId) : place.kind === "root" ? dropProps("pane", undefined) : {};
  const hereTransfers = transfers.filter((t) => t.folder === ownId);

  return (
    <main class="app-body files-body" id="main" data-projection="files">
      {topBarSlot !== null && head !== null ? createPortal(head, topBarSlot) : null}
      <section class="app-search files-side" aria-label="Folders">
        <div ref={treeRef} class="files-tree" role="tree" aria-label="Folders">
          {rows.map((row, at) => {
            const isClosed = row.id !== undefined && closed.has(row.id);
            const here = row.key === hereKey;
            return (
              <div
                key={row.key}
                class={`files-node${here ? " is-here" : ""}${over === `t:${row.key}` ? " is-over" : ""}`}
                data-tree={row.key}
                role="treeitem"
                aria-level={row.depth + 1}
                aria-setsize={row.size}
                aria-posinset={row.pos}
                aria-expanded={row.kids > 0 ? !isClosed : undefined}
                aria-selected={here}
                aria-label={row.name}
                tabIndex={row.key === treeCurrent ? 0 : -1}
                draggable={row.id !== undefined}
                onClick={() => {
                  setTreeFocus(row.key);
                  go(row.place);
                }}
                onKeyDown={(event) => onTreeKey(event, row, at)}
                onContextMenu={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  setTreeFocus(row.key);
                  openTreeMenu(row, event.clientX, event.clientY, event.currentTarget);
                }}
                onFocus={(event) => {
                  if (event.target === event.currentTarget) setTreeFocus(row.key);
                }}
                onDragStart={(event) => {
                  if (row.id === undefined || event.dataTransfer === null) return;
                  dragged.current = { type: "folder", id: row.id };
                  event.dataTransfer.effectAllowed = "move";
                  event.dataTransfer.setData("text/plain", row.name);
                }}
                onDragEnd={endDrag}
                {...(row.id !== undefined ? dropProps(`t:${row.key}`, row.id) : {})}
              >
                <Indent depth={row.depth} />
                {row.kids > 0 && row.id !== undefined ? (
                  <button
                    type="button"
                    class="files-fold"
                    tabIndex={-1}
                    aria-label={isClosed ? "Show the folders in it" : "Hide the folders in it"}
                    onClick={(event) => {
                      event.stopPropagation();
                      planner.ui.fold(row.id!, !isClosed);
                    }}
                  >
                    <Icon name={isClosed ? "right" : "down"} size={0.875} />
                  </button>
                ) : (
                  <span class="files-fold" />
                )}
                <FolderIcon
                  kind={row.icon}
                  open={here && row.icon === "folder"}
                  {...(row.colour !== undefined ? { colour: row.colour } : {})}
                />
                <span class="files-node-name">{row.name}</span>
              </div>
            );
          })}
        </div>
      </section>
      {route.wave !== null ? (
        <div class="app-main files-pane files-item">
          <ItemPane services={services} route={route} />
        </div>
      ) : null}
      <div class="app-main files-pane" hidden={route.wave !== null}>
        <div class="files-bar">
          <nav class="files-crumbs" aria-label="Path">
            <ol>
              {path.map((crumb, i) => (
                <li key={placeKey(crumb.place) + i}>
                  {i === path.length - 1 ? (
                    <span class="files-crumb is-here" aria-current="page">
                      {crumb.name}
                    </span>
                  ) : (
                    <a
                      class="files-crumb"
                      href={nav.hrefFor(projectionRoute("files", pathOfPlace(crumb.place)))}
                      onClick={(event) => {
                        if (event.ctrlKey || event.metaKey || event.shiftKey || event.button !== 0) return;
                        event.preventDefault();
                        go(crumb.place);
                      }}
                    >
                      {crumb.name}
                    </a>
                  )}
                </li>
              ))}
            </ol>
          </nav>
          <div class="files-tools" role="group" aria-label="View">
            {waveId !== undefined ? (
              <button type="button" class="btn btn-ghost" data-action="show-wave" onClick={() => nav.openWave(waveId)}>
                Show the wave
              </button>
            ) : null}
            {inNote && folder !== undefined ? (
              <button type="button" class="btn btn-ghost" data-action="open-note" onClick={() => planner.openItem(folder)}>
                Open the note
              </button>
            ) : null}
            {headShare !== undefined ? (
              <button
                type="button"
                class="btn btn-ghost"
                data-action="head-share"
                onClick={() => setAsking({ kind: "share", id: headShare })}
              >
                Share
              </button>
            ) : null}
            {headMenuHas ? (
              <button
                type="button"
                class="btn btn-ghost files-mode"
                data-action="head-more"
                aria-haspopup="menu"
                title={chosenEntries.length > 0 ? "Actions on what is chosen" : "Actions on this folder"}
                onClick={(event) => openHeadMenu(event.currentTarget)}
              >
                <svg class="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                  <path d="M5 12h.01 M12 12h.01 M19 12h.01" />
                </svg>
                <span class="visually-hidden">
                  {chosenEntries.length > 0 ? "Actions on what is chosen" : "Actions on this folder"}
                </span>
              </button>
            ) : null}
            {(["list", "grid"] as const).map((which) => (
              <button
                key={which}
                type="button"
                class={`btn btn-ghost files-mode${mode === which ? " is-on" : ""}`}
                data-view={which}
                aria-pressed={mode === which}
                title={which === "list" ? "List with details" : "Icons"}
                onClick={() => {
                  setMode(which);
                  try {
                    window.localStorage.setItem(VIEW_KEY, which);
                  } catch {
                    // Not kept: the view is as chosen until the page goes.
                  }
                }}
              >
                <svg class="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                  <path d={which === "list" ? "M4 6h16 M4 12h16 M4 18h16" : "M4 4h7v7H4z M13 4h7v7h-7z M4 13h7v7H4z M13 13h7v7h-7z"} />
                </svg>
                <span class="visually-hidden">{which === "list" ? "List with details" : "Icons"}</span>
              </button>
            ))}
          </div>
        </div>
        <div
          ref={paneRef}
          class={`files-view${over === "pane" ? " is-over" : ""}`}
          onContextMenu={(event) => {
            event.preventDefault();
            openMenu(null, event.clientX, event.clientY, null);
          }}
          onClick={(event) => {
            if (event.target === event.currentTarget) setChosen(new Set());
          }}
          {...paneDrop}
        >
          {hint !== null ? (
            <p class="pl-hint files-hint" role="status">
              {hint}{" "}
              {retry && auto !== null && query !== null ? (
                <button type="button" class="btn btn-ghost" onClick={() => void store.loadAuto(auto, query)}>
                  Try again
                </button>
              ) : null}
            </p>
          ) : entries.length === 0 && writable ? (
            <div class="files-empty">
              <FolderIcon open large />
              <p>Drop files here, or</p>
              <button type="button" class="btn btn-primary" data-action="choose" onClick={chooseFiles}>
                Choose files
              </button>
            </div>
          ) : mode === "list" ? (
            list
          ) : (
            grid
          )}
          {autoState?.more === true && waveId === undefined ? (
            <p class="pl-hint files-hint">There are more waves than are shown here.</p>
          ) : null}
        </div>
        <div class="files-status">
          <span data-status="count">{hint === null ? summary(entries, formatSize) : ""}</span>
          {chosen.size > 1 ? <span>{chosen.size} chosen</span> : null}
          {hereTransfers.length > 0 || transfers.length > 0 ? (
            <span class="files-going" role="status">
              {transfers.length === 1 ? `Uploading ${transfers[0]!.name}...` : `Uploading ${transfers.length} files...`}
            </span>
          ) : null}
        </div>
        <p class="visually-hidden" role="status">
          {said}
        </p>
      </div>
      {menu !== null ? <Menu menu={menu} onClose={() => setMenu(null)} /> : null}
      {asking?.kind === "delete-files" ? (
        <ConfirmDialog
          title={asking.files.length === 1 ? "Delete this file?" : `Delete ${asking.files.length} files?`}
          message={
            asking.files.length === 1
              ? `${asking.files[0]!.name} is deleted for good.`
              : "They are deleted for good."
          }
          confirm="Delete"
          danger
          onConfirm={() => {
            setChosen(new Set());
            void store.deleteFiles(
              asking.folder,
              asking.files.map((file) => file.id),
            );
          }}
          onClose={() => setAsking(null)}
        />
      ) : null}
      {asking?.kind === "delete-folder" ? (
        <ConfirmDialog
          title={isNote(asking.item) ? "Delete this note?" : "Delete this folder?"}
          message={
            isNote(asking.item)
              ? `${folderName(asking.item)} goes from your notes and your files. It stays for whoever else is on its wave. Notes in it move up.`
              : `${folderName(asking.item)} and its ${asking.item.assets.length === 1 ? "1 file" : `${asking.item.assets.length} files`} are deleted for good. What is in it moves up.`
          }
          confirm="Delete"
          danger
          onConfirm={() => {
            setChosen(new Set());
            if (place.kind === "folder" && place.id === asking.item.id) {
              go(asking.item.parent !== undefined ? { kind: "folder", id: asking.item.parent } : ROOT);
            }
            if (isNote(asking.item)) void planner.store.remove(asking.item.id).catch(() => setSaid("The note could not be deleted."));
            else void store.deleteFolder(asking.item);
          }}
          onClose={() => setAsking(null)}
        />
      ) : null}
      {asking?.kind === "move-files" ? (
        <PickFolder
          title={asking.from !== null ? "Move to" : "Copy to"}
          rows={ownRows}
          allowTop={false}
          allowed={(id) => id !== undefined && id !== asking.from}
          onPick={(id) => {
            if (id === undefined) return;
            setChosen(new Set());
            if (asking.from !== null) void store.moveFiles(asking.from, asking.files, id);
            else void store.copyFiles(asking.files, id);
          }}
          onClose={() => setAsking(null)}
        />
      ) : null}
      {asking?.kind === "move-folder" ? (
        <PickFolder
          title="Move to"
          rows={ownRows}
          allowTop
          allowed={(id) => canMoveFolder(folders, asking.id, id)}
          onPick={(id) => {
            if (id !== undefined) planner.ui.fold(id, false);
            void store.moveFolder(asking.id, id);
          }}
          onClose={() => setAsking(null)}
        />
      ) : null}
      {asking?.kind === "share" && folders.some((f) => f.id === asking.id) ? (
        <ShareFolder
          item={folders.find((f) => f.id === asking.id)!}
          me={info?.address ?? ""}
          onChange={(people) => {
            planner.store.update(asking.id, { participants: people }).catch(() => setSaid("The folder could not be shared."));
          }}
          onClose={() => setAsking(null)}
        />
      ) : null}
    </main>
  );
}

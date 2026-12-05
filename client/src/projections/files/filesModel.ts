// What the Files projection shows: places, the tree at the left, what a
// place holds, and where things may go. Pure.
//
// A place is the top ("Files"), an automatic folder (the inbox, or an
// ensemble) or one of its waves, or a folder or note of the user's own. A
// folder is a planner item marked `folder`; its files are the attachments
// in its text. A note is any other item: it is a document, and it holds
// the notes under it and its attachments as a folder does.
import type { WaveFile, WaveFiles } from "../../net/http";
import { itemDoc, tree, type Item } from "../../planner";
import { type Ensemble, ensembleQuery, inboxQuery, isSqlQuery } from "../../shared/search/ensembles";
import { type FileKind, kindLabel, kindOf } from "./fileKind";

export type Place =
  | { readonly kind: "root" }
  | { readonly kind: "inbox"; readonly waveId?: string }
  | { readonly kind: "ensemble"; readonly id: number; readonly waveId?: string }
  | { readonly kind: "folder"; readonly id: string };

export const ROOT: Place = { kind: "root" };

/** The place a route path names; the top for a path that names none. */
export function placeOfPath(path: readonly string[]): Place {
  const [head, second, third] = path;
  if (head === "inbox") {
    return second !== undefined ? { kind: "inbox", waveId: second } : { kind: "inbox" };
  }
  if (head === "e" && second !== undefined && /^\d+$/.test(second)) {
    const id = Number(second);
    return third !== undefined ? { kind: "ensemble", id, waveId: third } : { kind: "ensemble", id };
  }
  if (head === "f" && second !== undefined) {
    return { kind: "folder", id: second };
  }
  return ROOT;
}

export function pathOfPlace(place: Place): string[] {
  switch (place.kind) {
    case "root":
      return [];
    case "inbox":
      return place.waveId !== undefined ? ["inbox", place.waveId] : ["inbox"];
    case "ensemble":
      return place.waveId !== undefined ? ["e", String(place.id), place.waveId] : ["e", String(place.id)];
    case "folder":
      return ["f", place.id];
  }
}

export const placeKey = (place: Place): string => pathOfPlace(place).join("/");

/** The automatic folder a place is or is in: `inbox`, `e<label>`; null elsewhere. */
export function autoKey(place: Place): string | null {
  return place.kind === "inbox" ? "inbox" : place.kind === "ensemble" ? `e${place.id}` : null;
}

/**
 * The search that lists an automatic folder: the inbox without the
 * planner's items, or an ensemble's waves in the inbox. An SQL ensemble
 * lists the waves with its label: the files list takes no SQL.
 */
export function autoQuery(ensemble: Ensemble | null): string {
  if (ensemble === null) return inboxQuery([]);
  return isSqlQuery(ensemble.query) ? `in:inbox label:${ensemble.id}` : ensembleQuery(ensemble, "inbox");
}

// ---- the user's own folders ----

export const UNTITLED = "Untitled folder";
export const UNTITLED_NOTE = "Untitled note";

/** A note: an item of the user's own that is no folder. */
export const isNote = (item: Item): boolean => item.folder !== true;

export const folderName = (item: Item): string => item.title.trim() || (isNote(item) ? UNTITLED_NOTE : UNTITLED);

/**
 * The folders and the notes Files shows, as one list. Of the notes: not
 * the homes ("Scheduled", "Map") nor what sits under them, and not what
 * the notes tree puts under "Scheduled" (a dated item with no parent, and
 * what sits under it).
 */
export function ownItems(folders: readonly Item[], notes: readonly Item[]): Item[] {
  const byId = new Map([...folders, ...notes].map((item) => [item.id, item]));
  const shown = notes.filter((note) => {
    let top = note;
    for (let up: Item | undefined = note; up !== undefined; up = tree.parentOf(byId, up)) {
      if (up.role !== undefined) return false;
      top = up;
    }
    return !(isNote(top) && !!top.start);
  });
  return [...folders, ...shown];
}

/** Whether a folder or note holds something: folders or notes under it, or files. */
export const holdsSomething = (all: readonly Item[], item: Item): boolean =>
  item.assets.length > 0 || all.some((other) => other.parent === item.id && other.id !== item.id);

const byName = (a: string, b: string): number => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });

/** The folders right under a folder (or at the top: `undefined`), by name. */
export function foldersUnder(folders: readonly Item[], parent: string | undefined): Item[] {
  const byId = new Map(folders.map((item) => [item.id, item]));
  // folders first, then notes; each by name
  return folders
    .filter((item) => tree.parentOf(byId, item)?.id === parent)
    .sort(
      (a, b) =>
        Number(isNote(a)) - Number(isNote(b)) || byName(folderName(a), folderName(b)) || (a.id < b.id ? -1 : 1),
    );
}

/** The folders a folder sits in, outermost first, without itself. */
export function ancestors(folders: readonly Item[], id: string): Item[] {
  const byId = new Map(folders.map((item) => [item.id, item]));
  const out: Item[] = [];
  for (let up = byId.get(id); up !== undefined; ) {
    const parent = tree.parentOf(byId, up);
    if (parent === undefined) break;
    out.unshift(parent);
    up = parent;
  }
  return out;
}

/** Whether a folder may go under another (or to the top): not under itself, and not where it is. */
export function canMoveFolder(folders: readonly Item[], id: string, under: string | undefined): boolean {
  const byId = new Map(folders.map((item) => [item.id, item]));
  const moved = byId.get(id);
  if (moved === undefined || (under !== undefined && !byId.has(under))) return false;
  if (tree.parentOf(byId, moved)?.id === under) return false;
  // a folder is in a folder or at the top; a note goes anywhere
  if (!isNote(moved) && under !== undefined && isNote(byId.get(under)!)) return false;
  return tree.canMove([...folders], id, under);
}

/** A name nothing in `taken` has: `New folder`, `New folder 2`, ... */
export function freeName(taken: readonly string[], wanted: string): string {
  const have = new Set(taken.map((name) => name.trim().toLowerCase()));
  if (!have.has(wanted.toLowerCase())) return wanted;
  for (let n = 2; ; n++) {
    const name = `${wanted} ${n}`;
    if (!have.has(name.toLowerCase())) return name;
  }
}

// ---- the tree at the left ----

export interface TreeRow {
  readonly key: string;
  readonly place: Place;
  readonly name: string;
  readonly icon: "inbox" | "ensemble" | "folder" | "note";
  /** Of an ensemble: 1 to 6. */
  readonly colour?: number;
  readonly depth: number;
  /** How many folders sit right under it. */
  readonly kids: number;
  /** Of a folder of the user's own: its id, and the folder it sits under. */
  readonly id?: string;
  readonly parent?: string;
  readonly pos: number;
  readonly size: number;
}

/**
 * Inbox, the ensembles, then the user's folders without what sits under a
 * folded one. A note is in the tree only while it holds something.
 */
export function treeRows(
  ensembles: readonly Ensemble[],
  folders: readonly Item[],
  closed: ReadonlySet<string>,
): TreeRow[] {
  const inTree = (parent: string | undefined): Item[] =>
    foldersUnder(folders, parent).filter((item) => !isNote(item) || holdsSomething(folders, item));
  const top = inTree(undefined);
  const size = 1 + ensembles.length + top.length;
  const rows: TreeRow[] = [
    { key: "inbox", place: { kind: "inbox" }, name: "Inbox", icon: "inbox", depth: 0, kids: 0, pos: 1, size },
  ];
  ensembles.forEach((ensemble, i) => {
    const place: Place = { kind: "ensemble", id: ensemble.id };
    rows.push({
      key: placeKey(place),
      place,
      name: ensemble.name,
      icon: "ensemble",
      colour: ensemble.colour,
      depth: 0,
      kids: 0,
      pos: 2 + i,
      size,
    });
  });
  const walk = (list: Item[], depth: number, parent: string | undefined, offset: number, among: number): void => {
    list.forEach((item, i) => {
      const under = inTree(item.id);
      const place: Place = { kind: "folder", id: item.id };
      rows.push({
        key: placeKey(place),
        place,
        name: folderName(item),
        icon: isNote(item) ? "note" : "folder",
        depth,
        kids: under.length,
        id: item.id,
        ...(parent !== undefined ? { parent } : {}),
        pos: offset + i + 1,
        size: among,
      });
      if (under.length > 0 && !closed.has(item.id)) walk(under, depth + 1, item.id, 0, under.length);
    });
  };
  walk(top, 0, undefined, 1 + ensembles.length, size);
  return rows;
}

// ---- what a place holds ----

export interface FileView {
  /** The attachment id. */
  readonly id: string;
  readonly name: string;
  readonly mimeType: string;
  /** Bytes; -1 while not known. */
  readonly size: number;
  /** ms; 0 while not known. */
  readonly created: number;
  /** A picture with a thumbnail. */
  readonly image: boolean;
  /** The wave it is in. */
  readonly waveId: string;
  readonly kind: FileKind;
}

export type Entry =
  | {
      readonly type: "folder";
      readonly key: string;
      readonly place: Place;
      readonly name: string;
      readonly icon: "inbox" | "ensemble" | "folder" | "note" | "wave";
      readonly colour?: number;
      /** How many things it holds, where that is known. */
      readonly count?: number;
      /** ms, where that is known. */
      readonly modified?: number;
      /** A folder of the user's own: its id. */
      readonly id?: string;
    }
  | { readonly type: "file"; readonly key: string; readonly file: FileView };

const view = (file: WaveFile, waveId: string, name = file.name): FileView => ({
  id: file.id,
  name: name || "file",
  mimeType: file.mimeType,
  size: file.size,
  created: file.created,
  image: file.image,
  waveId,
  kind: kindOf(name || file.name, file.mimeType),
});

/**
 * The files of a folder of the user's own: what its text shows, at once,
 * with what the server told of them (`known`, by attachment id) once it
 * did.
 */
export function folderFiles(item: Item, known: ReadonlyMap<string, WaveFile>): FileView[] {
  if (item.waveId === undefined) return [];
  const waveId = item.waveId;
  return itemDoc.readDoc(itemDoc.loadDoc(item.doc)).pictures.map((picture) => {
    const file = known.get(picture.att);
    const name = picture.name.trim();
    return file !== undefined
      ? view(file, waveId, name || file.name)
      : {
          id: picture.att,
          name: name || "file",
          mimeType: "",
          size: -1,
          created: 0,
          image: false,
          waveId,
          kind: kindOf(name, ""),
        };
  });
}

// the folders and notes right under a place, as entries
function ownEntries(folders: readonly Item[], parent: string | undefined): Entry[] {
  return foldersUnder(folders, parent).map((item) => ({
    type: "folder",
    key: `f/${item.id}`,
    place: { kind: "folder", id: item.id },
    name: folderName(item),
    icon: isNote(item) ? "note" : "folder",
    count: item.assets.length + foldersUnder(folders, item.id).length,
    id: item.id,
  }));
}

/** What the top holds: the automatic folders, then the user's top folders and notes. */
export function rootEntries(ensembles: readonly Ensemble[], folders: readonly Item[]): Entry[] {
  const auto: Entry[] = treeRows(ensembles, [], new Set()).map((row) => ({
    type: "folder",
    key: row.key,
    place: row.place,
    name: row.name,
    icon: row.icon,
    ...(row.colour !== undefined ? { colour: row.colour } : {}),
  }));
  return [...auto, ...ownEntries(folders, undefined)];
}

/** What a folder or note of the user's own holds: its folders, its notes, then its files. */
export function folderEntries(
  folders: readonly Item[],
  item: Item,
  known: ReadonlyMap<string, WaveFile>,
): Entry[] {
  return [
    ...ownEntries(folders, item.id),
    ...folderFiles(item, known).map((file): Entry => ({ type: "file", key: file.id, file })),
  ];
}

/** What an automatic folder holds: its waves that have files. */
export function autoEntries(place: Place & { kind: "inbox" | "ensemble" }, waves: readonly WaveFiles[]): Entry[] {
  return waves.map((wave) => {
    const inner: Place =
      place.kind === "inbox"
        ? { kind: "inbox", waveId: wave.waveId }
        : { kind: "ensemble", id: place.id, waveId: wave.waveId };
    return {
      type: "folder",
      key: placeKey(inner),
      place: inner,
      name: wave.title.trim() || "(no title)",
      icon: "wave",
      count: wave.files.length,
      ...(wave.lastModified > 0 ? { modified: wave.lastModified } : {}),
    };
  });
}

/** The files of a wave of an automatic folder. */
export function waveEntries(wave: WaveFiles): Entry[] {
  return wave.files.map((file) => ({ type: "file", key: file.id, file: view(file, wave.waveId) }));
}

export type SortBy = "name" | "size" | "kind" | "date";

export interface Sort {
  readonly by: SortBy;
  /** Largest, latest or Z first. */
  readonly down: boolean;
}

/** Folders first, then files, each in the order asked for; names break ties. */
export function sortEntries(entries: readonly Entry[], sort: Sort): Entry[] {
  const name = (entry: Entry): string => (entry.type === "folder" ? entry.name : entry.file.name);
  const value = (entry: Entry): number | string => {
    if (entry.type === "folder") {
      return sort.by === "date" ? (entry.modified ?? 0) : sort.by === "size" ? (entry.count ?? 0) : "";
    }
    switch (sort.by) {
      case "size":
        return entry.file.size;
      case "date":
        return entry.file.created;
      case "kind":
        return kindLabel(entry.file.kind, entry.file.name);
      case "name":
        return "";
    }
  };
  const flip = sort.down ? -1 : 1;
  return [...entries].sort((a, b) => {
    if (a.type !== b.type) return a.type === "folder" ? -1 : 1;
    // folders, then notes, then files
    const noteA = a.type === "folder" && a.icon === "note";
    const noteB = b.type === "folder" && b.icon === "note";
    if (noteA !== noteB) return noteA ? 1 : -1;
    const x = value(a);
    const y = value(b);
    const main = typeof x === "number" && typeof y === "number" ? x - y : byName(String(x), String(y));
    return (main || byName(name(a), name(b))) * flip || (a.key < b.key ? -1 : 1);
  });
}

// ---- the path above the files ----

export interface Crumb {
  readonly name: string;
  readonly place: Place;
}

/** The way from the top to a place, the top first. `waveTitle` names the wave of an automatic folder. */
export function crumbs(
  place: Place,
  ensembles: readonly Ensemble[],
  folders: readonly Item[],
  waveTitle: string | undefined,
): Crumb[] {
  const out: Crumb[] = [{ name: "Files", place: ROOT }];
  if (place.kind === "inbox" || place.kind === "ensemble") {
    const home: Place = place.kind === "inbox" ? { kind: "inbox" } : { kind: "ensemble", id: place.id };
    const name =
      place.kind === "inbox" ? "Inbox" : (ensembles.find((e) => e.id === place.id)?.name ?? "Ensemble");
    out.push({ name, place: home });
    if (place.waveId !== undefined) out.push({ name: waveTitle?.trim() || "(no title)", place });
  } else if (place.kind === "folder") {
    const item = folders.find((folder) => folder.id === place.id);
    if (item !== undefined) {
      for (const up of ancestors(folders, item.id)) {
        out.push({ name: folderName(up), place: { kind: "folder", id: up.id } });
      }
      out.push({ name: folderName(item), place });
    }
  }
  return out;
}

/** `3 items`, `1 item, 24 KB`: what stands under the files. */
export function summary(entries: readonly Entry[], formatSize: (bytes: number) => string): string {
  const count = entries.length === 1 ? "1 item" : `${entries.length} items`;
  const sizes = entries.flatMap((entry) => (entry.type === "file" && entry.file.size >= 0 ? [entry.file.size] : []));
  return sizes.length === 0 ? count : `${count}, ${formatSize(sizes.reduce((sum, size) => sum + size, 0))}`;
}

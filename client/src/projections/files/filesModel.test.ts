import { describe, expect, test } from "vitest";

import type { WaveFile } from "../../net/http";
import { itemDoc, newItem, type Item } from "../../planner";
import type { Ensemble } from "../../shared/search/ensembles";
import { formatSize } from "./fileKind";
import {
  ROOT,
  ancestors,
  autoEntries,
  autoKey,
  autoQuery,
  canMoveFolder,
  crumbs,
  folderEntries,
  folderFiles,
  foldersUnder,
  freeName,
  pathOfPlace,
  holdsSomething,
  isNote,
  ownItems,
  placeOfPath,
  rootEntries,
  sortEntries,
  summary,
  treeRows,
  waveEntries,
  type Entry,
  type Place,
} from "./filesModel";

let clock = 1000;
function folder(title: string, parent?: Item, files: { att: string; name: string }[] = []): Item {
  clock += 1000;
  const item = newItem({ folder: true, ...(parent ? { parent: parent.id } : {}) }, clock);
  return {
    ...item,
    title,
    waveId: `example.com/w+${item.id}`,
    doc: itemDoc.saveDoc(itemDoc.sharedDoc(title, files)),
    assets: files.map((file) => file.att),
  };
}

const work = folder("Work");
const contracts = folder("contracts", work, [
  { att: "a1", name: "Lease.pdf" },
  { att: "a2", name: "" },
]);
const archive = folder("Archive 10", work);
const archive2 = folder("Archive 2", work);
const home = folder("Home");
const all = [work, contracts, archive, archive2, home];

const ensembles: Ensemble[] = [
  { id: 100, name: "Clients", colour: 3, query: "" },
  { id: 101, name: "Reports", colour: 5, query: "SELECT wave_id FROM waves" },
];

const file = (id: string, name: string, size: number, created: number, mimeType = ""): WaveFile => ({
  id,
  name,
  mimeType,
  size,
  created,
  image: false,
});

describe("places", () => {
  test("go to a route path and back", () => {
    const places: Place[] = [
      ROOT,
      { kind: "inbox" },
      { kind: "inbox", waveId: "example.com/w+abc" },
      { kind: "ensemble", id: 100 },
      { kind: "ensemble", id: 100, waveId: "example.com/w+abc" },
      { kind: "folder", id: "abc" },
    ];
    for (const place of places) expect(placeOfPath(pathOfPlace(place))).toEqual(place);
    expect(placeOfPath(["nonsense"])).toEqual(ROOT);
    expect(placeOfPath(["e", "x"])).toEqual(ROOT);
    expect(autoKey({ kind: "inbox", waveId: "w" })).toBe("inbox");
    expect(autoKey({ kind: "ensemble", id: 100 })).toBe("e100");
    expect(autoKey({ kind: "folder", id: "x" })).toBeNull();
  });

  test("an automatic folder is a search", () => {
    expect(autoQuery(null)).toBe("in:inbox -doc:planator");
    expect(autoQuery(ensembles[0]!)).toBe("in:inbox label:100");
    expect(autoQuery(ensembles[1]!)).toBe("in:inbox label:101");
    expect(autoQuery({ id: 102, name: "x", colour: 1, query: "with:bob OR title:plan" })).toBe(
      "in:inbox label:102 OR in:inbox with:bob OR in:inbox title:plan",
    );
  });
});

describe("the folders", () => {
  test("sit under each other, by name, numbers as numbers", () => {
    expect(foldersUnder(all, undefined).map((f) => f.title)).toEqual(["Home", "Work"]);
    expect(foldersUnder(all, work.id).map((f) => f.title)).toEqual(["Archive 2", "Archive 10", "contracts"]);
    expect(ancestors(all, contracts.id).map((f) => f.title)).toEqual(["Work"]);
    expect(ancestors(all, work.id)).toEqual([]);
  });

  test("move anywhere but under themselves or where they are", () => {
    expect(canMoveFolder(all, contracts.id, home.id)).toBe(true);
    expect(canMoveFolder(all, contracts.id, undefined)).toBe(true);
    expect(canMoveFolder(all, contracts.id, work.id)).toBe(false);
    expect(canMoveFolder(all, work.id, contracts.id)).toBe(false);
    expect(canMoveFolder(all, work.id, work.id)).toBe(false);
    expect(canMoveFolder(all, work.id, undefined)).toBe(false);
    expect(canMoveFolder(all, "nope", home.id)).toBe(false);
    expect(canMoveFolder(all, home.id, "nope")).toBe(false);
  });

  test("a new one gets a name of its own", () => {
    expect(freeName(["Work"], "New folder")).toBe("New folder");
    expect(freeName(["new folder", "New folder 2"], "New folder")).toBe("New folder 3");
  });

  test("make the tree, under the inbox and the ensembles", () => {
    const rows = treeRows(ensembles, all, new Set());
    expect(rows.map((r) => `${"  ".repeat(r.depth)}${r.name}`)).toEqual([
      "Inbox",
      "Clients",
      "Reports",
      "Home",
      "Work",
      "  Archive 2",
      "  Archive 10",
      "  contracts",
    ]);
    expect(rows[4]).toMatchObject({ kids: 3, id: work.id, pos: 5, size: 5, icon: "folder" });
    expect(rows[5]).toMatchObject({ parent: work.id, pos: 1, size: 3 });
    expect(rows[1]).toMatchObject({ icon: "ensemble", colour: 3 });
    const folded = treeRows(ensembles, all, new Set([work.id]));
    expect(folded.map((r) => r.name)).toEqual(["Inbox", "Clients", "Reports", "Home", "Work"]);
  });
});

describe("what a place holds", () => {
  test("the top: the automatic folders and the top folders", () => {
    expect(rootEntries(ensembles, all).map((e) => (e.type === "folder" ? e.name : ""))).toEqual([
      "Inbox",
      "Clients",
      "Reports",
      "Home",
      "Work",
    ]);
  });

  test("a folder: its folders, then its files, known or not yet", () => {
    const known = new Map([["a1", file("a1", "scan-001.pdf", 2048, 5000, "application/pdf")]]);
    expect(folderFiles(contracts, known)).toEqual([
      {
        id: "a1",
        name: "Lease.pdf",
        mimeType: "application/pdf",
        size: 2048,
        created: 5000,
        image: false,
        waveId: contracts.waveId,
        kind: "pdf",
      },
      { id: "a2", name: "file", mimeType: "", size: -1, created: 0, image: false, waveId: contracts.waveId, kind: "other" },
    ]);
    const entries = folderEntries(all, work, new Map());
    expect(entries.map((e) => (e.type === "folder" ? `${e.name}:${e.count}` : e.file.name))).toEqual([
      "Archive 2:0",
      "Archive 10:0",
      "contracts:2",
    ]);
    // a file with no caption takes the name it was uploaded with
    const named = new Map([["a2", file("a2", "notes.txt", 5, 1)]]);
    expect(folderFiles(contracts, named)[1]).toMatchObject({ name: "notes.txt", kind: "text" });
  });

  test("an automatic folder: its waves, and a wave its files", () => {
    const waves = [
      { waveId: "example.com/w+a", title: "Contracts", lastModified: 9000, files: [file("x1", "a.txt", 1, 1)] },
      { waveId: "example.com/w+b", title: " ", lastModified: -1, files: [] },
    ];
    const entries = autoEntries({ kind: "ensemble", id: 100 }, waves);
    expect(entries).toEqual([
      {
        type: "folder",
        key: "e/100/example.com/w+a",
        place: { kind: "ensemble", id: 100, waveId: "example.com/w+a" },
        name: "Contracts",
        icon: "wave",
        count: 1,
        modified: 9000,
      },
      {
        type: "folder",
        key: "e/100/example.com/w+b",
        place: { kind: "ensemble", id: 100, waveId: "example.com/w+b" },
        name: "(no title)",
        icon: "wave",
        count: 0,
      },
    ]);
    expect(waveEntries(waves[0]!)).toMatchObject([{ type: "file", key: "x1", file: { name: "a.txt", kind: "text" } }]);
  });

  test("is sorted with the folders first", () => {
    const entries: Entry[] = [
      ...waveEntries({
        waveId: "w",
        title: "",
        lastModified: 0,
        files: [file("1", "b.txt", 30, 300), file("2", "a.pdf", 10, 100), file("3", "c.zip", 20, 200)],
      }),
      { type: "folder", key: "f/z", place: { kind: "folder", id: "z" }, name: "Zed", icon: "folder" },
      { type: "folder", key: "f/a", place: { kind: "folder", id: "a" }, name: "alpha", icon: "folder" },
    ];
    const names = (by: "name" | "size" | "kind" | "date", down: boolean) =>
      sortEntries(entries, { by, down }).map((e) => (e.type === "folder" ? e.name : e.file.name));
    expect(names("name", false)).toEqual(["alpha", "Zed", "a.pdf", "b.txt", "c.zip"]);
    expect(names("name", true)).toEqual(["Zed", "alpha", "c.zip", "b.txt", "a.pdf"]);
    expect(names("size", false).slice(2)).toEqual(["a.pdf", "c.zip", "b.txt"]);
    expect(names("date", true).slice(2)).toEqual(["b.txt", "c.zip", "a.pdf"]);
    expect(names("kind", false).slice(2)).toEqual(["a.pdf", "b.txt", "c.zip"]);
    expect(summary(entries, formatSize)).toBe("5 items, 60 bytes");
    expect(summary(entries.slice(3, 4), formatSize)).toBe("1 item");
  });

  test("has a way back to the top", () => {
    expect(crumbs(ROOT, ensembles, all, undefined).map((c) => c.name)).toEqual(["Files"]);
    expect(crumbs({ kind: "folder", id: contracts.id }, ensembles, all, undefined).map((c) => c.name)).toEqual([
      "Files",
      "Work",
      "contracts",
    ]);
    expect(
      crumbs({ kind: "ensemble", id: 100, waveId: "w" }, ensembles, all, "Deal").map((c) => c.name),
    ).toEqual(["Files", "Clients", "Deal"]);
    expect(crumbs({ kind: "inbox" }, ensembles, all, undefined).map((c) => c.name)).toEqual(["Files", "Inbox"]);
    // a folder that is gone: only the top is left
    expect(crumbs({ kind: "folder", id: "gone" }, ensembles, all, undefined)).toHaveLength(1);
  });
});

describe("notes among the folders", () => {
  let tick = 500_000;
  function note(title: string, more: Partial<Item> = {}): Item {
    tick += 1000;
    const item = newItem({}, tick);
    return { ...item, title, waveId: `example.com/w+${item.id}`, doc: itemDoc.saveDoc(itemDoc.sharedDoc(title, [])), ...more };
  }
  const plan = note("Plan", { parent: work.id });
  const step = note("Step", { parent: plan.id });
  const loose = note("Loose");
  const withFile = note("Scan", { assets: ["a9"] });
  const dated = note("Dinner", { start: "2026-12-10T18:00" });
  const underDated = note("Menu", { parent: dated.id });
  const datedInWork = note("Review", { parent: work.id, start: "2026-12-11" });
  const scheduled = note("Scheduled", { role: "scheduled" });
  const inHome = note("Trip", { parent: scheduled.id, start: "2026-12-12" });
  const notes = [plan, step, loose, withFile, dated, underDated, datedInWork, scheduled, inHome];
  const own = ownItems(all, notes);
  const names = (items: readonly Item[]): string[] => items.map((item) => item.title);

  test("are the notes of the tree's top and what sits in folders, not the homes nor what is scheduled", () => {
    expect(names(own.filter(isNote)).sort()).toEqual(["Loose", "Plan", "Review", "Scan", "Step"]);
    expect(own.filter((item) => !isNote(item))).toEqual(all);
  });

  test("come after the folders of a place, by name", () => {
    expect(names(foldersUnder(own, undefined))).toEqual(["Home", "Work", "Loose", "Scan"]);
    expect(names(foldersUnder(own, work.id))).toEqual(["Archive 2", "Archive 10", "contracts", "Plan", "Review"]);
    expect(names(foldersUnder(own, plan.id))).toEqual(["Step"]);
    const top = rootEntries(ensembles, own).map((entry) => (entry.type === "folder" ? [entry.name, entry.icon] : []));
    expect(top.slice(-4)).toEqual([
      ["Home", "folder"],
      ["Work", "folder"],
      ["Loose", "note"],
      ["Scan", "note"],
    ]);
    // sorted by name, the notes stay after the folders
    const sorted = sortEntries(folderEntries(own, work, new Map()), { by: "name", down: true });
    expect(sorted.map((entry) => (entry.type === "folder" ? entry.name : ""))).toEqual([
      "contracts",
      "Archive 10",
      "Archive 2",
      "Review",
      "Plan",
    ]);
  });

  test("are in the tree only while they hold something", () => {
    expect(holdsSomething(own, plan)).toBe(true);
    expect(holdsSomething(own, withFile)).toBe(true);
    expect(holdsSomething(own, loose)).toBe(false);
    const rows = treeRows([], own, new Set()).slice(1);
    expect(rows.map((row) => `${row.depth} ${row.name} ${row.icon}`)).toEqual([
      "0 Home folder",
      "0 Work folder",
      "1 Archive 2 folder",
      "1 Archive 10 folder",
      "1 contracts folder",
      "1 Plan note",
      "0 Scan note",
    ]);
  });

  test("go under a folder or a note; a folder goes under no note", () => {
    expect(canMoveFolder(own, loose.id, work.id)).toBe(true);
    expect(canMoveFolder(own, loose.id, plan.id)).toBe(true);
    expect(canMoveFolder(own, plan.id, step.id)).toBe(false);
    expect(canMoveFolder(own, plan.id, undefined)).toBe(true);
    expect(canMoveFolder(own, home.id, plan.id)).toBe(false);
    expect(crumbs({ kind: "folder", id: step.id }, [], own, undefined).map((crumb) => crumb.name)).toEqual([
      "Files",
      "Work",
      "Plan",
      "Step",
    ]);
  });
});

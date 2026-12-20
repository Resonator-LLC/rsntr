import { describe, expect, it } from "vitest";

import { type OpenWave, type WaveClient, WaveFailedError } from "../../client";
import { StandaloneDocument } from "../../model/doc";
import {
  BUILTINS,
  type Ensemble,
  EnsembleStore,
  FIRST_LABEL,
  activeEnsembles,
  applyInbox,
  deleteEnsemble,
  ensembleQuery,
  inboxQuery,
  isPinned,
  isSqlQuery,
  nextLabel,
  orGroups,
  readBuiltins,
  readEnsembles,
  settingsWaveId,
  shownKinds,
  toggleActive,
  unionQuery,
  writeBuiltin,
  writeEnsemble,
} from "./ensembles";

const relay: Ensemble = { id: 100, name: "Relay", colour: 1, query: "relay OR with:bob@example.com" };

describe("ensembles", () => {
  it("live in the user's own settings wave", () => {
    expect(settingsWaveId("alice@example.com")).toBe("example.com/settings+alice@example.com");
  });

  it("are written to and read from the settings document", () => {
    const doc = new StandaloneDocument().mutable();
    writeEnsemble(doc, relay);
    writeEnsemble(doc, { id: 101, name: "Lease <\"&'>", colour: 3, query: "" });
    expect(doc.toXmlString()).toContain('<e c="1" i="100" n="Relay" q="relay OR with:bob@example.com"/>');
    expect(readEnsembles(doc.view())).toEqual([
      relay,
      { id: 101, name: "Lease <\"&'>", colour: 3, query: "" },
    ]);
    // Changing one keeps its place.
    writeEnsemble(doc, { ...relay, name: "Relays", colour: 2 });
    expect(readEnsembles(doc.view()).map((e) => [e.id, e.name, e.colour])).toEqual([
      [100, "Relays", 2],
      [101, "Lease <\"&'>", 3],
    ]);
    expect(nextLabel(readEnsembles(doc.view()))).toBe(102);
    deleteEnsemble(doc, 100);
    deleteEnsemble(doc, 999);
    expect(readEnsembles(doc.view()).map((e) => e.id)).toEqual([101]);
  });

  it("skip entries that are broken", () => {
    const doc = new StandaloneDocument().mutable();
    doc.createElement(0, "e", [["i", "x"], ["n", "bad id"]]);
    doc.createElement(doc.size(), "e", [["i", "3"], ["n", "reserved folder"]]);
    doc.createElement(doc.size(), "x", [["i", "105"]]);
    doc.createElement(doc.size(), "e", [["i", "105"], ["c", "42"]]);
    doc.createElement(doc.size(), "e", [["i", "105"], ["n", "duplicate"]]);
    expect(readEnsembles(doc.view())).toEqual([{ id: 105, name: "", colour: 1, query: "" }]);
    expect(nextLabel([])).toBe(FIRST_LABEL);
  });

  it("split queries at a bare upper-case OR", () => {
    expect(orGroups("a b OR c")).toEqual([["a", "b"], ["c"]]);
    expect(orGroups('"a OR b" or c')).toEqual([['"a OR b"', "or", "c"]]);
    expect(orGroups("OR a OR OR b OR")).toEqual([["a"], ["b"]]);
    expect(orGroups("")).toEqual([]);
  });

  it("list their labelled waves and their query's waves in a box", () => {
    expect(ensembleQuery(relay, "inbox")).toBe(
      "in:inbox label:100 OR in:inbox relay OR in:inbox with:bob@example.com",
    );
    expect(ensembleQuery({ ...relay, query: "  " }, "archive")).toBe("in:archive label:100");
  });

  it("wrap SQL queries so that the box and the label still apply", () => {
    expect(isSqlQuery("  select wave_id from waves")).toBe(true);
    expect(isSqlQuery("selected words")).toBe(false);
    const sql = ensembleQuery({ ...relay, query: "SELECT wave_id FROM texts WHERE texts MATCH 'x';" }, "mute");
    expect(sql).toBe(
      "SELECT wave_id FROM waves WHERE box = 'mute' AND (" +
        "wave_id IN (SELECT wave_id FROM labels WHERE label = 100) OR " +
        "wave_id IN (SELECT wave_id FROM (SELECT wave_id FROM texts WHERE texts MATCH 'x'))) " +
        "ORDER BY last_modified DESC",
    );
    expect(isSqlQuery(sql)).toBe(true);
  });
});

describe("pinned and built-in ensembles", () => {
  const [notes, events, todos] = BUILTINS as [Ensemble, Ensemble, Ensemble];

  it("are pinned unless the document says not, and keep that through a change", () => {
    const doc = new StandaloneDocument().mutable();
    writeEnsemble(doc, relay);
    // As documents were before there was pinning.
    expect(doc.toXmlString()).not.toContain(" p=");
    expect(isPinned(readEnsembles(doc.view())[0]!)).toBe(true);
    writeEnsemble(doc, { ...relay, pinned: false });
    expect(readEnsembles(doc.view())).toEqual([{ ...relay, pinned: false }]);
    writeEnsemble(doc, { ...readEnsembles(doc.view())[0]!, name: "Relays" });
    expect(readEnsembles(doc.view())).toEqual([{ ...relay, name: "Relays", pinned: false }]);
    writeEnsemble(doc, { ...relay, pinned: true });
    expect(isPinned(readEnsembles(doc.view())[0]!)).toBe(true);
    writeEnsemble(doc, { id: 101, name: "Quiet", colour: 2, query: "", pinned: false });
    expect(readEnsembles(doc.view())[1]).toEqual({ id: 101, name: "Quiet", colour: 2, query: "", pinned: false });
  });

  it("has Notes, Events, Todos and Files built in, not pinned and not in the inbox", () => {
    expect(readBuiltins(null)).toEqual(BUILTINS);
    expect(BUILTINS.map((b) => [b.name, b.kind, isPinned(b), b.inbox])).toEqual([
      ["Notes", "note", false, false],
      ["Events", "event", false, false],
      ["Todos", "todo", false, false],
      ["Files", "folder", false, false],
    ]);
    expect(BUILTINS.every((b) => b.id < FIRST_LABEL && ![1, 3, 8].includes(b.id))).toBe(true);
    const doc = new StandaloneDocument().mutable();
    writeEnsemble(doc, relay);
    expect(readBuiltins(doc.view())).toEqual(BUILTINS);
    writeBuiltin(doc, { ...events, pinned: true });
    writeBuiltin(doc, { ...todos, inbox: true });
    writeBuiltin(doc, { ...todos, inbox: true, pinned: true });
    expect(readBuiltins(doc.view())).toEqual([
      notes,
      { ...events, pinned: true },
      { ...todos, pinned: true, inbox: true },
      BUILTINS[3],
    ]);
    expect(shownKinds(readBuiltins(doc.view()))).toEqual(["todo"]);
    // The user's own ensembles are not touched, and a built-in is none of them.
    expect(readEnsembles(doc.view())).toEqual([relay]);
  });

  it("list a built-in's waves by kind, without a label", () => {
    expect(ensembleQuery(events, "inbox")).toBe("in:inbox kind:event");
    expect(ensembleQuery(notes, "archive")).toBe("in:archive kind:note");
  });

  it("list the waves of any of several ensembles", () => {
    const lease: Ensemble = { id: 101, name: "Lease", colour: 2, query: "relay" };
    expect(unionQuery([relay, lease, todos], "inbox")).toBe(
      "in:inbox label:100 OR in:inbox relay OR in:inbox with:bob@example.com OR " +
        "in:inbox label:101 OR in:inbox kind:todo",
    );
    expect(unionQuery([relay], "mute")).toBe(ensembleQuery(relay, "mute"));
  });

  it("cycle each filter in place and restore older selections as included", () => {
    const active = activeEnsembles([relay.id, todos.id], [relay, todos]);
    expect(active).toEqual([relay, todos]);
    const excluded = toggleActive(active, relay);
    expect(excluded).toEqual([{ ...relay, excluded: true }, todos]);
    expect(activeEnsembles([-relay.id, todos.id, 999], [relay, todos])).toEqual(excluded);
    expect(toggleActive(excluded, relay)).toEqual([todos]);
    expect(toggleActive([todos], relay)).toEqual([todos, relay]);
  });

  it("keep an SQL ensemble on alone", () => {
    const sql: Ensemble = { id: 102, name: "Sql", colour: 3, query: "SELECT wave_id FROM waves" };
    expect(toggleActive([], relay)).toEqual([relay]);
    expect(toggleActive([relay], todos)).toEqual([relay, todos]);
    expect(toggleActive([relay, todos], sql)).toEqual([sql]);
    expect(toggleActive([sql], relay)).toEqual([relay]);
    const excluded = toggleActive([sql], sql);
    expect(excluded).toEqual([{ ...sql, excluded: true }]);
    expect(toggleActive(excluded, sql)).toEqual([]);
    expect(toggleActive(excluded, relay)).toEqual([relay]);
    expect(unionQuery([sql, relay], "inbox")).toBe(ensembleQuery(sql, "inbox"));
  });

  it("leave the planner's items out of the inbox, but for the kinds shown there", () => {
    // An item made from a conversation is listed whatever its kind.
    const plain = "in:inbox -doc:planator OR in:inbox doc:planator-conversation";
    expect(inboxQuery([])).toBe(plain);
    expect(inboxQuery(["event"])).toBe(`${plain} OR in:inbox kind:event`);
    expect(inboxQuery(["note", "todo"])).toBe(`${plain} OR in:inbox kind:note OR in:inbox kind:todo`);
    expect(inboxQuery(["note", "event", "todo"])).toBe(
      `${plain} OR in:inbox kind:note OR in:inbox kind:event OR in:inbox kind:todo`,
    );
    expect(inboxQuery(["note", "event", "todo", "folder"])).toBe("in:inbox");
    expect(applyInbox(" in:inbox ", [])).toBe(plain);
    // Only the plain inbox: a search, another box and an ensemble stay as they are.
    for (const query of ["in:inbox relay", "in:archive", "relay", "in:inbox label:100 OR in:inbox relay"]) {
      expect(applyInbox(query, [])).toBe(query);
    }
  });
});

describe("the ensemble store while its settings wave opens", () => {
  const address = { address: "alice@example.com" } as NonNullable<WaveClient["address"]>;
  const storeOver = (openWave: WaveClient["openWave"]): EnsembleStore => new EnsembleStore({ address, openWave });

  it("is quiet when the wave is closed first, as a sign-out does", async () => {
    const store = storeOver(() => Promise.reject(new WaveFailedError("OK", "wave view closed")));
    await expect(store.start()).resolves.toBeUndefined();
    expect(store.ready.value).toBe(false);
    expect(store.list.value).toEqual([]);
  });

  it("is quiet when it was disposed first, whatever the wave says", async () => {
    let fail: (error: unknown) => void = () => {};
    const store = storeOver(() => new Promise((_resolve, reject) => (fail = reject)));
    const started = store.start();
    store.dispose();
    fail(new Error("connection lost"));
    await expect(started).resolves.toBeUndefined();
  });

  it("closes a wave that opens after it was disposed", async () => {
    let closed = 0;
    let opened: (wave: OpenWave) => void = () => {};
    const store = storeOver(() => new Promise((resolve) => (opened = resolve)));
    const started = store.start();
    store.dispose();
    opened({ close: () => closed++ } as unknown as OpenWave);
    await started;
    expect(closed).toBe(1);
  });

  it("still tells of a wave that failed", async () => {
    const failure = new WaveFailedError("NOT_AUTHORIZED", "no access");
    const store = storeOver(() => Promise.reject(failure));
    await expect(store.start()).rejects.toBe(failure);
  });
});

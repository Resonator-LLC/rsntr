// Ensembles: named, coloured views over the user's waves (not in the
// original). An ensemble is a query, and a label of its own that the user
// puts on waves by dragging them in (a folder id of the per-wave user-data
// supplement). A wave is in the ensemble if it has the label or matches the
// query. A wave can be in several ensembles.
//
// The list of ensembles lives in the user's own user-data wavelet
// `user+<address>` of the wave `settings+<address>`, in a document
// `ensembles` of `<e i="100" n="Relay" c="1" q="relay"/>` elements, so it
// syncs between devices like any wavelet, and nobody else can read or
// change it. That wave has no conversation, so search never lists it.
// See docs/search.md.
//
// An ensemble is pinned (shown in the row of pills) unless its element has
// `p="0"`. Notes, Events, Todos and Files are built in. They have no label and no element; what the user
// chose for one is in a `<b i="10" p="1" s="1"/>` element: pinned, and shown
// in the inbox. Without it a built-in is not pinned, and its waves are left
// out of the inbox.

import { type ReadonlySignal, signal } from "@preact/signals";

import { type OpenWave, type WaveClient, WaveFailedError } from "../../client";
import { sharedWaves } from "../wave/sharedWaves";
import type { DocView, MutableDocument, NodeId } from "../../model/doc";
import type { Unsubscribe } from "../../util/events";

/** The document of the settings wavelet that holds the ensembles. */
export const ENSEMBLES_DOCUMENT = "ensembles";
const ENSEMBLE_TAG = "e";
const BUILTIN_TAG = "b";

/**
 * The first label id. Folder ids 1, 3 and 8 mean inbox, all and trash to
 * the supplement, so labels keep well away from the small numbers.
 */
export const FIRST_LABEL = 100;
/** Number of colours (`--c-ens-1` .. `--c-ens-6`). */
export const COLOURS = 6;

export type Box = "inbox" | "archive" | "mute" | "trash";

export interface Ensemble {
  /** The label id; also the ensemble's identity. */
  readonly id: number;
  readonly name: string;
  /** 1 .. {@link COLOURS}. */
  readonly colour: number;
  /** A token query, or SQL starting with `SELECT `; may be empty. */
  readonly query: string;
  /** Shown in the row of pills; only `false` is stored. */
  readonly pinned?: boolean;
  /** A built-in ensemble: the kind of planner item it lists. */
  readonly kind?: ItemKind;
  /** Of a built-in: whether its waves are listed in the inbox. */
  readonly inbox?: boolean;
}

export type ItemKind = "note" | "event" | "todo" | "folder";

/** The built-in ensembles as they are before the user changed anything. */
export const BUILTINS: readonly Ensemble[] = [
  { id: 10, name: "Notes", colour: 4, query: "kind:note", pinned: false, kind: "note", inbox: false },
  { id: 11, name: "Events", colour: 2, query: "kind:event", pinned: false, kind: "event", inbox: false },
  { id: 12, name: "Todos", colour: 5, query: "kind:todo", pinned: false, kind: "todo", inbox: false },
  // The folders of the Files projection: each is a wave.
  { id: 13, name: "Files", colour: 6, query: "kind:folder", pinned: false, kind: "folder", inbox: false },
];

/** Whether the ensemble is in the row of pills. */
export function isPinned(ensemble: Ensemble): boolean {
  return ensemble.pinned !== false;
}

/** The wave holding a user's settings: `<domain>/settings+<address>`. */
export function settingsWaveId(address: string): string {
  const at = address.lastIndexOf("@");
  return `${address.slice(at + 1)}/settings+${address}`;
}

/** Whether the server runs a query as SQL (`SELECT ` at the start, any case). */
export function isSqlQuery(query: string): boolean {
  return /^select\s/i.test(query.trimStart());
}

function clampColour(value: number): number {
  return Number.isInteger(value) && value >= 1 && value <= COLOURS ? value : 1;
}

/** The ensembles in a settings document, in document order; broken entries are skipped. */
export function readEnsembles(view: DocView): Ensemble[] {
  const out: Ensemble[] = [];
  const seen = new Set<number>();
  for (const element of view.childElements(view.root())) {
    if (!view.hasTag(element, ENSEMBLE_TAG)) {
      continue;
    }
    const id = Number(view.attribute(element, "i"));
    if (!Number.isInteger(id) || id < FIRST_LABEL || id > 2147483647 || seen.has(id)) {
      continue;
    }
    seen.add(id);
    out.push({
      id,
      name: view.attribute(element, "n") ?? "",
      colour: clampColour(Number(view.attribute(element, "c"))),
      query: view.attribute(element, "q") ?? "",
      ...(view.attribute(element, "p") === "0" ? { pinned: false } : {}),
    });
  }
  return out;
}

/** The built-in ensembles with what a settings document says of them. */
export function readBuiltins(view: DocView | null): Ensemble[] {
  return BUILTINS.map((builtin) => {
    const element =
      view === null
        ? undefined
        : view
            .childElements(view.root())
            .find((e) => view.hasTag(e, BUILTIN_TAG) && view.attribute(e, "i") === String(builtin.id));
    if (view === null || element === undefined) {
      return builtin;
    }
    return { ...builtin, pinned: view.attribute(element, "p") === "1", inbox: view.attribute(element, "s") === "1" };
  });
}

/** Keeps what the user chose for a built-in ensemble. */
export function writeBuiltin(doc: MutableDocument, builtin: Ensemble): void {
  const wanted: [string, string][] = [
    ["i", String(builtin.id)],
    ["p", builtin.pinned === true ? "1" : "0"],
    ["s", builtin.inbox === true ? "1" : "0"],
  ];
  const view = doc.view();
  const element = view
    .childElements(view.root())
    .find((e) => view.hasTag(e, BUILTIN_TAG) && view.attribute(e, "i") === String(builtin.id));
  if (element === undefined) {
    doc.createElement(doc.size(), BUILTIN_TAG, wanted);
    return;
  }
  for (const [name, value] of wanted) {
    if (doc.view().attribute(element, name) !== value) {
      doc.setElementAttribute(element, name, value);
    }
  }
}

/** A label id no ensemble has. */
export function nextLabel(ensembles: readonly Ensemble[]): number {
  return ensembles.reduce((max, e) => Math.max(max, e.id + 1), FIRST_LABEL);
}

function attributes(ensemble: Ensemble): [string, string][] {
  return [
    ["c", String(ensemble.colour)],
    ["i", String(ensemble.id)],
    ["n", ensemble.name],
    ["p", isPinned(ensemble) ? "1" : "0"],
    ["q", ensemble.query],
  ];
}

function findElement(doc: MutableDocument, id: number): NodeId | null {
  const view = doc.view();
  for (const element of view.childElements(view.root())) {
    if (view.hasTag(element, ENSEMBLE_TAG) && view.attribute(element, "i") === String(id)) {
      return element;
    }
  }
  return null;
}

/** Adds an ensemble at the end, or changes the one with its id. */
export function writeEnsemble(doc: MutableDocument, ensemble: Ensemble): void {
  const element = findElement(doc, ensemble.id);
  if (element === null) {
    // A pinned one is written without `p`, as before there was pinning.
    const all = attributes(ensemble).filter(([name, value]) => name !== "p" || value === "0");
    doc.createElement(doc.size(), ENSEMBLE_TAG, all);
    return;
  }
  for (const [name, value] of attributes(ensemble)) {
    if ((doc.view().attribute(element, name) ?? (name === "p" ? "1" : undefined)) !== value) {
      doc.setElementAttribute(element, name, value);
    }
  }
}

/** Removes an ensemble; the label stays on waves but means nothing any more. */
export function deleteEnsemble(doc: MutableDocument, id: number): void {
  const element = findElement(doc, id);
  if (element !== null) {
    doc.deleteNode(element);
  }
}

/**
 * Splits a token query into its `OR` groups as the server does: a bare,
 * unquoted, upper-case `OR` between tokens.
 */
export function orGroups(query: string): string[][] {
  const groups: string[][] = [[]];
  const tokens = query.match(/(?:[^\s"]+|"[^"]*"?)+/g) ?? [];
  for (const token of tokens) {
    if (token === "OR") {
      groups.push([]);
    } else {
      groups[groups.length - 1]!.push(token);
    }
  }
  return groups.filter((group) => group.length > 0);
}

function sqlString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/** The `OR` groups of a token ensemble in a box; a built-in has no label. */
function ensembleGroups(ensemble: Ensemble, box: Box): string[] {
  const own = ensemble.kind === undefined ? [[`label:${ensemble.id}`]] : [];
  return [...own, ...orGroups(ensemble.query)].map((group) => [`in:${box}`, ...group].join(" "));
}

/**
 * The query that lists an ensemble's waves in a box: the waves with its
 * label, and those matching its query, newest first.
 */
export function ensembleQuery(ensemble: Ensemble, box: Box): string {
  const query = ensemble.query.trim();
  if (isSqlQuery(query)) {
    const inner = query.replace(/[\s;]+$/, "");
    return (
      `SELECT wave_id FROM waves WHERE box = ${sqlString(box)} AND (` +
      `wave_id IN (SELECT wave_id FROM labels WHERE label = ${ensemble.id}) OR ` +
      `wave_id IN (SELECT wave_id FROM (${inner}))) ORDER BY last_modified DESC`
    );
  }
  return ensembleGroups(ensemble, box).join(" OR ");
}

/**
 * The query that lists the waves of any of these ensembles in a box. An
 * SQL ensemble does not join others: the first one is the whole query.
 */
export function unionQuery(ensembles: readonly Ensemble[], box: Box): string {
  const sql = ensembles.find((ensemble) => isSqlQuery(ensemble.query));
  if (sql !== undefined) {
    return ensembleQuery(sql, box);
  }
  return [...new Set(ensembles.flatMap((ensemble) => ensembleGroups(ensemble, box)))].join(" OR ");
}

/** Exclusion is a local view choice, separate from the shared definition. */
export type ActiveEnsemble = Ensemble & { readonly excluded?: boolean };

/** Cycle in place so unpinned pills keep their position. SQL stays exclusive. */
export function toggleActive(active: readonly ActiveEnsemble[], ensemble: Ensemble): ActiveEnsemble[] {
  const current = active.find((e) => e.id === ensemble.id);
  if (current?.excluded) return active.filter((e) => e.id !== ensemble.id);
  if (current) return active.map((e) => (e === current ? { ...e, excluded: true } : e));
  if (isSqlQuery(ensemble.query)) return [ensemble];
  return [...active.filter((e) => !isSqlQuery(e.query)), ensemble];
}

/** Positive ids include, negative ids exclude. Older saved lists contain only positive ids. */
export function activeEnsembles(ids: readonly number[], all: readonly Ensemble[]): ActiveEnsemble[] {
  const active: ActiveEnsemble[] = [];
  for (const id of ids) {
    const e = all.find((item) => item.id === Math.abs(id));
    if (!e) continue;
    const entry = id < 0 ? { ...e, excluded: true } : e;
    // An ensemble may have been edited into an SQL query on another device.
    if (isSqlQuery(e.query)) return [entry];
    active.push(entry);
  }
  return active;
}

const INBOX = "in:inbox";

/**
 * The inbox as the server is asked for it: without the planner's items,
 * except those made from a conversation (they stay conversations as well;
 * `CONVERSATION_DOC` of the planner) and those of the kinds shown there.
 */
export function inboxQuery(shown: readonly ItemKind[]): string {
  if (BUILTINS.every((builtin) => builtin.kind !== undefined && shown.includes(builtin.kind))) {
    return INBOX;
  }
  return [`${INBOX} -doc:planator`, `${INBOX} doc:planator-conversation`, ...shown.map((kind) => `${INBOX} kind:${kind}`)].join(
    " OR ",
  );
}

/** `query` as it is sent: the plain inbox becomes {@link inboxQuery}, anything else stays. */
export function applyInbox(query: string, shown: readonly ItemKind[]): string {
  return query.trim() === INBOX ? inboxQuery(shown) : query;
}

/** The kinds of planner item the built-ins show in the inbox. */
export function shownKinds(builtins: readonly Ensemble[]): ItemKind[] {
  return builtins.flatMap((builtin) => (builtin.inbox === true && builtin.kind !== undefined ? [builtin.kind] : []));
}

/**
 * The ensembles of the signed-in user, from their settings wave, which is
 * kept open while the store lives.
 */
export class EnsembleStore {
  private readonly listSignal = signal<readonly Ensemble[]>([]);
  readonly list: ReadonlySignal<readonly Ensemble[]> = this.listSignal;
  private readonly builtinsSignal = signal<readonly Ensemble[]>(BUILTINS);
  /** Notes, Events and Todos, with what the user chose for them. */
  readonly builtins: ReadonlySignal<readonly Ensemble[]> = this.builtinsSignal;
  private readonly readySignal = signal(false);
  /** The settings wave has been read. */
  readonly ready: ReadonlySignal<boolean> = this.readySignal;
  private wave: OpenWave | null = null;
  private readonly off: Unsubscribe[] = [];
  private watching: Unsubscribe | null = null;
  private disposed = false;

  constructor(
    private readonly client: Pick<WaveClient, "openWave" | "address">,
    /** Gives the settings wave back; where it is shared, it is released. */
    private readonly close: (wave: OpenWave) => void = (wave) => wave.close(),
  ) {}

  async start(): Promise<void> {
    const address = this.client.address;
    if (address === null || this.wave !== null) {
      return;
    }
    let wave: OpenWave;
    try {
      wave = await this.client.openWave(settingsWaveId(address.address));
    } catch (error) {
      // Closed before it was open: the store was disposed, or the person
      // signed out meanwhile, which closes every wave. Nothing failed.
      if (this.disposed || (error instanceof WaveFailedError && error.closed)) {
        return;
      }
      throw error;
    }
    if (this.disposed) {
      this.close(wave);
      return;
    }
    this.wave = wave;
    const watch = (): void => {
      this.watching?.();
      this.watching = wave.view.userData()?.events.on("operation", () => this.read()) ?? null;
    };
    this.off.push(
      wave.view.events.on("waveletAdded", () => {
        watch();
        this.read();
      }),
    );
    watch();
    this.read();
  }

  private read(): void {
    const view = this.wave?.userDataDocument(ENSEMBLES_DOCUMENT) ?? null;
    this.listSignal.value = view === null ? [] : readEnsembles(view);
    this.builtinsSignal.value = readBuiltins(view);
    this.readySignal.value = true;
  }

  private edit(change: (doc: MutableDocument) => void): void {
    if (this.wave === null) {
      throw new Error("the ensembles are not loaded");
    }
    this.wave.editUserDataDocument(ENSEMBLES_DOCUMENT, change);
    this.read();
  }

  /** Adds or changes an ensemble; of a built-in, what the user chose for it. */
  save(ensemble: Ensemble): void {
    this.edit((doc) => (ensemble.kind === undefined ? writeEnsemble(doc, ensemble) : writeBuiltin(doc, ensemble)));
  }

  remove(id: number): void {
    this.edit((doc) => deleteEnsemble(doc, id));
  }

  dispose(): void {
    this.disposed = true;
    this.off.forEach((off) => off());
    this.watching?.();
    if (this.wave !== null) {
      this.close(this.wave);
    }
    this.wave = null;
  }
}

/**
 * The ensembles of the client's user over the shared settings wave, so
 * that several stores (the list of waves, the agenda) can live at once.
 */
export function sharedEnsembleStore(client: WaveClient): EnsembleStore {
  const waves = sharedWaves(client);
  const opener = {
    get address() {
      return client.address;
    },
    openWave: (waveId: Parameters<WaveClient["openWave"]>[0]) =>
      waves.open(typeof waveId === "string" ? waveId : waveId.serialise()),
  };
  return new EnsembleStore(opener, (wave) => waves.release(wave));
}

// The planner's entry point: the items of one account, kept in step with
// their waves through the app's one signed-in `WaveClient`.
//
//   const planner = new PlannerSync(client, address);
//   const off = planner.subscribe((change) => ...);
//   planner.start();
//   planner.items();                          every item, as last read
//   await planner.create({ title: "Dinner", start: "2026-11-27T18:00" });
//   await planner.update(id, { duration: 60, location: { text: "Cafe X" } });
//   await planner.remove(id);
//   const open = await planner.open(id);      live: text, comments, people
//   open.close();
//   planner.stop();
//
// How it works:
//
// - Every item is a wave (itemWave.ts says what is where in it). Nothing is
//   kept outside the waves: no browser store, no offline copy. The list here
//   is only what was last read, held in memory.
// - A search for the `planator` data document lists the waves that are
//   items (and one for the old info line, for servers whose search does not
//   know data documents). Each wave that is new or changed since it was last
//   read is fetched (`/fetch/`, which opens nothing: its root wavelet and
//   the account's own user-data wavelet) and read.
// - `/search/changes` says when to search again, so changes made elsewhere
//   arrive within a moment. `refresh()` does a round at once.
// - A change (update, remove) opens the item's wave, writes, waits for the
//   server and lets the wave go again. The list shows the change at once.
// - `open(id)` holds the wave open for an editor: the item follows the wave
//   live, the text is edited in the wave itself (`text()`), comments and
//   people come with it. Several opens of one item share the wave.
//
// Promises: `create` resolves when the item exists here (its wave is made
// and written, the item is in the list); `update` when the change is written
// into the wave; `remove` when the server has taken it. `whenSaved()`
// resolves when the server has everything. What fails later is told as a
// `problem` and the item is read again.
//
// Plain TypeScript: no signals, no components. `subscribe` is the one way
// out; a signal store wraps it. Item objects are never changed after they
// were handed out: a change gives a new object.
//
// Known limits:
// - An item moved in the notes tree on another device (parent, order) shows
//   here when its wave is next read: the search tells of changes to what a
//   wave shares, not to an account's own data of it.
// - The search index runs a moment behind. An item made here is in the list
//   at once; on another device it appears with the next search.
import type { OpenWave, WaveClient } from "../../client";
import { ParticipantId, WaveId, WaveletId } from "../../model/id";
import { CONVERSATION_ROOT_WAVELET } from "../../model/id/constants";
import { buildUserDataWaveletId } from "../../model/id/util";
import { AuthError } from "../../net";
import { deviceZone } from "../model/dates";
import { newItem, setField, type Field, type Item } from "../model/item";
import { ITEM_SEARCH, LEGACY_SEARCH } from "./card";
import { PRIVATE, SHARED, type ItemPatch, type StoredField } from "./fields";
import { ItemWave, type Comment, type LiveText } from "./itemWave";
import { fetchedSource, readItem } from "./read";
import { ownWaves, type WaveHolder } from "./waves";

export interface PlannerOptions {
  // Opens and closes waves; default: `ownWaves(client)`. Hand in the app's
  // own when other views show the same waves (waves.ts).
  waves?: WaveHolder;
  // Addresses that are on waves without being people of an item, such as a
  // robot. Default: none.
  ignoreAddresses?: readonly string[];
  // Follow `/search/changes` and search again when it says so. Default
  // true; with false the owner calls `refresh()` itself.
  watch?: boolean;
  // Waves read at a time in a round. Default 6.
  concurrency?: number;
  now?: () => number;
}

export interface PlannerStatus {
  // idle: not started. loading: the first round runs. ready: the list is
  // whole. stopped: over (stop(), or the session ended).
  phase: "idle" | "loading" | "ready" | "stopped";
  // the connection to the server is up
  online: boolean;
  // changes on their way into a wave
  pending: number;
  // waves read and to read in the round that runs, for a progress line
  loaded: number;
  total: number;
  // why the last round failed; null after one that worked
  error: string | null;
}

export type PlannerChange =
  // items that are new or changed, as they are now, and ids that are gone
  | { kind: "items"; changed: Item[]; removed: string[] }
  | { kind: "status"; status: PlannerStatus }
  // something could not be done; `text` is for the user
  | { kind: "problem"; text: string; itemId?: string };

export type PlannerListener = (change: PlannerChange) => void;

// what a new item may start with
export type NewItem = Partial<Pick<Item, Field>>;

// An item with its wave held open. Everything reads the wave as it is at
// the moment of the call.
export interface OpenItem {
  readonly id: string;
  readonly waveId: string;
  // the open wave, for anything not covered here; null while it is being
  // opened again after its channel broke
  wave(): OpenWave | null;
  // the item now; undefined once it is gone (removed, or taken off the wave)
  item(): Item | undefined;
  // the root blip as the blip editor's document; null while the wave is
  // being opened again. Ask again after every `subscribe` call that says
  // `reopened`.
  text(): LiveText | null;
  // call after typing into text(): the wave's title follows the first line
  typed(): void;
  // the blips under the item, without the info line
  comments(): Comment[];
  comment(text: string): void;
  // everyone on the wave
  people(): string[];
  // the wave reference attachments are uploaded and fetched with
  attachmentRef(): string | null;
  // told after anything in the wave changed, here or elsewhere
  subscribe(listener: (event: { reopened: boolean }) => void): () => void;
  close(): void;
}

interface Held {
  waveId: string;
  wave: OpenWave | null;
  itemWave: ItemWave | null;
  uses: number;
  // counts the times the last use ended: a wave taken up again while it
  // waited to be let go is not let go by the earlier wait
  idle: number;
  listeners: Set<(event: { reopened: boolean }) => void>;
  // the wait before the wave is opened again after its channel broke
  reopen: ReturnType<typeof setTimeout> | null;
  // the wave is being opened again right now
  opening: boolean;
  // opens that failed in a row since the wave was last open
  tries: number;
  // this account left the wave: it is not opened again
  gone: boolean;
}

const PAGE = 100;
const CHANGES_WAIT_SECONDS = 25;
// A broken wave is opened again after this long, then twice as long after
// every failure, up to the longest wait, for as long as it is in use.
const REOPEN_AFTER_MS = 1500;
const REOPEN_LONGEST_MS = 30_000;

const json = (v: unknown) => JSON.stringify(v ?? null);
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export class PlannerSync {
  private readonly waves: WaveHolder;
  private readonly ignore: ReadonlySet<string>;
  private readonly now: () => number;
  private readonly concurrency: number;
  private readonly watch: boolean;

  private readonly byId = new Map<string, Item>();
  private readonly byWave = new Map<string, string>();
  private list: readonly Item[] | null = null;
  // the wave's last change as the search reported it when it was last read
  private readonly seen = new Map<string, string>();
  // made or taken in here, and not yet listed by a search
  private readonly fresh = new Set<string>();
  private readonly held = new Map<string, Held>();
  private readonly holding = new Map<string, Promise<Held>>();
  // changes on their way, by wave: one after the other
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly busy = new Map<string, number>();
  // waves this account is leaving: their items are gone from the list already
  private readonly leaving = new Set<string>();
  private readonly listeners = new Set<PlannerListener>();
  private offs: (() => void)[] = [];
  private state: PlannerStatus = {
    phase: "idle",
    online: false,
    pending: 0,
    loaded: 0,
    total: 0,
    error: null,
  };
  private round: Promise<void> | null = null;
  private again = false;
  private soon: ReturnType<typeof setTimeout> | null = null;
  private watching = 0;

  constructor(
    private readonly client: WaveClient,
    // the signed-in account, as `client.address` has it
    readonly address: string,
    options: PlannerOptions = {},
  ) {
    this.waves = options.waves ?? ownWaves(client);
    this.ignore = new Set(options.ignoreAddresses ?? []);
    this.now = options.now ?? Date.now;
    this.concurrency = Math.max(1, options.concurrency ?? 6);
    this.watch = options.watch ?? true;
  }

  // ---- reading ----

  status(): PlannerStatus {
    return this.state;
  }

  // every item, in no order. the same array until something changes
  items(): readonly Item[] {
    return (this.list ??= [...this.byId.values()]);
  }

  item(id: string): Item | undefined {
    return this.byId.get(id);
  }

  itemOfWave(waveId: string): Item | undefined {
    const id = this.byWave.get(waveId);
    return id === undefined ? undefined : this.byId.get(id);
  }

  subscribe(listener: PlannerListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(change: PlannerChange) {
    for (const listener of [...this.listeners]) {
      try {
        listener(change);
      } catch (error) {
        // a listener's trouble is not the planner's
        queueMicrotask(() => {
          throw error;
        });
      }
    }
  }

  private setStatus(patch: Partial<PlannerStatus>) {
    const next = { ...this.state, ...patch };
    if (json(next) === json(this.state)) return;
    this.state = next;
    this.emit({ kind: "status", status: next });
  }

  private problem(text: string, itemId?: string) {
    this.emit(itemId === undefined ? { kind: "problem", text } : { kind: "problem", text, itemId });
  }

  // ---- the list ----

  private put(item: Item): boolean {
    if (item.waveId === undefined) return false;
    const other = this.byWave.get(item.waveId);
    if (other !== undefined && other !== item.id) this.dropId(other);
    const same = this.byId.get(item.id);
    if (same && same.waveId !== item.waveId) {
      // two waves say they are the same item: the one read first stays
      return false;
    }
    if (same && json(same) === json(item)) return false;
    this.byId.set(item.id, item);
    this.byWave.set(item.waveId, item.id);
    this.list = null;
    return true;
  }

  private dropId(id: string): boolean {
    const item = this.byId.get(id);
    if (!item) return false;
    this.byId.delete(id);
    if (item.waveId !== undefined && this.byWave.get(item.waveId) === id)
      this.byWave.delete(item.waveId);
    this.list = null;
    return true;
  }

  private putAndTell(item: Item) {
    if (this.put(item)) this.emit({ kind: "items", changed: [item], removed: [] });
  }

  private dropWave(waveId: string) {
    const id = this.byWave.get(waveId);
    if (id !== undefined && this.dropId(id))
      this.emit({ kind: "items", changed: [], removed: [id] });
  }

  // ---- start and stop ----

  start() {
    if (this.state.phase !== "idle") return;
    this.offs.push(
      this.client.events.on("connection", () => {
        const online = this.client.connectionState === "connected";
        const back = online && !this.state.online;
        this.setStatus({ online });
        if (back) this.refreshSoon();
      }),
      this.client.events.on("signedOut", () => this.stop()),
    );
    this.setStatus({ phase: "loading", online: this.client.connectionState === "connected" });
    void this.refresh();
    if (this.watch) void this.watchChanges(++this.watching);
  }

  // lets everything go. the object is not used again
  stop() {
    if (this.state.phase === "stopped") return;
    this.watching++;
    for (const off of this.offs) off();
    this.offs = [];
    if (this.soon) clearTimeout(this.soon);
    this.soon = null;
    for (const held of this.held.values()) this.letGo(held);
    this.held.clear();
    this.setStatus({ phase: "stopped", pending: 0 });
  }

  private get stopped() {
    return this.state.phase === "stopped";
  }

  // ---- rounds ----

  // one round now: search, read what changed. resolves when it is done
  refresh(): Promise<void> {
    if (this.stopped || this.state.phase === "idle") return Promise.resolve();
    if (this.round) {
      this.again = true;
      return this.round;
    }
    this.round = this.once()
      .then(
        () => this.setStatus({ phase: "ready", error: null, loaded: 0, total: 0 }),
        (error) => this.setStatus({ error: message(error), loaded: 0, total: 0 }),
      )
      .finally(() => {
        this.round = null;
        if (this.again) {
          this.again = false;
          this.refreshSoon();
        }
      });
    return this.round;
  }

  private refreshSoon(wait = 300) {
    if (this.soon || this.stopped) return;
    this.soon = setTimeout(() => {
      this.soon = null;
      void this.refresh();
    }, wait);
  }

  // the waves that are items, with the time each last changed
  private async listWaves(): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    for (const query of [ITEM_SEARCH, LEGACY_SEARCH]) {
      for (let index = 0; ; index += PAGE) {
        const answer = await this.client.search(query, index, PAGE);
        for (const d of answer.digests) out.set(d.waveId, String(d.lastModified));
        if (answer.digests.length < PAGE) break;
      }
    }
    return out;
  }

  private async once() {
    // a held wave that is not open is opened again now, not after its wait
    for (const held of [...this.held.values()]) this.reopen(held);
    const listed = await this.listWaves();
    if (this.stopped) return;
    const jobs: [string, string][] = [];
    for (const [waveId, stamp] of listed) {
      this.fresh.delete(waveId);
      // an open wave is followed live
      if (this.held.has(waveId)) this.seen.set(waveId, stamp);
      else if (this.seen.get(waveId) !== stamp) jobs.push([waveId, stamp]);
    }
    // not listed any more: left on another device, or taken off the wave
    const removed: string[] = [];
    for (const [waveId, id] of [...this.byWave]) {
      if (listed.has(waveId) || this.fresh.has(waveId) || this.held.has(waveId)) continue;
      if (this.busy.has(waveId)) continue;
      if (this.dropId(id)) removed.push(id);
    }
    for (const waveId of [...this.seen.keys()]) if (!listed.has(waveId)) this.seen.delete(waveId);
    if (removed.length > 0) this.emit({ kind: "items", changed: [], removed });

    this.setStatus({ loaded: 0, total: jobs.length });
    let next = 0;
    let failed: unknown = null;
    const worker = async () => {
      while (next < jobs.length && !this.stopped) {
        const [waveId, stamp] = jobs[next++]!;
        try {
          await this.load(waveId, stamp);
        } catch (error) {
          failed = error;
        }
        this.setStatus({ loaded: this.state.loaded + 1 });
      }
    };
    await Promise.all(Array.from({ length: Math.min(this.concurrency, jobs.length) }, worker));
    if (failed !== null) throw failed;
  }

  // reads one wave without opening it. null when it is not an item of this account
  private async load(waveId: string, stamp?: string): Promise<Item | null> {
    const id = WaveId.deserialise(waveId);
    // what the account may not see, or what is not there, is refused
    const fetch = (wavelet: WaveletId) =>
      this.client.api.fetchWavelet(id, wavelet).catch((error: unknown) => {
        if (error instanceof AuthError && error.kind === "forbidden") return null;
        throw error;
      });
    const [root, own] = await Promise.all([
      fetch(WaveletId.of(id.domain, CONVERSATION_ROOT_WAVELET)),
      fetch(buildUserDataWaveletId(ParticipantId.of(this.address))),
    ]);
    const source = root ? fetchedSource(root, own, id, this.address) : null;
    const item = source ? (readItem(source, this.ignore)?.item ?? null) : null;
    if (this.stopped) return item;
    // a wave that is open, or being written to, is ahead of what was fetched
    if (this.held.has(waveId) || this.busy.has(waveId)) return item;
    if (stamp !== undefined) this.seen.set(waveId, stamp);
    if (item) this.putAndTell(item);
    else this.dropWave(waveId);
    return item;
  }

  // the item of a wave that may not be in the list yet (a link to it was
  // followed). null when the wave is not an item this account is on
  async adopt(waveId: string): Promise<Item | null> {
    const known = this.itemOfWave(waveId);
    if (known) return known;
    const item = await this.load(waveId);
    if (item && this.itemOfWave(waveId)) this.fresh.add(waveId);
    return this.itemOfWave(waveId) ?? null;
  }

  // the server says when this account's waves may have changed
  private async watchChanges(run: number) {
    let since: string | null = null;
    let failures = 0;
    while (run === this.watching) {
      try {
        const query: string =
          since === null
            ? ""
            : `?since=${encodeURIComponent(since)}&timeout=${CHANGES_WAIT_SECONDS}`;
        const response = await this.client.api.transport.request(`/search/changes${query}`);
        if (run !== this.watching) return;
        if (response.status !== 200) throw new Error(`status ${response.status}`);
        const body = JSON.parse(response.text) as { generation?: unknown; changed?: unknown };
        const generation: string | null =
          typeof body.generation === "string" ? body.generation : since;
        if (since !== null && generation !== since) this.refreshSoon();
        if (generation === since && body.changed !== false) throw new Error("no generation");
        since = generation;
        failures = 0;
      } catch {
        if (run !== this.watching) return;
        failures++;
        await new Promise((r) => setTimeout(r, Math.min(60_000, 1000 * 2 ** failures)));
      }
    }
  }

  // ---- open waves ----

  private hold(waveId: string, make?: () => Promise<OpenWave>): Promise<Held> {
    const have = this.held.get(waveId);
    if (have) {
      have.uses++;
      return Promise.resolve(have);
    }
    const pending = this.holding.get(waveId);
    if (pending) return pending.then((held) => (held.uses++, held));
    const work = (async () => {
      const wave = await (make ? make() : this.waves.open(waveId));
      const held: Held = {
        waveId,
        wave: null,
        itemWave: null,
        uses: 1,
        idle: 0,
        listeners: new Set(),
        reopen: null,
        opening: false,
        tries: 0,
        gone: false,
      };
      this.attach(held, wave, make === undefined);
      this.held.set(waveId, held);
      return held;
    })().finally(() => this.holding.delete(waveId));
    this.holding.set(waveId, work);
    return work;
  }

  private attach(held: Held, wave: OpenWave, start: boolean) {
    const itemWave: ItemWave = new ItemWave(wave, this.address, {
      ignore: this.ignore,
      now: this.now,
      changed: () => held.itemWave === itemWave && this.waveChanged(held, false),
      failed: () => held.itemWave === itemWave && this.waveFailed(held),
    });
    held.wave = wave;
    held.itemWave = itemWave;
    // closed by someone else: opened again while it is in use
    const off = wave.events.on("closed", () => {
      off();
      if (held.itemWave === itemWave && !itemWave.closed) this.waveFailed(held);
    });
    if (start) itemWave.start();
  }

  private waveChanged(held: Held, reopened: boolean) {
    const itemWave = held.itemWave;
    if (!itemWave || this.held.get(held.waveId) !== held) return;
    const item = this.leaving.has(held.waveId) ? null : itemWave.read();
    if (item) this.putAndTell(item);
    else if (!this.busy.has(held.waveId) || itemWave.left) this.dropWave(held.waveId);
    for (const listener of [...held.listeners]) listener({ reopened });
  }

  private waveFailed(held: Held) {
    if (this.held.get(held.waveId) !== held || this.stopped) return;
    const itemWave = held.itemWave;
    const wave = held.wave;
    held.itemWave = null;
    held.wave = null;
    itemWave?.close();
    if (wave) this.waves.release(wave);
    if (itemWave?.left) {
      held.gone = true;
      return;
    }
    for (const listener of [...held.listeners]) listener({ reopened: false });
    this.reopenLater(held);
  }

  private reopenLater(held: Held) {
    if (held.reopen || held.opening) return;
    const wait = Math.min(REOPEN_LONGEST_MS, REOPEN_AFTER_MS * 2 ** held.tries);
    held.reopen = setTimeout(() => {
      held.reopen = null;
      this.reopen(held);
    }, wait);
  }

  // Opens a held wave again when it is not open. A failure is tried again
  // later, for as long as the wave is held: letGo() ends it.
  private reopen(held: Held) {
    if (this.held.get(held.waveId) !== held || this.stopped) return;
    if (held.wave || held.opening || held.gone) return;
    if (held.reopen) clearTimeout(held.reopen);
    held.reopen = null;
    held.opening = true;
    this.waves.open(held.waveId).then(
      (again) => {
        held.opening = false;
        if (this.held.get(held.waveId) !== held || this.stopped) return this.waves.release(again);
        held.tries = 0;
        this.attach(held, again, true);
        this.waveChanged(held, true);
      },
      () => {
        held.opening = false;
        if (this.held.get(held.waveId) !== held || this.stopped) return;
        // told once, not after every try
        if (held.tries++ === 0)
          this.problem("An item could not be opened again", this.byWave.get(held.waveId));
        this.seen.delete(held.waveId);
        this.reopenLater(held);
      },
    );
  }

  private letGo(held: Held) {
    if (held.reopen) clearTimeout(held.reopen);
    held.reopen = null;
    held.itemWave?.close();
    if (held.wave) this.waves.release(held.wave);
    held.itemWave = null;
    held.wave = null;
    held.listeners.clear();
  }

  // one use less; after the last, the wave is let go once the server has
  // everything written into it
  private unhold(held: Held) {
    if (--held.uses > 0) return;
    const itemWave = held.itemWave;
    const idle = ++held.idle;
    const done = () => {
      if (held.uses > 0 || held.idle !== idle || this.held.get(held.waveId) !== held) return;
      this.held.delete(held.waveId);
      this.letGo(held);
    };
    if (!itemWave || itemWave.left) done();
    else void itemWave.settle().then(done, done);
  }

  // holds an item's wave open, for an editor. close() the result
  async open(id: string): Promise<OpenItem> {
    const waveId = this.need(id).waveId!;
    const held = await this.hold(waveId);
    this.waveChanged(held, false);
    let closed = false;
    const mine = new Set<(event: { reopened: boolean }) => void>();
    return {
      id,
      waveId,
      wave: () => held.wave,
      item: () => this.itemOfWave(waveId),
      text: () => held.itemWave?.liveText() ?? null,
      typed: () => held.itemWave?.typed(),
      comments: () => held.itemWave?.comments() ?? [],
      comment: (text) => held.itemWave?.comment(text),
      people: () => held.itemWave?.people() ?? [],
      attachmentRef: () => held.itemWave?.ref() ?? null,
      subscribe: (listener) => {
        if (closed) return () => {};
        mine.add(listener);
        held.listeners.add(listener);
        return () => {
          mine.delete(listener);
          held.listeners.delete(listener);
        };
      },
      close: () => {
        if (closed) return;
        closed = true;
        for (const listener of mine) held.listeners.delete(listener);
        this.unhold(held);
      },
    };
  }

  // ---- changes ----

  private need(id: string): Item {
    const item = this.byId.get(id);
    if (!item || item.waveId === undefined) throw new Error(`no item ${id}`);
    if (this.stopped) throw new Error("the planner was stopped");
    return item;
  }

  // one change after the other per wave
  private queue<T>(waveId: string, work: () => Promise<T>): Promise<T> {
    this.busy.set(waveId, (this.busy.get(waveId) ?? 0) + 1);
    this.setStatus({ pending: this.state.pending + 1 });
    const before = this.queues.get(waveId) ?? Promise.resolve();
    const run = before.then(work, work).finally(() => {
      const left = (this.busy.get(waveId) ?? 1) - 1;
      if (left > 0) this.busy.set(waveId, left);
      else this.busy.delete(waveId);
      if (this.queues.get(waveId) === run) this.queues.delete(waveId);
      if (!this.stopped) this.setStatus({ pending: Math.max(0, this.state.pending - 1) });
    });
    this.queues.set(waveId, run);
    return run;
  }

  // a new item, in a wave of its own
  async create(fields: NewItem = {}): Promise<Item> {
    if (this.stopped) throw new Error("the planner was stopped");
    const draft = newItem(fields, this.now());
    this.setStatus({ pending: this.state.pending + 1 });
    try {
      const wave = await this.waves.create();
      const waveId = wave.waveId.serialise();
      const held = await this.hold(waveId, () => Promise.resolve(wave));
      try {
        this.fresh.add(waveId);
        held.itemWave!.init(draft);
        held.itemWave!.start();
        const item = held.itemWave!.read();
        if (!item) throw new Error("the new wave is not an item");
        this.putAndTell(item);
        return item;
      } finally {
        this.unhold(held);
      }
    } finally {
      if (!this.stopped) this.setStatus({ pending: Math.max(0, this.state.pending - 1) });
    }
  }

  // Makes an item of a wave that is a conversation: it then shows in the
  // notes, and with a date in the calendar. The wave stays what it was
  // for everyone on it. A wave that is an item already is returned as is.
  convert(waveId: string): Promise<Item> {
    if (this.stopped) return Promise.reject(new Error("the planner was stopped"));
    const known = this.itemOfWave(waveId);
    if (known) return Promise.resolve(known);
    const id = newItem({}, this.now()).id;
    return this.queue(waveId, async () => {
      const held = await this.hold(waveId);
      try {
        if (!held.itemWave) throw new Error("the wave is being opened again");
        held.itemWave.adopt(id);
        const item = held.itemWave.read();
        if (!item) throw new Error("the wave is not one this account can make an item of");
        this.fresh.add(waveId);
        this.putAndTell(item);
        return item;
      } finally {
        this.unhold(held);
      }
    });
  }

  // Changes fields of an item; a field given as undefined is cleared. The
  // text is not a field: open() the item and edit text().
  update(id: string, patch: ItemPatch): Promise<Item> {
    const before = this.need(id);
    const waveId = before.waveId!;
    // at once, as it will be
    const now = this.now();
    const shown: Item = { ...before, times: { ...before.times } };
    for (const k of [...SHARED, ...PRIVATE] as StoredField[])
      if (k in patch) setField(shown, k, patch[k] as never, now);
    if (shown.start && !shown.tz) setField(shown, "tz", deviceZone(), now);
    this.putAndTell(shown);
    return this.queue(waveId, async () => {
      const held = await this.hold(waveId);
      try {
        if (!held.itemWave) throw new Error("the item's wave is being opened again");
        held.itemWave.update(patch);
        const item = held.itemWave.read();
        if (!item) throw new Error("the wave is not an item of this account");
        this.putAndTell(item);
        return item;
      } finally {
        this.unhold(held);
      }
    }).catch((error: unknown) => {
      this.failedChange(waveId, id, "A change could not be saved", error);
      throw error;
    });
  }

  // Removes an item: this account leaves its wave. It goes from all of the
  // account's devices and stays for whoever else is on the wave. What sat
  // under it in the notes tree moves up to where it sat.
  remove(id: string): Promise<void> {
    const item = this.need(id);
    const waveId = item.waveId!;
    const moved = this.items()
      .filter((child) => child.parent === id)
      .map((child) => this.update(child.id, { parent: item.parent }).catch(() => undefined));
    this.leaving.add(waveId);
    this.dropWave(waveId);
    return this.queue(waveId, async () => {
      await Promise.all(moved);
      const held = await this.hold(waveId);
      try {
        if (!held.itemWave) throw new Error("the item's wave is being opened again");
        if (!(await held.itemWave.leave())) throw new Error("the server did not take it");
        this.seen.delete(waveId);
        this.fresh.delete(waveId);
      } finally {
        this.unhold(held);
      }
    }).catch((error: unknown) => {
      this.leaving.delete(waveId);
      this.failedChange(waveId, id, "An item could not be removed", error);
      throw error;
    });
  }

  private failedChange(waveId: string, id: string, text: string, error: unknown) {
    if (this.stopped) return;
    this.problem(`${text} (${message(error)})`, id);
    // as the server has it
    this.seen.delete(waveId);
    void this.load(waveId).catch(() => undefined);
  }

  // resolves when the server has every change made so far
  async whenSaved(): Promise<void> {
    for (let i = 0; i < 8; i++) {
      await Promise.allSettled([...this.queues.values(), ...this.holding.values()]);
      const open = [...this.held.values()];
      await Promise.allSettled(open.map((held) => held.itemWave?.settle()));
      if (this.queues.size === 0 && this.holding.size === 0) break;
    }
  }
}

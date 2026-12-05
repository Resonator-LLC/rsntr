// The planner's items as signals: a store over `PlannerSync` for the views.
//
// One `PlannerSync` lives per session (`load`, `clear`). The store adds what
// the sync leaves to its owner: the homes of the notes tree ("Scheduled",
// "Map"), the rule that a dated item with no place gets the "Scheduled"
// note, moving an item in the tree, and new items that go again when
// nothing was written into them.
import { type ReadonlySignal, type Signal, computed, signal } from "@preact/signals";

import type { WaveClient } from "../../client";
import { isEmpty, type Item, type Role } from "../model/item";
import { adrift, buildTree, homeOf, place, placeBetween, siblings, type Node } from "../model/tree";
import type { ItemPatch } from "../sync/fields";
import { PlannerSync, type NewItem, type OpenItem, type PlannerOptions, type PlannerStatus } from "../sync/planner";
import type { WaveHolder } from "../sync/waves";

/** The part of `PlannerSync` the store uses; tests hand in a stand-in. */
export type PlannerSource = Pick<
  PlannerSync,
  | "start"
  | "stop"
  | "status"
  | "subscribe"
  | "items"
  | "item"
  | "itemOfWave"
  | "refresh"
  | "adopt"
  | "convert"
  | "create"
  | "update"
  | "remove"
  | "whenSaved"
  | "open"
>;

export interface PlannerStoreOptions {
  readonly client: WaveClient;
  /** Opens and closes waves; the application's shared holder. */
  readonly waves: WaveHolder;
  /** Something could not be done; the text is for the user. */
  readonly onProblem?: (text: string) => void;
  /** Makes the sync of a session; the default is a `PlannerSync`. */
  readonly makeSync?: (address: string, options: PlannerOptions) => PlannerSource;
}

/** The titles the home notes are made with. */
export const HOME_TITLES: Record<Role, string> = { map: "Map", scheduled: "Scheduled" };

const IDLE: PlannerStatus = { phase: "idle", online: false, pending: 0, loaded: 0, total: 0, error: null };
const NONE: readonly Item[] = [];

export class PlannerStore {
  // everything read, folders too
  private readonly allSignal: Signal<readonly Item[]> = signal(NONE);
  private readonly itemsSignal: ReadonlySignal<readonly Item[]> = computed(() => {
    const all = this.allSignal.value;
    return all.some((item) => item.folder) ? all.filter((item) => !item.folder) : all;
  });
  private readonly statusSignal: Signal<PlannerStatus> = signal(IDLE);
  private readonly draftsSignal: Signal<ReadonlySet<string>> = signal(new Set<string>());

  /** Every item but the folders, as last read. The same array until something changes. */
  readonly items: ReadonlySignal<readonly Item[]> = this.itemsSignal;
  /** The folders of the Files projection: the items marked `folder`. */
  readonly folders: ReadonlySignal<readonly Item[]> = computed(() =>
    this.allSignal.value.filter((item) => item.folder),
  );
  /** The tree of folders (`model/tree.ts`). */
  readonly folderTree: ReadonlySignal<Node[]> = computed(() => buildTree([...this.folders.value]));
  /** Phase, connection, changes on their way, progress, last error. */
  readonly status: ReadonlySignal<PlannerStatus> = this.statusSignal;
  /** The list is whole: the first round of the session is done. */
  readonly ready: ReadonlySignal<boolean> = computed(() => this.statusSignal.value.phase === "ready");
  /** The items by id. */
  readonly byId: ReadonlySignal<ReadonlyMap<string, Item>> = computed(
    () => new Map(this.itemsSignal.value.map((item) => [item.id, item])),
  );
  /** The notes tree (`model/tree.ts`). */
  readonly tree: ReadonlySignal<Node[]> = computed(() => buildTree([...this.itemsSignal.value]));
  /** The ids of new items nothing was written into yet. */
  readonly drafts: ReadonlySignal<ReadonlySet<string>> = this.draftsSignal;

  private sync: PlannerSource | null = null;
  private off: (() => void) | null = null;
  private readonly homes = new Map<Role, Promise<Item>>();
  private address = "";
  // the items whose own changes are being marked read: id -> once more
  private readonly reading = new Map<string, { again: boolean; all: boolean }>();
  // the waves marked read as a whole in this session
  private readonly readOnce = new Set<string>();

  constructor(private readonly options: PlannerStoreOptions) {}

  // ---- the session ----

  /**
   * Starts reading the items of an account. `ignoreAddresses` are on waves
   * without being people of an item (an old robot).
   */
  load(address: string, ignoreAddresses: readonly string[] = []): void {
    this.clear();
    this.address = address;
    const options: PlannerOptions = { waves: this.options.waves, ignoreAddresses, watch: false };
    const sync = this.options.makeSync?.(address, options) ?? new PlannerSync(this.options.client, address, options);
    this.sync = sync;
    this.off = sync.subscribe((change) => {
      if (this.sync !== sync) {
        return;
      }
      if (change.kind === "items") {
        this.allSignal.value = sync.items();
        if (change.removed.length > 0) {
          this.forgetDrafts(change.removed);
        }
        this.tidy();
      } else if (change.kind === "status") {
        this.statusSignal.value = change.status;
        this.tidy();
      } else {
        this.options.onProblem?.(change.text);
      }
    });
    sync.start();
    this.statusSignal.value = sync.status();
    this.allSignal.value = sync.items();
  }

  /** Lets everything of the session go. */
  clear(): void {
    this.off?.();
    this.off = null;
    this.sync?.stop();
    this.sync = null;
    this.homes.clear();
    this.reading.clear();
    this.readOnce.clear();
    this.allSignal.value = NONE;
    this.statusSignal.value = IDLE;
    if (this.draftsSignal.peek().size > 0) {
      this.draftsSignal.value = new Set();
    }
  }

  /** Searches and reads again now (the changes feed calls this). */
  refresh(): Promise<void> {
    return this.sync?.refresh() ?? Promise.resolve();
  }

  /** Resolves when the server has every change made so far. */
  whenSaved(): Promise<void> {
    return this.sync?.whenSaved() ?? Promise.resolve();
  }

  // ---- reading ----

  item(id: string): Item | undefined {
    return this.sync?.item(id);
  }

  /** The item a wave is, if it is one of this account's. */
  itemOfWave(waveId: string): Item | undefined {
    return this.sync?.itemOfWave(waveId);
  }

  /** The item of a wave that may not be in the list yet; null if it is no item. */
  adopt(waveId: string): Promise<Item | null> {
    return this.sync?.adopt(waveId) ?? Promise.resolve(null);
  }

  /** Holds the item's wave open for an editor. `close()` the result. */
  open(id: string): Promise<OpenItem> {
    return this.run((sync) => sync.open(id));
  }

  // ---- changes ----

  private run<T>(work: (sync: PlannerSource) => Promise<T>): Promise<T> {
    const sync = this.sync;
    if (sync === null) {
      return Promise.reject(new Error("the planner is not loaded"));
    }
    let made: Promise<T>;
    try {
      made = work(sync);
    } catch (error) {
      made = Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
    // A caller may not wait: the failure was told as a problem already.
    made.catch(() => undefined);
    return made;
  }

  /** A new item in a wave of its own. Resolves when it is in the list. */
  /** Makes an item of a wave that is a conversation; see `PlannerSync.convert`. */
  convert(waveId: string): Promise<Item> {
    return this.run((sync) => sync.convert(waveId).then((item) => this.wrote(item)));
  }

  create(fields: NewItem = {}): Promise<Item> {
    return this.run((sync) => sync.create(fields).then((item) => this.wrote(item)));
  }

  /**
   * Marks an item's wave read, once the server has what was written.
   * What the account wrote itself is read: the text and the info line of
   * an item it made or changed. Otherwise its own items would be unread
   * waves. What others wrote under the item stays unread, unless `all`:
   * the item editor shows everything, and calls this with `all`.
   */
  read(id: string, all = false): void {
    const sync = this.sync;
    if (sync === null) {
      return;
    }
    const waiting = this.reading.get(id);
    if (waiting !== undefined) {
      this.reading.set(id, { again: true, all: waiting.all || all });
      return;
    }
    this.reading.set(id, { again: false, all: false });
    const work = async (): Promise<void> => {
      try {
        const open = await sync.open(id);
        try {
          await open.wave()?.whenSaved();
          const wave = open.wave();
          if (wave !== null && this.sync === sync) {
            const others = new Set(
              all
                ? []
                : open
                    .comments()
                    .filter((comment) => comment.author !== this.address)
                    .map((comment) => comment.id),
            );
            if (others.size === 0 && !this.readOnce.has(id)) {
              // also makes the account's read state for the wave, if there is none
              wave.markRead();
              this.readOnce.add(id);
            } else {
              // writes only what is unread, so asking again costs nothing
              for (const blip of wave.conversation()?.blipsDepthFirst() ?? []) {
                if (!others.has(blip.id)) {
                  wave.markBlipRead(blip.id);
                }
              }
            }
          }
        } finally {
          open.close();
        }
      } catch {
        // the item is gone, or its wave cannot be opened now: next time
      }
      const next = this.reading.get(id);
      this.reading.delete(id);
      if (next?.again && this.sync === sync) {
        this.read(id, next.all);
      }
    };
    void work();
  }

  private wrote(item: Item): Item {
    this.read(item.id);
    return item;
  }

  /** The note that is the home of a kind of items; made when first needed. */
  home(role: Role): Promise<Item> {
    const have = homeOf([...this.itemsSignal.peek()], role);
    if (have !== undefined) {
      return Promise.resolve(have);
    }
    const running = this.homes.get(role);
    if (running !== undefined) {
      return running;
    }
    // Noted before the item is made: making it tells of changes at once,
    // and whoever hears them must find the home on its way.
    const making = new Promise<Item>((resolve, reject) => {
      queueMicrotask(() => this.create({ title: HOME_TITLES[role], role }).then(resolve, reject));
    }).finally(() => this.homes.delete(role));
    making.catch(() => undefined);
    this.homes.set(role, making);
    return making;
  }

  /** A new item in the home of its kind: pinned on the map, or made on a day. */
  async createIn(role: Role, fields: NewItem = {}): Promise<Item> {
    const home = await this.home(role);
    return this.create({ ...fields, parent: home.id });
  }

  /**
   * A new item for the user to write into: like `create` (or `createIn`
   * with a role), and remembered as a draft. `leave(id)` removes it again
   * if nothing was written.
   */
  async draft(fields: NewItem = {}, role?: Role): Promise<Item> {
    const item = await (role === undefined ? this.create(fields) : this.createIn(role, fields));
    this.draftsSignal.value = new Set([...this.draftsSignal.peek(), item.id]);
    return item;
  }

  /**
   * The editor of an item closed. A draft nobody wrote anything into (no
   * text, place or people) is removed; any other is a draft no more.
   */
  leave(id: string): void {
    if (!this.draftsSignal.peek().has(id)) {
      return;
    }
    this.forgetDrafts([id]);
    const item = this.item(id);
    if (item !== undefined && isEmpty(item)) {
      void this.remove(id).catch(() => undefined);
    }
  }

  private forgetDrafts(ids: readonly string[]): void {
    const drafts = this.draftsSignal.peek();
    if (!ids.some((id) => drafts.has(id))) {
      return;
    }
    const next = new Set(drafts);
    for (const id of ids) {
      next.delete(id);
    }
    this.draftsSignal.value = next;
  }

  /**
   * Changes fields of an item; `undefined` clears one. Shows at once. The
   * text is not a field: `open(id)` and edit `text()`.
   */
  update(id: string, patch: ItemPatch): Promise<Item> {
    return this.run((sync) => sync.update(id, patch).then((item) => this.wrote(item)));
  }

  /**
   * Puts an item under another (or at the top: `undefined`), at a place
   * among what is there: index 0 is first, past the end is last.
   */
  moveTo(id: string, parent: string | undefined, index: number): Promise<Item> {
    // a folder has its place among folders, any other item among the others
    const among = this.item(id)?.folder ? this.folders.peek() : this.itemsSignal.peek();
    const others = siblings([...among], parent).filter((item) => item.id !== id);
    const at = Math.max(0, Math.min(index, others.length));
    const before = others[at - 1];
    const after = others[at];
    const order = placeBetween(before && place(before), after && place(after));
    return this.update(id, { parent, order });
  }

  /** Removes an item: the account leaves its wave. Shows at once. */
  remove(id: string): Promise<void> {
    return this.run((sync) => sync.remove(id));
  }

  // a dated item with no parent shows under "Scheduled": there has to be one
  private tidy(): void {
    if (this.statusSignal.peek().phase !== "ready" || this.homes.has("scheduled")) {
      return;
    }
    const items = [...this.itemsSignal.peek()];
    if (homeOf(items, "scheduled") !== undefined) {
      return;
    }
    const byId = new Map(items.map((item) => [item.id, item]));
    if (items.some((item) => item.role !== "scheduled" && adrift(byId, item))) {
      void this.home("scheduled").catch(() => undefined);
    }
  }
}

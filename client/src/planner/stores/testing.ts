// A stand-in for `PlannerSync` in unit tests of the stores and of planner
// views: items kept in memory, no waves. Not used by the application.
//
//   const sync = new FakeSync();
//   const { services } = testServices(PROJECTIONS, { plannerSync: () => sync });
//   await services.session.start();
//   sync.ready([newItem({ title: "Dinner" })]);
import { newItem, setField, type Field, type Item } from "../model/item";
import type { ItemPatch, StoredField } from "../sync/fields";
import type { NewItem, OpenItem, PlannerChange, PlannerListener, PlannerStatus } from "../sync/planner";
import type { PlannerSource } from "./plannerStore";

export class FakeSync implements PlannerSource {
  private list: readonly Item[] = [];
  private readonly listeners = new Set<PlannerListener>();
  private state: PlannerStatus = { phase: "idle", online: true, pending: 0, loaded: 0, total: 0, error: null };
  private clock = 1_800_000_000_000;
  /** What was called, in order: `create`, `update <id>`, `remove <id>`, `refresh`. */
  readonly calls: string[] = [];

  private emit(change: PlannerChange): void {
    for (const listener of [...this.listeners]) listener(change);
  }

  private setStatus(patch: Partial<PlannerStatus>): void {
    this.state = { ...this.state, ...patch };
    this.emit({ kind: "status", status: this.state });
  }

  private put(item: Item): void {
    this.list = [...this.list.filter((i) => i.id !== item.id), item];
    this.emit({ kind: "items", changed: [item], removed: [] });
  }

  /** The first round is done, with these items. */
  ready(items: readonly Item[] = []): void {
    this.list = items.map((item, n) => ({ waveId: `example.com/w+${item.id}${n}`, ...item }));
    this.emit({ kind: "items", changed: [...this.list], removed: [] });
    this.setStatus({ phase: "ready" });
  }

  /** Tells a problem, as a failed change would. */
  problem(text: string): void {
    this.emit({ kind: "problem", text });
  }

  start(): void {
    this.setStatus({ phase: "loading" });
  }
  stop(): void {
    this.setStatus({ phase: "stopped" });
  }
  status(): PlannerStatus {
    return this.state;
  }
  subscribe(listener: PlannerListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  items(): readonly Item[] {
    return this.list;
  }
  item(id: string): Item | undefined {
    return this.list.find((i) => i.id === id);
  }
  itemOfWave(waveId: string): Item | undefined {
    return this.list.find((i) => i.waveId === waveId);
  }
  async refresh(): Promise<void> {
    this.calls.push("refresh");
  }
  async adopt(waveId: string): Promise<Item | null> {
    return this.itemOfWave(waveId) ?? null;
  }
  async convert(waveId: string): Promise<Item> {
    const known = this.itemOfWave(waveId);
    if (known) return known;
    this.calls.push("convert");
    const item = newItem({}, ++this.clock);
    item.waveId = waveId;
    this.put(item);
    return item;
  }
  async create(fields: NewItem = {}): Promise<Item> {
    this.calls.push("create");
    // as the real one: it tells of its work before the item is there
    this.setStatus({ pending: this.state.pending + 1 });
    const item = newItem(fields, ++this.clock);
    item.waveId = `example.com/w+${item.id}`;
    this.put(item);
    this.setStatus({ pending: this.state.pending - 1 });
    return item;
  }
  async update(id: string, patch: ItemPatch): Promise<Item> {
    this.calls.push(`update ${id}`);
    const before = this.item(id);
    if (!before) throw new Error(`no item ${id}`);
    const next: Item = { ...before, times: { ...before.times } };
    for (const key of Object.keys(patch) as StoredField[]) {
      setField(next, key as Field, patch[key] as never, ++this.clock);
    }
    this.put(next);
    return next;
  }
  async remove(id: string): Promise<void> {
    this.calls.push(`remove ${id}`);
    if (!this.item(id)) throw new Error(`no item ${id}`);
    this.list = this.list.filter((i) => i.id !== id);
    this.emit({ kind: "items", changed: [], removed: [id] });
  }
  async whenSaved(): Promise<void> {}
  async open(id: string): Promise<OpenItem> {
    const item = this.item(id);
    if (!item?.waveId) throw new Error(`no item ${id}`);
    return {
      id,
      waveId: item.waveId,
      wave: () => null,
      item: () => this.item(id),
      text: () => null,
      typed: () => {},
      comments: () => [],
      comment: () => {},
      people: () => [],
      attachmentRef: () => null,
      subscribe: () => () => {},
      close: () => {},
    };
  }
}

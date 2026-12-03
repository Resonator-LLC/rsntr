// What the planner views remember that is not in the route and must
// outlive a switch of projection: the filter words, the folded notes, the
// folded sections of a view, how much the Calendar shows. Folds and the
// Calendar's span are kept in the browser.
import { type ReadonlySignal, type Signal, signal } from "@preact/signals";

/** The part of `localStorage` the planner uses. */
export type PlannerStorage = Pick<Storage, "getItem" | "setItem">;

const CLOSED_KEY = "resonator.planner.closed";
const FOLDED_KEY = "resonator.planner.folded";
const CALENDAR_SPAN_KEY = "resonator.planner.calendarSpan";

function readWord(storage: PlannerStorage | null, key: string): string | null {
  try {
    const value = storage?.getItem(key) ?? null;
    return value !== null && /^[a-z]{1,16}$/.test(value) ? value : null;
  } catch {
    return null;
  }
}

function readList(storage: PlannerStorage | null, key: string): Set<string> {
  try {
    const value = JSON.parse(storage?.getItem(key) ?? "[]") as unknown;
    return new Set(Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []);
  } catch {
    return new Set();
  }
}

/** Where a map looks: its centre and zoom. */
export interface MapPosition {
  readonly lat: number;
  readonly lon: number;
  readonly zoom: number;
}

export class PlannerUi {
  /** The words the planner views filter their items by. */
  readonly query: Signal<string> = signal("");

  /** Where the Map projection last looked; null before it was first moved. */
  readonly mapPosition: Signal<MapPosition | null> = signal(null);

  private readonly closedSignal: Signal<ReadonlySet<string>>;
  private readonly foldedSignal: Signal<ReadonlySet<string>>;
  private readonly calendarSpanSignal: Signal<string | null>;

  constructor(private readonly storage: PlannerStorage | null = null) {
    this.closedSignal = signal(readList(storage, CLOSED_KEY));
    this.foldedSignal = signal(readList(storage, FOLDED_KEY));
    this.calendarSpanSignal = signal(readWord(storage, CALENDAR_SPAN_KEY));
  }

  /**
   * How much the Calendar last showed ("week", "month"; the Calendar's own
   * words, it checks them), or null. `#~calendar` opens on it.
   */
  get calendarSpan(): ReadonlySignal<string | null> {
    return this.calendarSpanSignal;
  }

  /** Remembers how much the Calendar shows. */
  keepCalendarSpan(span: string): void {
    if (this.calendarSpanSignal.peek() === span) {
      return;
    }
    this.calendarSpanSignal.value = span;
    try {
      this.storage?.setItem(CALENDAR_SPAN_KEY, span);
    } catch {
      // No storage: it is forgotten with the page.
    }
  }

  /** The ids of notes whose children are folded away (the notes tree). */
  get closed(): ReadonlySignal<ReadonlySet<string>> {
    return this.closedSignal;
  }

  /** Folds the children of a note away, or shows them. */
  fold(id: string, closed: boolean): void {
    this.closedSignal.value = this.toggle(this.closedSignal.peek(), id, closed, CLOSED_KEY);
  }

  /**
   * The folded sections of views, by a name the view chooses
   * (`agenda.todos`).
   */
  get folded(): ReadonlySignal<ReadonlySet<string>> {
    return this.foldedSignal;
  }

  /** Folds a section of a view, or shows it. */
  foldSection(name: string, folded: boolean): void {
    this.foldedSignal.value = this.toggle(this.foldedSignal.peek(), name, folded, FOLDED_KEY);
  }

  private toggle(from: ReadonlySet<string>, id: string, on: boolean, key: string): ReadonlySet<string> {
    if (from.has(id) === on) {
      return from;
    }
    const next = new Set(from);
    if (on) {
      next.add(id);
    } else {
      next.delete(id);
    }
    try {
      this.storage?.setItem(key, JSON.stringify([...next]));
    } catch {
      // No storage: it is forgotten with the page.
    }
    return next;
  }
}

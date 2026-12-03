// What the Agenda lists, computed from the items. Pure.
import { changedAt, dates, matches, type Item } from "../../planner";

export interface Entry {
  readonly item: Item;
  /** The start as this device shows it. */
  readonly start: string;
  /** `HH:mm`, or "" for a whole day. */
  readonly time: string;
}

export interface Day {
  readonly day: string;
  readonly entries: readonly Entry[];
}

/** The dated items that match the words, by day, each day in the order of its times. */
export function agendaDays(items: readonly Item[], words: string, zone = dates.deviceZone()): Day[] {
  const byDay = new Map<string, Entry[]>();
  for (const item of items) {
    if (!item.start || !matches(item, words)) continue;
    const start = dates.shownStart(item.start, item.tz, zone);
    const day = dates.dayOf(start);
    const list = byDay.get(day) ?? [];
    list.push({ item, start, time: dates.timeOf(start) });
    byDay.set(day, list);
  }
  for (const list of byDay.values()) {
    list.sort((a, b) => a.start.localeCompare(b.start) || (a.item.id < b.item.id ? -1 : 1));
  }
  return [...byDay.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([day, entries]) => ({ day, entries }));
}

/**
 * Everything to be done: first what has no day of its own, last changed
 * first; then what has a day, soonest first.
 */
export function agendaTodos(items: readonly Item[], words: string): Item[] {
  const todos = items.filter((item) => item.todo && matches(item, words));
  const someTime = todos.filter((item) => !item.start).sort((a, b) => changedAt(b) - changedAt(a));
  const dated = todos
    .filter((item) => item.start)
    .sort((a, b) => (a.start ?? "").localeCompare(b.start ?? "") || (a.id < b.id ? -1 : 1));
  return [...someTime, ...dated];
}

/** The first thing of today that has a time and has not begun. */
export function nextToday(todays: readonly Entry[], clock: string): Entry | undefined {
  return todays.find((entry) => entry.time !== "" && entry.time >= clock);
}

/** "Nothing today", or "2 things today, next at 18:00: Dinner". */
export function todaySummary(todays: readonly Entry[], next: Entry | undefined): string {
  if (todays.length === 0) return "Nothing today";
  const count = `${todays.length} ${todays.length === 1 ? "thing" : "things"} today`;
  return next ? `${count}, next at ${next.time}: ${next.item.title || "Untitled"}` : count;
}

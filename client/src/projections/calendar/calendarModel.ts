// What the Calendar shows, computed from the route and the items. Pure.
//
// The route's path is `[span, day]`: `#~calendar/week/2026-12-03`. The day
// is the chosen day; the span shows the day, week, month or year it is in.
// "Week ahead" is seven days from a day on, whatever weekday it is; its
// path may name that first day too (`#~calendar/ahead/2026-12-05/2026-12-03`:
// the 5th chosen in the seven days from the 3rd), so a day can be chosen
// without the seven days moving.
// Days and times are as this device shows them (`dates.shownStart`).
import { dates, lanes, matches, type Item, type ItemPatch } from "../../planner";

export type Span = "day" | "week" | "ahead" | "month" | "year";

export const SPANS: readonly { readonly span: Span; readonly name: string }[] = [
  { span: "day", name: "Day" },
  { span: "week", name: "Week" },
  { span: "ahead", name: "Week ahead" },
  { span: "month", name: "Month" },
  { span: "year", name: "Year" },
];

export const DEFAULT_SPAN: Span = "month";

const DAY_MINUTES = 24 * 60;

export interface Place {
  readonly span: Span;
  readonly day: string;
  /** "Week ahead": the first of its seven days, when that is not the chosen day. */
  readonly from?: string;
}

/** Whether a word names a span. */
export const isSpan = (word: string | null | undefined): word is Span => SPANS.some((s) => s.span === word);

const isDay = (word: string | undefined): word is string =>
  word !== undefined && /^\d{4}-\d{2}-\d{2}$/.test(word) && dates.validWall(word);

/** How many days "Week ahead" shows. */
const AHEAD_DAYS = 7;

/**
 * The span and day of a route's path. A path with no span shows `usual`
 * (the span last looked at), or a month; a path with no day shows today.
 */
export function placeOf(path: readonly string[], today: string, usual: string | null = null): Place {
  const [first, second, third] = path;
  const span = isSpan(first) ? first : isSpan(usual) ? usual : DEFAULT_SPAN;
  const day = isDay(second) ? second : today;
  if (span === "ahead" && isDay(third) && third !== day) {
    const into = daysBetween(third, day);
    if (into > 0 && into < AHEAD_DAYS) return { span, day, from: third };
  }
  return { span, day };
}

export const pathOf = ({ span, day, from }: Place): string[] =>
  from !== undefined && from !== day ? [span, day, from] : [span, day];

/** The place after a day was chosen: the seven days ahead stay where they are. */
export function chosen(place: Place, day: string): Place {
  if (place.span !== "ahead") return { span: place.span, day };
  const from = place.from ?? place.day;
  const into = daysBetween(from, day);
  return into > 0 && into < AHEAD_DAYS ? { span: "ahead", day, from } : { span: "ahead", day };
}

/** One step back (-1) or on (1): a day, a week, a month or a year. */
export function step({ span, day, from }: Place, by: number): Place {
  if (span === "ahead") {
    const moved = { span, day: dates.addDays(day, AHEAD_DAYS * by) };
    return from === undefined ? moved : { ...moved, from: dates.addDays(from, AHEAD_DAYS * by) };
  }
  const next =
    span === "day"
      ? dates.addDays(day, by)
      : span === "week"
        ? dates.addDays(day, 7 * by)
        : span === "month"
          ? dates.addMonths(day, by)
          : dates.addMonths(day, 12 * by);
  return { span, day: next };
}

const yearOf = (day: string): number => Number(day.slice(0, 4));
const monthOf = (day: string): number => Number(day.slice(5, 7));

/** The days drawn as cells or columns. A year draws its months instead: none. */
export function shownDays({ span, day, from }: Place): string[] {
  if (span === "day") return [day];
  if (span === "week") return dates.daysFrom(dates.weekStart(day), 7);
  if (span === "ahead") return dates.daysFrom(from ?? day, AHEAD_DAYS);
  if (span === "month") return dates.monthGrid(yearOf(day), monthOf(day));
  return [];
}

/** The heading: "Thu 2026-12-03", "2026-11-30 to 2026-12-06", "December 2026", "2026". */
export function titleOf(place: Place): string {
  const { span, day } = place;
  if (span === "day") return dates.formatDay(day);
  if (span === "week" || span === "ahead") {
    const days = shownDays(place);
    return `${days[0]} to ${days[6]}`;
  }
  if (span === "month") return `${dates.MONTH_NAMES[monthOf(day) - 1]} ${yearOf(day)}`;
  return String(yearOf(day));
}

/** Whether a day is in the month the place shows (the others are dimmed). */
export const inMonth = (place: Place, day: string): boolean => day.slice(0, 7) === place.day.slice(0, 7);

// ---- items on days ----

/** The part of an item on one day. */
export interface Segment {
  readonly item: Item;
  readonly day: string;
  /** No time of day: a whole day, or a timed item of a day or more. */
  readonly whole: boolean;
  /** Minutes of the day it covers here. 0 to 1440 for a whole day. */
  readonly from: number;
  readonly to: number;
  /** It begins on this day; the time is shown only then. */
  readonly first: boolean;
  /** It goes on past this day. */
  readonly more: boolean;
  /** `HH:mm` where it begins, "" for a whole day. */
  readonly time: string;
  /** The start as this device shows it. */
  readonly start: string;
}

const minutesOf = (time: string): number => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
/** Whole days from one day to another. */
export const daysBetween = (a: string, b: string): number =>
  Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);

/** The days a long thing may cover at most, so a wrong length cannot fill memory. */
const MOST_DAYS = 366;

/** Each dated item that matches the words, cut into one segment per day it covers. */
export function segmentsOf(item: Item, zone = dates.deviceZone()): Segment[] {
  if (!item.start) return [];
  const start = dates.shownStart(item.start, item.tz, zone);
  const day = dates.dayOf(start);
  const length = Math.max(0, item.duration ?? 0);
  if (dates.isAllDay(start)) {
    const count = Math.min(MOST_DAYS, Math.max(1, Math.ceil(length / DAY_MINUTES)));
    return dates.daysFrom(day, count).map((d, i) => ({
      item,
      day: d,
      whole: true,
      from: 0,
      to: DAY_MINUTES,
      first: i === 0,
      more: i < count - 1,
      time: "",
      start,
    }));
  }
  const time = dates.timeOf(start);
  const begin = minutesOf(time);
  // the end as this device shows it, so a change of clocks on the way counts
  const end =
    length === 0
      ? `${day}T${time}`
      : dates.wallIn(dates.instant(start, zone) + length * 60_000, zone);
  const endDay = dates.dayOf(end);
  const endAt = minutesOf(dates.timeOf(end));
  // a thing that ends at midnight is not on the next day
  const lastDay = endDay > day && endAt === 0 ? dates.addDays(endDay, -1) : endDay;
  const count = Math.min(MOST_DAYS, daysBetween(day, lastDay) + 1);
  // a day or more is shown with the whole days, not in the hours
  const whole = length >= DAY_MINUTES;
  return dates.daysFrom(day, Math.max(1, count)).map((d, i, all) => {
    const last = i === all.length - 1;
    return {
      item,
      day: d,
      whole,
      from: i === 0 ? begin : 0,
      to: last ? (endDay === d ? Math.max(endAt, i === 0 ? begin : 0) : DAY_MINUTES) : DAY_MINUTES,
      first: i === 0,
      more: !last,
      time: i === 0 ? time : "",
      start,
    };
  });
}

/** What is on each day: whole days first, then by time, then by id. */
export function byDay(items: readonly Item[], words: string, zone = dates.deviceZone()): Map<string, Segment[]> {
  const map = new Map<string, Segment[]>();
  for (const item of items) {
    if (!item.start || !matches(item, words)) continue;
    for (const segment of segmentsOf(item, zone)) {
      const list = map.get(segment.day) ?? [];
      list.push(segment);
      map.set(segment.day, list);
    }
  }
  for (const list of map.values()) list.sort(order);
  return map;
}

function order(a: Segment, b: Segment): number {
  if (a.whole !== b.whole) return a.whole ? -1 : 1;
  return a.from - b.from || a.start.localeCompare(b.start) || (a.item.id < b.item.id ? -1 : 1);
}

// ---- the hours of a day ----

/** A thing with no length, or a short one, still has to be readable: minutes. */
export const LEAST = 30;

export interface Placed extends lanes.Placed {
  readonly segment: Segment;
}

/** One column of the time grid: the whole-day things, and the timed ones in lanes. */
export function column(segments: readonly Segment[]): { whole: Segment[]; placed: Placed[] } {
  const whole = segments.filter((s) => s.whole);
  const timed = segments.filter((s) => !s.whole);
  const byId = new Map(timed.map((s) => [s.item.id, s]));
  const placed = lanes
    .lanes(
      timed.map((s) => ({
        id: s.item.id,
        from: s.from,
        to: Math.min(DAY_MINUTES, Math.max(s.to, s.from + LEAST)),
      })),
    )
    .map((p) => ({ ...p, segment: byId.get(p.id)! }));
  return { whole, placed };
}

/** Where the hours open: a little before now, the first thing, or the morning. */
export function openingMinutes(placed: readonly Placed[], nowMinutes: number | null): number {
  const first = Math.min(...placed.map((p) => p.from), DAY_MINUTES);
  return Math.max(0, Math.min(nowMinutes ?? 8 * 60, first, 8 * 60) - 60);
}

/** Minutes of the day from a point on a column, snapped down to `snap` minutes. */
export function minutesAt(offset: number, height: number, snap = 15): number {
  if (height <= 0) return 0;
  const raw = (offset / height) * DAY_MINUTES;
  return Math.max(0, Math.min(DAY_MINUTES - snap, Math.floor(raw / snap) * snap));
}

/** Minutes of the day, to the nearest step, inside the day. */
export function snapped(minutes: number, snap = 15): number {
  return Math.max(0, Math.min(DAY_MINUTES - snap, Math.round(minutes / snap) * snap));
}

/** The range a drag from one point to another covers: at least one step. */
export function rangeOf(a: number, b: number, snap = 15): { from: number; to: number } {
  const from = Math.min(a, b);
  const to = Math.min(DAY_MINUTES, Math.max(a, b) + snap);
  return { from, to };
}

const pad = (n: number): string => String(n).padStart(2, "0");
export const clockOf = (minutes: number): string => `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;

/** The minute of the day of an `HH:mm` clock. */
export const minutesOfClock = minutesOf;

// ---- moving ----

/**
 * The start to write when an item is to show at `shown` on this device.
 * The item keeps its own zone: a time is turned back into it. A whole day
 * stays a whole day.
 */
export function startFor(item: Item, shown: string, zone = dates.deviceZone()): string {
  if (dates.isAllDay(shown) || !item.tz || item.tz === zone) return shown;
  return dates.wallIn(dates.instant(shown, zone), item.tz);
}

/** The change that moves an item by whole days, keeping its time. */
export function moveByDays(item: Item, days: number, zone = dates.deviceZone()): ItemPatch | null {
  if (!item.start || days === 0) return null;
  const shown = dates.shownStart(item.start, item.tz, zone);
  const day = dates.addDays(dates.dayOf(shown), days);
  const time = dates.timeOf(shown);
  return { start: startFor(item, time ? `${day}T${time}` : day, zone) };
}

/** A wall-clock time some minutes on, as the clock on the wall reads it. */
export function addWallMinutes(wall: string, minutes: number): string {
  const d = new Date(Date.parse(`${wall}:00Z`) + minutes * 60_000);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

/**
 * The change that puts a timed segment's top at another day and minute of
 * the grid. A segment that is not the first moves the whole item by as much.
 */
export function moveSegment(segment: Segment, toDay: string, toMinutes: number, zone = dates.deviceZone()): ItemPatch | null {
  const { item } = segment;
  if (!item.start || segment.whole || dates.isAllDay(segment.start)) return null;
  const minutes = daysBetween(segment.day, toDay) * DAY_MINUTES + toMinutes - segment.from;
  if (minutes === 0) return null;
  return { start: startFor(item, addWallMinutes(segment.start, minutes), zone) };
}

/** The change that makes a timed item end at another minute of the segment's day. */
export function resizeTo(segment: Segment, toMinutes: number): ItemPatch | null {
  const { item } = segment;
  if (!item.start || segment.whole) return null;
  // on the wall clock, as the grid shows it
  const begin = Date.parse(`${segment.start}:00Z`);
  const end = Date.parse(`${segment.day}T00:00:00Z`) + toMinutes * 60_000;
  const duration = Math.max(15, Math.round((end - begin) / 60_000));
  return duration === item.duration ? null : { duration };
}

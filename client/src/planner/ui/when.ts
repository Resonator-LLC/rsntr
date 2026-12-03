// What the planner views say about an item and its day, next to
// `model/dates.ts`: the words of a row, how far off a day is, and the
// clock of the device as it moves on.
import { useEffect, useState } from "preact/hooks";

import { dayOf, deviceZone, formatDay, formatDuration, shownStart, timeOf, today, wallIn } from "../model/dates";
import type { Item } from "../model/item";

/** The first line of the note that says something. */
export const firstLine = (item: Item): string => item.note.split("\n").find((line) => line.trim()) ?? "";

/** What a row calls the item: its title, else its first line, else "Untitled". */
export const itemTitle = (item: Item): string => item.title || firstLine(item) || "Untitled";

/** How long, where and with whom, in one line. */
export const itemDetails = (item: Item): string =>
  [
    item.duration ? formatDuration(item.duration) : "",
    item.location?.text ?? "",
    item.participants.map((p) => p.text).join(", "),
  ]
    .filter(Boolean)
    .join(" · ");

/** The start as this device shows it (`YYYY-MM-DD` or `YYYY-MM-DDTHH:mm`), "" with no date. */
export const itemStart = (item: Item): string => (item.start ? shownStart(item.start, item.tz) : "");

/** The words for when: "18:00", "all day", or with the day "Fri 2026-11-27 18:00". */
export function itemWhen(item: Item, withDay = false): string {
  const start = itemStart(item);
  if (!start) {
    return "";
  }
  const time = timeOf(start);
  return withDay ? `${formatDay(dayOf(start))} ${time}`.trim() : time || "all day";
}

/** How far off a day is from another, in words: "tomorrow", "in 3 days", "2 weeks ago". */
export function away(day: string, from: string): string {
  const n = Math.round((Date.parse(`${day}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000);
  if (n === 0) return "today";
  if (n === 1) return "tomorrow";
  if (n === -1) return "yesterday";
  if (n > 1 && n < 14) return `in ${n} days`;
  if (n >= 14 && n < 60) return `in ${Math.round(n / 7)} weeks`;
  if (n >= 60) return `in ${Math.round(n / 30)} months`;
  if (n > -14) return `${-n} days ago`;
  return `${Math.round(-n / 7)} weeks ago`;
}

/** The time of day of this device, `HH:mm`. */
export const clockNow = (now: number = Date.now()): string => wallIn(now, deviceZone()).slice(11, 16);

/** Today and the time of day; a component that uses it draws again as they move on. */
export function useClock(everyMs = 30_000): { today: string; clock: string } {
  const [value, setValue] = useState(() => ({ today: today(), clock: clockNow() }));
  useEffect(() => {
    const tick = (): void =>
      setValue((was) => {
        const next = { today: today(), clock: clockNow() };
        return next.today === was.today && next.clock === was.clock ? was : next;
      });
    const timer = setInterval(tick, everyMs);
    document.addEventListener("visibilitychange", tick);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [everyMs]);
  return value;
}

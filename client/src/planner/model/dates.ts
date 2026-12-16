// Dates as the planner keeps them: a wall-clock string in the item's own time
// zone, 'YYYY-MM-DD' for a whole day or 'YYYY-MM-DDTHH:mm' for a time.

const pad = (n: number) => String(n).padStart(2, "0");

export function deviceZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

export const isAllDay = (start: string) => !start.includes("T");
export const dayOf = (start: string) => start.slice(0, 10);
export const timeOf = (start: string) => (isAllDay(start) ? "" : start.slice(11, 16));

export function dayKey(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export const today = () => dayKey(new Date());

// minutes the zone is ahead of UTC at that moment
function offsetAt(ms: number, zone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(ms);
  const n = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const there = Date.UTC(n("year"), n("month") - 1, n("day"), n("hour"), n("minute"));
  return Math.round((there - Math.floor(ms / 60000) * 60000) / 60000);
}

function parts(wall: string): [number, number, number, number, number] {
  const [d, t = "00:00"] = wall.split("T");
  const [y = 0, mo = 0, da = 0] = (d ?? "").split("-").map(Number);
  const [h, mi] = t.split(":").map(Number);
  return [y, mo, da, h || 0, mi || 0];
}

export function validWall(wall: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$/.test(wall)) return false;
  const [y, mo, da, h, mi] = parts(wall);
  const d = new Date(Date.UTC(y, mo - 1, da, h, mi));
  return d.getUTCMonth() === mo - 1 && d.getUTCDate() === da && h < 24 && mi < 60;
}

// the moment a wall-clock time happens in a zone, in ms. an unknown zone
// counts as UTC
export function instant(wall: string, zone: string): number {
  const [y, mo, da, h, mi] = parts(wall);
  const guess = Date.UTC(y, mo - 1, da, h, mi);
  try {
    const first = guess - offsetAt(guess, zone) * 60000;
    // near a clock change the offset at the guess is not the one at the answer
    return guess - offsetAt(first, zone) * 60000;
  } catch {
    return guess;
  }
}

// a moment as wall-clock time in a zone
export function wallIn(ms: number, zone: string): string {
  let shifted = ms;
  try {
    shifted = ms + offsetAt(ms, zone) * 60000;
  } catch {}
  const d = new Date(shifted);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

// where a start shows on this device: a whole day stays its day everywhere,
// a time moves to the device's zone
export function shownStart(start: string, zone: string | undefined, device = deviceZone()): string {
  if (isAllDay(start) || !zone || zone === device) return start;
  return wallIn(instant(start, zone), device);
}

// Write a local start or absolute reminder in the item's original zone.
export function storedWall(local: string, zone: string | undefined, device = deviceZone()): string {
  if (isAllDay(local) || !zone || zone === device) return local;
  return wallIn(instant(local, device), zone);
}

export function addDays(day: string, n: number): string {
  const [y, mo, da] = parts(day);
  const d = new Date(Date.UTC(y, mo - 1, da + n));
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

// the Monday of the week a day is in
export function weekStart(day: string): string {
  const [y, mo, da] = parts(day);
  return addDays(day, -((new Date(Date.UTC(y, mo - 1, da)).getUTCDay() + 6) % 7));
}

// n days in a row, from a day on
export const daysFrom = (day: string, n: number) =>
  Array.from({ length: n }, (_, i) => addDays(day, i));

// the same day a number of months on, or the last day of that month
export function addMonths(day: string, n: number): string {
  const [y, mo, da] = parts(day);
  const first = new Date(Date.UTC(y, mo - 1 + n, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  return `${first.getUTCFullYear()}-${pad(first.getUTCMonth() + 1)}-${pad(Math.min(da, last))}`;
}

// the days of a month
export function monthDays(year: number, month: number): string[] {
  const n = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return daysFrom(`${year}-${pad(month)}-01`, n);
}

// the 42 days a month view shows, weeks start on Monday
export function monthGrid(year: number, month: number): string[] {
  const first = new Date(Date.UTC(year, month - 1, 1));
  const lead = (first.getUTCDay() + 6) % 7;
  const start = `${year}-${pad(month)}-01`;
  return Array.from({ length: 42 }, (_, i) => addDays(start, i - lead));
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
export const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

// 'Fri 2026-11-27': year, month, day, the one order nobody reads two ways,
// and the same on every device since it goes into waves
export function formatDay(day: string): string {
  const [y, mo, da] = parts(day);
  return `${DAYS[new Date(Date.UTC(y, mo - 1, da)).getUTCDay()]} ${dayOf(day)}`;
}

// a moment as '2026-11-27 18:00' on this device
export function formatStamp(ms: number, zone = deviceZone()): string {
  return wallIn(ms, zone).replace("T", " ");
}

// what someone types for a time: '18:30', '1830', '9', '9.5' is not one
export function parseTime(text: string): string | null {
  const m = /^(\d{1,2})(?::?(\d{2}))?$/.exec(text.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2] ?? "0");
  return h < 24 && mi < 60 ? `${pad(h)}:${pad(mi)}` : null;
}

export type Quick = "later" | "tomorrow" | "week";

// the start a quick date gives. later: three hours on, at the full hour,
// still today. the others: that day, at the time the item has, if any
export function quickDate(kind: Quick, now: Date, time = ""): string {
  const day = dayKey(now);
  if (kind === "later") {
    const hour = Math.min(23, now.getHours() + 3 + (now.getMinutes() > 0 ? 1 : 0));
    return `${day}T${pad(hour)}:00`;
  }
  const on = addDays(day, kind === "tomorrow" ? 1 : 7);
  return time ? `${on}T${time}` : on;
}

export function formatDuration(minutes: number): string {
  const d = Math.floor(minutes / 1440);
  const h = Math.floor((minutes % 1440) / 60);
  const m = minutes % 60;
  return (
    [d ? `${d} d` : "", h ? `${h} h` : "", m ? `${m} min` : ""].filter(Boolean).join(" ") || "0 min"
  );
}

// 'Fri 27 Nov 2026 18:00, 1 h'
export function formatWhen(start: string, duration?: number): string {
  const time = timeOf(start);
  return `${formatDay(dayOf(start))}${time ? ` ${time}` : ""}${duration ? `, ${formatDuration(duration)}` : ""}`;
}

// One kind of thing: an item. It is an event when it has a start, a reminder
// when it has reminders, a note when it has neither. Every field is optional
// in use and each carries the time it was last changed.
//
// An item lives in a wave (../README.md). There is no copy of it anywhere
// else: an Item object is what was read from its wave.
import { deviceZone, formatWhen, instant, isAllDay, shownStart } from "./dates";
import { loadDoc, readDoc, saveDoc, textDoc, type Document } from "./doc";

// between the parts of a summary line: a middle dot with a space on each side
export const SEPARATOR = " \u00b7 ";

// a number is minutes before the start (negative: after it, so -540 on a
// whole day is 09:00 that day). a string is a wall-clock time of its own
export type Reminder = number | string;

export interface Place {
  text: string;
  lat?: number;
  lon?: number;
}

// address is set when the text is a Resonator address (name@domain)
export interface Person {
  text: string;
  address?: string;
}

export interface Item {
  id: string;
  // the wave the item is; not set on an item that is not in a wave yet
  waveId?: string;
  // the text: the root blip of the wave, as a string (model/doc.ts). its
  // first line is the title. title, note and assets below are read from it
  doc?: string;
  title: string;
  note: string;
  start?: string;
  // IANA zone the start and string reminders are written in
  tz?: string;
  // minutes
  duration?: number;
  reminders: Reminder[];
  location?: Place;
  participants: Person[];
  // the attachments in the text, pictures and files alike
  assets: string[];
  // something to be done, some time: it shows in the agenda also with no date
  todo?: boolean;
  // a folder of the Files projection: its attachments are its files. a
  // folder shows there and nowhere else, and sits under folders alone
  folder?: boolean;
  // where it sits in the notes tree: under which item, and its place among
  // the others there. the account's own, not shared with the wave
  parent?: string;
  order?: number;
  // a note that is the home of others: of what was pinned on the map, or of
  // what has a date and no other place in the tree
  role?: Role;
  // when each field was last changed, ms. for the text it is the time the
  // wave gives its root blip
  times: Partial<Record<Field, number>>;
}

export type Role = "map" | "scheduled";

export const FIELDS = [
  "doc",
  "title",
  "note",
  "start",
  "tz",
  "duration",
  "reminders",
  "location",
  "participants",
  "assets",
  "todo",
  "folder",
  "parent",
  "order",
  "role",
] as const;
export type Field = (typeof FIELDS)[number];

// ids sort by the time they were made: base 36 ms, a counter, random letters
let counter = 0;
export function newId(now = Date.now()): string {
  counter = (counter + 1) % 1296;
  const rand = Math.floor(Math.random() * 46656);
  return (
    now.toString(36).padStart(8, "0") +
    counter.toString(36).padStart(2, "0") +
    rand.toString(36).padStart(3, "0")
  );
}

export const idTime = (id: string) => parseInt(id.slice(0, 8), 36);

export function newItem(fields: Partial<Pick<Item, Field>> = {}, now = Date.now()): Item {
  const item: Item = {
    id: newId(now),
    title: "",
    note: "",
    reminders: [],
    participants: [],
    assets: [],
    times: {},
  };
  for (const key of Object.keys(fields) as Field[]) setField(item, key, fields[key] as never, now);
  if (item.start && !item.tz) setField(item, "tz", deviceZone(), now);
  if (!item.doc && (item.title || item.note)) setDoc(item, docOf(item), true, now);
  return item;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

// changes a field and notes when. false when nothing changed
export function setField<K extends Field>(
  item: Item,
  key: K,
  value: Item[K],
  now = Date.now(),
): boolean {
  if (same(item[key], value)) return false;
  const fields = item as unknown as Record<string, unknown>;
  if (value === undefined) delete fields[key];
  else fields[key] = value;
  // a clock that went back must not make this change look older than the last
  item.times[key] = Math.max(now, (item.times[key] ?? 0) + 1);
  return true;
}

// the item's text as a document. an item from before texts were documents
// has a title and a note, which become one
export function docOf(item: Item): Document {
  return item.doc
    ? loadDoc(item.doc)
    : textDoc(item.note ? `${item.title}\n${item.note}` : item.title);
}

// gives the item a new text and reads title, note and attachments from it.
// stamp: the change was made here (not read from the wave)
export function setDoc(
  item: Item,
  doc: Document | string,
  stamp = true,
  now = Date.now(),
): boolean {
  const text = typeof doc === "string" ? doc : saveDoc(doc);
  if (item.doc === text) return false;
  const read = readDoc(typeof doc === "string" ? loadDoc(doc) : doc);
  item.doc = text;
  item.title = read.title;
  item.note = read.note;
  item.assets = read.pictures.map((p) => p.att);
  if (stamp) item.times.doc = Math.max(now, (item.times.doc ?? 0) + 1);
  return true;
}

export const isEmpty = (item: Item) =>
  !item.title.trim() &&
  !item.note.trim() &&
  item.assets.length === 0 &&
  item.participants.length === 0 &&
  !item.location;

export const changedAt = (item: Item) =>
  Math.max(idTime(item.id), ...Object.values(item.times).map((t) => t ?? 0));

const ADDRESS = /^[^\s@]+@[^\s@]+$/;

export function person(text: string): Person {
  const t = text.trim();
  return ADDRESS.test(t) ? { text: t.toLowerCase(), address: t.toLowerCase() } : { text: t };
}

export const addresses = (item: Item) =>
  item.participants.map((p) => p.address).filter((a): a is string => !!a);

// the moment the item starts, undefined for an item with no date
export function startInstant(item: Item): number | undefined {
  return item.start ? instant(item.start, item.tz ?? deviceZone()) : undefined;
}

// when a reminder rings, undefined when it has nothing to count from
export function reminderInstant(item: Item, reminder: Reminder): number | undefined {
  const zone = item.tz ?? deviceZone();
  if (typeof reminder === "string") return instant(reminder, zone);
  const start = startInstant(item);
  return start === undefined ? undefined : start - reminder * 60000;
}

export function reminderInstants(item: Item): number[] {
  return item.reminders
    .map((r) => reminderInstant(item, r))
    .filter((t): t is number => t !== undefined);
}

// the line under the title that every Resonator client shows:
// 'Fri 2026-11-27 18:00, 1 h | Cafe X | with Anna, bob@rsntr.net', where |
// stands for the separator
export function summary(item: Item): string {
  const bits: string[] = item.todo ? ["To do"] : [];
  if (item.start) {
    let when = formatWhen(item.start, item.duration);
    if (!isAllDay(item.start) && item.tz) when += ` (${item.tz})`;
    bits.push(when);
  }
  if (item.location?.text) bits.push(item.location.text);
  if (item.participants.length > 0)
    bits.push(`with ${item.participants.map((p) => p.text).join(", ")}`);
  return bits.join(SEPARATOR);
}

// the same, as this device shows it
export function summaryHere(item: Item): string {
  const bits: string[] = [];
  if (item.start) bits.push(formatWhen(shownStart(item.start, item.tz), item.duration));
  if (item.location?.text) bits.push(item.location.text);
  if (item.participants.length > 0)
    bits.push(`with ${item.participants.map((p) => p.text).join(", ")}`);
  return bits.join(SEPARATOR);
}

export function matches(item: Item, words: string): boolean {
  const q = words.trim().toLowerCase();
  if (!q) return true;
  const hay =
    `${item.title}\n${item.note}\n${item.location?.text ?? ""}\n${item.participants.map((p) => p.text).join(" ")}`.toLowerCase();
  return q.split(/\s+/).every((w) => hay.includes(w));
}

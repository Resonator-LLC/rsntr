// What only the planner reads of an item. Two documents named `planator`
// (the name is kept from the app this came from; nobody sees it):
//
// - in the wave's root wavelet, next to the blips, for everyone on the wave:
//     <f k="id" j='"<item id>"'/>
//     <f k="card" j='"<blip id>"'/>            the blip with the info line
//     <f k="start" t="<ms it was changed>" j='<json value>'/>   one per field
// - in the viewer's own user-data wavelet of the same wave, for that account
//   alone: where the item sits in the notes tree (parent, order, role)
//
// One element per field, so two devices changing different fields only touch
// different elements. A field goes to whoever wrote it last. Elements this
// version does not know stay as they are.
import * as rdoc from "../../model/doc";
import * as docop from "../../model/docop";
import type { Item, Person, Place, Reminder, Role } from "../model/item";

type DocView = rdoc.DocView;
type MutableDocument = rdoc.MutableDocument;

export const FIELDS_DOC = "planator";
/**
 * A data document of the root wavelet of an item that was made from a
 * conversation (`<conversation/>`): the wave is listed with the
 * conversations as before, where other items are left out of the inbox
 * (`shared/search/ensembles.ts`, `doc:planator-conversation`).
 */
export const CONVERSATION_DOC = "planator-conversation";

// one value each
export const PLAIN = ["start", "tz", "duration", "location", "todo", "folder"] as const;
// lists, written whole
export const LISTS = ["reminders", "participants"] as const;
// kept for the account alone, not for the others on the wave
export const PRIVATE = ["parent", "order", "role"] as const;
export const SHARED = [...PLAIN, ...LISTS] as const;

export type SharedField = (typeof SHARED)[number];
export type PrivateField = (typeof PRIVATE)[number];
export type StoredField = SharedField | PrivateField;

// what a caller may change of an item: undefined clears the field
export type ItemPatch = { [K in StoredField]?: Item[K] | undefined };

export interface RemoteField {
  t: number;
  value: unknown;
}

export type RemoteFields = Record<string, RemoteField | undefined>;

export interface Remote {
  id?: string;
  card?: string;
  fields: RemoteFields;
}

export function readFields(view: DocView | null, known: readonly string[] = SHARED): Remote {
  const out: Remote = { fields: {} };
  if (view === null) return out;
  for (const node of view.childElements(view.root())) {
    if (view.tagName(node) !== "f") continue;
    const k = view.attribute(node, "k");
    let value: unknown;
    try {
      value = JSON.parse(view.attribute(node, "j") ?? "null");
    } catch {
      continue;
    }
    if (k === "id" && typeof value === "string") out.id = value;
    else if (k === "card" && typeof value === "string") out.card = value;
    else if (k && known.includes(k))
      out.fields[k] = { t: Number(view.attribute(node, "t")) || 0, value };
  }
  return out;
}

function find(view: DocView, k: string) {
  return view
    .childElements(view.root())
    .find((n) => view.tagName(n) === "f" && view.attribute(n, "k") === k);
}

export function writeField(d: MutableDocument, k: string, value: unknown, t?: number) {
  const j = JSON.stringify(value ?? null);
  const view = d.view();
  const node = find(view, k);
  if (node === undefined) {
    const attrs: Record<string, string> = t === undefined ? { j, k } : { j, k, t: String(t) };
    d.appendXml(
      rdoc.XmlFragment.empty().wrapWithAttributes("f", docop.Attributes.fromRecord(attrs)),
    );
    return;
  }
  if (view.attribute(node, "j") !== j) d.setElementAttribute(node, "j", j);
  if (t !== undefined && view.attribute(node, "t") !== String(t))
    d.setElementAttribute(find(d.view(), k)!, "t", String(t));
}

// ---- values, as whoever wrote them left them: anything not of the right
// shape reads as not set ----

const str = (v: unknown) => (typeof v === "string" && v !== "" ? v : undefined);
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

function place(v: unknown): Place | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const p = v as Record<string, unknown>;
  if (typeof p.text !== "string") return undefined;
  const lat = num(p.lat);
  const lon = num(p.lon);
  return lat !== undefined && lon !== undefined ? { text: p.text, lat, lon } : { text: p.text };
}

function people(v: unknown): Person[] {
  if (!Array.isArray(v)) return [];
  const out: Person[] = [];
  for (const p of v as unknown[]) {
    if (typeof p !== "object" || p === null) continue;
    const { text, address } = p as Record<string, unknown>;
    if (typeof text !== "string") continue;
    out.push(typeof address === "string" && address ? { text, address } : { text });
  }
  return out;
}

const reminders = (v: unknown): Reminder[] =>
  Array.isArray(v)
    ? (v as unknown[]).filter((r): r is Reminder => typeof r === "string" || num(r) !== undefined)
    : [];

const role = (v: unknown): Role | undefined => (v === "map" || v === "scheduled" ? v : undefined);

// puts what the two documents hold into an item, with the times
export function applyFields(item: Item, shared: RemoteFields, own: RemoteFields) {
  const value = (fields: RemoteFields, k: StoredField) => {
    const f = fields[k];
    if (f && f.t > 0) item.times[k] = f.t;
    return f?.value;
  };
  const set = <K extends StoredField>(k: K, v: Item[K] | undefined) => {
    if (v !== undefined) item[k] = v;
  };
  set("start", str(value(shared, "start")));
  set("tz", str(value(shared, "tz")));
  set("duration", num(value(shared, "duration")));
  set("location", place(value(shared, "location")));
  set("todo", value(shared, "todo") === true ? true : undefined);
  set("folder", value(shared, "folder") === true ? true : undefined);
  item.reminders = reminders(value(shared, "reminders"));
  item.participants = people(value(shared, "participants"));
  set("parent", str(value(own, "parent")));
  set("order", num(value(own, "order")));
  set("role", role(value(own, "role")));
}

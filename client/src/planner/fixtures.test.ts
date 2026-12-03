// The shared test file of the planner: stored items and what must be read
// from them. The node reads items too, in Rust (crates/resonator-server/
// src/planner), for reminders and the calendar address. Its tests read the
// same file, so the two stay in step: a change of the item format that this
// test notices is one the node has to follow.
//
// To write the expectations again from what this code reads:
//   UPDATE_PLANNER_FIXTURES=1 npx vitest run src/planner/fixtures.test.ts
// Then run the Rust tests: cargo test -p resonator-server planner
import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import * as rdoc from "../model/doc";
import * as docop from "../model/docop";
import { validWall } from "./model/dates";
import { calendar, type Event } from "./model/ics";
import {
  changedAt,
  reminderInstant,
  startInstant,
  summary,
  type Item,
  type Reminder,
} from "./model/item";
import { reminderTag } from "./stores/reminders";
import { PRIVATE } from "./sync/fields";
import { readItem } from "./sync/read";

// The zone of an item that names none is the device's. Here each case says
// which zone that is; in the node it is a setting.
const device = vi.hoisted(() => ({ zone: "UTC" }));
vi.mock("./model/dates", async (original) => ({
  ...(await original<typeof import("./model/dates")>()),
  deviceZone: () => device.zone,
}));

const FILE = new URL(
  "../../../crates/resonator-server/testdata/planner/items.json",
  import.meta.url,
);

// a node of a document: text, or an element
type Node = string | { tag: string; attrs?: Record<string, string>; children?: Node[] };

interface Due {
  id: string;
  at: number | null;
}

interface Expected {
  id: string;
  title: string;
  note: string;
  start: string | null;
  tz: string | null;
  duration: number | null;
  location: string | null;
  startInstant: number | null;
  reminders: Due[];
  line: string;
  changed: number;
}

interface Case {
  name: string;
  about: string;
  waveId: string;
  // the zone of items that name none: the device's here, a setting in the node
  zone: string;
  fields: Node[] | null;
  text: Node[] | null;
  textTime: number;
  expect: Expected | null;
}

interface Calendar {
  name: string;
  calendarName: string;
  now: number;
  origin: string;
  cases: string[];
  ics: string;
}

// the tag of a reminder's notification, for a wave id and a due time
interface Tag {
  name: string;
  about: string;
  waveId: string;
  at: number;
  tag: string;
}

interface Fixtures {
  about: string[];
  cases: Case[];
  calendars: Calendar[];
  tags: Tag[];
}

const fixtures = JSON.parse(readFileSync(FILE, "utf8")) as Fixtures;
const ME = "alice@example.com";

function document(nodes: Node[]): docop.BootstrapDocument {
  const builder = new docop.DocOpBuilder();
  const add = (list: Node[]) => {
    for (const node of list) {
      if (typeof node === "string") builder.characters(node);
      else {
        builder.elementStart(node.tag, docop.Attributes.fromRecord(node.attrs ?? {}));
        add(node.children ?? []);
        builder.elementEnd();
      }
    }
  };
  add(nodes);
  const doc = new docop.BootstrapDocument();
  if (nodes.length > 0) doc.consume(builder.buildInitialization());
  return doc;
}

// The item of a case as this client reads it, with the rules the node adds
// where the client has none: a start that is not a wall-clock time is no
// start.
function read(c: Case): Item | null {
  device.zone = c.zone;
  const reading = readItem(
    {
      waveId: c.waveId,
      me: ME,
      participants: [ME],
      creator: ME,
      fields: c.fields ? new rdoc.DocView(document(c.fields)) : null,
      own: null,
      text: c.text ? document(c.text) : null,
      textTime: c.textTime,
    },
    new Set(),
  );
  if (!reading) return null;
  const item = { ...reading.item };
  if (item.start && !validWall(item.start)) delete item.start;
  return item;
}

const reminderId = (r: Reminder) => (typeof r === "number" ? `m${r}` : `w${r}`);

// when a reminder rings: null when it has nothing to count from or its time
// is not a wall-clock time
function ringsAt(item: Item, r: Reminder): number | null {
  if (typeof r === "string" && !validWall(r)) return null;
  const at = reminderInstant(item, r);
  return at === undefined || !Number.isFinite(at) ? null : Math.round(at);
}

function expected(c: Case): Expected | null {
  const item = read(c);
  if (!item) return null;
  const reminders: Due[] = [];
  for (const r of item.reminders) {
    // the second of two equal reminders is left out
    if (!reminders.some((d) => d.id === reminderId(r)))
      reminders.push({ id: reminderId(r), at: ringsAt(item, r) });
  }
  // what the account keeps for itself is no change of the item
  const times = { ...item.times };
  for (const k of PRIVATE) delete times[k];
  return {
    id: item.id,
    title: item.title,
    note: item.note,
    start: item.start ?? null,
    tz: item.tz ?? null,
    duration: item.duration ?? null,
    location: item.location?.text || null,
    startInstant: startInstant(item) ?? null,
    reminders,
    // the summary line without "To do" and without the people
    line: summary({ ...item, todo: undefined, participants: [] }),
    changed: changedAt({ ...item, times }),
  };
}

// the calendar entry of a dated item
function event(c: Case, origin: string): Event | null {
  const item = read(c);
  if (!item?.start) return null;
  return {
    uid: item.id,
    title: item.title,
    note: item.note,
    start: item.start,
    tz: item.tz ?? c.zone,
    duration: item.duration,
    location: item.location?.text || undefined,
    url: `${origin}/waveref/${c.waveId}`,
    changed: expected(c)?.changed ?? 0,
  };
}

function file(wanted: Calendar): string {
  const events = wanted.cases
    .map((name) => {
      const c = fixtures.cases.find((c) => c.name === name);
      if (!c) throw new Error(`no case ${name}`);
      return event(c, wanted.origin);
    })
    .filter((e): e is Event => e !== null);
  return calendar(wanted.calendarName, events, wanted.now);
}

const update = !!process.env.UPDATE_PLANNER_FIXTURES;

describe("the shared test file of the planner", () => {
  it.runIf(update)("is written again", () => {
    for (const c of fixtures.cases) c.expect = expected(c);
    for (const wanted of fixtures.calendars) wanted.ics = file(wanted);
    writeFileSync(FILE, `${JSON.stringify(fixtures, null, 2)}\n`);
  });

  it("has cases", () => {
    expect(fixtures.cases.length).toBeGreaterThanOrEqual(20);
    expect(fixtures.calendars.length).toBeGreaterThan(0);
  });

  for (const c of fixtures.cases) {
    it.skipIf(update)(`reads: ${c.name}`, () => {
      expect(expected(c)).toEqual(c.expect);
    });
  }

  for (const wanted of fixtures.calendars) {
    it.skipIf(update)(`writes the calendar: ${wanted.name}`, () => {
      expect(file(wanted)).toBe(wanted.ics);
    });
  }

  // written by hand, not by the update: the node's `tag` must make the same
  it("has tags, kept as they are and with a hash", () => {
    expect(fixtures.tags.length).toBeGreaterThanOrEqual(6);
    expect(fixtures.tags.some((t) => t.tag.startsWith(t.waveId))).toBe(true);
    expect(fixtures.tags.some((t) => !t.tag.startsWith(t.waveId))).toBe(true);
  });
  for (const wanted of fixtures.tags) {
    it(`tags a reminder: ${wanted.name}`, () => {
      const tag = reminderTag(wanted.waveId, wanted.at);
      expect(tag).toBe(wanted.tag);
      expect(new TextEncoder().encode(tag).length).toBeLessThanOrEqual(200);
    });
  }
});

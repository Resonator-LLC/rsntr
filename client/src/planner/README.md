# Planner core

Calendar, notes and reminders as one thing: an item. With a date it is an
event, with a reminder it rings, with neither it is a note. Every item is a
wave, so it is on all devices of its account and can be shared with anyone.

This file is about the part below the screen: `model/`, `sync/` and
`index.ts`. It is plain TypeScript: no Preact, no signals, no browser
storage. The part above it is in `stores/` (signal stores, the planner as
a service of the application) and `ui/` (the item editor and the UI kit);
see "Planner" in `client/ARCHITECTURE.md`. It came from planator (`web/src/lib/model`
and `web/src/lib/sync`) and sits on the client's one `WaveClient`.

| Path | What |
|---|---|
| `model/item.ts` | The `Item` type, ids, the summary line, reminders. |
| `model/dates.ts` | Wall-clock dates and time zones, formatting, quick dates. |
| `model/doc.ts` | The item's text as a wave document: title, note, attachments. |
| `model/tree.ts` | The notes tree: parent, order, the "Scheduled" and "Map" homes. |
| `model/lanes.ts` | Side by side layout of overlapping events in a day. |
| `model/ics.ts` | Dated items as an iCalendar file. |
| `model/place.ts` | Find a place by name (OpenStreetMap Nominatim). |
| `sync/planner.ts` | `PlannerSync`, the entry point. |
| `sync/itemWave.ts` | One item in its open wave: read, write, follow. |
| `sync/read.ts` | Reads an item from an open wave or from `/fetch/`. |
| `sync/fields.ts` | The `planator` data document. |
| `sync/card.ts` | The info line blip. |
| `sync/people.ts` | The item's people against who is on the wave. |
| `sync/waves.ts` | `WaveHolder`: who opens and closes waves. |
| `integration/` | Tests against the real node, as a server and in device mode. |
| `index.ts` | What other code imports of the model and the sync. |
| `stores/` | `PlannerServices`, `PlannerStore`, `Reminders`, `PlannerUi`. Signals. |
| `ui/` | `ItemEditor`, `PlannerLayout`, `ItemRow`, `DateField`, icons, `planner.css`. Preact. |

## Entry point

```ts
import { PlannerSync } from "../planner";

const planner = new PlannerSync(client, client.address.address, options);
const off = planner.subscribe((change) => { /* items, status, problem */ });
planner.start();
```

`client` is the app's signed-in `WaveClient`. The planner does no sign-in and
keeps no session; it stops itself when the client signs out.

```ts
class PlannerSync {
  constructor(client: WaveClient, address: string, options?: PlannerOptions);
  readonly address: string;

  start(): void;
  stop(): void;
  status(): PlannerStatus;
  subscribe(listener: (change: PlannerChange) => void): () => void;

  items(): readonly Item[];             // same array until something changes
  item(id: string): Item | undefined;
  itemOfWave(waveId: string): Item | undefined;

  refresh(): Promise<void>;             // one round now
  adopt(waveId: string): Promise<Item | null>;   // a wave that was linked to

  create(fields?: NewItem): Promise<Item>;
  update(id: string, patch: ItemPatch): Promise<Item>;
  remove(id: string): Promise<void>;
  whenSaved(): Promise<void>;

  open(id: string): Promise<OpenItem>;  // hold the wave open, for an editor
}

interface PlannerOptions {
  waves?: WaveHolder;                   // default: ownWaves(client)
  ignoreAddresses?: readonly string[];  // on waves, but never people of an item
  watch?: boolean;                      // follow /search/changes; default true
  concurrency?: number;                 // waves read at a time; default 6
  now?: () => number;
}

interface PlannerStatus {
  phase: "idle" | "loading" | "ready" | "stopped";
  online: boolean;
  pending: number;                      // changes on their way into a wave
  loaded: number;                       // progress of the round that runs
  total: number;
  error: string | null;                 // why the last round failed
}

type PlannerChange =
  | { kind: "items"; changed: Item[]; removed: string[] }
  | { kind: "status"; status: PlannerStatus }
  | { kind: "problem"; text: string; itemId?: string };

interface OpenItem {
  readonly id: string;
  readonly waveId: string;
  wave(): OpenWave | null;
  item(): Item | undefined;
  text(): LiveText | null;              // the root blip, for the blip editor
  typed(): void;
  comments(): Comment[];
  comment(text: string): void;
  people(): string[];
  attachmentRef(): string | null;
  subscribe(listener: (event: { reopened: boolean }) => void): () => void;
  close(): void;
}
```

Rules a caller can rely on:

- An `Item` object is never changed after it was handed out. A change gives a
  new object in an `items` change. This fits a signal store.
- `update` and `remove` show in `items()` at once. `create` shows when the
  new wave is made. `whenSaved()` tells when the server has everything.
- A failed change is told as a `problem` and the item is read again.
- The text is not a field. Open the item and edit `text()`; it has the shape
  of the blip editor's `EditorDocument`. Call `typed()` after typing.
- `update` takes these fields: `start`, `tz`, `duration`, `location`, `todo`,
  `reminders`, `participants`, `parent`, `order`, `role`. `undefined` clears.
- `remove` leaves the wave. The item goes from every device of the account
  and stays for the others on the wave. Items under it move up one level.

## How it stays in step

- A search for `doc:planator` lists the waves that are items. A second
  search for the old info line, `"open in Planator"`, finds items on a node
  whose search does not know `doc:` yet.
- A wave that is new or changed since it was last read is fetched with
  `/fetch/` (root wavelet and the account's own user-data wavelet). No wave
  is opened for reading.
- `/search/changes` says when to search again.
- A change opens the item's wave, writes, waits for the server, and lets the
  wave go. `open(id)` keeps it open and follows it live.

## The stored item

One item is one wave. All of it is in two wavelets.

The root wavelet (`conv+root`), shared by everyone on the wave:

- The root blip (first blip of the root thread) is the item's text. Its
  first line is the title, the rest is the note. Pictures and files are
  `<image attachment="...">` elements in it.
- The document `planator` holds the fields. One element per field:

  ```xml
  <f j='"mx7nkf9r0fvnm"' k="id"/>
  <f j='"b+abc"' k="card"/>
  <f j='"2026-11-27T18:00"' k="start" t="1796308269554"/>
  ```

  `k` is the field name, `j` its value as JSON (`null` means not set), `t`
  the time it was last written in ms. `id` and `card` have no `t`. A field
  goes to whoever wrote it last. Unknown elements are left alone.

  | `k` | JSON value |
  |---|---|
  | `id` | string. The item id, the same on every device. Sorts by time made. |
  | `card` | string or null. The id of the info line blip. |
  | `start` | `"YYYY-MM-DD"` (whole day) or `"YYYY-MM-DDTHH:mm"` (wall clock). |
  | `tz` | IANA zone the start and string reminders are written in. |
  | `duration` | number, minutes. |
  | `location` | `{"text": string, "lat"?: number, "lon"?: number}`. |
  | `todo` | `true`. Anything else reads as not set. |
  | `reminders` | array. A number is minutes before the start (negative: after). A string is a wall-clock time of its own. |
  | `participants` | array of `{"text": string, "address"?: string}`. |

  The editor shows and accepts times in the device's zone. It converts
  timed starts and absolute reminders back to the item's `tz` when saving.
  Whole days and reminder offsets stay the same on every device.

- The info line is a blip of its own after the root blip, named by `card`.
  It is the item's summary as one line of plain text, its parts joined by
  " U+00B7 " (a middle dot with a space on each side). Example parts:
  `To do`, `Fri 2026-11-27 18:00, 1 h (Asia/Yerevan)`, `Cafe X`,
  `with Anna, bob@example.com`. An item with nothing to say has no info line.
- A participant entry with an `address` is also a participant of the wave.
  The wave decides: an address taken off the wave leaves the list, one put
  on the wave by another client joins it.
- Every other blip is a comment.

The account's own user-data wavelet of the same wave, seen by nobody else:

- A document also named `planator`, same element form, with the item's place
  in the notes tree: `parent` (item id), `order` (number), `role` (`"map"`
  or `"scheduled"`).

A wave is an item when the root wavelet's `planator` document has an `id`
and the account is a participant.

Lines written by planator end in "open in Planator" and link to
`/planator/#wave=<id>`. They are read as the info line and left alone until
the item's fields change. Then the line is written again in the same blip,
without those words and without the link.

## Dropped from planator

- The IndexedDB store, the write-ahead copy in localStorage, local-only
  mode. In a browser the planner needs a node.
- The offline merge path: `merge.ts` (three-way merge of fields, lists and
  text against a stored base), the `base`, `syncedAt` and `seen` marks on an
  item, the "(written offline)" join of two texts, the `deleted` marker.
  Only the people rule of `merge.ts` is kept, in `people.ts`.
- Its own sign-in, session and connection code.
- Everything about the robot. The planner never puts a robot on a wave. If
  an old robot is still on waves, name it in `ignoreAddresses`.
- Keeping copies of attachments in the browser. The editor uploads them to
  the node; `attachmentRef()` gives the wave reference for that.

## Tests

```sh
npm test                                   # unit tests, and integration if a binary is built
cargo build -p resonator                   # in the repository root
RESONATOR_INTEGRATION=require npx vitest run src/planner/integration
```

The integration tests start the `resonator` binary twice: as a server with
registered accounts, and with `--mode device`, signed in with the loopback
token as the apps do.

## Known limits

- An item moved in the notes tree on another device shows here when its wave
  is next read. The search tells of changes to what a wave shares, not to an
  account's own data of it. An open item follows such moves live.
- Two devices of one account must not send the same edit at the same
  version. The node takes the second for a resend and that device's channel
  breaks. The planner waits a random moment before a repair and opens a
  broken wave again, but what was typed and not yet stored there is lost.
- `WaveClient` has one `OpenWave` per wave and `close()` closes it for all.
  When another view shows the same wave, hand in a shared `WaveHolder`.
  The application does: `services.waves` (`shared/wave/sharedWaves.ts`),
  which the wave panel uses too.

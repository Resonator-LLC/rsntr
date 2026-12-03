# Reminders and the calendar address

A planner item is a wave: with a date it is an event, with a reminder it
rings (see `client/src/planner/README.md`). The web client reads and writes
items. The node only reads them, for two things:

- **Reminders.** When a reminder is due, the node tells the person: a
  notice to their open clients and, with Web Push on, a push to their
  browsers. No client has to be open.
- **The calendar address.** A secret URL per account that gives its dated
  items as a calendar file, to subscribe to from Google Calendar, Apple
  Calendar and others.

Both are off by default. This document is the contract for the client and
for operators. The third thing the node does for the planner, the inbox
address (a secret URL; what is posted there becomes an item), has its own
document: [inbox-address.md](inbox-address.md). The code is `crates/resonator-server/src/planner/`.

For reminders and the calendar nothing is written into a wave. There is
no "Reminder" blip and no robot account on anyone's wave.

## Configuration

```toml
[planner]
reminders = true
calendar = true
zone = "Europe/Berlin"
```

| Key | Default | Meaning |
|---|---|---|
| `reminders` | `false` | Ring reminders when they are due. |
| `calendar` | `false` | Let accounts have a calendar address. |
| `zone` | empty | The time zone of items that name none, as a name of the time-zone database. Empty means UTC. A name the node does not know is refused at start. |

There are no environment variables or flags for these keys; use the file.
The keys `inbox`, `inbox_max_bytes` and `inbox_posts_per_hour` of the same
section are in [inbox-address.md](inbox-address.md). The inbox address
does not start the job.

Reminders are pushed only if Web Push is on too (`[web_push]`, see
[web-push.md](web-push.md)). Without it they still reach open clients as
notices.

## When the job runs

The job runs when `reminders` or `calendar` is true, and only then. With
both off nothing of it exists: no subscription to the wave bus, no tasks,
no routes (they answer 404). The tables are made by the migration in any
case and stay empty.

It is not tied to Web Push. A server can ring open clients without
pushing, and a server with Web Push on does not start reading items until
`reminders` is set.

In device mode the same switch decides, and it is off unless the
configuration sets it. A phone app never sets it: the node does not run
while the app is asleep, so phones ring with local notifications of their
own. Being an anchor (`[person] anchor`) does not turn it on. A person who
keeps a node running on a computer can set it there. Web Push is always
off in device mode, so such a node only gives notices to its open clients;
the calendar address works there (see "On a device").

With the job on, the node:

- reads every root wavelet once at the first start (see "Catching up");
- reads a root wavelet again when its `planator` document or its
  participants change, not when people type;
- looks for due reminders every 5 seconds, with one indexed query.

## What is read

Of an item the node reads what everyone on the wave shares: the root blip
(title and note) and the fields `id`, `start`, `tz`, `duration`,
`location` and `reminders` of the `planator` document in the root wavelet.
It does not read what an account keeps for itself in its user-data
wavelet (the place in the notes tree); neither reminders nor the calendar
need it. Muting or archiving a wave does not silence its reminders.

Rules the node adds where the client has none:

- A start that is not a wall-clock time (`2026-02-30`) counts as no start.
- A reminder with a time of its own that is not a wall-clock time is
  ignored. So is one that counts from a start the item does not have.
- Of two equal reminders in one item the second is ignored.
- An item names its zone in `tz`. If it names none, the zone is the
  `zone` setting. The client uses the zone of the device there, which the
  node cannot know. The client writes `tz` whenever it sets a start, so
  this matters only for an item with no date and a reminder with a time
  of its own.
- An item whose id is longer than 200 bytes is not followed. At most 50
  reminders per item are followed.

## Who gets a reminder

Each local account that is a participant of the item's wave gets its own
reminder. The job does no access checks beyond that: being on the wave is
the right to see the item.

- Remote participants get nothing from this node. Their own node rings
  for them.
- The shared domain participant (`@example.com`) is not an account. A
  wave shared with the whole domain rings only for the people on it.
- An address on the wave gets rows whether or not an account with that
  name exists. Nobody is told for an account that does not exist.

## When a reminder rings

A reminder rings when its time has come, at the next look (within 5
seconds).

- **Once.** A reminder rings once per account on this node. The mark that
  it rang is stored before anyone is told, so a crash at that moment loses
  the reminder and never doubles it.
- **Restarts.** Due times and the marks are in the database. A restart
  changes nothing.
- **The grace time is 15 minutes.** A reminder rings at most 15 minutes
  late. If the node was down or asleep when it was due and comes back
  within 15 minutes, it rings then. After that it is dropped and does not
  ring. The same limit holds when the node first sees a reminder: one that
  was due more than 15 minutes ago gets no row and never rings. So turning
  the job on, or adding an old item, does not ring the past.
- **Edits.** A reminder that moves to another time (its own time changed,
  or the item's start or zone did) waits for the new time, also if it had
  rung for the old one. If the new time is more than 15 minutes ago,
  nothing is kept of it. A reminder taken off the item is forgotten.
  Writing the same fields again changes nothing.
- **Deleted items.** Deleting an item is leaving its wave. The account
  that leaves loses its reminders of that wave; the others keep theirs.
  When the wave is deleted from storage, everything of it goes.
- **Leaving and joining.** An account taken off the wave loses its
  reminders of it. One that joins gets those still to come.
- **A removed account** loses its rows and its calendar address.
- **Checked at the last moment.** Before a reminder rings, the node reads
  the wave again. If the row no longer fits the wave, it does not ring and
  the rows are brought in step.

Every device rings for itself. The node does not know or care whether a
phone already rang with a local notification, or whether an open client
rang by itself from the item. The same reminder may ring in several
places. The tag below lets one device show it once.

A reminder is named within its item by its value: `m30` is 30 minutes
before the start, `m-540` is 9 hours after it, `w2026-11-27T09:00` is a
time of its own. Changing a reminder's value makes it a new reminder.

## The notice

An open client gets reminders the way it gets the other notices
([notifications.md](notifications.md)): in `finished` of
`GET /search/changes`. A reminder is a notice of kind `reminder`:

```json
{"kind": "reminder",
 "waveId": "example.com/w+abc",
 "waveletId": "example.com/conv+root",
 "blipId": null,
 "author": null,
 "title": "Dinner",
 "snippet": "Fri 2026-11-27 18:00, 1 h (Asia/Yerevan) \u00b7 Cafe X",
 "time": 1795786200000,
 "itemId": "mx7nkf9r0fvnm",
 "route": "/waveref/example.com/w+abc",
 "tag": "example.com/w+abc/reminder/1795786200000"}
```

| Field | Meaning |
|---|---|
| `kind` | `reminder`. |
| `waveId`, `waveletId` | The item's wave and its root wavelet. |
| `blipId` | Always `null`. |
| `author` | Always `null`. Nobody wrote a reminder. |
| `title` | The item's title, without spaces around it. `Untitled` if it has none. |
| `snippet` | When and where: the item's summary line without "To do" and without the people. The time is the item's own wall-clock time, with its zone in brackets. Empty for an item with no date and no place. The parts are joined by a middle dot (U+00B7) with a space on each side. |
| `time` | When the reminder was due, in milliseconds since the epoch. Not when it was sent. |
| `itemId` | The id of the planner item. |
| `route` | A path of this server that opens the item's wave. See below. |
| `tag` | The tag for the notification. The push of the same reminder has the same tag. |

The other kinds (`message`, `added`) are unchanged and do not have
`itemId`, `route` or `tag`.

**The route.** For now it is `/waveref/<waveId>`, the path the server
already redirects to the client at that wave (`/#<waveId>`), by way of the
sign-in page if nobody is signed in. The client's own address for a
planner item is being designed. Until then a client should open the item
from `waveId` and `itemId` and treat `route` as the fallback. When the
client has its route form, the node will send that in `route`; `waveId`
and `itemId` stay.

Like every notice, a reminder waits on the server for at most 2 minutes
and is lost at a restart. A client that is not asking `/search/changes` in
that time misses the notice. The push does not have that limit.

### What the client does

The web client shows the notice (`client/src/app/notifier.ts`). It keeps
the rules below; they are the contract for any client:

1. Accept `kind: "reminder"` in `finished`. Do not skip it for being the
   client's own person: `author` is `null`.
2. Show a notification with title `title`, body `snippet`, and tag `tag`.
   The service worker shows the push of the same reminder with the same
   tag, so the two replace each other.
3. Do not skip it because the person is looking at that wave. A reminder
   is about a time, not about news in the wave.
4. On a click, bring the window forward and open the item: by `waveId`
   and `itemId` once the client has a view for items, else go to `route`.
5. Give reminders their own switch in Settings, Notifications, next to
   the ones for messages and for being added. The Web Push subscription
   already has the kind `reminder` (`kinds` in
   `POST /push/web/subscriptions`).
6. A client that also rings by itself from the items it has loaded should
   use the same tag, `<waveId>/reminder/<due time in ms>`, so that its own
   notification and the node's show as one. For a wave id so long that
   the tag would pass 200 bytes of UTF-8, the first 16 bytes of the
   SHA-256 of the wave id, in hex, stand for the wave id. The web client
   makes the same tag (`reminderTag` in `client/src/util/reminderTag.ts`).

### One reminder, one ring

In a browser a reminder can arrive three ways. All three use the tag
`<waveId>/reminder/<due time in ms>`, so the browser shows one
notification and a later copy replaces an earlier one:

| Way | Where | Needs |
|---|---|---|
| The client rings by itself from the items it has loaded. | `Reminders` in `client/src/planner/stores/reminders.ts`, shown by `Notifier.show`. Also a note in the page, with "Open". | An open client. Works with `[planner] reminders` off. |
| The node's notice. | `Notifier.add`. | An open client and `[planner] reminders`. |
| The node's push. | The service worker, `client/src/platform/sw`. | Web Push switched on in this browser, with the kind `reminder`. |

- Inside one tab the first of the first two wins. The other finds the
  tag already shown and shows nothing.
- The switch "When a reminder is due" (Settings, Notifications) decides
  about the first two. It is off by default, like the other two switches.
  The note in the page shows in any case. The push has its own switch,
  per browser.
- A click on any of them opens the item in the Agenda
  (`#~agenda:<waveId>`). The client makes that route from `waveId`; it
  uses `route` only where it has no place for items. A tapped push with
  no open window opens `/#~agenda:<waveId>`.
- The service worker shows a reminder also while the person looks at the
  item's wave, and never closes it by itself.
- What stays: a notification the person closed can come back once, when
  a later copy arrives (the notice within 5 seconds, the push a little
  later). The client's own text is written on the device (its own zone
  and words) and the node's by the node, so the wording may change when
  one replaces the other.
- A wave id too long for the tag: the node and the client put the same
  hash in its place, so such a reminder shows once too. If the wave id
  alone is over 200 bytes, the push names no wave, and a tap opens
  `route`.

In the Resonator apps (iOS, Android) none of the three shows: a webview
has no `Notification` and no service worker. There the phone rings with a
local notification that the app scheduled
([native-bridge.md](native-bridge.md)). While the phone may show
notifications, the open client does not ring by itself at all, not with
a note either: the phone's notification is the one ring. Where the phone
may not, the note in the page is the ring. The node's `reminder` notice
is never passed to the app as a second notification.

## The push

With Web Push on, the node also calls `WebPush::push_reminder` for the
account. The service worker gets the message of
[web-push.md](web-push.md), with these values:

```json
{"v": 1, "kind": "reminder",
 "title": "Dinner",
 "snippet": "Fri 2026-11-27 18:00, 1 h (Asia/Yerevan) \u00b7 Cafe X",
 "author": null, "authorName": null,
 "waveId": "example.com/w+abc", "waveletId": null, "blipId": null,
 "itemId": "mx7nkf9r0fvnm",
 "route": "/waveref/example.com/w+abc",
 "tag": "example.com/w+abc/reminder/1795786200000",
 "time": 1795786200000}
```

`title`, `snippet`, `route`, `tag`, `waveId` and `itemId` are those of the
notice. `time` is when the node pushed, which is the due time or up to 15
minutes after it. The push goes to the browsers of the account that asked
for the kind `reminder`, with the limits and retries of every push. An
account without subscriptions costs one read.

## Storage

Migration 21, "planner: items, reminders and calendar addresses", adds
four tables. The store is `storage/planner_store.rs`.

```sql
CREATE TABLE planner_items (
    address TEXT NOT NULL,      -- a local account on the wave
    wave    TEXT NOT NULL,      -- 'domain/id'
    item_id TEXT NOT NULL,
    PRIMARY KEY (address, wave)
) WITHOUT ROWID;

CREATE TABLE reminders (
    address  TEXT NOT NULL,
    wave     TEXT NOT NULL,
    item_id  TEXT NOT NULL,
    reminder TEXT NOT NULL,     -- 'm30', 'w2026-11-27T09:00'
    due_at   INTEGER NOT NULL,  -- ms
    fired_at INTEGER,           -- ms; NULL while it waits
    PRIMARY KEY (address, wave, reminder)
) WITHOUT ROWID;

CREATE TABLE planner_scans (
    wavelet INTEGER PRIMARY KEY REFERENCES wavelets(id) ON DELETE CASCADE,
    version INTEGER NOT NULL    -- how far the job has read the wavelet
);

CREATE TABLE calendar_addresses (
    address    TEXT PRIMARY KEY,
    token_hash BLOB NOT NULL UNIQUE,  -- SHA-256 of the token
    created_at INTEGER NOT NULL
) WITHOUT ROWID;
```

`planner_items`, `reminders` and `planner_scans` are derived from the
waves. Bringing a wave's rows in step is one transaction, and doing it
twice changes nothing. The one thing that cannot be rebuilt is
`reminders.fired_at`: it is the only record that a reminder rang. If the
three tables are emptied, they fill again at the next start, and reminders
due in the last 15 minutes ring once more.

A row exists for a reminder that waits or that rang. A reminder that is
past and never rang here has no row.

### Catching up

At start the job compares `planner_scans` with the stored wavelets and
reads every root wavelet (`conv+root`) it has not read at its current
version. So changes made while the job was off, or lost in a crash, are
found. While it runs, it notes the version of every root wavelet that
changes and writes these down once a minute; a crash in between only means
some wavelets are read again at the next start.

The first start with the job on reads every root wavelet of the server
once. This runs in the background, 50 wavelets at a time, and loads each
wave into memory as any reader does. Later starts read only what changed.

## Time zones

Times in an item are wall-clock strings in the item's own zone. To know
the moment, the node needs the time-zone database. It uses `jiff` with
its bundled database (`tzdb-bundle-always`), and of it only one thing: the
offset of a zone at a moment.

Why `jiff` and not `chrono` with `chrono-tz`:

- **Size.** Measured on this machine with a release build of a program
  that asks one offset: the bare program is 342 KB, with `jiff` 900 KB
  (558 KB more), with `chrono` and `chrono-tz` 2245 KB (1902 KB more).
  The node is embedded in phone apps, so this counts.
- **Nothing read from the system.** The zone data is compiled in. The node
  behaves the same on a server, in a container without `tzdata`, and in a
  phone's sandbox. The cost: new zone rules come with a new build, not
  with the system's updates.
- **Licence.** `jiff` and `jiff-tzdb` are "Unlicense OR MIT"; `chrono` and
  `chrono-tz` are "MIT OR Apache-2.0". Both fit Apache-2.0. The zone data
  itself is in the public domain.
- **Dependencies.** `jiff` brings two crates (`jiff-core`, `jiff-tzdb`);
  `chrono-tz` brings `chrono`, `num-traits`, `phf`, `phf_shared` and
  `siphasher`. All are pure Rust.
- **Phones.** With these features `jiff` type-checks for
  `aarch64-linux-android` and `armv7-linux-androideabi`. A build for iOS
  was not tried: this machine has no iOS target.

The node does not use the library's own rules for turning a wall-clock
time into a moment. It does the two steps of `instant` in
`client/src/planner/model/dates.ts`, so that node and client agree to the
millisecond, also where clocks change:

- A whole day (`2026-11-27`) starts at midnight in the item's zone. A
  reminder of `-540` rings 540 minutes after that moment. On a day of 23
  or 25 hours that is not 09:00 on the wall.
- East of UTC, a time the clocks skip is taken an hour later, and of a
  time that comes twice the second one counts. West of UTC it is an hour
  earlier and the first one. This is what the client does; it is odd, and
  it is the same on both sides.
- A zone the database does not know counts as UTC. Names are matched
  without regard to case. Offsets as zone names (`+01:00`) are not known.

## Kept in step with the client

The item format is read by two code bases: TypeScript in the client and
Rust in the node. They are kept in step by one shared test file,
`crates/resonator-server/testdata/planner/items.json`:

- Rust: `crates/resonator-server/src/planner/tests.rs`.
- TypeScript: `client/src/planner/fixtures.test.ts`.

The file is JSON:

```json
{"about": ["..."],
 "cases": [
   {"name": "timed event",
    "about": "What the case is for.",
    "waveId": "example.com/w+f01",
    "zone": "UTC",
    "fields": [{"tag": "f", "attrs": {"k": "id", "j": "\"mwoov8bs01abc\""}}],
    "text": [{"tag": "body", "children": [{"tag": "line"}, "Dinner"]}],
    "textTime": 1795161605000,
    "expect": {"id": "mwoov8bs01abc", "title": "Dinner", "note": "",
               "start": null, "tz": null, "duration": null, "location": null,
               "startInstant": null,
               "reminders": [{"id": "m30", "at": 1795786200000}],
               "line": "", "changed": 1795161660005}}],
 "calendars": [
   {"name": "every dated item", "calendarName": "Resonator",
    "now": 1795773600000, "origin": "https://example.com",
    "cases": ["timed event"], "ics": "BEGIN:VCALENDAR\r\n..."}]}
```

- `fields` is the `planator` document of the root wavelet and `text` the
  root blip, each as a list of nodes: a string is text, an object is an
  element with `tag`, `attrs` and `children`. `null` means there is no
  such document. `textTime` is when the root blip last changed.
- `zone` is the zone of items that name none: the device's zone in the
  client, the `zone` setting in the node.
- `expect` is what must be read, or `null` if this is not an item. In
  `reminders`, `at` is `null` for a reminder that does not ring. `line` is
  the snippet of the notice. `changed` is the item's last change.
- A calendar names cases; `ics` is the exact file for those that have a
  date, with links under `origin`.
- `tags` lists tags of reminders: for a `waveId` and a due time `at`,
  the `tag` both sides must make, also where a hash stands for a long
  wave id. Rust: `tag` in `planner/job.rs`. TypeScript: `reminderTag`.
  These are written by hand, not by the update command.
- A case may have `inbox`: then it is an item as the node writes it for
  a post to an inbox address, and `inbox` is what was posted (`id`,
  `text`, `files`). The Rust test checks that the node writes exactly
  the case's `fields` and `text` for it.

The expectations are written by the TypeScript side, which is the
reference:

```sh
cd client
UPDATE_PLANNER_FIXTURES=1 npx vitest run src/planner/fixtures.test.ts
npx vitest run src/planner
cd .. && cargo test -p resonator-server planner
```

To add a case, add its input with `"expect": null`, run the first command,
read what was written, and make the Rust tests pass. A change of the item
format in the client that makes `fixtures.test.ts` fail is one the node
has to follow.

## The calendar address

With `calendar = true` an account can have one calendar address:

```
https://example.com/calendar/<token>.ics
```

Whoever has the address can read the account's dated items. Nothing else
is needed, and nothing else can be done with it. The token is 32 random
bytes, written as 43 characters. The node stores only its SHA-256, so the
address cannot be shown again later, and a copy of the database does not
give it away.

### Routes for the signed-in account

They take the session cookie or a bearer token. Looking needs the `read`
scope, changing needs `write`. With the calendar off they answer 404.

| Route | Does | Answers |
|---|---|---|
| `GET /calendar/address` | Says whether the caller has an address. | `200 {"exists": true, "created_at": 1795773600000}` or `200 {"exists": false, "created_at": null}` |
| `POST /calendar/address` | Makes the address, or a new one in place of the old. The old one stops working at once. No body. | `200 {"path": "/calendar/<token>.ics", "created_at": 1795773600000}` |
| `DELETE /calendar/address` | Drops the address. | `204`, or `404 {"status":"FAILED","message":"No calendar address"}` |

Common refusals: `401 {"status":"FAILED","message":"Not logged in"}`
without a caller, `403` for a token without the scope or a cross-site
request.

`path` is told once, in the answer to `POST`. The client makes the full
address from it and the origin it runs at, and shows it to the person
then: it cannot be asked for again. A Settings page shows "made on
<date>", a button to make a new one and a button to drop it. The web
client's is in Settings, "Calendar and inbox"; see
[inbox-address.md](inbox-address.md), "What the client's Settings must
offer". `GET /session` has `"calendar": true` while the calendar address
is on.

### The file

`GET /calendar/<token>.ics` needs no sign-in.

| Status | When |
|---|---|
| `200`, `text/calendar; charset=utf-8` | The address is valid. |
| `404`, empty body | Anything else: no such address, a dropped or renewed one, a malformed one. |
| `429` with `Retry-After` | This client address asked more than 30 times in ten minutes. |

The file holds the items of the account that have a date: every wave that
is an item and has the account as a participant, with a start that is a
wall-clock time. It is what `client/src/planner/model/ics.ts` writes for
the same items, byte for byte (the shared test file checks this):

- A timed item is a moment in UTC. With no length it takes 30 minutes.
- A whole day is a date, ending the next day.
- `UID` is `<item id>@planator`, so a calendar updates an entry in place.
- `SUMMARY` is the title (`Untitled` if empty), `DESCRIPTION` the note and
  the link, `LOCATION` the place, `URL` the link.
- The link is `<origin>/waveref/<waveId>`. The origin is the scheme and
  host the request came to (what a trusted proxy forwards), so the link
  works for whoever fetched the file.
- `LAST-MODIFIED` is the latest of: when the item was made, when its text
  changed, when a shared field was written.
- The calendar's name is `Resonator`. `PRODID` and the `@planator` in
  `UID` are those of `ics.ts`.

Reminders are not in the file (no `VALARM`), as in `ics.ts`.

Text is escaped as RFC 5545 asks: backslash, semicolon, comma and line
break (`Wine; bread` is written `Wine\; bread`).

### Safety

- The token is compared by its hash, and the stored hash is compared with
  the given one in constant time.
- The token is never logged. The node does not log request paths. A
  reverse proxy in front may: keep its access log private, or leave the
  path of `/calendar/` out of it.
- The limit of 30 requests in ten minutes per client address covers right
  and wrong tokens alike. A token has 256 bits; guessing is hopeless, the
  limit only keeps the cost of the file down.
- The file is served with `Cache-Control: no-store`.
- Renewing or dropping the address works at once. There is no way to see
  who fetched the file.

### On a device

In device mode the node refuses every request that is not from loopback
unless `device.allow_remote` is set. The calendar file is no exception.
So on a computer the address is `http://127.0.0.1:<port>/calendar/...`,
for a calendar app on the same machine, while the app runs. With
`allow_remote` it is reachable from other machines like the rest of the
node.

Phones do not use the calendar address: another app cannot reach a
sleeping app. There the plan is to write dated items into the system
calendar.

## Limits

| What | Limit |
|---|---|
| Lateness of a reminder | 5 seconds usually, 15 minutes at most |
| Reminders followed per item | 50 |
| Item id | 200 bytes |
| Items in one calendar file | 5000 |
| Calendar file requests per client address | 30 in ten minutes |
| Calendar addresses per account | 1 |

## What is not done

- The node's `route` is still `/waveref/<waveId>`. The client does not
  need it: it opens the item from `waveId`.
- Repeating items. The item format has none.
- Telling the person later about a reminder that was missed while the
  node was down for more than 15 minutes.
- A cache of the calendar file. Every request reads the account's items
  from their waves. With many items and a calendar that asks often this
  costs; the rate limit bounds it.
- Counters on `/metrics`.
- A build for iOS with the time-zone crate was not tried.
- `VALARM` entries in the calendar file.
- Federation: an item hosted on another server is followed here through
  its replica like any wave, but this was not tested with two servers.

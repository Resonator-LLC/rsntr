# Client architecture

The web client is one shell and a list of projections. A projection is a
view over the user's waves: Conversations, Agenda, Calendar, Notes and
Map, and Files where the server has it on (`docs/files.md`; a projection
says so with `available`). The shell knows no projection by name. It draws what the
registry holds.

Read this file and the code it names. Nothing else is needed to add a
projection.

## Folder map

All paths are under `client/src`.

| Path | What | May import |
|---|---|---|
| `client`, `concurrencycontrol`, `model`, `net`, `wire`, `util`, `index.ts` | The protocol library. No UI. | each other |
| `shared/` | UI used by more than one place: `editor/`, `wave/` (wave panel, dialogs, popups), `search/` (search store, digests, ensembles), `profiles/`, `waveapps/`, `styles/`, `icons.tsx`. | the library, `shared/` |
| `app/` | The shell: entry, services, session, navigation, route, registry, chrome, sign-in, settings. | the library, `shared/`, `platform/` |
| `projections/<id>/` | One folder per projection. `projections/index.ts` is the production list. | the library, `shared/`, `app/`, `planner/` |
| `planner/` | Planner model and sync (plain), `stores/` (signals), `ui/` (the UI kit). See "Planner". | the library, `shared/`, `app/` types |
| `platform/` | What depends on where the client runs: the native bridge of the apps and the reminder scheduler (see "Platform"), `sw/` (service worker), `push/` (Web Push), `request.ts` (see "PWA and push"). | the library, `app/` types, `app/appShell.ts`, `app/route.ts` |
| `integration/` | Tests of the library against a real server. | the library |
| `legacy/` | The page at the planner's old address, `/planator/`. See "The old planner address". | `app/route.ts`, `planner/sync/card.ts` |

Rules:

- `shared/` never imports `app/`, `projections/` or `planner/`.
- `app/` never imports `projections/`. The two exceptions are
  `app/main.tsx` and `app/registry.test.ts`, which read the production list.
- `app/` does not import `planner/`. The one exception is
  `app/services.ts`, which makes `services.planner`.
- `planner/` imports types only from `app/` (`import type`). What it needs
  of the application is handed to its constructors.
- `planner/model` and `planner/sync` import no Preact and no signals.
- A projection never imports another projection. Move what two of them
  need to `shared/` or `planner/`.
- Only `app/start.tsx` makes the objects of `platform/`. It hands them to
  `createServices` (`push`, `native`). `app/services.ts` and the settings
  page import their types. One more file of the shell calls into
  `platform/`: `app/nativeLink.ts` starts the reminder scheduler.

Files in `app/`:

| File | What |
|---|---|
| `main.tsx` | Entry of the build. Imports `styles.ts` first, then calls `startApp` with `PROJECTIONS`. |
| `styles.ts` | The shared style sheets in cascade order. |
| `start.tsx` | `startApp(root, projections)`: makes the services, renders `App`. |
| `App.tsx` | Root. Splash, sign-in screen or `Shell`, by `session.phase`. |
| `Shell.tsx` | Top bar, the place of the route, the tab bar. |
| `services.ts` | `AppServices`, `createServices`, `ShellState`. |
| `session.ts` | `SessionStore`: phase, session info, connection, saved state, sign in and out. |
| `navigation.ts` | `Navigation`: the route signal and the ways to change it. |
| `route.ts` | `Route`, `parseFragment`, `formatFragment`. Pure. |
| `projection.ts` | `Projection`, `ProjectionProps`. The contract. |
| `registry.ts` | `ProjectionRegistry`. |
| `chrome/` | `TopBar`, `ProjectionSwitcher` (+ `switcher.css`), `ShortcutsDialog`, `HostPendingIndicator`. |
| `auth/` | Sign-in and registration screen. |
| `settings/` | The settings page. `SettingsPlace.tsx` binds it to the services. |
| `changesFeed.ts` | `ChangesFeed`: the long poll of `/search/changes`, as a service. |
| `nativeLink.ts` | `NativeLink`, `services.native`: the Resonator app around the page. See "Platform". |
| `notifier.ts`, `prefs.ts`, `updateCheck.ts`, `viewport.ts`, `appShell.ts`, `clipboard.ts`, `typeAhead.ts` | Small services and helpers of the shell. |
| `testing.tsx` | Fakes for unit tests. Not in the build. |

## The Projection contract

`app/projection.ts`:

```ts
export interface ProjectionProps {
  readonly services: AppServices;
  /** The current route. `route.place` is this projection's id. */
  readonly route: Route;
  /** An element in the top bar for the projection's own controls. Null until the bar is drawn. */
  readonly topBarSlot: HTMLElement | null;
}

export interface Projection {
  /** `[a-z][a-z0-9-]*`, not `settings`. Used in routes and as the folder name. */
  readonly id: string;
  /** The name in the switcher: one short word. */
  readonly name: string;
  /** The icon in the switcher: an `<svg class="icon">`. */
  readonly icon: ComponentType;
  /** The view. */
  readonly component: ComponentType<ProjectionProps>;
}
```

What the shell promises:

- It mounts `component` while the route's place is the projection's id,
  and unmounts it when the place changes. A change of `route.path` or
  `route.wave` inside the same place re-renders it; it stays mounted.
- A new session (sign-out, sign-in) mounts everything afresh.
- It shows the projection in the switcher, in the order of the registry.

What the component must do:

- Render one root element: `<main class="app-body" id="main">`. It fills
  the room between the top bar and the tab bar. `app-body` is a flex row
  with padding on wide screens and none at phone width (`shell.css`).
- Take its state from `route` and from stores. It is unmounted when the
  user switches away, so state that must survive belongs in a store (see
  "Stores").
- Change the place only through `services.nav`.
- Put controls into the top bar with
  `createPortal(<...>, props.topBarSlot)` when `topBarSlot` is not null.
  At phone width the slot is a second row of the bar. It is hidden in
  settings, and while the main element has the class `app-body-wave`
  (Conversations sets it while a wave is open; others may do the same).
- Work at phone width first. See "Layout".

There is no "does this route belong to me" test. The route names its
place, so the shell never has to ask.

The contract grows by optional fields only.

## The services object

`app/services.ts`. Made once in `startApp`, passed to every projection as
`props.services`.

```ts
export interface AppServices {
  readonly client: WaveClient;            // the one connection; never make a second
  readonly session: SessionStore;         // phase, info, connection, saved state
  readonly profiles: ProfileStore;        // names and avatars by address
  readonly prefs: PrefsStore | null;      // display preferences of this device
  readonly notifier: Notifier;            // desktop notifications of notices
  readonly notifications: NotificationApi | null;
  readonly nav: Navigation;               // the route and how to change it
  readonly projections: ProjectionRegistry;
  readonly update: UpdateCheck | null;
  readonly native: NativeLink | null;     // the app around the page; see "Platform"
  readonly shell: ShellState;             // problem line, notes, shortcuts dialog
  readonly changes: ChangesFeed;          // tells when the account's waves changed
  readonly waves: SharedWaves;            // who holds which wave open
  readonly planner: PlannerServices;      // items, reminders; see "Planner"
  dispose(): void;
}
```

Useful members:

- `session.phase` (signal): `loading`, `unreachable`, `signedOut`,
  `signedIn`. `session.info` (signal): the server's session info.
  `session.address`: the signed-in address or null. `session.onDevice`:
  device mode. `session.epoch` (signal): bumped at each sign-in.
  `session.connection` (signal). `session.hasUnsavedWork()`.
- `nav.route` (read-only signal). `nav.go(route)`. `nav.showWave(target)`
  and `nav.showWave(null)`: open or close a wave in the current place.
  `nav.openWave(waveId)`: open a wave in Conversations, from anywhere.
  `nav.goToProjection(id)`. `nav.goHome()`. `nav.openSettings()`.
  `nav.linkFor(route)`: absolute URL. `nav.hrefFor(route)`: `#...`.
- `shell.report(text)`: show a problem line above the place.
  `shell.report(null)` clears it.
- `shell.say(text, action?)`: show a note over the place until it is
  dismissed (a reminder that rings, "The map knows no such place").
  `action` is one button: `{ label, run }`.
- `changes.onChange(listener)`: called after each change of the account's
  waves. `waves`: see "Planner", "Services".

All state is `@preact/signals`. Reading `.value` in a component
subscribes it.

## Route

`app/route.ts`:

```ts
export interface WaveTarget {
  readonly waveId: string;            // "example.com/w+abc"
  readonly waveletId: string | null;  // "example.com/conv+root"
  readonly blipId: string | null;     // "b+xyz"
}

export interface Route {
  /** A projection id, or "settings". */
  readonly place: string;
  /** The place's own sub-route: decoded text segments. Empty at its top. */
  readonly path: readonly string[];
  /** The wave (or planner item, which is a wave) shown, or null. */
  readonly wave: WaveTarget | null;
}
```

The fragment:

```
fragment = ""                                   ; conversations, no wave
         | waveref                              ; conversations, that wave
         | "settings"                           ; the settings page
         | "~" place *( "/" segment ) [ ":" waveref ]
place    = [a-z][a-z0-9-]*
segment  = encodeURIComponent(text), not empty
waveref  = domain "/" waveid [ "/" ( "~" | domain ) "/" waveletid [ "/" blipid ] ]
```

Examples:

| Fragment | Route |
|---|---|
| `#example.com/w+abc` | `{ place: "conversations", path: [], wave: { waveId: "example.com/w+abc", ... } }` |
| `#example.com/w+abc/~/conv+root/b+xyz` | the same wave, blip `b+xyz` |
| `#settings` | `{ place: "settings", path: [], wave: null }` |
| `#~agenda` | `{ place: "agenda", path: [], wave: null }` |
| `#~calendar/week/2026-12-03` | `{ place: "calendar", path: ["week", "2026-12-03"], wave: null }` |
| `#~calendar` | `{ place: "calendar", path: [], wave: null }`: the Calendar shows the span it last showed (`PlannerUi.calendarSpan`) |
| `#~notes:example.com/w+abc` | `{ place: "notes", path: [], wave: { waveId: "example.com/w+abc", ... } }` |

Facts:

- Old links keep working. A bare wave reference opens in Conversations.
  The server's `/waveref/<ref>` still redirects to `/#<ref>`.
- No collision. A wave reference starts with a domain, and a domain
  starts with a letter or digit. `~` cannot start one. Projection ids are
  never matched against the first segment of a bare fragment, so a server
  whose domain is `calendar` still works.
- `formatFragment` writes the short forms: `""`, a bare wave reference and
  `settings`. Conversations with a non-empty path is written
  `~conversations/...`.
- `parseFragment` never throws. Garbage is the default route. A place
  this build does not have leads to the home projection (`Navigation`).
- "This wave or item in projection X" is `projectionRoute(X, path, wave)`.
  The old `/planator/#wave=<id>` links map to such a route; see "The old
  planner address".
- `shared/wave/waveLinks.ts` recognises pasted wave links by the bare
  form only. Links of the `#~place:waveref` form are not yet previewed as
  wave links.

Helpers: `projectionRoute(id, path?, wave?)`, `waveRoute(waveId)`,
`withWave(route, wave | null)`, `SETTINGS_ROUTE`, `DEFAULT_ROUTE`,
`sameRoute`, `urlForRoute`.

## Settings

Settings is a place of the shell, not a projection: `#settings`, drawn by
`app/settings/SettingsPlace.tsx`. It is not in the switcher. `settings` is
a reserved id. `#~settings/<segment>` parses and gives
`route.path`; nothing reads the path yet. Use it for sections.

## Layout

- `.app` is a column: top bar, optional problem line, the place
  (`main.app-body`), tab bar.
- The break between wide and phone layout is the width of `.app` in em:
  `@container app (max-width: 47.99em)`. Use that query, not a media query
  on the screen width. Larger text switches to the phone layout sooner.
- The switcher is drawn twice by `ProjectionSwitcher`: in the top bar
  (`.switcher-top`, wide) and as the last child of `.app`
  (`.switcher-bottom`, phone). CSS shows one. With one projection
  registered neither is drawn. In a window narrower than 80em the top
  switcher shows icons only, and "Saved" goes, so the search box keeps
  its room; under 60em the mark stands for the product's name
  (`switcher.css`). The one button at the right is a gear with a dot for
  the connection; its words ("Offline", "Connecting...") show only while
  the server is not reached. It opens Settings, whose first section,
  "You", has Sign out; Notifications is the next. Only the search box gives way when the bar is full.
- A tab of the tab bar is as wide as its name needs. Where the names do
  not fit side by side (under 22em: very large text) the tabs show icons.
- At phone width the first row of the top bar is always one row.
  "Unsaved..." is a dot on the status button there, not words: words
  would wrap the bar to a second row and move the page each time a
  change is saved. `e2e/shell/bars.spec.ts` measures all of this at eight
  widths, at 200% text and in high contrast. Run it after adding a
  projection or anything to the top bar.
- The tab bar pads itself by the bottom safe area (`--safe-bottom`,
  set in `mobile.css`). While it shows, `.app-body` has no bottom padding.
- At phone width the tab bar is hidden while `route.wave` is not null (a
  wave or item takes the whole screen) and while the keyboard is open.
  So open a wave or item through `nav.showWave`, not through local state.
- Tab targets are at least 44px high.

## How to add a projection

1. Make `src/projections/<id>/`. Put the view in `<Name>.tsx`:

   ```tsx
   import type { ProjectionProps } from "../../app/projection";

   export function Agenda({ services, route }: ProjectionProps) {
     return (
       <main class="app-body" id="main">
         ...
       </main>
     );
   }
   ```

2. Make `src/projections/<id>/index.tsx` and export the `Projection`:

   ```tsx
   import type { Projection } from "../../app/projection";
   import { Agenda } from "./Agenda";

   function AgendaIcon() {
     return (
       <svg class="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
         <path d="..." />
       </svg>
     );
   }

   export const agenda: Projection = { id: "agenda", name: "Agenda", icon: AgendaIcon, component: Agenda };
   ```

3. Add it to `PROJECTIONS` in `src/projections/index.ts`. The order is the
   order of the switcher. Keep `conversations` first: the first is home.
   Add the id to the list in `app/registry.test.ts` ("holds no test
   projection") if it is new.
4. Give `route.path` a meaning if the projection has sub-views. Build
   links with `projectionRoute("<id>", [...])` and `nav.go`.
5. To open a wave or item inside the projection:
   `nav.showWave({ waveId, waveletId: null, blipId: null })`. Read it back
   from `route.wave`. To show a plain wave use `WavePanel` from
   `shared/wave/WavePanel.tsx`; `projections/conversations/Conversations.tsx`
   shows how to wire its props. To send the user to the wave in
   Conversations instead: `nav.openWave(waveId)`. A planner projection
   does none of this by hand: `PlannerLayout` shows the item or the wave.
6. Put the projection's CSS in its folder and import it from the view.
   Use the tokens of `shared/styles/tokens.css`. Prefix the class names
   with the projection id. The bundle keeps style sheets in the order of
   first import, and later rules win ties. `app/main.tsx` imports
   `app/styles.ts` before the projections for that reason; keep it first.
   A sheet imported by a projection lands after all shared sheets.
7. Add tests (see "Testing").

A large projection (Map) can load its code when first shown: make
`component` a small wrapper that does `import("./MapView")` and renders a
"Loading..." line until it resolves. Keep `app/updateCheck.ts` in the
entry chunk: it finds the build name from its own script URL.
`projections/map/index.tsx` does this; its e2e spec checks that the
entry chunk holds no Leaflet.

## Stores

- A store that one projection needs, and that may be lost when the user
  switches away: make it in the component with `useMemo` and dispose it in
  `useEffect`. `projections/conversations/conversationsStore.ts` is the
  example.
- A store that several projections share, or that must outlive a switch:
  it is a service. This is where the planner stores plug in:
  1. Write the store in `planner/` as a class over signals. Its
     constructor takes what it needs (`client`, `session`), not the whole
     `AppServices`, so it is easy to test.
  2. Add a field to `AppServices` (for example `readonly planner:
     PlannerStores`) and construct it in `createServices`, after `session`.
     Stop it in `dispose`.
  3. Load and clear by the session: in an `effect`, load when
     `session.phase.value === "signedIn"` (read `session.epoch.value` too,
     so a new session reloads) and clear otherwise.
  4. `app/testing.tsx` `testServices` goes through `createServices`, so
     tests get the new field too. Extend `fakeClient` with what the store
     calls.
- Do not make a second `WaveClient`. Do not keep state in module-level
  variables: tests make many services objects in one process.

The long poll of `/search/changes` is such a service: `services.changes`.
Desktop notifications and the planner's reminders are raised whichever
place is shown.

## Planner

The planner is calendar, notes and reminders as one thing: an item. Every
item is a wave. `planner/README.md` describes the part below the screen
(`planner/model`, `planner/sync`: plain TypeScript, no Preact, no signals).
This section is the part above it: the services, the UI kit, and how a
planner projection is built. Agenda (`projections/agenda/`) is the example.

| Path | What |
|---|---|
| `planner/stores/services.ts` | `PlannerServices`: `services.planner`. |
| `planner/stores/plannerStore.ts` | `PlannerStore`: the items as signals, and every change. |
| `planner/stores/reminders.ts` | `Reminders`: ringing while open, `nextReminders(n)`. |
| `planner/stores/ui.ts` | `PlannerUi`: filter words, folds, the Calendar's span. |
| `planner/stores/testing.ts` | `FakeSync`: items in memory, for unit tests. |
| `planner/ui/` | The UI kit. Import from `planner/ui` (its `index.ts`). |
| `planner/ui/planner.css` | Colour tokens and the shared classes. |

### Services

Three services were added for the planner. All are on `AppServices`.

`services.changes` (`app/changesFeed.ts`) is the one long poll of
`/search/changes`. It runs while someone is signed in, whatever is shown.

```ts
class ChangesFeed {
  readonly generation: ReadonlySignal<number>;   // counts the changes heard
  onChange(listener: () => void): Unsubscribe;   // after each change
}
```

The notices in its answers go to `services.notifier`: finished messages,
being added, and reminders that are due (`kind: "reminder"`). A list of waves
calls `onChange` and searches again (`SearchPanel`, the Agenda's unread
section). The planner store reads its items again. Do not poll
`/search/changes` anywhere else.

`services.waves` (`shared/wave/sharedWaves.ts`) counts who holds which
wave open.

```ts
class SharedWaves {
  attach(waveId: string): OpenWave;            // at once; wavelets come later
  open(waveId: string): Promise<OpenWave>;     // with its wavelets
  create(): Promise<OpenWave>;
  release(wave: OpenWave): void;               // one for each of the above
}
```

`WaveClient` has one `OpenWave` per wave and `close()` closes it for all.
So never call `client.openWave` and `wave.close()` in UI code: take the
wave from `services.waves` and release it there. The wave panel, the
search panel and the planner do. The wave is closed after the last
release, once its changes went out. `sharedWaves(client)` gives the same
object where there are no services (`shared/`).

`services.planner` (`PlannerServices`):

```ts
class PlannerServices {
  readonly store: PlannerStore;
  readonly reminders: Reminders;
  readonly ui: PlannerUi;

  routeOf(item: Item | string, place?: string): Route | null;  // default place: "agenda"
  itemOfRoute(route: Route): Item | undefined;
  openItem(item: Item): void;            // nav.showWave: the item editor, in this place
  closeItem(): void;                     // nav.showWave(null)
  openAsConversation(item: Item): void;  // the wave, in Conversations
  openAsItem(waveId: string): void;      // the item editor, in the Agenda
  newItem(fields?: NewItem, role?: Role): Promise<Item | null>;  // make, open, drop if left empty
}

class PlannerStore {
  readonly items: ReadonlySignal<readonly Item[]>;   // same array until something changes
  readonly status: ReadonlySignal<PlannerStatus>;
  readonly ready: ReadonlySignal<boolean>;           // the first round is done
  readonly byId: ReadonlySignal<ReadonlyMap<string, Item>>;
  readonly tree: ReadonlySignal<Node[]>;             // model/tree buildTree
  readonly drafts: ReadonlySignal<ReadonlySet<string>>;

  item(id: string): Item | undefined;
  itemOfWave(waveId: string): Item | undefined;
  adopt(waveId: string): Promise<Item | null>;
  refresh(): Promise<void>;
  whenSaved(): Promise<void>;

  create(fields?: NewItem): Promise<Item>;
  home(role: Role): Promise<Item>;                   // the "Scheduled" or "Map" note
  createIn(role: Role, fields?: NewItem): Promise<Item>;
  draft(fields?: NewItem, role?: Role): Promise<Item>;
  leave(id: string): void;                           // drops a draft left empty
  update(id: string, patch: ItemPatch): Promise<Item>;  // shows at once
  moveTo(id: string, parent: string | undefined, index: number): Promise<Item>;
  remove(id: string): Promise<void>;                 // shows at once
  open(id: string): Promise<OpenItem>;               // for an editor; close() it
  read(id: string, all?: boolean): void;             // marks the item's wave read
}

class Reminders {
  nextReminders(n: number): DueReminder[];   // soonest first
}
interface DueReminder { itemId; waveId; at; title; body; tag }

class PlannerUi {
  readonly query: Signal<string>;                      // the filter words
  readonly mapPosition: Signal<MapPosition | null>;    // where the Map last looked
  readonly closed: ReadonlySignal<ReadonlySet<string>>;  // folded notes of the tree
  fold(id: string, closed: boolean): void;
  readonly folded: ReadonlySignal<ReadonlySet<string>>;  // folded sections, "agenda.todos"
  foldSection(name: string, folded: boolean): void;
  readonly calendarSpan: ReadonlySignal<string | null>;  // how much the Calendar last showed
  keepCalendarSpan(span: string): void;
}
```

Facts:

- The store has one `PlannerSync` per session. It loads at sign-in and
  clears at sign-out. It is made with `watch: false`; the changes feed
  calls `refresh()`. The old robot `planator@<domain>` is ignored.
- An `Item` object never changes. A change gives a new object and a new
  `items` array. So `useMemo(() => ..., [items])` works.
- `update` and `remove` show at once. A failure is told in the shell's
  problem line and the item is read again. The promises reject too, but a
  caller need not catch: `void store.update(id, { todo: true })` is fine.
- Tidy: when the list is whole and a dated item has no parent, the store
  makes the "Scheduled" note. A view never does that itself.
- Drafts: `create()` makes a wave at once. `planner.newItem()` makes the
  item, opens it, and remembers it as a draft. When its editor closes
  with no text, place or people, the store removes it. A date alone does
  not keep it.
- Reminders ring once the list is whole: a note of the shell
  (`shell.say`, with "Open") and, where the browser allows and the
  switch "When a reminder is due" is on, a notification
  (`notifier.show`). In an app that may show notifications the client
  does not ring: the phone does (`quiet` of `PlannerServicesOptions`,
  `services.native.rings()`). What rang is kept in `localStorage`,
  so a reload does not ring it again. A reminder that passed while the
  client was closed rings at the next start if it is under 12 hours late.
- `reminders.nextReminders(n)` is the seam for ringing while the client
  is closed. In the apps `services.native` schedules local notifications
  from it (see "Platform").
  `routeOf(reminder.waveId)` is where a tap leads; `formatFragment`
  (`app/route.ts`) makes the fragment. `tag` is `<waveId>/reminder/<ms>`, the
  same on every path a reminder arrives by: the client's own ring, the
  node's `reminder` notice and the push. `docs/reminders.md`, "One
  reminder, one ring", has the rules.
- State that must outlive a switch of projection goes into `PlannerUi`.
  Give a fold a name that starts with the projection id.

### How a projection uses it

```tsx
import "./calendar.css";

import type { ProjectionProps } from "../../app/projection";
import { ItemRow, PlannerLayout } from "../../planner/ui";

export function Calendar({ services, route, topBarSlot }: ProjectionProps) {
  const { planner } = services;
  const items = planner.store.items.value;        // subscribes
  const chosen = route.wave?.waveId ?? null;
  return (
    <PlannerLayout services={services} route={route} label="Calendar" shape="wide">
      <div class="pl-view-inner">
        {items.map((item) => (
          <ItemRow key={item.id} item={item} chosen={item.waveId === chosen} onOpen={planner.openItem} />
        ))}
      </div>
    </PlannerLayout>
  );
}
```

- List items: read `planner.store.items.value` (or `tree.value`) in the
  component. Filter with `matches(item, planner.ui.query.value)`.
- Show "Opening..." while `planner.store.ready.value` is false.
- Open an item: `planner.openItem(item)`. It sets `route.wave`.
  `PlannerLayout` then shows the item editor. Never keep "the open item"
  in local state.
- Mark the open item in the list: compare `item.waveId` with
  `route.wave?.waveId`.
- Create: `planner.newItem(fields, role)`. Use the role `"scheduled"` for
  an item made on a day and `"map"` for a pin; none for a plain note. For
  an item that is not to be opened, call `planner.store.create`.
- Change: `planner.store.update(id, patch)`, `moveTo`, `remove`.
- A wave that is not an item (the Agenda's unread waves): call
  `nav.showWave(target)`. `PlannerLayout` shows the wave panel for it.
- The item editor has "Open as conversation". In Conversations a wave
  that is an item has a checkmark on "View as" and an "Open as item"
  command in that menu.
- "View as" in a wave's toolbar (`ViewAsTool`, in Conversations and over
  a wave shown in a planner view) opens the wave as a Note (Notes), an
  Event (Calendar, on the day of its start if it has one) or a Map point
  (Map), with the item beside the view, and as a File (Files) when the
  wave has files there (`filesPathOfWave`: under the inbox, or under
  Notes, Events or Todos). For the first three a wave that is no item is
  made one (`planner.store.convert`). It stays a conversation and stays
  in the inbox, where other items are left out: converting writes the
  data document `planator-conversation` (`CONVERSATION_DOC` in
  `planner/sync/fields.ts`), and the inbox asks for it (`inboxQuery` in
  `shared/search/ensembles.ts`).

### The UI kit

Everything is exported by `planner/ui/index.ts`.

| Export | What |
|---|---|
| `PlannerLayout` | The frame of a planner projection: `<main class="app-body">`, the view, and the item or wave of the route beside it. `shape="list"`: the view is a column at the left (Agenda, Notes). `shape="wide"`: the view takes the room, the item opens in a column at the right (Calendar, Map). At phone width one of the two shows. |
| `ItemPane` | What `PlannerLayout` shows for `route.wave`: `ItemEditor` for an item, `WavePanel` for any other wave. Use it alone only with a layout of your own. |
| `ItemEditor` | Text, to do, when, how long, remind, where, who, place in the tree, delete. Keyed by item id. |
| `ItemJump` | The "Open in Files" line for a folder in the wave panel's `banner`. |
| `ItemRow`, `ItemMarks` | An item as a row; the reminder, attachment and shared marks. |
| `DateField` | A date `YYYY-MM-DD` and a time `HH:MM` with a small calendar. |
| `Icon`, `iconPath` | The planner's icons by name. `iconPath` is for a switcher icon. |
| `itemTitle`, `firstLine`, `itemDetails`, `itemStart`, `itemWhen`, `away`, `clockNow`, `useClock` | Words about an item and its day. `useClock()` gives today and `HH:mm` and redraws as they move on. |
| `reminderLabel` | The words of a reminder. |

Dates and the tree are in the model: `import { dates, tree, lanes }
from "../../planner"`.

### CSS conventions

- `planner/ui/planner.css` holds the tokens `--pl-bg`, `--pl-card`,
  `--pl-tint`, `--pl-line`, `--pl-text`, `--pl-dim`, `--pl-accent`,
  `--pl-accent-text`, `--pl-fill`, `--pl-on-accent`, `--pl-danger`,
  `--pl-ok`, `--pl-shadow`. Use them, not hex values.
- The tokens take the colours of the look chosen in Settings (`--c-*`
  of `shared/styles/tokens.css` and `looks.css`), so a planner view looks
  like the rest of the client in every look, in light and dark and in
  high contrast. A look needs nothing for the planner.
- The look "Ember" (`data-look="ember"`) is the palette of the planner
  the views were ported from, for the whole client. Its `--c-*` side is
  in `looks.css`, its `--pl-*` side in `planner.css`; keep the two in
  step. Only there the three accent tokens differ, and only there the
  class `pl` maps the client's `--c-*` tokens to the planner's inside a
  planner view. Ember also draws reply threads with the lines of a tree
  (`looks.css`); no other look does.
- The accent has three tokens, so that text passes WCAG AA (the a11y
  spec checks it): `--pl-accent` for lines, borders and marks without
  text; `--pl-accent-text` for text in the accent colour; `--pl-fill`
  for a background that carries `--pl-on-accent` text.
- The class `pl` on a root gives it the planner's background and text
  colour. `PlannerLayout` and the editor set it.
- A new look: add its two blocks to `looks.css`, its name to `prefs.ts`
  and to the labels in `SettingsPage.tsx`, and to the list in
  `shared/styles/contrast.test.ts`, which checks every pair of its
  colours. Then add screenshots and an axe run for it (see "Ember" in
  `e2e/visual/` and `e2e/app/a11y.spec.ts`).
- Shared classes start with `pl-`: `pl-view-inner`, `pl-row`, `pl-label`,
  `pl-hint`, `pl-line`, `pl-input`, `pl-select`, `pl-small`, `pl-chip`,
  `pl-add`, `pl-link`, `pl-icon`. A projection's own classes start with
  its id.
- Tree lines: `pl-rail`, `is-on`, `pl-elbow`, `is-last`. The comment in
  `planner.css` says how a row uses them with `tree.flatten`.
- Sizes are rem and em, never px for text or spacing, so the text size
  setting scales them. A phone target is at least 2.75rem high.
- Phone first. Write the phone layout plain and put the wide one in
  `@container app (min-width: 48em)`.

### How to port a planator view

The source is `planator/web/src/lib/ui/<View>.svelte`.

1. Make the projection (see "How to add a projection"). Register it after
   `agenda`. The id is already in `app/registry.test.ts`.
2. Render `PlannerLayout` as the root. It is the `main` element.
3. Replace planator's stores:

   | planator | here |
   |---|---|
   | `visible()`, `store.items` | `planner.store.items.value` |
   | `store.ready` | `planner.store.ready.value` |
   | `find(id)` | `planner.store.item(id)` |
   | `ui.open = id` | `planner.openItem(item)` |
   | `ui.open === id` | `route.wave?.waveId === item.waveId` |
   | `ui.open = null` | `planner.closeItem()` |
   | `ui.query` | `planner.ui.query.value` |
   | `create(fields)` then open | `planner.newItem(fields)` |
   | `createIn(role, fields)` then open | `planner.newItem(fields, role)` |
   | `change(id, key, value)` | `planner.store.update(id, { [key]: value })` |
   | `moveTo`, `remove` | `planner.store.moveTo`, `planner.store.remove` |
   | `tree.closed[id]`, `fold(id, on)` | `planner.ui.closed.value.has(id)`, `planner.ui.fold(id, on)` |
   | `toast(text)` | `services.shell.say(text)` |
   | `<Editor id panes>` | nothing: `PlannerLayout` shows it |
   | `<Icon name size={16}>` | `<Icon name />` (`size` is in em) |
   | `item.remote`, `item.deleted` | gone: every item is a wave; a removed item is not in the list |

   Several `change` calls in a row become one `update` with one patch.
4. `$derived` becomes `useMemo` over `items` (or a plain expression).
   `$state` becomes `useState`. `$effect` becomes `useEffect`.
5. Move the view's `<style>` into `<id>.css`. Prefix the classes with the
   id. Replace `var(--bg)` and the like by `var(--pl-bg)`. Turn px into
   rem (16px is 1rem). Replace `@media (max-width: ...)` by the container
   queries of "Layout".
6. Put the view's controls (filter, "New", a month switcher) into the top
   bar: `createPortal(<...>, topBarSlot)`. `Agenda.tsx` reuses the
   classes `search-head`, `search-box` and `search-new` there.
7. Sub-views (month and week, a day) go into `route.path`, not into state.
8. Write `e2e/app/<id>.spec.ts` and `e2e/app/<id>.phone.spec.ts`.
   `e2e/app/support/planner.ts` has `switchTo`, `newItem`, `editor`,
   `itemText`, `setDate`, `wallIn`, `realProblems`, `noSidewaysScroll`.
   For unit tests of a view use `FakeSync`:
   `testServices(PROJECTIONS, { plannerSync: () => sync })`.
9. Add screenshots to `e2e/visual/planner.spec.ts` and look at them.

Pitfalls:

- Do not call `PlannerSync` or make a second one. Use the store.
- Do not make the "Scheduled" or "Map" note yourself. Use `newItem` with
  a role, or `store.home(role)`.
- Do not open or close waves with the client. `store.open(id)` is only
  for an editor of the text; the item editor has it already.
- No "Planator" in text the user sees. The data document keeps that name.
- The content security policy allows map tiles only from the server's
  `image_hosts` and place search only to its `place_search_hosts`; both
  come in the session info (`imageHosts`, `placeSearchHosts`). Use the
  first entry, never a host of your own. The editor shows "On the map"
  only when a projection with the id `map` is registered, and "Find" only
  when place search is allowed too.
- The CSP has no `data:` in `img-src`. A library that sets a data: URL on
  an image breaks it (Leaflet does to stop a tile:
  `projections/map/quietTiles.ts`). The e2e specs fail on any
  `securitypolicyviolation` (`e2e/app/support/map.ts`, `watchCsp`).
- A text typed into the item editor shows in `items` a moment later, not
  at once: it goes through the wave.
- An item is a wave, and what its owner writes would make it an unread
  wave. `create` and `update` of the store mark the owner's own writing
  read (the text and the info line, not what others wrote under it), and
  the item editor marks all of it read. A view that writes to an item's
  wave in another way calls `store.read(id)` after it.
- The a11y spec
  (`e2e/app/a11y.spec.ts`) checks the Agenda and the item editor with
  axe; add a new view there.

## Emoji reactions

Under a message, one chip per emoji with how many reacted; pressing one
sets or removes the user's own, and "React" (beside Reply and Edit, and in
the message menu) opens the picker (`shared/emoji/`). The reactions are in
a wavelet beside the conversation, which the client only reads
(`shared/wave/reactions.ts`: `readReactions`, and `ReactionStore`, one per
wave view, in `WaveUi.reactions`). The user's changes go to the server by
`POST /reactions` through a queue in `ReactionStore`: shown at once, sent
in the background, kept while there is no connection. The whole design is
in `docs/reactions.md`.

## Share and public waves

The "+" beside the participants opens Share (`ShareDialog` in
`shared/wave/chrome.tsx`, dialog kind `share`): the box that adds people
with its suggestions, the people of the wave with Remove, the link for
participants, and, where the server has public waves
(`SessionInfo.publicWaves`, passed by `WavePanel` as the optional
`publicWaves` of `WaveView`), "Public": off, anyone with the link, and
search engines too where the server offers that. The state is asked of
and set on the server (`WaveHttpApi.publicState`, `setPublicState`);
leaving "off" is confirmed first. The "Public" mark beside the
participants is read from the data document `public` of the root
conversation (`shared/wave/publicWave.ts`, `WaveUi.publicPlaces`), so
every participant sees it on any server. The public page itself is the
server's, not the client's. The whole design is in
`docs/public-waves.md`.

## Copy and Move of a message

The menu of a message has Copy and "Move to...". Either one holds the message
with the replies under it (`shared/wave/pendingThread.ts`, one signal for
the whole application, so it lasts while the user opens another wave).
While it is held, the menu of every message has "Paste as reply" and the
wave shows a bar with "Paste at end" and "Cancel" (Escape cancels too).

It is all done in the client, with ordinary operations
(`shared/wave/copyThread.ts`; `ConversationStore.holdThread`,
`pasteThread`). There is no server call for it.

- The copy is new messages with new ids. Their author is the user who
  pasted, their time is now, and they are unread for everyone.
- The replies keep their shape, inline replies their places in the text.
- Move is a copy, then the original is deleted once the server has the
  copy. So a failure in between leaves the message twice, never nowhere.
- The first message of a wave cannot be moved (it is the title), and a
  message cannot be moved into its own replies. Both can be copied.
- A file belongs to one wave for good. Pasting into another wave reads
  each file and uploads it again as a file of that wave
  (`StoreOptions.copyAttachment`, set up in `WaveView`). If a file cannot
  be copied the message still shows the old one, the user is told, and a
  Move keeps the original.
- Not carried: private replies (conversations anchored at a message).
  A wave app in a message is copied as it is and keeps showing the app
  data of the wave it came from.
- The wave the message is in is opened for the paste through
  `sharedWaves` (`StoreOptions.borrowWave`, set up in `WavePanel`).

### Move up, Move down

"Move up" and "Move down" in the same menu, and Alt+Up / Alt+Down on the
selected message, move a message one place among the messages of its
thread, with the replies under it (`WaveletBasedConversation.shiftBlip`,
`ConversationStore.shift`). Unlike "Move to...", it stays the same
message: same id, same author and time, nothing becomes unread, and an
editor open in it stays open.

- It is one operation on the manifest: the message's `blip` element is
  deleted with all in it and inserted again before or after its
  neighbour. The server does not count such a `blip` as a new message
  (`search/notices.rs`); a server older than this change tells it as one.
- The first message of a wave stays first, as it is the title: it does
  not move, and no message goes above it. In a reply thread every
  message moves.
- A reply that somebody else adds under the message at the very moment
  it moves loses its place in the manifest and is not shown (the same
  happens to a reply added under a message while it is deleted).
- The wave counts as changed, so it goes up in the lists.

### Folding a message

A message of the conversation itself (the root thread; not a reply, whose
thread collapses) folds to one line that stands for it and its replies:
who wrote it, how its text starts, how many replies and how many unread
(`FoldedBlipItem` in `shared/wave/Conversation.tsx`). The arrow at the
start of its header (in the same place folded or open), "Fold" in the menu, Left and Right on the selected
message, and "Fold all" / "Unfold all" in the toolbar (from three
messages on) do it; a click on the line, or Enter, unfolds. Not in the
original.

- The fold is the user's own. It is kept where the states of threads are,
  in the supplement (`m/presentation`), under the blip's id with the state
  `COLLAPSED`; unfolded is no entry. Blip ids and thread ids do not meet.
  So it follows the user to their other devices, live, and nobody else
  sees it. No server change (`ConversationStore.setFolded`, `foldAll`).
- A folded message has no editor view, and its replies are not rendered:
  a long wave that is mostly folded is cheap. The browser's find-in-page
  does not see folded text.
- It unfolds when something in it must be seen: a link to it or to a
  reply in it, "Next unread" and "Recent" landing in it, editing it,
  replying to it. A reply somebody else adds leaves it folded; the line
  counts it as unread. The selection can rest on a folded message, and
  Up and Down pass it as one stop.
- The message being edited, or holding the reply being edited, is not
  folded. The view rooted on a message ("Continue thread") has no folds.

### Opening at the first unread message

A wave that is opened shows where the reader stopped: `WaveView` calls
`ConversationStore.openAtUnread` once per opened wave, unless the link
names a message (it is focused instead) or the wave is new (its first
message is edited). The focus frame goes to `firstUnread()`, the first
unread blip in reading order (collapsed threads and folded messages
included, as for "Next unread"), with a `FocusRequest` of `block: "start"`,
so it is scrolled to the top of the view, and `dom: false`, so the keyboard
focus stays where the user was (the list of waves). Having the focus frame,
that message counts as read; the ones after it stay unread. With nothing
unread the wave opens at the top with no message focused.

The title, participants and toolbar move up with the messages while
scrolling down. Stopping partway leaves the remaining controls in place.
Scrolling up brings back the whole group. Editing keeps the toolbar
visible. The app bar and New message stay outside this group.

### Pasting and dropping images and files

The editor's paste handler (`shared/editor/view.ts`) hands the files of a
paste to `BlipViewOptions.onFiles` when `pasteAsFiles` (`paste.ts`) says so:
there are files and the HTML of the clipboard has no text of its own (a
screenshot, an image copied in a browser, files copied in a file manager;
not a copy from a word processor, which is text with a picture of it).
Paste as plain text never takes files.

The editor highlights the message while files are dragged over it.
Dropping files on a message being edited calls the same `onFiles` handler.
The editor places the caret at the drop point when the browser can find
it. Dragged text and HTML are ignored.

Pasted and dropped files open the same dialog as the Attachment button
(`{ kind: "attachment", files }`). It uploads files one after another and
inserts them at the caret. It stays open only to list the ones that failed.

The renderer shows original images and videos at their natural size up
to the width of the line. Hover or focus reveals the caption, size and
download link. Videos use the browser's controls. Files the browser
cannot decode stay available as links.

The toolbar's Paste button (shown where `navigator.clipboard.read` exists)
reads the clipboard itself (`pasteClipboard` in `chrome.tsx`): an image
goes the same way, text goes through the editor command `paste`, which
parses it as a paste event's. Browsers do not give copied files to that
API, so those need the key.

### The wave list's density

Settings, Wave list: Compact (the default: the title and one line of the
text, about 58 px a row) or Comfortable (two lines, about 82 px). A
preference of the device like the others (`density` in `app/prefs.ts`,
`data-density` on `<html>`); `search.css` sets the row's padding, gap,
picture size and lines from it. Rows of one list are the same height.

## Platform

`platform/` holds what depends on where the page runs. Nothing in it
knows a projection or the planner.

- `platform/native.ts`: the bridge to the Resonator apps (`apps/ios`,
  `apps/android`). `nativeBridge(window)` gives the one `NativeBridge` of
  the window. It has `available()`, `permissionStatus()`,
  `requestPermission()`, `schedule(reminders)`, `cancel(id)`,
  `notify(notice)`, `onOpened(listener)` and `onWake(listener)`. In a
  plain browser, and in an app that is older or speaks another protocol
  version, it is "not available": every call resolves to a harmless value
  and nothing throws. The protocol is in `docs/native-bridge.md`.
- `platform/reminderScheduler.ts`:
  `startReminderScheduler(bridge, nextReminders, options?)` keeps the
  app's local notifications topped up from a function that returns the
  reminders to come. Signals that function reads are followed.
- `app/start.tsx` wires `onOpened` to `nav.go(parseFragment(fragment))`:
  a tapped notification opens its route. It hands the bridge to
  `createServices` as `native`.
- `app/nativeLink.ts`: `NativeLink`, `services.native`. It joins the
  bridge and the planner, which do not know each other:
  - One scheduler per signed-in session. It starts when
    `planner.store.ready` is true and is disposed when the session ends.
    Its source is `planner.reminders.nextReminders(n)`, mapped by
    `nativeReminders`: the id is `<itemId>/<at>`, the route is
    `formatFragment(planner.routeOf(waveId))`.
  - At sign-out the app's schedule is emptied, so nobody's reminders ring
    on a phone they signed out of. Before the list of items is whole, the
    schedule of the last run stays.
  - `available` and `permission` are signals. `ask()` shows the system's
    question; only the "Allow" button of Settings, Notifications calls it
    (`app/settings/NativeSettings.tsx`). `rings()` says whether the app is
    there and may show notifications.
  - `notify(notice)` shows a notice through the app. The notifier calls
    it (`elsewhere` of `NotifierOptions`) for messages and for being
    added where the page has no `Notification` API, under the same
    switches. Reminders never go this way.
  - In a browser the bridge is not available: the row in Settings is not
    drawn and nothing is scheduled.

A `Reminder` is `{ id, at, title, body, route }`: `at` in milliseconds
since the epoch, `route` a fragment as `formatFragment` writes it.

Tests use a fake `NativePort`; no app is needed. `platform/fakeApp.ts`
has one that answers the whole protocol (`app/nativeLink.test.ts`,
`app/settings/nativeSettings.test.tsx`).

## Testing

CI runs, in `client/`:

```sh
npm ci && npm run typecheck && npm test && npm run build
RESONATOR_BINARY="$PWD/../target/debug/resonator-server" \
  RESONATOR_NODE_BINARY="$PWD/../target/debug/resonator" npm run test:e2e
```

The binary paths must be absolute. Build `dist` before the e2e run.

Unit tests (Vitest) sit next to the source: `x.test.ts`, `x.test.tsx`.

- Start a file that needs a DOM with `// @vitest-environment happy-dom`.
- `app/testing.tsx` has the fakes: `fakeLocation(fragment)` (with `back()`
  and `visit()`), `fakeClient()`, `testProjection(id)`,
  `testServices(projections, { fragment })`. `testServices` gives real
  services over a fake location and client. Call
  `await services.session.start()` to sign in as `me@example.com`.
- `app/Shell.test.tsx` shows how to render the app with a registry of test
  projections.

End-to-end tests (Playwright) are in `client/e2e`. Three projects
(`playwright.config.ts`):

- `desktop`: every `*.spec.ts` except the phone ones, in Chromium.
- `phone-chromium` (Pixel 7) and `phone-webkit` (iPhone 15): every
  `*.phone.spec.ts`, once each. Use the `page` fixture there; a context
  made with `browser.newContext()` does not get the phone profile.

Each projection gets a `<id>.phone.spec.ts` next to its desktop spec.

- `e2e/app/support/servers.ts` starts the real server and serves `dist`
  with the server's CSP. `e2e/app/support/app.ts` has `createUser`,
  `signIn`, `watchProblems`, `shoot`.
- `e2e/shell/` tests the switcher and the tab bar. The production
  registry must never hold a fake projection, so `e2e/shell/harness/` is
  a page that starts the real app with one more projection ("Probe"),
  served by Vite with the API proxied to the test server
  (`e2e/shell/support.ts`). The built client has five projections
  (Conversations, Agenda, Calendar, Notes, Map) and Files, shown where
  the server has it on; the specs of each in
  `e2e/app/` go through its switcher and tab bar.
- Screenshot tests (`npm run test:visual`) compare pixels of the built
  client. They need Docker (`DOCKER="sudo -n docker"` where it needs
  sudo). CI runs them. Run them after any change to CSS or to the order of
  imports: the other suites do not see a changed cascade.

## PWA and push

The client can be installed (Add to Home Screen) and gets Web Push from
the server. The server's side is `docs/web-push.md`.

Files, all under `platform/`:

| File | What |
|---|---|
| `sw/sw.ts` | Entry of the service worker. Only binds the worker's events. |
| `sw/logic.ts` | Pure: push to notification, the address a tap opens, which requests are answered from the cache, which caches are dropped. |
| `sw/handlers.ts` | Install, activate, fetch, push, notificationclick, pushsubscriptionchange, over an environment that tests fake. |
| `sw/page.ts` | The page's side: registering, and the worker's messages. |
| `push/api.ts` | The routes `/push/web/*`. Used by the page and the worker. |
| `push/pushStore.ts` | `PushStore`, `services.push`: the switch, the kinds, the list of browsers, upkeep. |
| `push/support.ts` | Whether the browser can take push; the iPhone case. |
| `request.ts` | `Requester`: one function that sends a request. `HttpTransport.request` fits it. |

Build: the `serviceWorker` plugin in `vite.config.ts` builds `sw/sw.ts`
into `dist/sw.js` after the client, as one classic script. It gives it the
list of the build's files and a name for the build (a hash of the page and
the file names). So `sw.js` changes whenever the build does. The node
serves `/sw.js` with `no-cache` (`crates/resonator-node/src/web.rs`). The
server's CSP `default-src 'self'` covers the worker.

Where the worker runs (`sw/page.ts`):

- Only in a built client. Not in the Vite dev server.
- Not on a device node and not in the Resonator apps. A device has no Web
  Push, and its files come from the node on the same machine. A worker
  found there is removed.
- A registration that fails is ignored.

Cache rules (`cacheRule` in `sw/logic.ts`):

- `/assets/*`: cache first. The names have content hashes.
- A navigation to `/` without a query: network first. The kept page is
  used when the network fails, the server answers with an error, or no
  answer came in 3 seconds. A good answer renews the kept page.
- Everything else is not answered by the worker, so the browser asks the
  server as before. That is every API path, `/socket`, `/ledger`, `/push`,
  `/version`, wave links and `/?token=`. Nothing of them is ever kept.
  Offline on the web stays dropped: the app opens and says it cannot
  reach the server.
- Caches are named `resonator-app-<build>`. A new worker takes over at
  once, and drops all but its own cache and the one before.

New builds: `app/updateCheck.ts` works as before. It asks `/version`,
which the worker never answers, and reloads. The reload gets the new page
because the page is network first. Do not make the page cache first: the
reload would then get the old page again.

Push (`onPush` in `sw/handlers.ts`):

- Every push shows a notification, with the server's `tag`. The text and
  the tag are those of `app/notifier.ts`, so a tab's notification and the
  push replace each other.
- A push that cannot be read, or of an unknown kind, shows a plain
  "Something is new." Browsers end a subscription that stays silent.
- If a window that is visible and focused shows that wave, the
  notification is shown silently and closed at once. The worker asks the
  window (`resonator:watching`); it does not trust `client.url`.
- A reminder is the exception: it is shown also to someone who looks at
  its wave (`watchedWave`), with the tag of the client's own ring.
- A tap focuses a window and sends it `resonator:open` with the address,
  or opens a window. The address is `/#<fragment>` in the form of
  `app/route.ts`. For a reminder it is the item in the Agenda,
  `/#~agenda:<waveId>` (`ITEM_PROJECTION` in `sw/logic.ts`), or the
  reminder's `route` if the push names no wave.

Subscribing (`PushStore`):

- Off by default per person. The browser remembers which account
  switched push on (`localStorage` `resonator.push`).
- The switch shows when `/session` has `web_push: true`, the browser has
  service workers, `PushManager` and `Notification`, and this is not a
  device or an app. On an iPhone or iPad in a browser tab it shows how to
  add the app to the Home Screen instead (`support.ts`).
- Without a subscription, a sign-in asks the server nothing.
- Sign-out: `SessionStore.signOut` awaits `beforeSignOut`, which removes
  the server's entry and unsubscribes, for at most 4 seconds.
- If the server ends the session, the browser's subscription is ended 10
  seconds later, unless the same person is back by then. Another person
  signing in ends it at once.
- At each sign-in with a subscription: a subscription for another server
  key is made again; one the server no longer lists is posted again.

## Ledger

When `/session` has `ledger: true`, Settings shows the balance under the
address, with the entries behind a button. The server's side is
`docs/ledger.md`.

- `app/settings/ledgerStore.ts`: `LedgerApi` (`/ledger/balance`,
  `/ledger/entries`, `/ledger/settings`), `LedgerStore`, and the text
  functions. `app/settings/LedgerSettings.tsx` draws it.
- The store is made in `SettingsPlace` for each showing of the page. It
  is not a service: only Settings shows the balance.
- It reads on open, and again when the window gets the focus back or
  becomes visible. There is no cheap signal for "an agent answered", and
  Settings is never shown next to a wave, so reading on open is enough.
- Entries are read 50 at a time, the next page with `next_before`.
- On a device (`/session` has `device`), a section "Ledger" has the
  switch, bound to `GET` and `PUT /ledger/settings`. A server answers
  404 there and shows no switch.
- The unit has no name in the client. The text is the server's `display`,
  or `balance` in `unit.decimals` with `unit.name`.
- A session only reads. Nothing in the client changes a balance.

## The old planner address

The planner was a web app of its own at `/planator/`. The info lines it
wrote into item waves link to `/planator/#wave=<wave id>`, and those
lines stay in people's waves. The fragment never reaches a server, so
the redirect is a page:

- `planator/index.html` (next to `index.html`) and `src/legacy/`. The
  script `legacy/planator.ts` calls `legacyTarget(location.hash)`
  (`legacy/redirect.ts`) and replaces the address.
- `#wave=<id>` becomes `/#~agenda:<waveref>`: `legacyLinkWave`
  (`planner/sync/card.ts`) reads the id, and the route is
  `projectionRoute("agenda", [], wave)`, as `planner.routeOf` gives it.
  No fragment, or one that names no wave, becomes `/#~agenda`. The result
  always starts with `/#`, so it cannot lead off the server.
- Build: the plugin in `vite.config.ts` builds the page after the client
  (`buildLegacyPage`) into `dist/planator/index.html` and
  `dist/assets/planator-<hash>.js`. It is a build of its own, so the
  client's bundle is not split for it. The script is external: the CSP
  `default-src 'self'` allows no inline script. The service worker does
  not keep it.
- `public/planator/service-worker.js` takes the place of the old app's
  worker. It removes the old caches and itself and loads the page again.
  Its name must stay.
- The node serves the page at `/planator/` and `/planator/index.html`,
  the worker at `/planator/service-worker.js`, and nothing else under
  `/planator/` (`crates/resonator-node/src/web.rs`). The Vite dev server
  serves `planator/index.html` by itself.

## Calendar address and inbox address

When `/session` has `calendar: true` or `inbox: true`, Settings shows the
section "Calendar and inbox". The server's side is `docs/reminders.md`
("The calendar address") and `docs/inbox-address.md`.

- `app/settings/addressStore.ts`: `AddressApi` (`GET`, `POST` and
  `DELETE /<kind>/address`, the kind being `calendar` or `inbox`) and
  `AddressStore`, one per kind. `app/settings/AddressSettings.tsx` draws
  one.
- The stores are made in `SettingsPlace` for each showing of the page,
  like the ledger's. They are not services.
- The server tells an address once. The store keeps the whole URL in
  `fresh` while the page shows it, and drops it at "I have copied it" and
  when the page is left. It is never written to storage and never logged.
- The URL is the server's `path` on the origin the client runs at. A
  `path` outside `/<kind>/` is refused.
- Making a new address and dropping one ask once more.
- `app/settings/addressTesting.ts` has a stand-in for the routes.

Words: code says "ledger" and "balance" for money, never other names.
Comments and docs are plain short sentences in ASCII.

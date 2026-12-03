# Client architecture

The web client is one shell and a list of projections. A projection is a
view over the user's waves: Conversations today; Agenda, Calendar, Notes
and Map later. The shell knows no projection by name. It draws what the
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
| `planner/` | Planner model, sync and stores. Owned by the planner work. | the library, `shared/`, `app/` types |
| `platform/` | What depends on where the client runs: `sw/` (service worker), `push/` (Web Push), `request.ts`. Reserved: native bridge, notifications. See "PWA and push". | the library, `app/` types, `app/route.ts` |
| `integration/` | Tests of the library against a real server. | the library |

Rules:

- `shared/` never imports `app/`, `projections/` or `planner/`.
- `app/` never imports `projections/`. The two exceptions are
  `app/main.tsx` and `app/registry.test.ts`, which read the production list.
- A projection never imports another projection. Move what two of them
  need to `shared/` or `planner/`.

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
  readonly shell: ShellState;             // problem line, shortcuts dialog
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
  The old `/planator/#wave=<id>` links map to such a route.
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
  registered neither is drawn, and the app looks as it did before
  projections.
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
   Conversations instead: `nav.openWave(waveId)`.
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

Known gap, for whoever builds the next projection: the long poll of
`/search/changes` runs inside `SearchPanel` (Conversations). While another
projection is shown, the list is not refreshed and no desktop notification
is raised. Before a second projection ships, move that poll into a service
(`watchChanges` in `projections/conversations/SearchPanel.tsx`; it feeds
`services.notifier.add`). The Agenda's unread section needs the same feed.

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
  (`e2e/shell/support.ts`). Once a second real projection is registered,
  the built client can be tested directly.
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
- A tap focuses a window and sends it `resonator:open` with the address,
  or opens a window. The address is `/#<fragment>` in the form of
  `app/route.ts`, or the reminder's `route`.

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

Words: code says "ledger" and "balance" for money, never other names.
Comments and docs are plain short sentences in ASCII.

# Native bridge

The iOS and Android apps are WebViews around the web client. The bridge
lets the client ask the app for what a WebView cannot do:

- ring **reminders** as local notifications, with the app closed and the
  phone offline;
- show a **notice** (such as a new message) while the app is not in front;
- learn that the person **tapped a notification**, and which route to open.

Nothing of this leaves the phone. The notifications are local: no push
service sees a title, a text or a route. This is in line with the rule
that push wakes carry no content ([push-relay.md](push-relay.md)).

Code:

| Where | What |
|---|---|
| `client/src/platform/native.ts` | The client's side: `NativeBridge`, `nativeBridge(window)`. |
| `client/src/platform/reminderScheduler.ts` | Keeps the app's schedule topped up: `startReminderScheduler`. |
| `client/src/app/start.tsx` | Opens the route of a tapped notification. Hands the bridge to the services. |
| `client/src/app/nativeLink.ts` | `services.native`: starts the scheduler per session from the planner's reminders; the permission state. |
| `client/src/app/settings/NativeSettings.tsx` | Settings, Notifications: "Notifications on this phone" and the button that asks. |
| `apps/ios/Resonator/NativeBridge.swift` | iOS: the message handler and the notification delegate. |
| `apps/android/.../NativeBridge.kt` | Android: the message listener. |
| `apps/android/.../Notifications.kt`, `Reminders.kt` | Android: channels, alarms, the stored schedule. |

## Client API

```ts
interface Reminder { id: string; at: number; title: string; body: string; route: string }
interface NativeNotice { id: string; title: string; body: string; route: string }
type NativePermission = "granted" | "denied" | "default" | "unavailable";

nativeBridge(win?: object): NativeBridge        // one per window

class NativeBridge {
  available(): Promise<boolean>;
  platform(): Promise<string | null>;           // "ios", "android"
  permissionStatus(): Promise<NativePermission>;
  requestPermission(): Promise<NativePermission>;
  schedule(reminders: readonly Reminder[]): Promise<number>;   // how many were scheduled
  cancel(id: string): Promise<void>;
  notify(notice: NativeNotice): Promise<boolean>;              // whether it was shown
  onOpened(listener: (route: string) => void): () => void;
  onWake(listener: () => void): () => void;
  onPermission(listener: (permission: NativePermission) => void): () => void;
  soonest(reminders: readonly Reminder[], limit?: number): Reminder[];
}

startReminderScheduler(
  bridge: NativeBridge,
  nextReminders: (n: number) => readonly Reminder[] | Promise<readonly Reminder[]>,
  options?: { onChange?, page?, debounceMs?, everyMs? },
): { refresh(): Promise<void>; dispose(): void }
```

- `at` is milliseconds since the epoch. `route` is a URL fragment of the
  client, with or without `#` (see "Route" in `client/ARCHITECTURE.md`).
- `schedule` replaces the whole schedule. It drops reminders already due,
  keeps one per id and sends the soonest 64. iOS holds at most 64 pending
  local notifications for one app, and Android keeps to the same number.
- In a plain browser, in an app older than the bridge and in an app that
  speaks another protocol version, the bridge is not available:
  `available()` is false, `permissionStatus()` is `unavailable`,
  `schedule` gives 0, `notify` gives false. Nothing throws.
- `requestPermission` shows the system's question. Call it from a tap,
  with a line on the screen that says what the notifications are for.
  The scheduler never asks.

### Wiring the reminders

`NativeLink` (`client/src/app/nativeLink.ts`) does this for the planner:

- It starts one scheduler when someone is signed in and the planner's list
  of items is whole, and disposes it when the session ends.
- A reminder's `id` is `<item id>/<time in ms>`. Its `route` is the item
  in the Agenda, `~agenda:<waveId>`. `title` and `body` are the planner's.
- At sign-out it sends an empty schedule. Nothing rings for an account
  that signed out of the phone.
- It never asks for the permission. Settings, Notifications has the row
  "Notifications on this phone" with the state (Allowed, Not allowed, Not
  asked yet). While the state is "Not asked yet" the row has the button
  "Allow", which calls `requestPermission()`. The line under it says what
  the notifications are for. When the phone refuses, a second line points
  to the system settings. The row is drawn only where `available()` is
  true.

Notices: the client's notifier (`client/src/app/notifier.ts`) hands
finished messages and "added you" to `notify` when the page has no
`Notification` API and the phone allows notifications. The id is the
notice's tag, the route the wave at the message. The switches of
Settings, Notifications decide per kind
([notifications.md](notifications.md), "Phone apps"). Reminders never go
through `notify`.

One ring per reminder: while the phone may show notifications
(`permissionStatus()` is `granted`), the open client does not ring for a
reminder by itself. It shows no note in the page and no notification of
its own, also for reminders that passed while the app was closed: the
phone rang for those. The cost is on Android 12 and later, where a local
notification can be minutes late (see "Android" below) and the page would
have been on time. While the phone may not show notifications, the page
rings with its note, as in a browser.

The scheduler itself knows no planner. Anything can give it one function
that returns the reminders to come. It is called once per signed-in
session:

```ts
import { nativeBridge } from "../platform/native";
import { startReminderScheduler } from "../platform/reminderScheduler";

const scheduler = startReminderScheduler(nativeBridge(window), (n) => nextReminders(n));
// at sign-out: scheduler.dispose();
```

Signals that the function reads are followed. For a source that is not
in signals, pass `options.onChange`. The schedule is handed over at the
call, on each change (500 ms apart at least), when the page is shown
again, on a silent wake (iOS, if the page runs then), every 15 minutes
while the page lives, and when the person answers the permission
question.

## Protocol, version 1

Messages are JSON texts. Every message has `v`, the protocol version.

### Transport

| | Client to app | App to client |
|---|---|---|
| iOS | `window.webkit.messageHandlers.resonatorNative.postMessage(text)` | the app calls `window.__resonatorNativeReceive(text)` |
| Android | `window.resonatorNative.postMessage(text)` | `window.resonatorNative.onmessage({ data: text })` |

The client looks for the bridge only if the user agent names the app
(`ResonatorApp/<version>`).

### Requests

A request is `{ "v": 1, "id": <number>, "type": <string>, ... }`. The app
answers each with `{ "v": 1, "re": <the id>, "ok": true, ... }` or
`{ "v": 1, "re": <the id>, "ok": false, "error": <string> }`.

| `type` | Fields | Answer |
|---|---|---|
| `hello` | none | `platform` (`ios`, `android`), `maxPending` (64), `opened` (a route or null) |
| `permissionStatus` | none | `permission`: `granted`, `denied`, `default` |
| `requestPermission` | none | `permission`, after the person answered |
| `schedule` | `reminders`: array of `{id, at, title, body, route}` | `scheduled`: number |
| `cancel` | `reminderId` | nothing more |
| `notify` | `notice`: `{id, title, body, route}` | `shown`: boolean |

Errors: `version` (the app does not speak this `v`), `unknown` (the app
does not know this `type`).

`hello` is the first request of a page. Its `opened` is the route of the
notification that started the app, if one did. The app gives each route
once.

Limits, kept on both sides: id 200 characters, title 200, body 500,
route 2000.

### Events

An event is `{ "v": 1, "event": <string>, ... }`. Events go only to a
page that has said hello.

| `event` | Fields | When |
|---|---|---|
| `opened` | `route` | The person tapped a notification while the page lives. |
| `wake` | none | iOS only: a silent push woke the app. |

A tap that comes while no page has said hello is kept, and given in the
answer to the next `hello`.

### Versions

- A client sends `v: 1`. An app that does not speak it answers
  `ok: false, error: "version"`, and the client reports "not available".
- An app without the bridge has no handler object. The client reports
  "not available".
- An old client in a new app never says hello. The app then sends
  nothing. Reminders already scheduled still ring.
- A request type the app does not know gets `error: "unknown"`, so new
  types can be added within version 1. A change to an existing message
  needs version 2.

## Origins

The WebView shows one origin at a time: the node on loopback
(`http://127.0.0.1:<port>`, device mode) or the server the person chose
(for example `https://rsntr.net`). Links to other origins open in the
browser, not in the WebView.

The bridge is given to **the main frame of that one origin**:

- The node on loopback may use it.
- The chosen server may use it. The person chose it and it already
  controls the whole page. What it gains is local notifications on this
  phone, with texts it chooses, and the routes of taps.
- Frames inside the page (wave apps, embedded content) may not. Other
  origins may not.

How this is kept:

- **iOS.** The handler checks `frameInfo.isMainFrame`, that the message
  comes from the WebView shown, and that the frame's security origin is
  the node's or the chosen server's (`NodeHost.isNodeURL`). Answers and
  events are only sent while the WebView's URL is of that origin.
- **Android.** The app uses `WebViewCompat.addWebMessageListener` with
  one allowed origin rule, the exact origin with its port. The WebView
  injects the object only into frames of that origin. Each message
  carries its origin and `isMainFrame`, and both are checked again. The
  listener is replaced when the origin changes (a restarted node has a
  new port). `addJavascriptInterface` is not used, because it shows the
  object to every frame. A WebView too old for message listeners gets no
  bridge.

The Android activity is exported (it is the launcher). Another app can
start it with a route. The route is only handed to the client, which
treats it as a fragment and never throws on garbage.

## Location

The Map's "Where I am" and the item editor's "Here" call
`navigator.geolocation.getCurrentPosition` in the page. This does not go
through the bridge: the WebView answers the page itself. The apps only
declare the permission and decide which page gets an answer. The position
stays in the page. It reaches a node only when the person stores it in an
item ("Here").

- **Android.** The manifest declares `ACCESS_COARSE_LOCATION` and
  `ACCESS_FINE_LOCATION`. Nothing is asked at install or at start.
  `WebChromeClient.onGeolocationPermissionsShowPrompt` in `MainActivity`
  is called when a page asks. It answers no to every origin but the node's
  or the chosen server's (`LocationRule.mayAsk` with `NodeHost.isNodeUrl`,
  the rule of "Origins" above). For that origin it asks Android for the
  permission if the app does not hold it yet, and answers when the person
  has. Rough or exact, either is enough. The answer is never kept by the
  WebView (`retain` is false), so Android's own permission decides each
  time.
- **iOS.** `Info.plist` has `NSLocationWhenInUseUsageDescription`. With
  it, WKWebView asks by itself when the page first asks: first the
  system's question for the app, then WebKit's own question for the page.
  WKWebView has no public delegate call for geolocation (there is one for
  the camera and the microphone, not for the position), so the app cannot
  refuse by origin in code. What keeps other origins out: the WebView's
  main frame only ever loads the node's or the chosen server's pages
  (`decidePolicyFor` in `WebView.swift`), and a frame of another origin
  gets no position unless the page allows it (`allow="geolocation"`).
  The client draws no frames today and must never set that.
- A person who says no sees "Could not get the position" in the client.
  The map and the items work without a position.

## Permissions and store review

### iOS

- **Notifications.** No Info.plist key and no new capability. The system
  asks only when the client calls `requestPermission`, with `.alert` and
  `.sound`. Before that call, the client must say on screen what the
  notifications are for (App Review guideline 4.5.4 and the Human
  Interface Guidelines). Suggested line: "Resonator can remind you of
  your items with a notification on this phone. Nothing is sent to a
  server for this."
- **Camera.** `NSCameraUsageDescription` now reads: "Resonator uses the
  camera to scan the pairing code of your other device and to take
  pictures you attach to messages." The scanner uses AVFoundation
  (`AVCaptureMetadataOutput`). VisionKit's `DataScannerViewController`
  was not chosen: it needs newer hardware and adds nothing here.
- **Location.** `NSLocationWhenInUseUsageDescription` (new) reads:
  "Resonator shows where you are on the map and can add your place to an
  item when you ask for it." When in use only; no background location
  and no "always" key. App Store Connect's privacy answers need "Precise
  location, not linked, app functionality" if the store listing does not
  have it yet.
- The remote notification background mode and the push entitlement are
  as before.
- A reminder that comes due while the app is in front is shown as a
  banner. A notice is not shown while the app is in front.
- Reminders use time interval triggers. iOS drops pending notifications
  past the 64th, so the client always sends the soonest.

### Android

- **`POST_NOTIFICATIONS`** (new). Asked at run time on Android 13 and
  later, only when the client calls `requestPermission`.
- **`RECEIVE_BOOT_COMPLETED`** (new). Alarms are lost when the phone
  restarts. `ReminderReceiver` sets them again after a restart and after
  an update of the app, and shows what came due meanwhile.
- **No exact-alarm permission.** `USE_EXACT_ALARM` is only for apps whose
  main purpose is an alarm clock or a calendar (Play policy), and
  `SCHEDULE_EXACT_ALARM` is off by default for new installs on Android 14
  and later and needs a trip to the system settings. So the app declares
  neither. What it does instead:
  - Before Android 12 exact alarms need no permission:
    `setExactAndAllowWhileIdle`.
  - From Android 12 on it sets two inexact alarms for the same time:
    `setWindow` with a ten minute window (the shortest Android honours),
    and `setAndAllowWhileIdle`, which may ring while the phone dozes. The
    first to ring shows the reminder.
  - So a reminder can be late: by up to ten minutes on a phone in use,
    and by more on a phone that dozes (Android allows such an alarm about
    once in nine minutes per app). On the emulator it rang within seconds.
  - If exact times are wanted later, declare `SCHEDULE_EXACT_ALARM` (or
    `USE_EXACT_ALARM`, if Play agrees that the app is a calendar). The
    code already asks `canScheduleExactAlarms()` and uses exact alarms
    when it may.
- **`ACCESS_COARSE_LOCATION`, `ACCESS_FINE_LOCATION`** (new). Asked at
  run time, only when the client's page asks for the position (see
  "Location"). No background location. The features
  `android.hardware.location` and `.gps` are declared as not required, so
  phones without them still see the app on Play. The Play Console's data
  safety form needs "Location, approximate and precise, not shared, app
  functionality, optional".
- **Channels.** "Reminders" (high importance) and "Messages" (default).
- **Camera.** The permission was already declared. The scanner is
  `ScanActivity`: Camera2 for the frames and ZXing core for the code.
- **New dependencies.** `androidx.webkit:webkit:1.12.1` (the message
  listener) and `com.google.zxing:core:3.5.3` (reads the QR code; plain
  Java, Apache-2.0). CameraX with ML Kit was not chosen: ML Kit needs
  Google Play services or a bundled model of several megabytes, and the
  APK is also given out outside Play. For tests only: JUnit and
  `org.json`.
- One alarm is set at a time, for the next reminder. The schedule is kept
  in the app's private preferences (`reminders`), which are not backed up.

## First-run screen

Both apps ask where Resonator runs, with three choices:

1. **Start on this phone.** A node in the app with a key of its own.
2. **Join my other device.** Scan the pairing QR code, type the pairing
   code or paste the `resonator:pair/...` link, or enter the recovery
   phrase.
3. **Use a server.** `rsntr.net` filled in; any domain.

Choice 2 starts the node, then:

- Pairing calls `pairJoin` of the FFI.
- Recovery signs in to the node on loopback with its token and calls
  `POST /person/recover`, as the client's Settings page does. The node
  restarts by itself. The FFI did not change.

If it does not work, the choice is shown again with the node's own words.
Pairing links, codes and phrases are never logged and never stored by
the app. The phrase field is cleared when Recover is tapped.

Android says "Messages arrive when this phone is reachable." and leaves
out "a silent push wakes it": the Android app has no push wake yet.

## What was tested

- Client: unit tests with a fake app (`npm test`).
- Android: unit tests (`./gradlew testDebugUnitTest`), and by hand on an
  emulator (Android 16): the three choices, the camera preview, a refused
  pairing code and a refused phrase, the protocol from the page, the
  permission question, a reminder with the app in the background and
  with its process killed, and a tap in both cases opening the route.
- iOS: **not compiled and not run** when this was written. It was written
  on Linux. The first build on a Mac may need small fixes.
- Location: the Android rule has unit tests (`LocationRuleTest`) and the
  app builds. The questions themselves were not seen on a phone or an
  emulator. The iOS part is one key in `Info.plist`, not compiled.
- Not tested anywhere: reading a real QR code with a real camera.

## Manual test checklist

Use a real iPhone and a real Android phone. The planner calls the
scheduler now: make an item with a reminder a minute ahead, allow
notifications in Settings, and put the app in the background. To drive
the bridge by hand, use the Web Inspector (Safari, or `chrome://inspect`)
of a debug build:

```js
const { nativeBridge } = await import("/src/platform/native.ts"); // dev server
// or, in a release client, talk to the port:
//   iOS:     webkit.messageHandlers.resonatorNative.postMessage(JSON.stringify({v:1,id:1,type:"hello"}))
//   Android: resonatorNative.postMessage(JSON.stringify({v:1,id:1,type:"hello"}))
```

### First run (both phones, fresh install)

- [ ] Three choices are shown. The text of choice 1 states the trade-off.
- [ ] Choice 1 starts the client with no account to make.
- [ ] Choice 2, QR: on another device open Settings, Pair a device. Tap
      "Scan the QR code". The system asks for the camera once, with the
      new wording on iOS. The code is read and the phone becomes a device
      of that person.
- [ ] Choice 2, code: type the short code. Same result.
- [ ] Choice 2, link: paste the `resonator:pair/...` link. Same result.
- [ ] Choice 2, wrong code: the choice comes back with a reason in red.
- [ ] Choice 2, camera denied: the scanner says so and Cancel works.
- [ ] Choice 2, recovery: enter the 24 words of a test person. The phone
      becomes that person and the waves come back. Try once with "Revoke
      all my other devices" off.
- [ ] Choice 2, wrong phrase: "That is not a valid recovery phrase."
- [ ] After a failed join, close and open the app: the choice is asked
      again.
- [ ] Choice 3: `rsntr.net` is filled in; Sign in and Register work;
      another domain works.
- [ ] Opening a `resonator:pair/...` link from another app while the
      choice is shown pairs the phone.
- [ ] The pairing link, code and phrase are not in the logs (Console.app,
      `adb logcat`).

### Notifications (both phones, device mode and server mode)

- [ ] `hello` answers with the platform and `maxPending` 64.
- [ ] `permissionStatus` is `default` on a fresh install. No question was
      shown so far.
- [ ] `requestPermission` shows the system's question once. Allow gives
      `granted`. On a second install, Deny gives `denied`.
- [ ] Schedule a reminder one minute ahead, put the app in the
      background: it rings. Tap it: the app opens the route (warm).
- [ ] The same with the app closed from the app switcher: it rings, and
      the tap starts the app at the route (cold). On iOS swipe the app
      away. On Android do not use "Force stop": Android then cancels the
      alarms of an app by design.
- [ ] The same in airplane mode.
- [ ] With the app in front: a reminder shows a banner (iOS) or a
      heads-up (Android).
- [ ] Schedule 70 reminders: 64 are pending (iOS: the answer says 64).
- [ ] Schedule again with other reminders: the old ones do not ring.
- [ ] `cancel` of one id: it does not ring.
- [ ] `notify` with the app in front answers `shown: false`. Called from
      a timer just after going to the background it shows a notice
      (Android; on iOS the page is usually suspended by then).
- [ ] Android: schedule ten minutes ahead, restart the phone, do not open
      the app: the reminder rings.
- [ ] Android 12 or later: note how late a reminder rings on a phone in
      use, and on a phone left alone for an hour (doze). Decide whether
      exact alarms are needed.
- [ ] Android 8 to 11, if such a phone is at hand: the reminder is on
      time.
- [ ] iOS: with a silent push arriving (another device writes), the
      schedule is topped up if the page runs. This may not happen; note
      what you see.
- [ ] Server mode (rsntr.net): the bridge answers on the server's page.
- [ ] A page of another origin, and a wave app's frame, have no bridge:
      `window.resonatorNative` is undefined (Android), and a post from a
      frame gets no answer (iOS).
- [ ] An old build of the app with the new client: no errors, the client
      reports "not available".

### Location (both phones, device mode and server mode)

- [ ] Fresh install: no location question at install, at start, or when
      the Map opens.
- [ ] Map, "Where I am": the system asks for the location once (iOS: with
      the wording above, then WebKit's own question for the page). Allow:
      the map moves to the position and shows the dot.
- [ ] Item editor, "Here": the place gets the position. No second system
      question.
- [ ] Android: choose "Approximate" in the question. The map still moves.
- [ ] Deny (second install): the client says "Could not get the
      position" and nothing else breaks. Android: a second tap asks
      again until "Don't ask again". iOS: note whether WebKit asks again
      at each start of the app.
- [ ] Turn the permission off in the system settings while the app runs:
      the next tap says "Could not get the position" (or asks again).
- [ ] Server mode (rsntr.net): the same on the server's page.
- [ ] Airplane mode with GPS: the position still comes (it may take the
      ten seconds the client waits).

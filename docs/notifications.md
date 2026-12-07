# Notifications

A person can be told, by a desktop notification, when someone else
**finishes a new message** in one of their waves, or **adds them to a
wave**. Never while the other person is still typing, and never for edits
of messages that were already there. Both are off until turned on in
Settings, Notifications (each asks the browser's permission when it is
turned on; in the phone apps, the phone's).

## When a message counts as finished

The server follows each author's new messages (a `blip` added to the
wave's manifest; one that the same operation also removes was moved up
or down, and is not new) and takes the first of:

- **The done-editing signal.** The web client sends a lone no-op wavelet
  op when an edit session that changed something ends (Done, Shift+Enter,
  leaving the wave). The built-in agents send the same at the end of an
  answer (not when it was cancelled).
- **Quiet.** Writers that never signal (the `rsntr` CLI, MCP, external
  robots) are taken as done after 60 seconds without edits. For an author
  who has signalled in the last 24 hours this is 10 minutes, for a tab
  that was closed mid-edit.

A message that is blank or deleted by then gives nothing. Of several new
messages in one session, the last one is shown.

## Being added

When A adds B (not themselves, not the shared domain participant), B gets
an `added` notice. If A is writing a new message in that wave at the time,
the notice waits for A to finish and carries that message, instead of
being a second notification. Someone removed again before then gets none.

## Who is told

The local participants of the wavelet, except the author, the shared
domain participant and those who muted the wave (`followed` off in their
user data). Added people get `added` instead of `message` for the same
finish. Remote participants are told by their own servers, not by this one.

## How it reaches the client

Each person's notices wait on the server for at most 2 minutes, 20 at
most, in memory: a restart drops them. They come with the answers of the
search long poll, `GET /search/changes` (see [search.md](search.md)), as
`finished`:

```json
{"generation": "...", "changed": true, "finished": [
  {"kind": "message", "waveId": "example.com/w+abc", "waveletId": "example.com/conv+root",
   "blipId": "b+x1", "author": "alice@example.com", "title": "Lunch plans",
   "snippet": "Noon at the square", "time": 1795702683000}
]}
```

`blipId` is null for an `added` notice without a message. The snippet is
the message's text without the wave title, at most 140 characters.

The web client (`client/src/app/notifier.ts`) shows them with the
browser's `Notification`, titled with the wave's title, as "Alice: Noon at
the square" or "Alice added you". It skips its own person's, kinds that are
turned off, and the wave the person is looking at right now (window
visible and focused). Other tabs' copies of a notice replace each other
(the tag is the wave and blip). A click brings the window forward and opens
the wave at the message.

Limits: notices reach a client only while a tab or the app is open and
asks `/search/changes` (it does so whatever is shown, Settings included).

## Phone apps

The webviews of the iOS and Android apps have no `Notification`. There
the client hands the same notices to the app through the native bridge
([native-bridge.md](native-bridge.md), `notify`), and the app shows a
local notification. Nothing leaves the phone for this.

- The same two switches decide (Settings, Notifications: "When someone
  finishes a new message", "When someone adds me to a wave"). They show
  in an app that has the bridge. Turning one on asks the phone's
  permission if it was not asked yet. The row "Notifications on this
  phone" above them says what the phone allows.
- The same rules hold: never one's own, never a kind that is switched
  off, never the wave the person is looking at, never twice.
- The app shows a notice only while it is not in front. The notice's id
  is the tag, so a later notice of the same message replaces the earlier
  one. A tap opens the wave at the message.
- Reminders are not sent this way. The phone rings for them with
  notifications scheduled ahead, which also work with the app closed.
- The limit: the page must be running to hear of a notice. A phone
  suspends an app in the background soon (iOS within seconds, Android
  later), and nothing is shown then. So on a phone this covers the time
  just after leaving the app, and an app kept awake. Telling a sleeping
  phone about a message needs a push with content, which the apps do not
  have (the push of [push-relay.md](push-relay.md) is a silent wake). A
  person who wants message notifications on a phone with the app closed
  can add the server to the Home Screen and use Web Push instead.
- Not tried on a real phone: this was written and tested with a fake app
  (`client/src/platform/fakeApp.ts`).

A server with `[planner] reminders` on also gives notices of a third kind,
`reminder`, when a reminder of a planner item is due. They have three more
fields (`itemId`, `route`, `tag`) and no author. The web client shows them
with the item's title and its line of when and where, under the switch
"When a reminder is due". It shows them also for the wave the person is
looking at, and a click opens the item. See [reminders.md](reminders.md),
"One reminder, one ring".

With no tab open, a server with Web Push turned on sends the same notices
to subscribed browsers through their push services; see
[web-push.md](web-push.md).

## Desktop app

The system webviews differ (WKWebView on macOS has no `Notification`), so
`apps/desktop` puts its own `Notification` in the client's pages: it is
always granted and shows native notifications (Notification Center,
Windows toasts, the freedesktop notification server). Only the node's
client (loopback) and the opened server's may call it (the `notify`
command, allowed by `apps/desktop/capabilities/node.json` and, for a
server, a capability added when it is opened), at most 10 a minute. A click
brings the window forward and opens the wave, except on Windows once the
toast moved to the Action Center.

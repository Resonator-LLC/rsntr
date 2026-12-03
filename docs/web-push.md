# Web Push

A server can notify a person's browser or installed web app when no tab is
open. It uses Web Push: the browser subscribes at its vendor's push service
(Apple, Google, Mozilla), and the server sends small encrypted messages
there. No store app is needed.

This is not the push relay of [push-relay.md](push-relay.md). That one
wakes the store apps with a silent push that carries nothing. Web Push
carries the title and a snippet, encrypted for the browser.

Web Push is off by default. A server turns it on in its configuration. A
person turns it on per browser, by subscribing. In device mode (a node on a
phone or computer) it is always off: WebViews have no Web Push.

This document is the contract for the client: the routes, the message the
service worker receives, and what the client has to do. The node side is
`crates/resonator-server/src/web_push/`.

## What is pushed

- **Finished messages and "added to a wave".** These are the notices of
  [notifications.md](notifications.md), made at the same moment and for the
  same people: local participants, not the author, not people who muted
  the wave (for messages).
- **Reminders.** The planner job pushes a reminder when it is due, if
  `[planner] reminders` is on. See [reminders.md](reminders.md).

A subscription says which kinds it wants: `message`, `added`, `reminder`.
The node sends a browser only the kinds it asked for.

## Configuration

```toml
[web_push]
enabled = true
subject = "mailto:admin@example.com"
```

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `false` | Turns Web Push on. Ignored in device mode. |
| `subject` | empty | Contact of the operator, a `mailto:` or `https://` URL. Push services get it with every push (the VAPID `sub` claim). Required when enabled; some push services refuse pushes without one. |
| `max_subscriptions` | `10` | Most subscriptions (browsers) per account. |
| `max_per_ten_minutes` | `30` | Most pushes per account in ten minutes. `0` means no limit. |
| `allow_private_endpoints` | `false` | For tests only. Also accepts `http` endpoints and endpoints at loopback or private addresses. Never set it on a real server. |

There are no environment variables or flags for these keys; use the file.

With `enabled = false` nothing of Web Push exists: no key file, no routes
(they answer 404), no background task. The database table is created by the
migration in any case and stays empty.

### The server key

The server has one Web Push key (VAPID, a P-256 key pair). It is made at
the first start with Web Push on and kept in `web-push.key` in the data
directory, next to `federation.key`, with mode 600. The file holds the
private key as base64url. It is never logged and never served.

Keep the file, and include it in backups. Browsers subscribe to one key. If
the file is lost, every subscription stops working and each browser has to
subscribe again (see "What the client does").

## Routes

All routes are for the signed-in account and its own subscriptions. They
take the session cookie or a bearer token. Looking needs the `read` scope,
changing needs `write`. Requests that change something with a cookie must
come from the server's own pages, like every other route.

Common answers:

| Status | When |
|---|---|
| `404` | Web Push is off on this server. The body is empty. |
| `401 {"status":"FAILED","message":"Not logged in"}` | Nobody is signed in. |
| `403 {"status":"FAILED","message":"..."}` | The token lacks the scope, or the request is cross-site. |

A client finds out whether the server has Web Push from `GET /session`:
it has `"web_push": true` while Web Push is on, and no such field
otherwise. `GET /push/web/key` answers 404 when it is off.

### `GET /push/web/key`

Returns the server's public key:

```json
{"public_key": "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8"}
```

It is the uncompressed P-256 point (65 bytes) as base64url without padding.
This is what `pushManager.subscribe` takes as `applicationServerKey`.

### `POST /push/web/subscriptions`

Stores a subscription for the caller. The body is what
`PushSubscription.toJSON()` gives, with two optional fields added:

```json
{
  "endpoint": "https://fcm.googleapis.com/fcm/send/...",
  "expirationTime": null,
  "keys": {"p256dh": "<base64url, 65 bytes>", "auth": "<base64url, 16 bytes>"},
  "label": "Work laptop",
  "kinds": ["message", "added", "reminder"]
}
```

- `endpoint`: required. See "Which endpoints are accepted".
- `keys.p256dh`, `keys.auth`: required. Base64url, with or without padding.
- `label`: optional. A name for this browser, shown in the list. At most
  100 bytes; control characters are dropped. If it is absent, the node
  makes one from the `User-Agent` header, such as `Firefox on Linux`, or
  leaves it empty.
- `kinds`: optional. The kinds this browser wants. Absent means all three.
  An empty list is allowed and means none.
- Other fields, such as `expirationTime`, are ignored.

Answers:

| Status | When |
|---|---|
| `201` with the subscription | It is new. |
| `200` with the subscription | The endpoint was already stored. The row now belongs to the caller and has the new keys, label and kinds. Its `id` and `created_at` stay. |
| `400 {"status":"FAILED","message":"..."}` | The body, a key, a kind or the endpoint is not acceptable. |
| `409 {"status":"FAILED","message":"..."}` | The account already has `max_subscriptions`. Remove one first. |

The subscription in the answer has the shape of the list below.

Posting again with the same endpoint is how a client changes `kinds` or
`label`.

An endpoint belongs to one account at a time. If another account posts the
same endpoint, the subscription moves to that account. This is what should
happen when a second person signs in on the same browser.

### `GET /push/web/subscriptions`

Lists the caller's subscriptions, oldest first:

```json
{"subscriptions": [
  {"id": 3,
   "endpoint": "https://fcm.googleapis.com/fcm/send/...",
   "label": "Firefox on Linux",
   "kinds": ["message", "added", "reminder"],
   "created_at": 1795702683000,
   "last_success_at": 1795702999000}
]}
```

- `created_at`, `last_success_at`: milliseconds since the epoch.
  `last_success_at` is the last time a push service accepted a push for
  this subscription, or `null`.
- The keys are never returned.
- A browser finds its own entry by comparing `endpoint` with its
  `PushSubscription.endpoint`.

### `DELETE /push/web/subscriptions/{id}`

Removes one of the caller's subscriptions.

| Status | When |
|---|---|
| `204` | Removed. |
| `404 {"status":"FAILED","message":"No such subscription"}` | The caller has no subscription with this id. |

## The message the service worker receives

The `push` event carries one JSON object, UTF-8, at most 2048 bytes
(`event.data.json()`):

```json
{
  "v": 1,
  "kind": "message",
  "title": "Lunch plans",
  "snippet": "Noon at the square",
  "author": "alice@example.com",
  "authorName": "Alice",
  "waveId": "example.com/w+abc",
  "waveletId": "example.com/conv+root",
  "blipId": "b+x1",
  "itemId": null,
  "route": null,
  "tag": "example.com/w+abc/b+x1",
  "time": 1795702683000
}
```

Every field is always present; some are `null`.

| Field | Type | Meaning |
|---|---|---|
| `v` | number | Format version, `1`. A new field does not change it. Ignore fields you do not know. |
| `kind` | string | `message`, `added` or `reminder`. Ignore a push of a kind you do not know. |
| `title` | string | For `message` and `added`: the wave's title, may be empty. For `reminder`: the reminder's title. At most 200 bytes. |
| `snippet` | string | For `message`: the start of the message's text. For `added`: the message the adder wrote, or empty. For `reminder`: the reminder's text, may be empty. At most 600 bytes. |
| `author` | string or null | The address of who wrote the message or added the person. `null` for `reminder`. |
| `authorName` | string or null | The author's display name: the name they set, else the name made from the address (`alice.smith@...` gives `Alice Smith`). At most 100 bytes. `null` for `reminder`. |
| `waveId` | string or null | The wave, as in `/search/changes`. For `reminder`: the wave of the planner item, or `null` if the caller gave none. |
| `waveletId` | string or null | The wavelet. `null` for `reminder`. |
| `blipId` | string or null | The message to open. `null` for `added` without a message, and for `reminder`. |
| `itemId` | string or null | For `reminder`: the id of the planner item, or `null` if the caller gave none. `null` for `message` and `added`. |
| `route` | string or null | For `reminder`: the path in the client to open on a tap. It starts with `/` and is at most 512 bytes. `null` for `message` and `added`: the client builds the address from `waveId` and `blipId`. |
| `tag` | string | Pass it as the notification's `tag`. See below. At most 200 bytes for `reminder`. |
| `time` | number | Milliseconds since the epoch. For notices: the time of the last change of the message. For reminders: when the node pushed it. |

Text that is too long is cut on a character boundary and ends in `...`. If
the whole object would still be over 2048 bytes, the snippet and then the
title are cut further.

**The tag.** For `message` it is `<waveId>/<blipId>`, for `added` it is
`<waveId>/added`. This is the same tag the open client gives its own
notification of the same notice (`Notifier.tag` in
`client/src/app/notifier.ts`). So when a tab is open and also shows the
notice, the two notifications replace each other and the person sees one.
For `reminder` the tag is what the reminder job chose:
`<waveId>/reminder/<due time in ms>`, the tag of the `reminder` notice
(with a hash in place of a wave id that is too long for 200 bytes).
The web client's service worker opens a tapped reminder at
`/#~agenda:<waveId>` (the item in the planner) and uses `route` only when
the push names no wave. It shows a reminder also while the person looks
at that wave. See [reminders.md](reminders.md), "One reminder, one ring".

**What to show.** The text the open client shows today is: title = the
wave's title (or a fallback when empty); body = `<authorName>: <snippet>`
for `message`, `<authorName> added you` plus the snippet for `added`. For
`reminder`: title = `title`, body = `snippet`.

## What the client does

This part is not in the node. The client does it: the service worker in
`client/src/platform/sw` and the switch of Settings in
`client/src/platform/push` (see "PWA and push" in
`client/ARCHITECTURE.md`).

1. Read `web_push` in `GET /session`. Without it hide the switch. With
   it, `GET /push/web/key`; on 404 hide the switch too.
2. When the person turns the switch on: ask for notification permission,
   then `registration.pushManager.subscribe({userVisibleOnly: true,
   applicationServerKey: public_key})`, then `POST
   /push/web/subscriptions` with `subscription.toJSON()` and the wanted
   `kinds`.
3. When the person turns it off: `DELETE` the entry whose `endpoint` is
   this browser's, then `subscription.unsubscribe()`.
4. On sign-out: the same as turning it off. Otherwise the next person on
   this browser sees the previous person's notifications until they
   subscribe themselves.
5. At start, if this browser has a subscription:
   - If its `options.applicationServerKey` differs from the server's
     `public_key` (the server's key file was lost), unsubscribe and
     subscribe again.
   - If the server's list has no entry with this `endpoint` (the node
     removed it, see "Gone subscriptions"), post it again.
6. On the `pushsubscriptionchange` event in the service worker: post the
   new subscription.
7. On `push`: show a notification for every push, with the `tag`. Safari
   and Chrome require a visible notification per push
   (`userVisibleOnly`); Safari ends a subscription that stays silent.
8. On `notificationclick`: focus an open window or open one, at `route`,
   or at the wave and message.

## Decisions

**No skipping when a client is open.** The node always pushes. It knows
whether an account has an open socket or a waiting `/search/changes`
request, but not whether that window is visible, which wave it shows, or
whether its notifications are on. An open tab in the background is the
common case, and the person wants to be told then. The service worker is
where this can be decided, within what the browser allows (see step 7).
The shared `tag` keeps a tab's notification and the push from showing as
two.

**Headers of a push.**

| Header | `message`, `added` | `reminder` |
|---|---|---|
| `TTL` | `86400` (one day) | `43200` (12 hours) |
| `Urgency` | `normal` | `high` |
| `Topic` | set | set |

- `TTL` is how long the push service keeps a push for a device that is
  off. After that it is dropped.
- `Urgency: normal` lets a phone on low battery wait. Reminders are
  `high` because they are about a time.
- `Topic` makes a newer undelivered push replace an older one with the
  same topic at the push service. It is the first 32 characters of
  base64url(SHA-256(auth secret, then tag)). Mixing in the subscription's
  secret keeps the push service from seeing which subscriptions got a
  push about the same thing.

**Retries.** A push is tried again when the push service answers 429 or
5xx, or cannot be reached or does not answer in 20 seconds. It waits 2
seconds before the second try and 15 before the third, or as long as
`Retry-After` asks, up to 60 seconds. After three tries it is given up.
Any other answer that is not 2xx is final (see "Gone subscriptions" for
404 and 410). Retries do not hold up other pushes.

**Rate limit.** At most `max_per_ten_minutes` pushes per account in a
fixed ten-minute window (30 by default). One push counts once, however
many browsers get it. Pushes over the limit are dropped, not delayed.

**Queue.** Making a notice only puts the push in a queue in memory (1024
entries); one background task sends. At most 16 requests to push services
run at once, and at most 512 deliveries wait or retry. What does not fit is
dropped. A restart drops what was queued. The path that makes notices
never waits for a push.

## Which endpoints are accepted

The endpoint comes from the client, and the node then sends requests to
it. Without checks an account could make the node call addresses that only
the node can reach. So:

- The endpoint must be an `https` URL without user name or password, at
  most 2048 bytes.
- Every address its host resolves to must be public. Loopback, private
  (`10/8`, `172.16/12`, `192.168/16`, `fc00::/7`), link-local
  (`169.254/16`, `fe80::/10`), carrier-grade NAT (`100.64/10`, where
  tailnets are), multicast, unspecified and reserved ranges are refused,
  also when written as an IPv4-mapped or NAT64 address.
- This is checked when the subscription is added (to answer early) and
  again on every push, on the addresses the connection is opened to. A
  name that resolves differently later gains nothing.
- Redirects are never followed. Proxies from the environment are not
  used.

The node does not keep a list of known push services. Any public `https`
endpoint is accepted, because browsers and their services change.

`allow_private_endpoints` turns the scheme and address checks off. It
exists so that tests can run a push service on loopback.

## Gone subscriptions

When a push service answers `404` or `410`, the subscription no longer
exists there (the person removed the app, cleared the site data or revoked
the permission). The node deletes it.

Other refusals (`400`, `401`, `403`, `413`) are logged and the push is
dropped, but the subscription is kept. A `403` usually means the
subscription was made for another server key.

When an account is removed, its subscriptions go with it.

## Limits

| What | Limit |
|---|---|
| Subscriptions per account | `max_subscriptions`, 10 |
| Pushes per account | `max_per_ten_minutes`, 30 |
| Message size | 2048 bytes of JSON; 2151 bytes as sent |
| Endpoint length | 2048 bytes |
| Label length | 100 bytes |
| Queue | 1024 pushes |
| Deliveries under way | 512 |
| Requests at once | 16 |

## Privacy

- The message is encrypted for the browser (RFC 8291, `aes128gcm`) with
  the subscription's key. Only that browser can read it. The push service
  cannot.
- The push service sees: the endpoint, when a push is sent, its size, the
  `TTL`, `Urgency` and `Topic` headers, the server's public key and the
  operator's `subject`. The size says roughly how long title and snippet
  are; messages are not padded.
- The node stores, per subscription: the account, the endpoint, the
  browser's public key and secret, the label, the kinds and two times.
  They are in the server's database, readable by the operator.
- Logs name a subscription by its id and the push service by its host.
  Endpoints, keys, tokens and messages are never logged.
- Nothing is sent for a person until they subscribe a browser.

## Reminders

The node has one function for pushing a reminder. The planner job
([reminders.md](reminders.md)) calls it when a reminder is due:

```rust
impl WebPush {
    pub fn push_reminder(
        &self,
        account: &ParticipantId,
        reminder: Reminder,
    ) -> Result<(), PushError>;
}

pub struct Reminder {
    pub title: String,
    pub body: String,
    pub route: String,
    pub tag: String,
    pub wave_id: Option<String>,   // `waveId` of the message
    pub item_id: Option<String>,   // `itemId` of the message
}
```

`WebPush` is `AppState::web_push` (an `Option`; `None` when Web Push is
off). The call only queues and returns at once. It fails if `route` does
not start with `/` or is over 512 bytes, if `tag` is empty or over 200
bytes, if `wave_id` or `item_id` is over 200 bytes, or if the queue is
full. The reminder goes to every browser of the
account that wants the `reminder` kind, with the retries and limits above.
Nothing is reported back about delivery.

## What is not done

- Real push services (Apple, Google, Mozilla) were not contacted. The
  tests use a push service inside the test.
- Changing the server key on purpose. There is one key; a new one means
  everyone subscribes again.
- Removing subscriptions that keep failing with something other than 404
  or 410.
- The older `aesgcm` encoding. All current browsers take `aes128gcm`.
- Pushes that survive a restart, and catching up on what was missed.
- Counters on `/metrics`.
- Several notices bundled into one push.
- Remote participants: their own servers tell them, as with notices.

## Standards

RFC 8030 (the push request), RFC 8291 (message encryption), RFC 8188
(`aes128gcm`), RFC 8292 (VAPID). The encryption is checked against the
example of RFC 8291 in the unit tests.

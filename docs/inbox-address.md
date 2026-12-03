# The inbox address

A secret URL per account. What is posted there becomes a planner item of
that account: a text, a link, a picture or a file. It is for Shortcuts,
scripts, other services, anything that can post.

```
https://example.com/inbox/<token>
```

Whoever has the address can add items to the account. Nothing else can be
done with it: it reads nothing and changes nothing that exists.

It is off by default. This document is the contract for the client and
for operators. The code is `crates/resonator-server/src/planner/inbox.rs`
and `http/inbox_handlers.rs`. The calendar address is its sibling, see
[reminders.md](reminders.md).

## Configuration

```toml
[planner]
inbox = true
inbox_max_bytes = 26214400
inbox_posts_per_hour = 60
```

| Key | Default | Meaning |
|---|---|---|
| `inbox` | `false` | Let accounts have an inbox address. |
| `inbox_max_bytes` | `26214400` (25 MiB) | The largest body of one post, in bytes. At least 1. |
| `inbox_posts_per_hour` | `60` | Posts one inbox address takes in an hour. 0 means no limit. |

There are no environment variables or flags for these keys; use the file.

With `inbox` off the routes answer 404 and nothing of this runs. The
table is made by the migration in any case and stays empty.

The inbox address needs no planner job. It works with `reminders` and
`calendar` off. With the job on, an item from the inbox is followed like
any other item.

## Routes for the signed-in account

They take the session cookie or a bearer token. Looking needs the `read`
scope, changing needs `write`. With the inbox off they answer 404.

| Route | Does | Answers |
|---|---|---|
| `GET /inbox/address` | Says whether the caller has an address. | `200 {"exists": true, "created_at": 1795773600000}` or `200 {"exists": false, "created_at": null}` |
| `POST /inbox/address` | Makes the address, or a new one in place of the old. The old one stops working at once. No body. | `200 {"path": "/inbox/<token>", "created_at": 1795773600000}` |
| `DELETE /inbox/address` | Drops the address. | `204`, or `404 {"status":"FAILED","message":"No inbox address"}` |

Common refusals: `401 {"status":"FAILED","message":"Not logged in"}`
without a caller, `403` for a token without the scope or a cross-site
request.

`path` is told once, in the answer to `POST`. The client makes the full
address from it and the origin it runs at, and shows it to the person
then: it cannot be asked for again. The token is 32 random bytes, written
as 43 characters. The node stores only its SHA-256.

These are the same rules as for the calendar address
(`/calendar/address`), and the same code (`http/secret_address.rs`). An
account has one address of each kind; they are not the same token.

`GET /session` has `"inbox": true` while the inbox address is on, and
`"calendar": true` while the calendar address is on. A client reads that
and need not probe the routes. With them off the keys are absent.

### What the client's Settings must offer

For each of the two addresses, where the server has it on (`/session`
says so; the route `GET /calendar/address` or `GET /inbox/address` does
not answer 404):

- With no address: a button to make one.
- After making one: the full address, once, with a way to copy it, and
  the words that it will not be shown again.
- With an address: "made on <date>" from `created_at`, a button to make
  a new one (the old one stops working, say so first) and a button to
  drop it.
- For the inbox address, a line on what to do with it, or a link to the
  recipes below.

The web client has this in Settings, section "Calendar and inbox"
(`client/src/app/settings/addressStore.ts`, `AddressSettings.tsx`). The
address is shown until the person says "I have copied it" or leaves
Settings. It is held in memory only. Both "Make a new one" and "Drop"
ask once more, with the words that the address stops working at once.
The inbox address comes with three short recipes (curl, a Shortcut, any
post).

## Posting

`POST /inbox/<token>` needs no sign-in. The body is read by its
`Content-Type`:

| `Content-Type` | What is read |
|---|---|
| `application/json` | An object with the strings `title`, `text` and `url`, each optional. Other keys are ignored. |
| `application/x-www-form-urlencoded` | The fields `title`, `text` and `url`, each optional. If the body names none of the three, the whole body is the text as it stands (so `curl -d 'buy milk'` works). |
| `multipart/form-data` | The fields `title`, `text` and `url`, and a file in the part named `file`. See below. |
| `text/html`, or any type with `html` in it | A page. Its `<title>` is the text. |
| `text/...` of any other kind, or no `Content-Type` | The body is the text. |
| anything else | The body is a file. Its name is the query parameter `name` (`?name=plan.pdf`). Without one it is `shared.<ext>` by the type: `jpg`, `png`, `heic`, `gif`, `webp`, `pdf`, else `bin`. |

How the item is made from that:

- `title`, `text` and `url` become one text, in that order, one after
  the other on lines of their own. A part that an earlier part already
  holds is left out (apps often repeat the link in the text).
- The first line of the text is the item's title. The rest is its note.
- A link is plain text in the item. Posted alone it is the title.
- A file becomes an attachment of the item's wave, shown in the text on
  a line of its own, as an upload in the editor is. With no text the
  item's title is `Shared picture` for a picture (`image/...`) and the
  file name for any other file.
- In a form, one file is taken: the first part named `file` that has a
  file name. If that file is a page or a text (`text/...`, or a type
  with `html` in it), it is not kept as a file: with a `title`, `text`
  or `url` beside it it is ignored, alone it is read as above (at most
  256 KiB of it). A `webarchive` file beside a text is ignored too.
- Line ends become `\n`, a tab becomes a space, control characters are
  dropped. Each of `title`, `text` and `url` is cut after 20000
  characters. The title of a page is cut after 300.
- The item has no date, no reminder and no place. It is a note, in the
  account's notes like one made in the client. Nobody else is on its
  wave.

Answers:

| Status | When |
|---|---|
| `201 {"ok": true, "title": "<first line, at most 80 characters>"}` | The item was made. |
| `400 {"status":"FAILED","message":"Nothing to add."}` | No text and no file: an empty body, only spaces, a JSON object without the three keys, a page without a title, an empty file. Also a body that is not a JSON object or not a valid form, with a message that says so. |
| `403` | The request names another site as its origin (see "Browsers"). In device mode: not from this machine. |
| `404`, empty body | Anything that is not a valid address: no such address, a dropped or renewed one, a malformed one. Also every path under `/inbox/` while the inbox is off. |
| `405` | Not a `POST`. |
| `413` | The body is larger than `inbox_max_bytes`, or the file is larger than `attachment_max_size`, or the account's attachment quota is used up. |
| `429` with `Retry-After` | Too many posts, see "Limits". |

A `401` comes back only if the request carries an `Authorization: Bearer`
header with an invalid token. Do not send one; the address is the
credential.

### Examples

```sh
IN=https://example.com/inbox/<token>

# A text. The first line is the title.
curl -H 'Content-Type: text/plain' --data-binary $'Buy milk\nand bread' "$IN"
curl -d 'call mum at 5' "$IN"

# A link with a title.
curl --json '{"title": "A page worth reading", "url": "https://example.org/a"}' "$IN"
curl --data-urlencode 'title=A page worth reading' \
     --data-urlencode 'url=https://example.org/a' "$IN"

# A picture or a file as the body.
curl -H 'Content-Type: image/jpeg' --data-binary @photo.jpg "$IN"
curl -H 'Content-Type: application/pdf' --data-binary @plan.pdf "$IN?name=plan.pdf"

# A file with a text, as a form.
curl -F 'text=The whiteboard' -F 'file=@board.jpg' "$IN"
```

### An iOS Shortcut for the share sheet

1. In Shortcuts, make a new shortcut. In its details switch on "Show in
   Share Sheet". As what it receives, leave text, URLs, images and files
   on.
2. Add the action "Get Contents of URL".
   - URL: the inbox address.
   - Method: POST.
   - Request Body: Form.
   - Add a field of kind File, key `file`, value "Shortcut Input".
   - Add a field of kind Text, key `text`, value "Shortcut Input".
3. Optional: add "Show Notification" with the result, to see the title
   that was stored.

The input goes in both ways because only the phone knows what it is. A
picture or a file arrives as the file, and the text beside it is its
name. A text or a link arrives as the text, and the file of the same
text is ignored. For a web page shared from Safari the link is the text,
and the page that comes with it is ignored.

On a phone this posts to the server the account is on. It does not reach
a node that runs inside an app on the same phone, see "On a device".

## Limits

Anyone who has the address can post, so a post is bounded before its
body is read.

| What | Limit |
|---|---|
| Body of one post | `inbox_max_bytes`, 25 MiB by default |
| A posted file | also `attachment_max_size`, and the account's `attachment_user_quota` |
| Posts per inbox address | `inbox_posts_per_hour` in an hour, 60 by default |
| Posts per client address, to any inbox address, right token or wrong | 120 in ten minutes |
| Each of `title`, `text`, `url` | 20000 characters |
| Inbox addresses per account | 1 |

- A post counts against the hour of its address once its token is found
  valid, whether an item comes of it or not.
- The counts are kept in memory. A restart starts them again.
- A body that says its length and is too long is refused unread. One
  that does not is cut off when it passes the limit.
- A file is written to the attachment store as it arrives, not held in
  memory. A text body is held in memory, up to `inbox_max_bytes`.
- Files count against the account's attachment quota like its own
  uploads.

## Browsers (CORS)

Pages of other sites cannot post to an inbox address. A request that
names an origin (`Origin`, or `Referer`, or `Sec-Fetch-Site`) other than
the server itself is refused with 403 before the token is looked at,
like every other request that changes something. The server sends no
`Access-Control-Allow-Origin`, and a preflight (`OPTIONS`) is refused.

This is the conservative choice, and there is no switch for it. The
cost: a "share this page" bookmarklet cannot post straight from the page
it runs on. It can open a page of the server and post from there, and
scripts, Shortcuts and servers are not browsers and are not affected.

Origins listed in the server's `allowed_origins` pass the check, as for
all routes. That setting opens the whole server to those origins, not
only the inbox; it is not meant for this.

## Safety

- The token is compared by its hash, and the stored hash is compared
  with the given one in constant time.
- Neither the token nor what is posted is logged. The node does not log
  request paths. A reverse proxy in front may: keep its access log
  private, or leave the path of `/inbox/` out of it. Whoever reads that
  log can post to the account.
- A wrong token gets the same 404 as a path that was never an address.
  A token has 256 bits; guessing is hopeless.
- Renewing or dropping the address works at once. An account that is
  removed loses its address. There is no list of who posted.
- A posted file is served like every attachment: only to the account,
  as a download, never as a page of the server.
- Text is stored as text. A link is not fetched by the node.

## On a device

In device mode the node refuses every request that is not from loopback
unless `device.allow_remote` is set. The inbox address is no exception.
So on a computer the address is `http://127.0.0.1:<port>/inbox/<token>`,
for scripts and apps on the same machine, while the app runs. With
`allow_remote` it is reachable from other machines like the rest of the
node.

Phones do not use the inbox address of their own node: another app
cannot reach a sleeping app. There the share sheet of the app does this.

## What is written

The item is a wave like one the client makes for a new note
(`client/src/planner/README.md`, "The stored item"):

- The wave is made by the account, with the account as its only
  participant. No robot is on it.
- The root blip is the text. Its first line is marked as the wave's
  title. A file is `<image attachment="<id>"><caption><name></caption>
  </image>` on a line of its own, the element the editor writes for an
  upload. The attachment id is `<domain>/<token>`.
- The `planator` document holds one field, the item id:
  `<f j='"mx7nkf9r0fvnm"' k="id"/>`. The id has the client's form: the
  time in base 36 on eight places, a counter on two, something random on
  three.
- There is no info line and nothing in the account's user-data wavelet:
  a note with no date has neither.

The file is stored before the wave is written. If the wave cannot be
written, the file is removed again.

The client finds the item as it finds any: by its search for
`doc:planator`.

### Kept in step with the client

Two tests hold the node to what the client reads:

- The shared test file `crates/resonator-server/testdata/planner/items.json`
  (see [reminders.md](reminders.md)) has cases marked `inbox`: the
  posted text and files, and the two documents the node must write for
  them. The Rust test (`planner/tests.rs`) checks that it writes exactly
  those; the TypeScript test (`client/src/planner/fixtures.test.ts`)
  reads them with the client's reader.
- `client/src/planner/integration/inbox.test.ts` starts the node, posts
  to an inbox address and checks that `PlannerSync` lists the items,
  with the attachment of a posted picture. As a server and in device
  mode.

## Storage

The migration "planner: inbox addresses" adds one table. The store is
`storage/planner_store.rs`.

```sql
CREATE TABLE inbox_addresses (
    address    TEXT PRIMARY KEY,
    token_hash BLOB NOT NULL UNIQUE,  -- SHA-256 of the token
    created_at INTEGER NOT NULL
) WITHOUT ROWID;
```

## What is not done

- The share sheet and the action for other apps on phones.
- Fetching a posted link for its title. The node fetches nothing.
- Character references in the title of a posted page (`&amp;`) are left
  as they are.
- More than one file per post.
- A date, a reminder or a place for the item from the post.
- Counters on `/metrics`.
- Limits that outlive a restart.

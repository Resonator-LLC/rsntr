# Public waves

A participant can make a wave readable by anyone, without an account, at
an address on their server, and can offer it to search engines and
language models. Readers only read: there is nothing to write with on
the public page, and only participants change the wave, as before.

Off by default. With it off none of the addresses below exist and
nothing else changes.

```toml
[public_waves]
enabled = true     # participants can make waves public here
indexing = false   # they can also offer them to search engines
```

`indexing = true` needs `enabled = true`.

## The three states

A wave is, on each server that has it:

- **off**: only its participants read it. Every wave starts so.
- **link**: anyone who has the address reads it. The page tells search
  engines to stay away (`X-Robots-Tag: noindex, nofollow` and the same
  `<meta>`), and nothing lists it.
- **indexed**: as with the link, and the wave is in `/sitemap.xml` and
  `/llms.txt` and carries no `noindex`. Only where `indexing` is on; where
  it is turned off later, indexed waves are served as `link`.

The state is a row of the table `public_waves` on the server that shows
the wave, and that table is all the server goes by. It is per server: with
federation, any participant's server can show its own copy under its own
domain, and each such server is asked separately.

## Who decides

Any participant of the wave's root conversation, signed in with the right
to write, on their own server. Being of a domain that is a participant
(`@domain`) does not count. Any participant can make it private again; the
address then answers 404 at once.

In the web client this is in **Share**, which the "+" beside the
participants opens: the people of the wave, the link for them, and
"Public" with the three states and the public address. Leaving "off" is
asked once more.

So that every participant sees it, on every server, the server that shows
a wave writes that into the root conversation, as the person who chose it:
the data document `public` holds one element per server,

```xml
<public at="example.com" mode="link"/>
```

removed when that server shows the wave no more. Clients show a "Public"
mark beside the participants from it. It is information only: no server
reads it to decide anything, so writing into it by hand makes nothing
public. Like a change of tags it is no message: nothing becomes unread,
but the wave moves up in the list.

## What anyone can read, and what never

Shown: the root conversation of the wave, all its messages with their
replies in order, the names of those who wrote them, the names of the
participants, the pictures and files placed in the messages, and for each
emoji how many reacted.

Images and videos fit the width of the message. Hover or focus shows
the caption and a download link. Click an image to open the viewer.
Videos play on the page using the browser's controls.

Never shown:

- Addresses (`name@domain`) of participants, authors, people mentioned or
  people who reacted. Names only; a domain that is a participant is left
  out. An address somebody typed into a message is text of the message
  and stays.
- Private replies and every other wavelet of the wave. Nobody's read
  state, folders or drafts.
- Profile pictures: their addresses hold the person's address. Initials
  are drawn instead.
- Ids: of messages, of files, of other waves. A link to another wave is
  printed as plain text.
- Wave apps and gadgets: a short note stands in their place, never their
  state.

Files are fetched by their position among the files of the public
messages (`/a/<n>`), so only what is placed in a public message can be
had, and no file id is told. A file of another server that this server
has no copy of is named but not served.

Links in messages are links only when they are `http` or `https`, and are
marked `rel="nofollow ugc noopener"`. All text is escaped.

## Addresses

All without a session, all answering 404 for a wave that is not public
here, the same as for one that does not exist.

| Address | What |
|---|---|
| `/p/<wave domain>/<wave id>` | The page (HTML). |
| `/p/<wave domain>/<wave id>.md` | The same as Markdown. |
| `/p/<wave domain>/<wave id>/v` | The version shown now, a few bytes. |
| `/p/<wave domain>/<wave id>/a/<n>` | The n-th file. |
| `/p/<wave domain>/<wave id>/t/<n>` | Its thumbnail. |
| `/p/page.css`, `/p/page.js` | The style and script of the page. |
| `/robots.txt` | With indexing: allows `/p/`, names the sitemap. Without: sends every robot away. |
| `/sitemap.xml` | The indexed waves. Only with indexing. |
| `/llms.txt` | The indexed waves as links to their Markdown. Only with indexing. |

The page is whole without JavaScript. With it, the page asks `/v` every
15 seconds while it is looked at and, when the version changed, fetches
itself and swaps its content, so new messages show by themselves. The
page has its own strict content policy and takes nothing from other
sites. Requests are limited per client (3000 in ten minutes).

For participants:

- `GET /waves/public?wave=<wave id>`: `{mode, path, indexing}`.
- `POST /waves/public` with `{wave, mode}`, `mode` one of `off`, `link`,
  `indexed`: the same answer. 403 for who is not a participant or may not
  write, 404 for a wave not here, 409 for `indexed` where indexing is off.

`GET /session` has `public_waves: true`, and `public_indexing: true` with
indexing, only where the feature is on.

## Things to know

- Behind a reverse proxy, `/p/`, `/robots.txt`, `/sitemap.xml` and
  `/llms.txt` must reach the server.
- A copy a search engine or a model took while a wave was indexed is
  theirs; making the wave private stops only what this server gives out.
- When a wave is deleted for good its row goes with it.
- The code: `crates/resonator-server/src/public_waves/` (state and
  rendering), `src/http/public_handlers.rs` (the addresses),
  `client/src/shared/wave/publicWave.ts` and the Share dialog in
  `client/src/shared/wave/chrome.tsx`.

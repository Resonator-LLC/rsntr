# Emoji reactions

People on a wave can react to a message with any emoji, any number of
different ones. Under the message each emoji shows once, with how many
people reacted with it; pressing it adds or removes one's own. A reaction
is not a message: nothing becomes unread, the wave does not move in the
list or leave the archive, and no person is notified. A robot on the wave
that asks for the event `BLIP_REACTIONS_CHANGED` is told, and robots can
read and set reactions ([robots.md](robots.md)).

## Where they are kept

The reactions of a conversation `conv+<x>` are in a wavelet of their own
in the same wave, `react+<x>`, with the same participants. It is not a
conversation, so the server's search index, unread counts and notices do
not see it, and the version of the conversation does not change.

The wavelet has one document per person, `by+<address>`:

```xml
<r b="b+abc" e="👍"/><r b="b+abc" e="🎉"/><r b="b+def" e="👍"/>
```

Each `<r>` is one reaction of that person: `b` the id of the message, `e`
the emoji. The reactions to a message are the union over all documents.
A reaction to a message that was deleted is not shown, and goes out of the
data with that person's next change.

## Rules of the server

These are additions to the Wave protocol, made on purpose
(`crates/resonator-server/src/reactions/`):

- **A person's document is theirs.** The host of a wavelet refuses a delta
  to a `react+` wavelet that changes a document other than
  `by+<the delta's author>` (`check_delta`, asked in
  `LocalWaveletContainer::transform_and_apply`). It holds for deltas of
  its own people and of other servers alike, so nobody can react in
  another's name. Changes of participants are not restricted.
- **Clients do not write the wavelet.** A delta from a client to a
  `react+` wavelet is refused (`frontend/policy.rs`). Clients call the
  server, which checks the emoji and the message and writes as the person.
- **An emoji is one fully-qualified emoji of Unicode** (the list in
  `reactions/emoji.txt`, Emoji 18.0, skin tones and flags included).
  Anything else is refused. The list and the picker's data are made by
  `client/scripts/gen-emoji.mjs` from Unicode's `emoji-test.txt` and
  CLDR's English annotations.
- **The host makes the wavelet.** A server cannot create a wavelet in a
  wave of another server, and only a participant can change participants.
  So the host creates `react+<x>` when one of its people reacts first, and
  also as soon as the conversation has a participant of another server
  (and once at the start, for conversations from before). It keeps the
  participants those of the conversation, in the name of one of its own
  people who are on it.
- The wavelet is deleted with its conversation when the wave is deleted
  for good.

## The call

`POST /reactions`, signed in (a session or a token that can write):

```json
{"wave": "example.com/w+abc", "wavelet": "example.com/conv+root",
 "blip": "b+abc", "emoji": "👍", "on": true}
```

`wavelet` defaults to the root conversation; `on: false` removes. Setting
what is set, or removing what is not, succeeds and changes nothing.

| Status | Meaning |
|---|---|
| 204 | Done |
| 400 | Not an emoji, or not a valid id |
| 403 | Not signed in, cannot write, or not on the conversation |
| 404 | No such conversation or message |
| 409 | The wave cannot have reactions here (see Limits) |

`GET /session` has `"reactions": true` on servers that take the call.

Agents and scripts: the MCP tool `react` (`wave_id`, `blip_id`, `emoji`,
`remove`), `rsntr react <wave> <blip> <emoji> [--remove]`, and `read_wave`
/ `rsntr read`, which show a line `Reactions: 👍 a@x, b@x; 🎉 c@x` under a
message that has any.

## The web client

`client/src/shared/wave/reactions.ts` reads the wavelet (it comes with
the wave like any other) and keeps the user's own changes in a queue: a
reaction shows at once, with a dashed border until the server has it. It
is sent in the background, one at a time; while the server cannot be
reached it waits and is sent again (after 2 s, doubling up to 30 s, and at
once when the browser is online again). Set and removed again before it
was sent, nothing is sent. Refused by the server, it goes, with a notice.
Like unsent edits, the queue does not outlive the page.

The picker (`client/src/shared/emoji/`) has a search by name and keyword,
the emoji used last (kept in the browser), and every emoji by group. Its
data (110 KB) is fetched when the picker first opens. It offers no skin
tones and no emoji newer than Emoji 15.1, which many devices cannot draw
yet (`NEWEST_SHOWN`); such reactions set by others are still shown.

## Limits

- A wave hosted by another server has reactions only once that server
  made the wavelet, so not on servers older than this feature. The React
  button is then not shown.
- A conversation with nobody of the hosting server on it has no reactions.
- Someone added to a conversation can react a moment later, when the host
  has added them to the reactions wavelet. Someone removed can no longer
  read or react; what they set stays.
- Private replies (other conversations of a wave) have their own
  reactions wavelet; the web client shows those of the conversation open.
- Copy and Move of a message and "Continue as new wave" do not carry
  reactions.
- Not closed by this feature: an account of the hosting server that is
  not on a wave can still create a new wavelet in it under another name
  (an old rule of the server). For `react+` names clients are refused.

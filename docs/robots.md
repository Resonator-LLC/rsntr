# Robots

A robot is a participant that is a program: `<name>@<domain>`. It hears of
what happens on the waves it is on as events, and acts through operations.
This is the Wave robot API (protocol 0.22) with the additions listed below.
The code is in `crates/resonator-robots` (events and operations) and
`crates/resonator-agents` (HTTP, registration, the built-in AI agents).

## Making one

`POST /robot/register` with `{"name": "echo", "url": "https://bot.example/hook",
"events": ["WAVELET_SELF_ADDED", "BLIP_REACTIONS_CHANGED"]}`, signed in or
with a bearer token, makes `echo@<domain>` and returns its token and webhook
secret (shown once).

- With a `url`, bundles of events arrive as HMAC-signed POSTs, and the
  response body is the robot's operations. The events are those of its
  `capabilities.xml`.
- Without one, the robot listens on `GET /robot/events` (server-sent events)
  and acts through `POST /robot/rpc`. The events are those of `events`.

`POST /robot/dataapi` is the same set of operations for a program acting as
a person.

## Events

A bundle carries the events, the wavelet, and the blips around each event's
blip that the capability's contexts ask for. A robot gets only the events
it has a capability for, none while it is not on the conversation, and none
for what it did itself.

| Event | When |
|---|---|
| `WAVELET_SELF_ADDED`, `WAVELET_SELF_REMOVED` | the robot is added or removed |
| `WAVELET_PARTICIPANTS_CHANGED` | once per change that adds or removes participants |
| `WAVELET_BLIP_CREATED`, `WAVELET_BLIP_REMOVED` | a blip enters or leaves the conversation |
| `DOCUMENT_CHANGED` | once per blip and bundle, when a blip's content changes |
| `ANNOTATED_TEXT_CHANGED` | an annotation is set on a stretch of a blip |
| `FORM_BUTTON_CLICKED`, `GADGET_STATE_CHANGED` | as in Wave |
| `WAVELET_TITLE_CHANGED` | the title changes (`title`) |
| `WAVELET_TAGS_CHANGED` | the tags change |
| `BLIP_CONTRIBUTORS_CHANGED` | someone becomes or stops being a contributor of a blip (`contributorsAdded`, `contributorsRemoved`) |
| `BLIP_SUBMITTED` | a person finished editing a blip |
| `BLIP_REACTIONS_CHANGED` | someone set or removed emoji reactions to a blip (`reactionsAdded`, `reactionsRemoved`) |

Notes:

- `BLIP_SUBMITTED` comes when a person ends an edit session (Done in the web
  client), for each blip whose text they changed since they last finished,
  also when those changes were delivered in earlier bundles. A change of
  annotations alone is not an edit. A robot on the event stream also reads
  who finished as `finishedBy`.
- `BLIP_CONTRIBUTORS_CHANGED` tells of people who write in a blip for the
  first time. The author of a new blip is not reported (the blip's creation
  is its own event), and in practice `contributorsRemoved` is always empty:
  the server never takes a contributor away. To know who contributed before,
  the server reads the wavelet's history (up to 10,000 changes; on a longer
  wavelet the event is not sent). Ask for it only if needed.
- A reaction event's `blipId` is the blip reacted to and `modifiedBy` who
  reacted. Reactions are kept beside the conversation
  ([reactions.md](reactions.md)), but the robot sees them as events of the
  conversation, and what it replies is applied to the conversation.
- A capability's `filter` is a regular expression: an event of that type is
  delivered only if it matches somewhere in the text of the event's blip
  (its `content`, lines separated by line breaks; at most 1,024 bytes of
  pattern).
  Events of a blip that is gone are delivered, and a filter that is not a
  valid expression filters nothing.

## Operations

As in Wave: `wavelet.appendBlip`, `blip.createChild`, `blip.continueThread`,
`blip.delete`, `document.modify`, `document.appendMarkup`, the inline blip
operations, `wavelet.setTitle`, `wavelet.addParticipant`,
`wavelet.removeParticipant`, `robot.createWavelet` (`wavelet.create` in a
webhook reply), `robot.fetchWave`, `robot.search`, `robot.fetchProfiles`,
`robot.folderAction`, and the export and import operations.

Wave names these and its server never implemented them; here they work:

| Operation | Parameters | What it does |
|---|---|---|
| `wavelet.modifyTag` | `name`, `modifyHow` | adds the tag (no `modifyHow`, or `"add"`), or with `"remove"` removes every copy of it; any other value is an error |
| `wavelet.removeSelf` | | the caller leaves the wavelet |
| `wavelet.setDatadoc` | `datadocName`, `datadocValue` | sets the robot data document to the text, or empties it without a value |
| `wavelet.appendDatadoc` | `datadocName`, `datadocValue` | adds the text at its end |
| `wavelet.modifyParticipantRole` | `participantId`, `participantRole` | assigns `FULL` or `READ_ONLY` |

Data documents and roles are read back in `waveletData.dataDocuments` and
`waveletData.participantRoles`. A data document is read back as XML, as in
Wave, so the text `a<b` comes back as `a&lt;b`. The role is recorded and
reported; the server does not enforce `READ_ONLY`.

## Additions to Wave

Made on purpose; a Wave robot that does not know them is not affected.

- `BLIP_REACTIONS_CHANGED` (above).
- `blip.setReaction` with `waveId`, `waveletId`, `blipId`, `emoji` and
  optionally `remove: true`: sets or removes the caller's reaction. It acts
  at once, so the blip must exist already: reacting to one created earlier
  in the same batch is an error that says so.
- `robot.fetchWave` with `returnReactions: true` adds
  `reactions: {"<blip id>": [{"emoji": "👍", "by": ["a@example.com"]}]}`;
  blips without reactions are left out. With `returnUnread: true` it adds
  `unreadBlipIds`.
- The events `WAVELET_TITLE_CHANGED`, `WAVELET_TAGS_CHANGED`,
  `BLIP_CONTRIBUTORS_CHANGED` and `BLIP_SUBMITTED`, which Wave's server has
  capabilities for and never sends, and the capability filter, which it
  stores and never applies.
- On the event stream, `finishedBy` and `finishedIn` beside a bundle.

## The built-in AI agents

An agent of `[[ai.agents]]` is a robot inside the server. With tools on, its
`read_wave` shows each blip's reactions and it has a `react` tool. A
reaction does not make it answer unless its configuration says
`reactions = true`: then a reaction a person sets on one of the agent's own
blips is answered with a reply under that blip, once per person and emoji,
also when the agent is busy with other answers at that moment. Such an
answer is counted and charged like any other answer of the agent; when a
limit or the balance refuses it, the agent says nothing. Reactions of
robots and other agents are not answered.

## Loops

Events caused by a robot's reply to events carry a hop count, and a bundle
more than `max_hops` (4) hops from a person is not delivered. Reactions a
robot sets in reply to events are counted the same way.

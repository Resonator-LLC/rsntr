# Search

`GET /search/?query=...&index=...&numResults=...` returns the digests of
the waves matching a query, newest first unless the query says otherwise.
The optional `exclude` parameter takes another query with the same permissions.
The server removes its matches before counting and paging the results.
The same query language is used by the web client, `/notification/`, the
robot API and the agents.

`GET /search/changes?since=<generation>&timeout=<seconds>` is the long
poll beside it: it answers when the caller's results may have changed
(`"changed": true`), or after the timeout, with the next `generation`. The
answers also list the caller's notifications under `finished`; see
[notifications.md](notifications.md).

`POST /search/unread` accepts a JSON object with up to 32 searches in
`queries`. The response has a `counts` array in the same order. Each
entry is the sum of unread messages across all pages of that search,
or `null` for an invalid query. The same access checks apply as for
`GET /search/`.

## Token queries

A query is a list of tokens and words. Everything in one group must hold.

| Token | Meaning |
| --- | --- |
| `word`, `"two words"`, `pre*` | Text in the wave (title or blips) |
| `title:word` | Text in the title |
| `doc:planator` | The wave holds a data document with that id (not a blip, not empty) |
| `kind:event`, `kind:todo`, `kind:note`, `kind:folder` | The wave is a planner item of that kind: with a start it is an event, marked to do it is a todo (with a date it is both), otherwise a note. An item marked as a folder (see [files.md](files.md)) is a folder and nothing else |
| `in:inbox`, `in:archive`, `in:mute`, `in:trash` | The wave's place for you |
| `with:alice@example.com` | `alice` is on the wave (`with:alice` for your domain) |
| `creator:alice@example.com` | `alice` started the wave |
| `id:example.com/w+abc` | That wave |
| `label:7` | You gave the wave label 7 (an ensemble) |
| `after:2026-11-01`, `before:2026-12-01` | Last changed on or after / before that day (UTC) |
| `orderby:datedesc` and the others of Apache Wave | Sort order |

A `-` before a token or word excludes: `relay -in:archive -title:draft`.
Exclusions only look at the parts of a wave you can see, so they never
tell you anything about a private reply you are not on.

`OR` (upper case, unquoted) separates groups; a wave matching any group is
found: `label:7 OR with:bob@example.com relay`. Tokens do not carry over
from one group to the next, so `in:inbox label:7 OR in:inbox relay` needs
`in:inbox` twice.

## SQL mode

A query that starts with `SELECT ` (any case) is run as SQLite SQL. It is
available to signed-in users and to access tokens made with the `sql`
scope (`"scopes": ["read", "sql"]`), not to robots or agents. A server
can turn it off with `search_sql_enabled = false`
(`RESONATOR_SEARCH_SQL_ENABLED`).

The query runs on a private copy of your own data, made for you and
nothing else: there is no table of other users, accounts or deltas, and
no row from a wavelet you are not on. The tables:

| Table | Columns |
| --- | --- |
| `waves` | `wave_id` (`domain/id`), `title`, `creator`, `created`, `last_modified` (ms since the epoch), `box` (`inbox`, `archive`, `mute`, `trash`) |
| `participants` | `wave_id`, `address` |
| `labels` | `wave_id`, `label` (your labels) |
| `texts` | `wave_id`, `title`, `content` (FTS5: `texts MATCH 'relay'`) |

The first column of the result must be the wave id; the order of the rows
is the order of the result:

```sql
SELECT wave_id FROM waves
WHERE box = 'inbox' AND wave_id IN
  (SELECT wave_id FROM participants WHERE address LIKE '%@acme.com')
ORDER BY last_modified DESC
```

Limits: one `SELECT` statement (no `PRAGMA`, `ATTACH` or writes), 250 ms,
5000 rows, 64 KB of SQL. A query that fails returns no waves, and the
reason in the `X-Resonator-Search-Error` header (percent-encoded UTF-8),
such as `no such column: x`.

## Ensembles

The web client keeps your ensembles (name, colour, query) in a private
wavelet `user+<you>` of the wave `settings+<you>`, so they follow you
between devices. A wave is in an ensemble if you gave it the ensemble's
label (by dragging the ensemble onto the wave) or if it matches the ensemble's query.

Click or tap an ensemble in the row or picker to include it. Tap again
to exclude it (its name is struck through), then again to clear it.
The list shows waves in any included ensemble, or the usual folder if
none are included. A wave in any excluded ensemble stays hidden even
when it also belongs to an included one. Clear resets all filters.
SQL ensembles still work alone. Filter choices stay on this device.

The row over the list shows the pinned ensembles, always in the same order,
and before them any that is on without being pinned. With many it folds to
two lines ("More" tells how many under the fold are on), or scrolls on a
phone.
The pencil opens Manage ensembles. Find an ensemble by name, pin or
unpin it, edit it, or choose New ensemble. Saving or cancelling returns
to the same list. A new ensemble is pinned.

Each badge counts unread messages in that ensemble in the current
folder, independently of other filters. A wave matching both the label
and the query counts once. Excluding an ensemble strikes through its
name and keeps its count visible. Zero counts are hidden.

The built-in ensembles are Notes, Events, Todos and Files
(`kind:note`, `kind:event`, `kind:todo`, `kind:folder`). They are not pinned at
first. The planner's items are left out of the inbox; "In inbox" on a
built-in ensemble in the picker lists the waves of that kind there again.
An item that was made from a conversation ("View as" in the wave's
toolbar) is a conversation as well and stays in the inbox: such a wave
has the data document `planator-conversation`.
The client does this by asking for
`in:inbox -doc:planator OR in:inbox doc:planator-conversation`, with
`OR in:inbox kind:<kind>` for each kind listed. Searches, the other boxes
and your own ensembles are not changed by it.

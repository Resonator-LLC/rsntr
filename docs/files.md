# Files

Files is a projection of the client that shows folders and files, and a
read-only WebDAV mount of the same tree. It is an experiment and is off by
default.

## The model

- A folder is a wave. It is a planner item whose shared field `folder` is
  `true`; its name is the item's title (the first line of its text).
- The files of a folder are the attachments its text shows
  (`<image attachment="..."><caption>name</caption></image>`). A file's name
  is the caption; without one, the name it was uploaded with.
- Which folder a folder sits under is the item's private field `parent`, as
  for notes. It is private: each participant of a shared folder puts it
  where they like.
- Folders are found with the search `kind:folder`. They are no notes and do
  not show in the inbox, in Notes, Agenda, Calendar or Map.
- The inbox, the planner's items by kind (Notes, Events, Todos) and each
  ensemble show as automatic folders. They hold one
  folder for each of their waves that has files. Nothing is changed through
  them. A conversation that was made an item as well stays a wave
  of the inbox, so it is under the inbox here too, if it has files.

Notes sit next to folders, inside a folder. "New note" makes a planner
item in the open folder (its private `parent` is the folder). A note opens
as a document in the item editor; "Show what is in it" goes into it as
into a folder: it holds the notes under it and its attachments. A note is
in the tree at the left only while it holds something. The top of Files
lists no notes: a note in no folder is in Notes, and with files under the
automatic folder Notes. In Notes, a note that sits in a folder shows at
the top. A folder goes under a folder or to the top, never under a note.
Deleting a note takes the account off its wave, as in Notes; it does not
delete the wave for others. The mount does not show notes as folders: a
note with files is under `/dav/Notes/`.

Sharing a folder is adding people to its wave ("Share..." in the menu of a
folder): they get the folder with its files and may change them. The
folders inside it are waves of their own and are shared one by one.

An attachment belongs to one wavelet for good. So moving a file to another
folder uploads it again to that folder's wave and deletes the old one.
Files are stored on the server as they are, not encrypted. The limits of
attachments hold: `attachment_max_size` a file (25 MiB unless the
configuration says otherwise) and `attachment_user_quota` an uploader
(1 GiB). `GET /session` names the first as `attachment_max_size`, in
bytes, and the client refuses a larger file before it sends it.

## Configuration

```toml
[files]
enabled = true
webdav = true
```

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `false` | The Files projection and the routes it needs. |
| `webdav` | `false` | The read-only mount at `/dav/`. Needs `enabled`. |

`GET /session` says `"files": true` and `"webdav": true` where they are on.

## Routes

All need a session or an access token; the first two the `read` scope, the
third `write`.

- `GET /files/list?query=<search>&index=<n>&numResults=<n>`: the waves the
  search finds that have files, each with its files:
  `{"waves":[{"waveId","title","lastModified","files":[{"id","name","mimeType","size","created","image"}]}],"next"}`.
  `next` is the index to go on from, or absent at the end. One call looks
  at 500 waves at most. Token queries only, no SQL.
- `GET /files/of?waveId=<domain>/<id>`: `{"files":[...]}` of one wave.
- `DELETE /attachment/<id>`: deletes an attachment of a wave the caller may
  write to. 409 while a blip still shows it; take it out of the text first.

## The WebDAV mount

`/dav/` serves the tree read-only:

```
/dav/Inbox/<wave>/<file>
/dav/Notes/<wave>/<file>      (also Events, Todos)
/dav/<ensemble>/<wave>/<file>
/dav/<folder>/.../<file>
```

Names have `/`, `\` and control characters replaced by `_`. Where two
entries of one folder have the same name (case does not count), the second
is `name (2).ext`. An ensemble whose query is SQL lists only the waves
that carry its label. Listings are kept for 20 seconds, so a change can
take that long to show.

Sign in with HTTP Basic: the user name is the account's address (or the
part before the `@`), the password is a personal access token with the
`read` scope. Settings, Integrations has the mount: its address, the user
name and "Make a password", which makes such a token and shows it once.
The same part lists the tokens of the account and revokes them. The
account's password is not taken, and neither is a session cookie. A bearer
token works too. Thirty wrong sign-ins from one address in ten minutes are
answered with 429 after that.

The methods are OPTIONS, PROPFIND, GET and HEAD (with `Range`). All others
are refused.

Mounting:

- macOS: Finder, Go, Connect to Server, `https://<server>/dav/`.
- Linux: `davs://<server>/dav/` in the file manager, or
  `rclone mount` / `mount -t davfs`.
- Windows: Map network drive, `https://<server>/dav/`. Windows refuses
  Basic sign-in over plain `http`.

Check from a shell:

```
curl -X PROPFIND -H "Depth: 1" -u <address>:<token> https://<server>/dav/
```

## Limits

- Nothing is written through the mount.
- A download from the client has the name the file was uploaded with, not a
  later caption. The mount serves the caption.
- An automatic folder looks at 500 waves at most.
- The mount reads every folder wave of the account to build the tree; it is
  made for hundreds of folders, not for many thousands.

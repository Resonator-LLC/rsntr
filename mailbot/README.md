# mailbot

A robot that bridges e-mail and Resonator. Mail that arrives in a mailbox
(IMAP) becomes messages in waves; what the owner of the mailbox writes
under them goes out as mail (SMTP).

It is a robot like any other ([docs/robots.md](../docs/robots.md)): it
listens on the event stream, acts through `/robot/rpc`, and depends on no
other crate of this workspace.

## How it works for the person

- **Mail arrives.** Each mail is a message: `From`, `To`, `Cc`, `Date` and
  `Subject` lines, then the text (HTML mail as text), then its files.
  Depending on `mode` of the mailbox:
  - `wave-per-thread`: every mail thread is a wave of its own, titled with
    the subject; each mail is a message at the root.
  - `single-wave`: one wave for the mailbox; the first mail of a thread
    is a message at the root, the rest of the thread is under it.
- **Answering.** Reply under a mail (in a thread's wave, a new message at
  the end also answers). The robot puts four lines at the top of the
  reply, with the labels in bold:

  ```
  TO: carol@example.org
  CC: dave@example.org
  BCC:
  SUBJECT: Re: Lunch?
  ```

  Under what you wrote it puts the mail you answer, quoted the way mail
  programs do (`On <date>, <who> wrote:` and a `>` before every line), so
  the answer reads as one where it arrives. Cut the quote as you like.
  The mail also names the one it answers (`In-Reply-To`, `References`),
  which is what puts it into the thread there.

  `TO` is whom the mail came from, `CC` everybody else of it. Change them
  as needed (addresses separated by commas), write the text under the
  empty line, attach files. Nothing is sent yet.
- **Sending.** Set a thumbs-up on the reply. After `undo_seconds` (10)
  the robot sends it, replies `Sent to ...` under it and marks it with a
  check mark. Taking the thumbs-up off in that time cancels. Only the
  thumbs-up of the mailbox's owner counts. It approves that version of
  the draft, including recipients, text and attachments. If the draft
  changes, even through automatic repair, review it and set the thumbs-up
  again. The same applies if the edit and the reaction have the same
  server timestamp and their order is unclear.
- **If it cannot be sent** (nobody after `TO:`, a bad address, the mail
  server refuses) the robot says why under the reply. Fix it, take the
  thumbs-up off and set it again.
- **A new mail.** In a single-wave mailbox, write a new message at the
  root of the wave. Otherwise make a wave, add the robot to it, and write
  a message: it gets an empty header block. Answers come into that wave.
- A change to a reply after it was sent is not sent; the robot says so
  once. What is written under the robot's own notes is talk, not mail.
- **A damaged header block is put right.** If TO, CC, BCC or SUBJECT
  lines are deleted, a colon is lost or the empty line under the block
  is gone, the robot puts them back a few seconds after the last change,
  and again before sending. A deleted TO or SUBJECT line comes back with
  what the answer started with. Missing CC and BCC lines always come
  back empty, even when the whole block was deleted. An answer with an empty
  subject gets its `Re:` subject. Everybody is sent the mail once, even
  if named twice.
- **What it cannot put right it says under the draft**, as a list, with
  what to do: something that is not a mail address, nobody to send to,
  a new mail without a subject, no text and no file, or a line between
  the lines of the block. Keep one of each header together at the top.
  A split or duplicate block can put addresses in the text, so the robot
  refuses it. Prefix a BCC line quoted in the body with `>`. Correct
  the draft, take the thumbs-up off and set it again.
- A reply under a mail of your own that was sent answers that mail. A
  reply under a draft that is not sent yet is one more answer to the
  mail the draft answers.
- Mail sent from another mail program shows up too (from the folder of
  sent mail), so a thread is whole.

The robot never changes the mailbox: folders are opened read-only, and
nothing is marked read or deleted. It only adds the copy of what it sent
to the folder of sent mail (`save_sent`).

## Setting it up

1. Write the configuration, from [mailbot.toml.example](mailbot.toml.example).
   Passwords are in files of their own, named there.
2. Register the robot, with a personal access token (read and write) of
   the person it belongs to in a file:

   ```sh
   mailbot --config mailbot.toml register --person-token-file pat.txt
   ```

   This makes `node.address` on the server, registered for the events it
   needs, and writes its token to `node.token_file` (mode 600).
3. Run it: `mailbot --config mailbot.toml` (or `MAILBOT_CONFIG`).
   [mailbot.service](mailbot.service) is a systemd unit for it.

At the first start it begins with the mail that arrives from then on;
`backfill_days` brings older mail too. State is in `database` (SQLite):
which mail is which message, and the drafts. An interrupted backfill
resumes with its original date and upper UID, then reads newer arrivals.
Older databases may have a zero cursor without a saved date. In that case
the first poll after upgrade uses the configured backfill period again.
Each mailbox has a separate worker and a backlog of its own for events.
Handing an event over never waits, so a mailbox that is busy does not
hold up the others. The backlogs are in memory; what a stop loses of
them is made up for like a break of the event stream (see Limits).
Mailbox addresses must be unique.

### Mail that cannot be delivered

Mail of a folder is delivered in order. A mail that fails must not stop
the mail after it for good:

- A mail that cannot be read as a mail is set aside at once.
- A mail the server refuses (its wave is gone, the robot is not on it)
  is tried 5 times, then set aside. The tries are counted in the
  database, so across restarts too.
- While the server or the mail server cannot be reached, or the server
  answers with an error of its own, nothing is set aside. The mail is
  tried again, with longer and longer waits, up to 5 minutes.

A mail that is set aside is logged as an error, with its mailbox, folder
and UID, and the next start warns how many there are. It stays in the
mail folder; the robot only passes it over. To see and recover them,
stop the robot (the database is its alone while it runs), then:

```sh
mailbot --config mailbot.toml failed
mailbot --config mailbot.toml retry            # all, or:
mailbot --config mailbot.toml retry --mailbox alice@example.org --uid 4711
```

`retry` has them read again at the next start, with new tries. If the
mail server numbers a folder anew (UIDVALIDITY changes), its failures
are forgotten: their UIDs name nothing any more.

Mail providers: Gmail and others need an app password, and keep a copy of
sent mail themselves (`save_sent = false`, and the name of their folder,
like `[Gmail]/Sent Mail`). IMAP is with TLS from the start (993) only.

## Limits

- The event stream does not repeat what was missed. If the robot finds
  a thumbs-up without the original approval event, it asks you to review
  the draft and react again. A reply written during the break gets its
  header block with its next change.
- If the robot is stopped in the middle of sending, it does not send that
  mail again by itself. It says so and waits for a new thumbs-up. After
  SMTP accepts the mail, the sent state, thread mapping, mail and quote
  are saved together. If that commit fails, check with the mail provider
  before retrying.
- One mailbot runs on a database: a second one started on it stops with
  an error, since two would do everything twice.
- A person with several mailboxes writes new mail (in a wave of their
  own) from the first one.
- Files over `max_attachment_bytes` of a mail are named, not attached.
- The text of a mail is sent as plain text.
- The other folders of a mailbox are not read.

## Code

| File | What |
|---|---|
| `src/bridge.rs` | The rules above: mail to wave, drafts, sending |
| `src/node.rs` | The server: operations, the event stream, files |
| `src/imap.rs`, `src/smtp.rs` | The mail server |
| `src/mime.rs`, `src/draft.rs` | Reading and building mail; the header block |
| `src/store.rs` | The state |
| `src/accounts.rs` | Where mailboxes come from (the configuration; a setup wave later) |

## Tests

`cargo test -p resonator-mailbot` runs the robot against a real server
in-process and a mail server that keeps what it is sent
(`tests/flow.rs`). Reading from a real IMAP server is a test of its own,
not run by default:

```sh
docker run -d --rm --name greenmail -p 127.0.0.1:3143:3143 -p 127.0.0.1:3025:3025 \
  -e GREENMAIL_OPTS='-Dgreenmail.setup.test.smtp -Dgreenmail.setup.test.imap -Dgreenmail.hostname=0.0.0.0 -Dgreenmail.users=alice:secret@mail.test' \
  greenmail/standalone:2.1.2
MAILBOT_TEST_MAIL=127.0.0.1 cargo test -p resonator-mailbot --test imap -- --ignored
```

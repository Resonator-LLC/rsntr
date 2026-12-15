# Ledger: the balances accounts hold on a server

A server can keep a **ledger**: for each account, a **balance**, and one
**ledger entry** for every change of it. Built-in AI agents are paid from
the balance of whoever asks them. Trusted services (a payment service, a
shop) credit and debit balances with a token.

The ledger is **off by default**. With it off no ledger route is served,
no token file is read, nothing is written to the ledger tables, and agents
keep their daily budgets.

This is version 1. What it does not do is listed at the end.

## Model

- A balance is a **whole number of the server's smallest unit**. There are
  no fractions and no rounding. The unit has no name in code. What people
  see comes from the configuration: `unit_name` and `unit_decimals`. With
  `unit_decimals = 2`, a balance of 1250 is shown as 12.50.
- A balance belongs to an account on this server, such as
  `alice@example.com`. Only accounts that exist here have one.
- An entry is never changed or deleted. A mistake is corrected by a new
  entry. The database refuses updates and deletes of entries.
- The sum of an account's entries is its balance. Each entry also records
  the balance after it.
- A balance cannot go below zero, unless `allow_negative` is set.
- Every change is one database transaction: the entry and the new balance
  are written together or not at all. Changes run one after another, so
  two debits can never spend the same balance.
- A **transfer** moves an amount between two accounts of this server. It
  is two entries, a minus and a plus, in one transaction.
- Every entry names its **counterparty** as an account (or a service name)
  plus a server. In version 1 the server is this one for transfers.
  Entries that involve another server will fit the same shape later.
- Every change carries a **reference** from its caller. A caller's
  reference names one request. Sending the same request again changes
  nothing and returns the entries of the first time (`replayed: true`).
  Using a reference again for a different request is refused.

An entry holds: `id`, `account`, `amount` (plus for a credit, minus for a
debit), `balance_after`, `kind` (`credit`, `debit` or `transfer`),
`counterparty` (`account`, `server`), `caller`, `reference`, `note` and
`time` (milliseconds since 1970).

`caller` says who asked for the change: `node` (code in the node, such as
an agent), `operator` (the command line) or `service:<name>` (a trusted
service).

## Who may do what

| Who | Read | Change |
|---|---|---|
| A signed-in account | its own balance and entries | nothing |
| Code in the node (agents) | yes | debit, credit, transfer |
| A trusted service with a token | what its scopes allow | what its scopes allow |
| The operator, on the command line | yes | credit |

A browser session can never change a balance. There is no route for it.
In version 1 an account cannot start a transfer itself: transfers are made
by code in the node and by trusted services.

## Configuration

```toml
[ledger]
enabled = true
unit_name = "Credits"      # what people see; empty for none
unit_decimals = 2          # 1250 is shown as 12.50
allow_negative = false

# A trusted outside service. The token is in a file, never in the config.
[[ledger.services]]
name = "payments"
token_file = "/etc/resonator/ledger-payments.token"
scopes = ["read", "credit"]   # read, credit, debit, transfer

# The price of an answer of each built-in agent ([[ai.agents]]).
[ledger.agents.assistant]
price = 5                  # a fixed price per answer

[ledger.agents.writer]     # or a price by tokens used
prompt_price_per_million = 300
completion_price_per_million = 1500
hold = 20
```

- All amounts are in the smallest unit.
- A token file holds one line of at least 32 characters. Make one with
  `openssl rand -hex 32 > file` and `chmod 600 file`. The file is read
  when the server starts. The server keeps only a hash of the token in
  memory and never logs it. A missing or short token stops the start.
- With the ledger on, every configured agent needs a price. The server
  does not start without one. Nothing is free unless the operator credits
  it.

### Device mode

A device (phone, desktop app) can keep a ledger too. Its owner switches it
on and off; the switch is stored in the device's database and survives
restarts. Once set, it wins over `enabled` in the configuration. While the
ledger is off, balances and entries stay as they are.

- `GET /ledger/settings` returns `{"enabled": false, "unit": {...}}`.
- `PUT /ledger/settings` with `{"enabled": true}` switches it.

Both need the device owner's session. On a server (not a device) these two
routes answer 404.

## Routes for a signed-in account

Both routes only read, and only the caller's own account. They take the
session cookie or a personal access token with the `read` scope.

`GET /ledger/balance`

```json
{
  "account": "alice@example.com",
  "server": "example.com",
  "balance": 1250,
  "unit": {"name": "Credits", "decimals": 2},
  "display": "12.50 Credits"
}
```

`GET /ledger/entries?limit=50&before=<id>`

Newest first. `limit` is 50 by default and at most 200. To get the next
page, pass `next_before` as `before`. `next_before` is `null` on the last
page.

```json
{
  "account": "alice@example.com",
  "entries": [
    {
      "id": 7,
      "account": "alice@example.com",
      "amount": -5,
      "balance_after": 1245,
      "kind": "debit",
      "counterparty": {"account": "assistant@example.com", "server": "example.com"},
      "caller": "node",
      "reference": "answer:4f2a...:1764760000000-9c1d22ab",
      "note": "Answer of assistant@example.com",
      "time": 1764760000000
    }
  ],
  "next_before": null,
  "unit": {"name": "Credits", "decimals": 2}
}
```

`GET /session` has `"ledger": true` while the ledger is on, so a client
knows whether to ask.

Without a sign-in the routes answer 403. With the ledger off they answer
404.

## The API for trusted services

A service sends its token as `Authorization: Bearer <token>`. Each route
needs one scope. Accounts are named in full (`alice@example.com`) or by
name (`alice`).

| Route | Scope | Body or query |
|---|---|---|
| `GET /ledger/service/balance?account=` | `read` | |
| `GET /ledger/service/entries?account=&limit=&before=` | `read` | |
| `POST /ledger/service/credit` | `credit` | `{account, amount, reference, note?, counterparty?}` |
| `POST /ledger/service/debit` | `debit` | `{account, amount, reference, note?, counterparty?}` |
| `POST /ledger/service/transfer` | `transfer` | `{from, to, amount, reference, note?}` |

- `amount` is a whole number above zero.
- `reference` is the service's own id of the request, at most 200
  characters. Use the payment id or order id, so that a retry is safe.
- `note` is free text, at most 500 characters.
- `counterparty` is `{"account": ..., "server": ...}`. Leave it out and
  the entry names the service itself.

The two reading routes answer like the ones for accounts. A change
answers with the entries it wrote:

```sh
curl -sS https://example.com/ledger/service/credit \
  -H "Authorization: Bearer $(cat /etc/resonator/ledger-payments.token)" \
  -H 'Content-Type: application/json' \
  -d '{"account": "alice", "amount": 500, "reference": "payment-8841", "note": "card payment"}'
```

```json
{
  "entries": [
    {
      "id": 8,
      "account": "alice@example.com",
      "amount": 500,
      "balance_after": 1745,
      "kind": "credit",
      "counterparty": {"account": "payments", "server": "example.com"},
      "caller": "service:payments",
      "reference": "payment-8841",
      "note": "card payment",
      "time": 1764760100000
    }
  ],
  "replayed": false
}
```

A transfer answers with two entries, the sender's first.

Errors have `{"status": "FAILED", "error": <code>, "message": ...}`:

| Status | `error` | When |
|---|---|---|
| 400 | `invalid_request` | bad body, amount not above zero, transfer to oneself |
| 401 | | no token, or not a service token |
| 403 | `missing_scope` | the token lacks the route's scope |
| 404 | `unknown_account` | no such account on this server |
| 404 | | the ledger is off |
| 409 | `insufficient_balance` | the balance is too low; `balance` holds it |
| 409 | `reference_reused` | the reference was used for a different request |

A service token is not a sign-in. It works on `/ledger/service/` only,
and a personal access token does not work there.

Keep these routes away from the public internet where you can: the token
is the only thing that guards them.

## Agents

With the ledger on, every answer of a built-in agent is paid by the person
who asked, and the daily budgets (`ai.daily_requests`,
`ai.user_daily_requests`) are off. The limits per minute still apply.

Two ways to price an answer, chosen per agent:

- **Fixed**: `price` per answer.
- **By tokens**: `prompt_price_per_million` and
  `completion_price_per_million`, rounded up to a whole unit, and a
  `hold`.

The order is always: take first, ask the model, then settle.

1. Before it writes anything, the agent looks whether the balance covers
   the price (or the hold). If not, it says so in the wave and stops.
2. Right before the model is asked, the price (or the hold) is debited.
   This is the step that counts. Questions asked at the same time cannot
   spend the same balance: if the balance went meanwhile, the agent says
   so and the model is not asked. Nobody gets an answer for free.
3. Afterwards:
   - The answer was written: a fixed price stays. By tokens, the real
     price is settled against the hold: the rest is credited back, or
     the missing part is debited.
   - The answer failed (the provider failed or gave nothing, or the
     server stopped): everything taken is credited back. A failed answer
     costs nothing.
   - The answer was cancelled before any of it was written: credited
     back.
   - The answer was cancelled after some of it was written (its message
     was deleted, the agent was removed, the question was edited): what
     was taken stays. Otherwise one could read an answer, delete it and
     pay nothing.

Notes on pricing by tokens:

- If the real price is above the hold and the balance does not cover the
  difference, what is there is taken and the rest is the operator's loss.
  Set the hold near the price of a long answer to make this rare.
- If the provider reports no token counts, the hold is the price.

Giving back is a new credit entry. Its reference is the debit's reference
plus `:refund` (or `:settle` for settling by tokens). If the server dies
while an answer is being written, the next start finds the unsettled
debit and credits it back.

A settling entry that cannot be made when an answer ends (the database
is busy, the account is gone) is not lost. What is owed is written to
the table `agent_settlements` first: the debit's reference, how the
answer ended, the tokens it used and the amount. The row is removed once
the entry is made. Rows that stay are tried again at every start and
once a minute while the server runs (after 30 failures only at a
start); `last_error` says why the last attempt failed. The references
make a repeated attempt change nothing. The operator lists the rows and
gives up on one with the commands below.

The debit's counterparty is the agent (`assistant@example.com`). The
amount is not credited to anyone: it leaves the ledger.

## Operator commands

They work on the database named in the configuration, also while the
server runs.

```sh
# Add 1250 units to a balance. Needs the ledger to be on.
resonator ledger credit alice 1250 --reference grant-2026-12 --note "launch grant"

# Show a balance.
resonator ledger balance alice

# Check that for every account the entries add up to the balance.
resonator ledger verify

# List the entries still owed for agents' answers.
resonator ledger settlements

# Give up on one of them: its entry will not be made.
resonator ledger drop-settlement answer:0123abcd:1
```

- `credit` with a `--reference` is safe to run again: the second time
  changes nothing. Without one, each run is a new credit.
- `verify` works with the ledger off too. It checks every entry's
  recorded balance, every balance row, and that the two entries of each
  transfer cancel out. It exits with a failure and lists what is wrong if
  anything is.
- `settlements` prints, for each row of `agent_settlements`, the debit's
  reference, the owner, the agent, what is owed (to give back or still to
  take), how many attempts failed and the last error. It works with the
  ledger off.
- `drop-settlement` is for a row the ledger refuses for good, for example
  when the owner's account is gone. Nothing is credited or taken. If the
  owner is owed, make the entry by hand with `credit`.

## Backups

With a ledger, the node's database holds balances. Losing the database, or
going back to an old copy, loses them. Back the database up
(`resonator backup`) before the ledger holds anything that matters, and
test the restore.

## What version 1 does not do

- Balances do not move between servers. The entries are shaped so that
  they can later (every counterparty has a server).
- The ledger is not in a wave and is not federated. A ledger on a device
  stays on that device; it is not synced to the person's other devices.
- An account cannot make a transfer itself. Paid tasks between people are
  later work on top of the transfer.
- No payments. A payment service credits balances through the service
  API; no card or coin code is in the node.
- No prices for anything but agent answers.
- Service tokens are read at start. Changing a token needs a restart.
- No rate limit on the service routes.

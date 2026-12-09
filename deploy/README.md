# Deploying the official servers

How Resonator LLC runs `rsntr.net` and `resonator.network`. The scripts
are generic enough to copy for your own servers: change the names in
`provision.sh`, `setup.sh`, `Caddyfile` and `config/`.

The public dev server `1.rsntr.net`, deployed on every push to `main`, is
in [`dev/`](dev/README.md).

## What runs where

One droplet (DigitalOcean `rsntr`, fra1, 4 vCPU / 8 GB, Ubuntu 26.04):

| Service | Listens | Public name |
|---|---|---|
| `resonator@rsntr.net` | 127.0.0.1:9898, udp 7777 (federation), udp 7779 (WebRTC) | `https://rsntr.net` |
| `resonator@resonator.network` | 127.0.0.1:9897, udp 7778, udp 7780 | `https://resonator.network` |
| `resonator-push` | 127.0.0.1:9900 | `https://psh.rsntr.net` |
| `iroh-relay` 1.4.1 | 127.0.0.1:3341 (HTTPS), udp 7842 (QUIC address discovery) | `https://rly.rsntr.net` |
| Caddy | 80, 443 (tcp; HTTP/3 is off, see `Caddyfile`) | TLS for all of the above |

- A server has one wave domain, so each address domain is its own
  instance with its own database. They federate with each other like any
  two servers. `other_servers` makes each one's registration screen link
  to the other.
- Federation keys: `/var/lib/resonator/<domain>/federation.key`, bound by
  the `_resonator.<domain>` TXT records. Losing a key means a key rotation
  for every peer, so it is in the droplet backups. Keep a copy offline too.
- iroh-relay reads Caddy's certificate for `rly.rsntr.net` (copied by
  `iroh-relay-cert.timer`) for QUIC address discovery; its relay traffic
  (WebSocket) goes through Caddy.

## From nothing

```sh
deploy/provision.sh                        # droplet, cloud firewall, rly/psh DNS
scp -r deploy root@<ip>:/root/ && ssh root@<ip> bash /root/deploy/setup.sh
scp target/iroh-relay/bin/iroh-relay root@<ip>:/usr/local/bin/   # see deploy.sh
# Push relay secrets, owned by resonator-push, mode 600:
#   /etc/resonator-push/apns.p8, /etc/resonator-push/sealing.key
#   /etc/resonator-push/env: RESONATOR_PUSH_APNS_KEY_ID=..., RESONATOR_PUSH_APNS_TEAM_ID=...
deploy/deploy.sh root@<ip>                 # build, test, install, health check
ssh root@<ip> systemctl start iroh-relay
# Per domain: print the key and publish its TXT record.
ssh root@<ip> 'cd /var/lib/resonator/rsntr.net && sudo -u resonator resonator --config /etc/resonator/rsntr.net.toml federation key'
POINT_APEX=1 deploy/provision.sh           # point the wave domains at the droplet
ssh root@<ip> systemctl reload caddy       # retry certificates right away
```

## Day to day

- **Deploy:** `deploy/deploy.sh root@rsntr.net`. It keeps the old binaries
  as `.prev` and rolls back when a health check fails.
- **SQL search is off** on the official servers, through a systemd
  drop-in rather than the config file (an older binary, which a rollback
  installs, would not start with the key in the file):
  `/etc/systemd/system/resonator@.service.d/search-sql.conf` with
  `Environment=RESONATOR_SEARCH_SQL_ENABLED=false`. Remove it and
  restart to turn SQL search on.
- **Logs:** `journalctl -u resonator@rsntr.net -f`, `-u resonator-push`,
  `-u iroh-relay`, `-u caddy`.
- **Backups:** daily per domain to `/var/backups/resonator/<domain>`,
  kept 14 days (`resonator-backup@<domain>.timer`, which runs
  `resonator-backup.sh`): the database as `resonator-<time>.db.gz` and
  the attachment files as `attachments/<time>/`. Each day's directory
  holds every file; unchanged ones are hard links to the day before, so
  it costs only the new ones. The keys (`federation.key`,
  `web-push.key`) are not in it. These backups are on the same disk
  as the server, so DigitalOcean's weekly droplet backups are the copy
  off the host. To restore: stop the instance, `gunzip` a copy to
  `/var/lib/resonator/<domain>/resonator.db`, copy the `files`
  directory of the same day to
  `/var/lib/resonator/<domain>/attachments/files` (all owned by
  `resonator`), and start it.
- **Health:** `curl https://rsntr.net/healthz`,
  `curl https://psh.rsntr.net/health`, `curl https://rly.rsntr.net/`.
- **Metrics:** only on the host: `curl 127.0.0.1:9898/metrics`,
  `curl 127.0.0.1:9090/metrics` (relay).
- **Access:** ssh as root from the admin address in `provision.sh` only.

## Cut-over of the planner (`/planator/`)

Not done yet. Until it is, nothing here changes how rsntr.net answers.

Today `rsntr.net/planator/` is the old planner: a web app of its own and
its robot, both put on the host by the planator repository
(`deploy/deploy.sh` there). Caddy sends the path to them through
`/etc/caddy/rsntr.net.d/planator.caddy`, which the `import` line of
`Caddyfile` loads: `/planator/api/*` to the robot on 127.0.0.1:8351, the
rest to the files in `/var/www/rsntr.net-planator`.

The planner is part of the client now, and the node answers the old
address itself (`crates/resonator-node/src/web.rs`):

| Path | The node answers |
|---|---|
| `/planator/`, `/planator/index.html` | A small page of the client build. Its script reads `#wave=<id>` and goes to `/#~agenda:<waveref>`, the item in the Agenda. With no such fragment it goes to `/#~agenda`. |
| `/planator` | 308 to `/planator/`. The browser keeps the fragment. |
| `/planator/service-worker.js` | A worker that removes the old app's worker and caches, and loads the page again. Without it a browser that had the old app would keep showing it from its cache. |
| `/planator/api/*`, everything else | 404. The robot's addresses are not kept. |

The fragment never reaches a server, so neither Caddy nor the node can
redirect by it; that is why it is a page. So do not put a `redir` for
`/planator/` into Caddy: it could not choose the item, and the path must
reach the node.

At cut-over, on the host, after a build with this page is deployed:

1. `rm /etc/caddy/rsntr.net.d/planator.caddy` and `systemctl reload
   caddy`. `/planator/` then falls through to
   `reverse_proxy 127.0.0.1:9898` like every other path. `Caddyfile`
   itself needs no change.
2. `systemctl disable --now planator-robot`. Its Web Push is sent by the
   node by then (`[web_push]`), reminders by `[planner] reminders`.
3. Check: `curl -si https://rsntr.net/planator/ | head -1` is 200 and
   the body names `/assets/planator-`;
   `curl -si https://rsntr.net/planator/api/push/key | head -1` is 404;
   in a browser `https://rsntr.net/planator/#wave=<a wave id>` ends on
   the item in the Agenda.
4. Later: remove `/var/www/rsntr.net-planator`, `/opt/planator-robot`,
   `/etc/planator-robot` and `/var/lib/planator-robot`.

What stops working, as planned: calendar addresses and inbox addresses of
the old robot (`/planator/api/calendar/<token>.ics`,
`/planator/api/inbox/<token>`). People make new ones in Settings,
"Integrations", once `[planner] calendar` and `inbox` are on; the
new paths are `/calendar/<token>.ics` and `/inbox/<token>`. Push
subscriptions of the old app end with its worker. Say so in the changelog.

The dev server (`deploy/dev/`) never had the old planner. Its Caddy
template sends every path to the node, so `/planator/` works there as
soon as the build has the page.

## Android to Google Play

The `release` workflow uploads the signed AAB of each tag to the Play
closed testing track (`alpha`) of `am.resonator.client.android`, next to
the iOS job's TestFlight upload. The release is left as a draft, which
Play requires until the app has passed its first review; after that set
the repository variable `PLAY_STATUS` to `completed`. The variable
`PLAY_TRACK` names another track. It uses `deploy/play-upload.sh` (the Play
Developer API with curl, openssl and jq). The step is skipped unless the
Android signing secrets and `PLAY_SERVICE_ACCOUNT_JSON` are set.

To set it up:

1. In Google Cloud, in a project linked to the Play developer account:
   enable the Google Play Android Developer API, make a service account,
   and make a JSON key for it.
2. In the Play Console, Users and permissions: invite the service
   account's email, with access to the app and the permission to release
   to testing tracks.
3. In GitHub, add the repository secret `PLAY_SERVICE_ACCOUNT_JSON` with
   the whole content of the JSON key. Delete the key file afterwards.
4. To confirm: Play accepts API uploads only after the app's first bundle
   was uploaded by hand in the Play Console. If the app has no release yet,
   upload one AAB (from a GitHub release) by hand first.
5. To confirm: while the app itself is still a draft in the console, Play
   accepts only draft releases. Then set `PLAY_STATUS=draft` for the step
   in `release.yml` until the app is out of draft.

A bundle whose version code Play already has is reported and skipped, so
a tag can be built again. The version code comes from the tag (0.4.0 is
400), so every tag that goes to Play needs a new version.

By hand: `PLAY_SERVICE_ACCOUNT_JSON_FILE=key.json deploy/play-upload.sh app-release.aab 0.4.1`.

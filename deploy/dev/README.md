# The public dev server, 1.rsntr.net

Every push to `main` builds the `resonator` binary with the current client
and deploys it to `https://1.rsntr.net`. Registration is open; accounts are
`name@1.rsntr.net`. Anyone can try the latest client in a browser, and the
phone apps can use it through "Use a server".

It is kept like a second production server:

- Data survives deploys, so every push to `main` must migrate cleanly.
- Federation is on, with rsntr.net, resonator.network and standalone
  phones. A broken build can reach other servers.
- The ledger is on here before rsntr.net gets it
  (`config/server.toml.in`, `[ledger]`). The operator credits accounts on
  the host; no outside service may.
- Web Push is on, and so is the planner: reminders, the calendar address
  and the inbox address (`[web_push]`, `[planner]`). The Web Push key is
  made by the server in the data directory and is part of the backup.
- Files is on, with its read-only WebDAV mount at `/dav/` (`[files]`,
  `docs/files.md`).
- Public waves are on, without indexing (`[public_waves]`,
  `docs/public-waves.md`): anyone with the address reads a wave a
  participant made public, and search engines are sent away.
- No AI agent is configured. With the ledger on, an agent is paid from
  the asker's balance, so open registration cannot spend the operator's
  money. The template has the shape of an agent as a comment; the
  provider, its API key, the agents and their prices are the owner's to
  supply.
- Backups run hourly from another machine to an S3-compatible bucket
  (Wasabi), and a restore is tried weekly.

## Files

| File | What |
|---|---|
| `provision.sh` | Droplet, cloud firewall and (with `POINT_DNS=1`) the DNS records, on DigitalOcean. |
| `setup.sh` | Sets up the host: Caddy (TLS), ufw, the `resonator` user, data dir, config, systemd unit, the two ssh keys. |
| `config/server.toml.in` | Server config template. |
| `Caddyfile.in` | Caddy config template. |
| `deploy.sh` | Sends a built binary to the host. |
| `host/deploy-binary.sh` | On the host: snapshot, swap, restart, health check, roll back. |
| `host/snapshot.sh` | On the host: a consistent backup as a tar stream. |
| `backup/backup.sh` | One backup, run on the backup machine. |
| `backup/restore.sh` | Fetch a backup and unpack it into a directory. |
| `backup/restore-test.sh` | Restore into a temp dir and check it. |
| `backup/env.example` | Settings of the backup scripts. |
| `backup/systemd/` | User units: hourly backup, weekly restore test. |
| `../../.github/workflows/dev-deploy.yml` | Build and deploy on every push to `main`. |

The server uses the same systemd unit as the official servers
(`deploy/systemd/resonator@.service`).

## How a deploy works

`deploy.sh BINARY root@HOST` runs `ssh root@HOST "deploy <sha256>" < BINARY`.
On the host the deploy key can only run `resonator-dev-deploy`
(`host/deploy-binary.sh`). It:

1. checks the checksum and that the binary runs, and copies it next to
   the installed one; a failure up to here changes nothing,
2. stops the server and writes a snapshot of the database with the old
   binary (`resonator backup`, which is `VACUUM INTO`) to
   `/var/backups/resonator/1.rsntr.net/predeploy-<time>.db.gz`; the newest
   20 are kept,
3. installs the new binary (the old one is kept as `resonator.prev`),
   starts the server and waits up to 30 s for `/healthz`,
4. on a failure of anything from step 2 on (the stop, the snapshot, the
   install, the start, the health check) puts the old binary back and
   starts the server again. If the old binary is not healthy either (the
   new one may have migrated the schema, and an older build does not open
   a newer schema), the database goes back to the snapshot, and the
   failed database is kept in `failed-<time>/` next to it.

The exit status is 1 when the old version runs again (`recovered: ...`)
and 2 when the server needs a person (`NOT RECOVERED`). The script on
the host is the copy `setup.sh` installed: after a change to
`host/deploy-binary.sh`, copy `deploy/` to the host and run `setup.sh`
again. Its tests run without a host: `bash deploy/tests/run.sh`.

Data written by a failed build before the restore is lost. That is the
price of keeping the server up.

The backup key can only run `resonator-dev-snapshot` (`host/snapshot.sh`).
It writes a gzipped tar to stdout: `resonator.db` (a `resonator backup`
copy, safe while the server runs) and the rest of the data directory
(attachments, `federation.key`), without the live database files and the
app cache. Deploys and snapshots take one lock, so they do not overlap.

## What the owner does by hand

1. **ssh keys.** Make two keys on your machine, without a passphrase:
   `ssh-keygen -t ed25519 -N '' -C dev-deploy -f dev-deploy` and
   `ssh-keygen -t ed25519 -N '' -C dev-backup -f dev-backup`.
   Keep the private keys out of the repository.
2. **Droplet.** `SSH_KEYS=<your DO key ids> deploy/dev/provision.sh`, or by
   hand in the DigitalOcean console: Ubuntu 26.04, 2 vCPU / 4 GB is enough,
   IPv6 on. Cloud firewall: tcp 22, 80, 443 and udp 7777 (federation),
   7779 (WebRTC) from anywhere. Port 22 is open to everyone because the
   deploys come from GitHub's runners; `setup.sh` switches password logins
   off, and the two keys can each run one command only.
3. **DNS.** An A record (and AAAA) `1.rsntr.net` to the droplet:
   `POINT_DNS=1 deploy/dev/provision.sh`, or by hand in the rsntr.net zone.
4. **Setup.** Copy the `deploy/` directory and run setup with the two
   public keys:
   ```sh
   scp -r deploy root@1.rsntr.net:/root/
   ssh root@1.rsntr.net DEPLOY_PUBKEY="'$(cat dev-deploy.pub)'" \
     BACKUP_PUBKEY="'$(cat dev-backup.pub)'" bash /root/deploy/dev/setup.sh
   ```
   Caddy gets the certificate once DNS points at the host.
5. **Pin the host key.** On a machine you trust, read the host's ed25519
   key from the droplet console (`cat /etc/ssh/ssh_host_ed25519_key.pub`)
   and write the known_hosts line `1.rsntr.net ssh-ed25519 AAAA...`.
   `ssh-keyscan 1.rsntr.net` gives the same line, but compare it with the
   console before you trust it.
6. **GitHub secrets** (repository, Settings, Secrets and variables, Actions):
   - `DEV_DEPLOY_HOST`: `1.rsntr.net`
   - `DEV_DEPLOY_SSH_KEY`: the content of the private key `dev-deploy`
   - `DEV_DEPLOY_KNOWN_HOSTS`: the known_hosts line from step 5
   Until all three are set, the deploy job is skipped and the workflow
   stays green.
7. **First deploy.** Push to `main`, or run the `dev-deploy` workflow by
   hand (Actions, dev-deploy, Run workflow). Or from your machine:
   `SSH_KEY=dev-deploy KNOWN_HOSTS=known_hosts deploy/dev/deploy.sh target/release/resonator root@1.rsntr.net`
   (build the client and a release binary first; see the workflow).
8. **Federation key.** Print it and publish its TXT record, as for the
   official servers:
   `ssh root@<ip> 'cd /var/lib/resonator/1.rsntr.net && sudo -u resonator resonator --config /etc/resonator/1.rsntr.net.toml federation key'`.
   This needs an admin key for root that is not one of the two restricted
   keys above (the key the droplet was made with).
9. **Bucket.** In Wasabi: a private bucket, and an access key whose policy
   allows only that bucket (list, get, put, delete). Note the bucket's
   region endpoint, e.g. `https://s3.eu-central-1.wasabisys.com`.
10. **Backup machine.** On the machine that runs the backups (not the dev
    host), with the AWS CLI (`aws`) and python3 installed:
    ```sh
    install -d -m 700 ~/.config/resonator-dev-backup ~/.local/lib/resonator-dev-backup
    cp deploy/dev/backup/*.sh ~/.local/lib/resonator-dev-backup/
    cp deploy/dev/backup/env.example ~/.config/resonator-dev-backup/env
    chmod 600 ~/.config/resonator-dev-backup/env
    # Fill in env. Put dev-backup (the private key), known_hosts (step 5)
    # and credentials (the bucket key) in ~/.config/resonator-dev-backup/,
    # mode 600. Optional: a passphrase file for BACKUP_PASSPHRASE_FILE.
    ~/.local/lib/resonator-dev-backup/backup.sh          # one backup now
    ~/.local/lib/resonator-dev-backup/restore-test.sh    # try a restore now
    cp deploy/dev/backup/systemd/* ~/.config/systemd/user/
    systemctl --user daemon-reload
    systemctl --user enable --now resonator-dev-backup.timer resonator-dev-restore-test.timer
    loginctl enable-linger "$USER"   # timers run without a login session
    ```
    Re-copy the scripts after they change in the repository.

## Day to day

- **Deploy:** automatic on every push to `main`. One deploy at a time.
- **Logs:** `journalctl -u resonator@1.rsntr.net -f`, `-u caddy`.
- **Health:** `curl https://1.rsntr.net/healthz`.
- **Config change:** edit `config/server.toml.in`, copy `deploy/` to the
  host and run `setup.sh` again (the keys need not be given again), then
  `systemctl restart resonator@1.rsntr.net`. Deploys do not touch config.
  So a host set up before the template got `[ledger]`, `[web_push]` and
  `[planner]` has none of them until `setup.sh` is run again. Give it
  `PUSH_CONTACT=mailto:<an address that is read>` then; without it the
  Web Push contact is `mailto:admin@1.rsntr.net`.
- **Credit an account:**
  `cd /var/lib/resonator/1.rsntr.net && sudo -u resonator resonator --config /etc/resonator/1.rsntr.net.toml ledger credit <name> <amount>`.
- **Backup now:** `~/.local/lib/resonator-dev-backup/backup.sh`.
- **Old backups:** kept until deleted. With `KEEP_DAYS` set, `backup.sh`
  deletes objects older than that. Wasabi bills each object for at least
  90 days (to confirm for the account's plan), so deleting earlier saves
  nothing.

## Restore

Into a directory, to look at or to move to a host:

```sh
deploy/dev/backup/restore.sh latest /tmp/restore     # or an object key, or a local file
```

To put it back on the host (needs the admin key, not the restricted ones):

```sh
ssh root@<ip> systemctl stop resonator@1.rsntr.net
ssh root@<ip> 'mv /var/lib/resonator/1.rsntr.net /var/lib/resonator/1.rsntr.net.old'
rsync -a /tmp/restore/ root@<ip>:/var/lib/resonator/1.rsntr.net/
ssh root@<ip> 'chown -R resonator:resonator /var/lib/resonator/1.rsntr.net && chmod 750 /var/lib/resonator/1.rsntr.net'
ssh root@<ip> systemctl start resonator@1.rsntr.net
```

If the backup is older than the binary's schema, the server migrates it at
start. A backup newer than the binary does not open; deploy a newer build.

A predeploy snapshot on the host is restored the same way:
`gunzip -c predeploy-<time>.db.gz > /var/lib/resonator/1.rsntr.net/resonator.db`
with the server stopped, after removing `resonator.db-wal` and
`resonator.db-shm`, then `chown resonator:resonator` and start.

## Restore test

`restore-test.sh [latest|KEY|FILE]` unpacks a backup into a temp dir and
fails unless `PRAGMA integrity_check` says ok, the schema version is set
(and equals `EXPECT_SCHEMA` when that is set), and `federation.key` is
there. With `RESONATOR_BIN` set it also starts that binary on the copy, on
127.0.0.1 with federation off, and waits for `/healthz`. The weekly timer
runs it on the latest backup. Run it by hand once after setting up, so a
restore has been tried.

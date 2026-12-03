#!/usr/bin/env bash
# Installed on the dev host as /usr/local/sbin/resonator-dev-snapshot and run
# as the forced command of the backup key (setup.sh). Writes a gzipped tar to
# stdout: resonator.db, a consistent copy made by `resonator backup` (VACUUM
# INTO, safe while the server runs), and the rest of the data directory
# (attachments, federation.key, ...) without the live database files and
# the app cache. Nothing else goes to stdout.
set -euo pipefail
# shellcheck source=/dev/null
. /etc/default/resonator-dev   # DOMAIN, PORT
DATA=/var/lib/resonator/$DOMAIN

exec 9>/run/lock/resonator-dev.lock
flock -w 600 9 || { echo "a deploy holds the lock" >&2; exit 1; }

tmp=$(mktemp -d /var/tmp/resonator-snapshot.XXXXXX)
trap 'rm -rf "$tmp"' EXIT
chown resonator:resonator "$tmp"
runuser -u resonator -- /usr/local/bin/resonator --config "/etc/resonator/$DOMAIN.toml" \
  backup "$tmp/resonator.db" >/dev/null

# Attachments are written once, so files changing during the copy are not
# expected; tar's exit code 1 (a file changed) is tolerated anyway.
rc=0
tar -cz --warning=no-file-changed \
  -C "$tmp" ./resonator.db \
  --exclude=./resonator.db --exclude='./resonator.db-*' --exclude=./apps/cache \
  -C "$DATA" . || rc=$?
[[ $rc -le 1 ]] || exit "$rc"

#!/usr/bin/env bash
# Installed on the dev host as /usr/local/sbin/resonator-dev-deploy and run
# as the forced command of the deploy key (setup.sh). Reads a resonator
# binary on stdin; the ssh command line must be "deploy <sha256>".
#
# Stops the server, snapshots the database with the old binary, swaps the
# binary, starts the server and checks /healthz. On failure the old binary
# goes back; if the old binary is not healthy either (the new one may have
# migrated the schema), the database goes back to the snapshot too and the
# failed one is kept next to it.
set -euo pipefail
# shellcheck source=/dev/null
. /etc/default/resonator-dev   # DOMAIN, PORT
BIN=/usr/local/bin/resonator
DATA=/var/lib/resonator/$DOMAIN
DB=$DATA/resonator.db
SNAPS=/var/backups/resonator/$DOMAIN
KEEP=${KEEP:-20}
UNIT=resonator@$DOMAIN

read -r verb sum extra <<<"${SSH_ORIGINAL_COMMAND:-}" || true
if [[ "${verb:-}" != deploy || ! "${sum:-}" =~ ^[0-9a-f]{64}$ || -n "${extra:-}" ]]; then
  echo "usage: ssh <host> deploy <sha256 of the binary> < resonator" >&2
  exit 2
fi

exec 9>/run/lock/resonator-dev.lock
flock -w 600 9 || { echo "another deploy or snapshot holds the lock" >&2; exit 1; }

tmp=$(mktemp -d /var/tmp/resonator-deploy.XXXXXX)
trap 'rm -rf "$tmp"' EXIT
cat >"$tmp/resonator"
got=$(sha256sum "$tmp/resonator" | cut -d' ' -f1)
[[ "$got" == "$sum" ]] || { echo "checksum mismatch: got $got" >&2; exit 1; }
chmod 755 "$tmp/resonator"
"$tmp/resonator" --version >/dev/null || { echo "the new binary does not run here" >&2; exit 1; }

healthy() {
  local _
  for _ in $(seq 60); do
    if systemctl is-active --quiet "$UNIT" && curl -fs "http://127.0.0.1:$PORT/healthz" >/dev/null; then
      return 0
    fi
    sleep 0.5
  done
  return 1
}

systemctl stop "$UNIT"
snap=""
if [[ -f "$DB" && -x "$BIN" ]]; then
  snap=$SNAPS/predeploy-$(date -u +%Y%m%dT%H%M%SZ).db
  runuser -u resonator -- "$BIN" --config "/etc/resonator/$DOMAIN.toml" backup "$snap" >/dev/null
  echo "snapshot: $snap"
fi
[[ -f "$BIN" ]] && cp -p "$BIN" "$BIN.prev"
install -m 755 "$tmp/resonator" "$BIN.new" && mv "$BIN.new" "$BIN"
systemctl start "$UNIT"

if healthy; then
  echo "deployed: $("$BIN" --version)"
  rc=0
else
  echo "health check failed; rolling back the binary" >&2
  journalctl -u "$UNIT" -n 30 --no-pager >&2 || true
  rc=1
  if [[ -f "$BIN.prev" ]]; then
    systemctl stop "$UNIT"
    cp -p "$BIN.prev" "$BIN"
    systemctl start "$UNIT"
    if ! healthy && [[ -n "$snap" ]]; then
      echo "the old binary is not healthy either; restoring the database from $snap" >&2
      systemctl stop "$UNIT"
      failed=$SNAPS/failed-$(date -u +%Y%m%dT%H%M%SZ)
      install -d -m 750 -o resonator -g resonator "$failed"
      for f in "$DB" "$DB-wal" "$DB-shm"; do
        if [[ -f "$f" ]]; then mv "$f" "$failed/"; fi
      done
      install -m 640 -o resonator -g resonator "$snap" "$DB"
      systemctl start "$UNIT"
      healthy || echo "still not healthy after the restore; look at journalctl -u $UNIT" >&2
    fi
  fi
fi

if [[ -n "$snap" && -f "$snap" ]]; then gzip -f "$snap"; fi
# Keep the newest $KEEP snapshots.
find "$SNAPS" -maxdepth 1 -name 'predeploy-*.db.gz' -printf '%f\n' | sort -r | tail -n +$((KEEP + 1)) |
  while read -r old; do rm -f "$SNAPS/$old"; done
exit "$rc"

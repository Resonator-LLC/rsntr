#!/usr/bin/env bash
# Installed on the dev host as /usr/local/sbin/resonator-dev-deploy and run
# as the forced command of the deploy key (setup.sh). Reads a resonator
# binary on stdin; the ssh command line must be "deploy <sha256>".
#
# 1. Stage: the checksum is checked, the binary must run here, and it is
#    copied next to the installed one as resonator.new. A failure up to
#    here changes nothing.
# 2. The server stops and the database is copied with the old binary to
#    predeploy-<time>.db.gz (the newest $KEEP are kept). The server is
#    down, so the copy is the database exactly as the old binary left it.
# 3. The old binary is kept as resonator.prev, the new one is moved in,
#    the server starts and /healthz must answer.
#
# Any failure from step 2 on (the stop, the copy, the install, the start,
# the health check) goes through recover(): the old binary goes back and
# the server starts again. If the old binary is not healthy either (the
# new one may have migrated the schema), the database goes back to the
# copy of step 2 and the failed one is kept next to it. Exit status: 0
# deployed, 1 failed and the old version runs again, 2 failed and the
# server needs a person.
#
# For tests: DEPLOY_ROOT is put before every path, and the commands
# (systemctl, curl, runuser, chown, flock, journalctl) are found through
# PATH. sshd does not pass a client's environment to a forced command.
set -euo pipefail
ROOT=${DEPLOY_ROOT:-}
# shellcheck source=/dev/null
. "$ROOT/etc/default/resonator-dev"   # DOMAIN, PORT
BIN=$ROOT/usr/local/bin/resonator
DATA=$ROOT/var/lib/resonator/$DOMAIN
DB=$DATA/resonator.db
SNAPS=$ROOT/var/backups/resonator/$DOMAIN
KEEP=${KEEP:-20}
HEALTH_TRIES=${HEALTH_TRIES:-60}
HEALTH_SLEEP=${HEALTH_SLEEP:-0.5}
UNIT=resonator@$DOMAIN

read -r verb sum extra <<<"${SSH_ORIGINAL_COMMAND:-}" || true
if [[ "${verb:-}" != deploy || ! "${sum:-}" =~ ^[0-9a-f]{64}$ || -n "${extra:-}" ]]; then
  echo "usage: ssh <host> deploy <sha256 of the binary> < resonator" >&2
  exit 2
fi

exec 9>"$ROOT/run/lock/resonator-dev.lock"
flock -w 600 9 || { echo "another deploy or snapshot holds the lock" >&2; exit 1; }

phase=staging   # staging, changed, done
switched=0      # 1 once resonator.prev is this run's old binary
snap=""
old_version=""
tmp=$(mktemp -d "$ROOT/var/tmp/resonator-deploy.XXXXXX")

healthy() {
  local _
  for _ in $(seq "$HEALTH_TRIES"); do
    if systemctl is-active --quiet "$UNIT" &&
      curl -fs --connect-timeout 2 --max-time 5 -o /dev/null "http://127.0.0.1:$PORT/healthz"; then
      return 0
    fi
    sleep "$HEALTH_SLEEP"
  done
  return 1
}

# Compresses the database copy and keeps the newest $KEEP.
finish_snapshot() {
  if [[ -n "$snap" && -f "$snap" ]]; then gzip -f "$snap" || true; fi
  [[ -d "$SNAPS" ]] || return 0
  find "$SNAPS" -maxdepth 1 -name 'predeploy-*.db.gz' -printf '%f\n' | sort -r | tail -n +$((KEEP + 1)) |
    while read -r old; do rm -f "$SNAPS/$old"; done
}

restore_database() {
  local failed f
  failed=$SNAPS/failed-$(date -u +%Y%m%dT%H%M%SZ)
  echo "the old binary is not healthy either; restoring the database from $snap" >&2
  systemctl stop "$UNIT"
  mkdir -p "$failed" && chmod 750 "$failed" || return 1
  for f in "$DB" "$DB-wal" "$DB-shm"; do
    if [[ -f "$f" ]]; then mv "$f" "$failed/" || return 1; fi
  done
  cp "$snap" "$DB.restore" && chmod 640 "$DB.restore" &&
    chown resonator:resonator "$DB.restore" "$failed" && mv "$DB.restore" "$DB" || return 1
  echo "the failed database is kept in $failed" >&2
  systemctl start "$UNIT"
}

# The one way out of a failed deploy after the server was touched.
recover() {
  set +e
  local rc=1
  echo "deploy failed; putting the old version back" >&2
  journalctl -u "$UNIT" -n 30 --no-pager >&2
  systemctl stop "$UNIT"
  if [[ $switched == 1 ]]; then
    if ! { cp -p "$BIN.prev" "$BIN.back" && mv -f "$BIN.back" "$BIN"; }; then
      echo "could not put resonator.prev back" >&2
      rc=2
    fi
  fi
  rm -f "$BIN.new" "$BIN.back" "$BIN.prev.new"
  systemctl start "$UNIT"
  if ! healthy; then
    if [[ -n "$snap" && -f "$snap" ]]; then
      restore_database || echo "the restore failed" >&2
    fi
    healthy || rc=2
  fi
  if [[ -n "$old_version" && "$("$BIN" --version 2>/dev/null)" != "$old_version" ]]; then
    echo "the installed binary is not $old_version" >&2
    rc=2
  fi
  finish_snapshot
  if [[ $rc == 1 ]]; then
    echo "recovered: $old_version runs again and is healthy" >&2
  else
    echo "NOT RECOVERED: look at systemctl status $UNIT and journalctl -u $UNIT" >&2
  fi
  exit "$rc"
}

on_exit() {
  local rc=$?
  trap - EXIT
  rm -rf "$tmp"
  case $phase in
    staging) rm -f "$BIN.new" ;;
    changed) recover ;;
  esac
  exit "$rc"
}
trap on_exit EXIT

# 1. Stage and verify. Nothing that runs is touched yet.
cat >"$tmp/resonator"
got=$(sha256sum "$tmp/resonator" | cut -d' ' -f1)
[[ "$got" == "$sum" ]] || { echo "checksum mismatch: got $got" >&2; exit 1; }
install -m 755 "$tmp/resonator" "$BIN.new"
"$BIN.new" --version >/dev/null || { echo "the new binary does not run here" >&2; exit 1; }
new_version=$("$BIN.new" --version)
if [[ -x "$BIN" ]]; then old_version=$("$BIN" --version); fi

# 2. Stop, and copy the database with the old binary.
phase=changed
systemctl stop "$UNIT"
if [[ -f "$DB" && -x "$BIN" ]]; then
  snap=$SNAPS/predeploy-$(date -u +%Y%m%dT%H%M%SZ).db
  runuser -u resonator -- "$BIN" --config "$ROOT/etc/resonator/$DOMAIN.toml" backup "$snap" >/dev/null
  [[ -s "$snap" ]] || { echo "the database copy is missing" >&2; exit 1; }
  echo "snapshot: $snap"
fi

# 3. Switch, start, check.
if [[ -f "$BIN" ]]; then
  cp -p "$BIN" "$BIN.prev.new"
  mv -f "$BIN.prev.new" "$BIN.prev"
  switched=1
fi
mv -f "$BIN.new" "$BIN"
systemctl start "$UNIT"
if ! healthy; then
  echo "health check failed" >&2
  exit 1
fi
if [[ "$("$BIN" --version)" != "$new_version" ]]; then
  echo "the installed binary is not $new_version" >&2
  exit 1
fi
phase=done
finish_snapshot
echo "deployed: $new_version"

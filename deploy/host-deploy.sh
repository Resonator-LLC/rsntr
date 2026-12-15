#!/usr/bin/env bash
# The host's part of deploy.sh, run there as root through "ssh host bash -s".
# STAGE is a directory with the new binaries and their SHA256SUMS.
#
# 1. Stage: the checksums are checked, each binary must run here, and each
#    is copied next to the installed one as <name>.new. A failure up to
#    here changes nothing.
# 2. The services stop and each instance's database is copied with the old
#    binary to /var/backups/resonator/<domain>/predeploy-<time>.db.gz (the
#    newest $KEEP are kept). The services are down, so the copy is the
#    database exactly as the old binary left it.
# 3. The old binaries are kept as <name>.prev, the new ones are moved in,
#    the services start, and every health address must answer.
#
# Any failure from step 2 on goes through recover(): the old binaries go
# back, the services start, and the health check runs again. An instance
# that the old binary cannot serve (the new one may have migrated its
# database, and an older build does not open a newer schema) gets its
# database back from the copy of step 2; the failed one is kept in
# failed-<time>/ next to it. Exit status: 0 deployed, 1 failed and the old
# version runs again, 2 failed and the services need a person.
#
# For tests: DEPLOY_ROOT is put before every path, and the commands
# (systemctl, curl, runuser, chown, journalctl) are found through PATH.
set -euo pipefail
ROOT=${DEPLOY_ROOT:-}
STAGE=${STAGE:?STAGE is not set}
INSTANCES=${INSTANCES:-"rsntr.net:9898 resonator.network:9897"}
BINARIES=${BINARIES:-"resonator resonator-push"}
PUSH_HEALTH=${PUSH_HEALTH-http://127.0.0.1:9900/health}
KEEP=${KEEP:-10}
HEALTH_TRIES=${HEALTH_TRIES:-60}
HEALTH_SLEEP=${HEALTH_SLEEP:-0.5}
BIN_DIR=$ROOT/usr/local/bin
DATA_ROOT=$ROOT/var/lib/resonator
SNAP_ROOT=$ROOT/var/backups/resonator
CONFIG_DIR=$ROOT/etc/resonator
MAIN=$BIN_DIR/resonator

units=()
[[ " $BINARIES " == *" resonator-push "* ]] && units+=(resonator-push)
for i in $INSTANCES; do units+=("resonator@${i%%:*}"); done

phase=staging          # staging, changed, done
switched=()            # the binaries moved in by this run
declare -A snaps=()    # domain -> the database copy of step 2
old_version=""

probe() { curl -fs --connect-timeout 2 --max-time 5 -o /dev/null "$1"; }

instance_healthy() { # DOMAIN PORT
  systemctl is-active --quiet "resonator@$1" && probe "http://127.0.0.1:$2/healthz"
}

all_healthy() {
  local i
  for i in $INSTANCES; do
    instance_healthy "${i%%:*}" "${i##*:}" || return 1
  done
  if [[ " $BINARIES " == *" resonator-push "* && -n "$PUSH_HEALTH" ]]; then
    systemctl is-active --quiet resonator-push && probe "$PUSH_HEALTH" || return 1
  fi
}

healthy() {
  local _
  for _ in $(seq "$HEALTH_TRIES"); do
    if all_healthy; then return 0; fi
    sleep "$HEALTH_SLEEP"
  done
  return 1
}

# Compresses the database copies and keeps the newest $KEEP per domain.
finish_snapshots() {
  local domain dir
  for domain in "${!snaps[@]}"; do
    if [[ -f "${snaps[$domain]}" ]]; then gzip -f "${snaps[$domain]}" || true; fi
  done
  for i in $INSTANCES; do
    dir=$SNAP_ROOT/${i%%:*}
    [[ -d "$dir" ]] || continue
    find "$dir" -maxdepth 1 -name 'predeploy-*.db.gz' -printf '%f\n' | sort -r |
      tail -n +$((KEEP + 1)) | while read -r old; do rm -f "$dir/$old"; done
  done
}

# Puts the database of one instance back to the copy of step 2.
restore_database() { # DOMAIN
  local domain=$1 db=$DATA_ROOT/$1/resonator.db snap=${snaps[$1]} failed f
  failed=$SNAP_ROOT/$domain/failed-$(date -u +%Y%m%dT%H%M%SZ)
  echo "$domain: the old binary does not serve this database; restoring $snap" >&2
  systemctl stop "resonator@$domain"
  mkdir -p "$failed" && chmod 750 "$failed" || return 1
  for f in "$db" "$db-wal" "$db-shm"; do
    if [[ -f "$f" ]]; then mv "$f" "$failed/" || return 1; fi
  done
  cp "$snap" "$db.restore" && chmod 640 "$db.restore" &&
    chown resonator:resonator "$db.restore" "$failed" && mv "$db.restore" "$db" || return 1
  echo "$domain: the failed database is kept in $failed" >&2
  systemctl start "resonator@$domain"
}

# The one way out of a failed deploy after the services were touched.
recover() {
  set +e
  local bin i domain rc=1
  echo "deploy failed; putting the old version back" >&2
  for i in $INSTANCES; do
    journalctl -u "resonator@${i%%:*}" -n 30 --no-pager >&2
  done
  systemctl stop "${units[@]}"
  for bin in "${switched[@]}"; do
    if cp -p "$BIN_DIR/$bin.prev" "$BIN_DIR/$bin.back" && mv -f "$BIN_DIR/$bin.back" "$BIN_DIR/$bin"; then
      continue
    fi
    echo "could not put $bin.prev back" >&2
    rc=2
  done
  for bin in $BINARIES; do
    rm -f "$BIN_DIR/$bin.new" "$BIN_DIR/$bin.back" "$BIN_DIR/$bin.prev.new"
  done
  systemctl start "${units[@]}"
  if ! healthy; then
    for i in $INSTANCES; do
      domain=${i%%:*}
      if ! instance_healthy "$domain" "${i##*:}" && [[ -n "${snaps[$domain]:-}" && -f "${snaps[$domain]}" ]]; then
        restore_database "$domain" || echo "$domain: the restore failed" >&2
      fi
    done
    healthy || rc=2
  fi
  if [[ -n "$old_version" && "$("$MAIN" --version 2>/dev/null)" != "$old_version" ]]; then
    echo "the installed binary is not $old_version" >&2
    rc=2
  fi
  finish_snapshots
  if [[ $rc == 1 ]]; then
    echo "recovered: $old_version runs again and is healthy" >&2
  else
    echo "NOT RECOVERED: look at systemctl status ${units[*]} and the journal" >&2
  fi
  exit "$rc"
}

on_exit() {
  local rc=$?
  trap - EXIT
  rm -rf "$STAGE"
  case $phase in
    staging) for bin in $BINARIES; do rm -f "$BIN_DIR/$bin.new"; done ;;
    changed) recover ;;
  esac
  exit "$rc"
}
trap on_exit EXIT

# 1. Stage and verify. Nothing that runs is touched yet.
(cd "$STAGE" && sha256sum -c --quiet SHA256SUMS)
for bin in $BINARIES; do
  install -m 755 "$STAGE/$bin" "$BIN_DIR/$bin.new"
  "$BIN_DIR/$bin.new" --version >/dev/null || { echo "$bin does not run here" >&2; exit 1; }
done
if [[ -x "$MAIN" ]]; then old_version=$("$MAIN" --version); fi
new_version=$("$MAIN.new" --version)

# 2. Stop, and copy each database with the old binary.
phase=changed
systemctl stop "${units[@]}"
stamp=$(date -u +%Y%m%dT%H%M%SZ)
for i in $INSTANCES; do
  domain=${i%%:*}
  if [[ -f "$DATA_ROOT/$domain/resonator.db" && -x "$MAIN" ]]; then
    snap=$SNAP_ROOT/$domain/predeploy-$stamp.db
    runuser -u resonator -- "$MAIN" --config "$CONFIG_DIR/$domain.toml" backup "$snap" >/dev/null
    [[ -s "$snap" ]] || { echo "$domain: the database copy is missing" >&2; exit 1; }
    snaps[$domain]=$snap
    echo "snapshot: $snap"
  fi
done

# 3. Switch, start, check.
for bin in $BINARIES; do
  if [[ -f "$BIN_DIR/$bin" ]]; then
    cp -p "$BIN_DIR/$bin" "$BIN_DIR/$bin.prev.new"
    mv -f "$BIN_DIR/$bin.prev.new" "$BIN_DIR/$bin.prev"
    switched+=("$bin")
  fi
  mv -f "$BIN_DIR/$bin.new" "$BIN_DIR/$bin"
done
systemctl start "${units[@]}"
if ! healthy; then
  echo "health check failed" >&2
  exit 1
fi
if [[ "$("$MAIN" --version)" != "$new_version" ]]; then
  echo "the installed binary is not $new_version" >&2
  exit 1
fi
phase=done
finish_snapshots
echo "deployed: $new_version"

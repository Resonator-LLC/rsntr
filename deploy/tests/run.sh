#!/usr/bin/env bash
# Tests of the deploy and backup scripts with mock commands, in a
# temporary directory. Nothing here reaches a host or the real systemctl.
#
#   bash deploy/tests/run.sh            # all
#   bash deploy/tests/run.sh backup     # only the tests whose name has "backup"
#
# Needs bash, sqlite3, python3, rsync and gzip.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
deploy=$(cd "$here/.." && pwd)
only=${1:-}
base=$(mktemp -d "${TMPDIR:-/tmp}/resonator-deploy-tests.XXXXXX")
trap 'rm -rf "$base"' EXIT
real_rsync=$(command -v rsync)
real_install=$(command -v install)
real_cp=$(command -v cp)
real_date=$(command -v date)
passed=0
failed=0
current=""
ok=1

fail() {
  echo "  FAIL $current: $*" >&2
  ok=0
}
check() { # DESCRIPTION COMMAND...
  local what=$1
  shift
  "$@" >/dev/null 2>&1 || fail "$what"
}
check_not() {
  local what=$1
  shift
  if "$@" >/dev/null 2>&1; then fail "$what"; fi
}
equal() { # DESCRIPTION WANT GOT
  [[ "$2" == "$3" ]] || fail "$1: want '$2', got '$3'"
}
run_test() { # NAME
  current=$1
  if [[ -n "$only" && "$current" != *"$only"* ]]; then return; fi
  ok=1
  T=$base/$current
  mkdir -p "$T"
  "$current"
  if [[ $ok == 1 ]]; then
    passed=$((passed + 1))
    echo "ok   $current"
  else
    failed=$((failed + 1))
    echo "FAIL $current (output in $T/out)"
    sed -e 's/^/     | /' "$T/out" 2>/dev/null
    trap - EXIT
  fi
}

# ---------------------------------------------------------------------
# Mocks of the deploy scripts. A "database" is a text file whose first
# line is its schema version. A fake binary serves a database up to its
# own schema and migrates an older one.

fake_binary() { # PATH VERSION SCHEMA HEALTH(ok|bad) [RUNS(yes|no)]
  cat >"$1" <<SH
#!/bin/sh
version="$2" schema=$3 health=$4 runs=${5:-yes}
SH
  cat >>"$1" <<'SH'
case "$1" in
  --version)
    [ "$runs" = yes ] || exit 126
    echo "$version"
    ;;
  --config)
    # --config FILE backup PATH
    [ ! -e "$MOCK/fail-backup" ] || exit 1
    domain=$(basename "$2" .toml)
    cp "$DEPLOY_ROOT/var/lib/resonator/$domain/resonator.db" "$4"
    echo "$4"
    ;;
  mock-serve)
    db=$DEPLOY_ROOT/var/lib/resonator/$2/resonator.db
    found=$(head -n 1 "$db" 2>/dev/null || echo 0)
    [ "$found" -le "$schema" ] || exit 1
    if [ "$found" -lt "$schema" ]; then
      { echo "$schema"; tail -n +2 "$db"; } >"$db.new" && mv "$db.new" "$db"
    fi
    echo "written by $version" >>"$db"
    [ "$health" = ok ]
    ;;
  mock-push) [ "$health" = ok ] ;;
esac
SH
  chmod 755 "$1"
}

mock_commands() {
  MOCK=$T/mock
  mkdir -p "$MOCK/bin" "$MOCK/active" "$MOCK/healthy" "$MOCK/ports"
  cat >"$MOCK/bin/systemctl" <<'SH'
#!/bin/bash
echo "systemctl $*" >>"$MOCK/log"
verb=$1
shift
bin=$DEPLOY_ROOT/usr/local/bin
case $verb in
  stop)
    [[ ! -e "$MOCK/fail-stop" ]] || exit 1
    for unit; do rm -f "$MOCK/active/$unit" "$MOCK/healthy/$unit"; done
    ;;
  start | restart)
    if [[ -e "$MOCK/fail-start-once" ]]; then rm -f "$MOCK/fail-start-once"; exit 1; fi
    [[ ! -e "$MOCK/fail-start" ]] || exit 1
    for unit; do
      : >"$MOCK/active/$unit"
      rm -f "$MOCK/healthy/$unit"
      if [[ $unit == resonator-push ]]; then
        "$bin/resonator-push" mock-push && : >"$MOCK/healthy/$unit"
      else
        "$bin/resonator" mock-serve "${unit#resonator@}" && : >"$MOCK/healthy/$unit"
      fi
    done
    ;;
  is-active)
    [[ -e "$MOCK/active/${*: -1}" ]]
    ;;
esac
exit 0
SH
  cat >"$MOCK/bin/curl" <<'SH'
#!/bin/bash
echo "curl $*" >>"$MOCK/log"
[[ " $* " == *" --max-time "* && " $* " == *" --connect-timeout "* ]] || { echo "curl without timeouts" >>"$MOCK/log"; exit 2; }
url=${*: -1}
port=${url#http://127.0.0.1:}
port=${port%%/*}
[[ -e "$MOCK/healthy/$(cat "$MOCK/ports/$port")" ]]
SH
  cat >"$MOCK/bin/runuser" <<'SH'
#!/bin/bash
# runuser -u USER -- COMMAND...
shift 3
exec "$@"
SH
  printf '#!/bin/sh\nexit 0\n' >"$MOCK/bin/chown"
  printf '#!/bin/sh\nexit 0\n' >"$MOCK/bin/flock"
  printf '#!/bin/sh\nexit 0\n' >"$MOCK/bin/journalctl"
  cat >"$MOCK/bin/install" <<SH
#!/bin/sh
[ ! -e "\$MOCK/fail-install" ] || exit 1
exec "$real_install" "\$@"
SH
  cat >"$MOCK/bin/cp" <<SH
#!/bin/sh
case "\$*" in *.prev.new) [ ! -e "\$MOCK/fail-keep-prev" ] || exit 1 ;; esac
exec "$real_cp" "\$@"
SH
  chmod 755 "$MOCK/bin"/*
}

# A host with the old version installed and running.
host() { # DOMAIN:PORT...
  mock_commands
  R=$T/root
  mkdir -p "$R/usr/local/bin" "$R/etc/resonator" "$R/etc/default" "$R/run/lock" "$R/var/tmp"
  fake_binary "$R/usr/local/bin/resonator" "resonator OLD" 5 ok
  fake_binary "$R/usr/local/bin/resonator-push" "resonator-push OLD" 5 ok
  local i domain
  for i in "$@"; do
    domain=${i%%:*}
    mkdir -p "$R/var/lib/resonator/$domain" "$R/var/backups/resonator/$domain"
    printf '5\nold data\n' >"$R/var/lib/resonator/$domain/resonator.db"
    : >"$R/etc/resonator/$domain.toml"
    echo "resonator@$domain" >"$MOCK/ports/${i##*:}"
    : >"$MOCK/active/resonator@$domain"
    : >"$MOCK/healthy/resonator@$domain"
  done
  echo resonator-push >"$MOCK/ports/9900"
  : >"$MOCK/active/resonator-push"
  : >"$MOCK/healthy/resonator-push"
}

INSTANCES_TEST="a.test:1001 b.test:1002"

# Stages new binaries and runs host-deploy.sh. Sets rc.
prod_deploy() { # SCHEMA HEALTH [RUNS]
  local stage=$T/stage
  mkdir -p "$stage"
  fake_binary "$stage/resonator" "resonator NEW" "$1" "$2" "${3:-yes}"
  fake_binary "$stage/resonator-push" "resonator-push NEW" "$1" ok
  (cd "$stage" && sha256sum resonator resonator-push >SHA256SUMS)
  if [[ -e "$T/corrupt" ]]; then echo "# changed on the way" >>"$stage/resonator"; fi
  rc=0
  PATH="$MOCK/bin:$PATH" MOCK=$MOCK DEPLOY_ROOT=$R STAGE=$stage INSTANCES=$INSTANCES_TEST \
    HEALTH_TRIES=${TRIES:-2} HEALTH_SLEEP=0 KEEP=${KEEP_TEST:-10} \
    bash "$deploy/host-deploy.sh" >"$T/out" 2>&1 || rc=$?
}

# Runs the dev host's deploy-binary.sh. Sets rc.
dev_deploy() { # SCHEMA HEALTH [RUNS]
  printf 'DOMAIN=a.test\nPORT=1001\n' >"$R/etc/default/resonator-dev"
  fake_binary "$T/new" "resonator NEW" "$1" "$2" "${3:-yes}"
  local sum
  sum=$(sha256sum "$T/new" | cut -d' ' -f1)
  if [[ -e "$T/corrupt" ]]; then sum=$(echo x | sha256sum | cut -d' ' -f1); fi
  rc=0
  PATH="$MOCK/bin:$PATH" MOCK=$MOCK DEPLOY_ROOT=$R SSH_ORIGINAL_COMMAND="${COMMAND:-deploy $sum}" \
    HEALTH_TRIES=${TRIES:-2} HEALTH_SLEEP=0 \
    bash "$deploy/dev/host/deploy-binary.sh" <"$T/new" >"$T/out" 2>&1 || rc=$?
}

version() { "$R/usr/local/bin/resonator" --version; }
all_up() {
  local unit
  for unit in "$@"; do
    [[ -e "$MOCK/active/$unit" && -e "$MOCK/healthy/$unit" ]] || return 1
  done
}
prod_up() { all_up resonator@a.test resonator@b.test resonator-push; }
untouched() { ! grep -q '^systemctl \(stop\|start\|restart\)' "$MOCK/log" 2>/dev/null; }
no_leftovers() { ! ls "$R/usr/local/bin" | grep -q '\.new$\|\.back$'; }
snapshots() { find "$R/var/backups/resonator/$1" -maxdepth 1 -name 'predeploy-*.db.gz' | wc -l; }
schema() { head -n 1 "$R/var/lib/resonator/$1/resonator.db"; }

# The checks every failed and recovered deploy must pass.
recovered() { # the units
  equal "exit status" 1 "$rc"
  equal "version" "resonator OLD" "$(version)"
  check "services up and healthy" all_up "$@"
  check "no staging files left" no_leftovers
  check "says recovered" grep -q '^recovered: resonator OLD' "$T/out"
}

prod_success() {
  host $INSTANCES_TEST
  prod_deploy 5 ok
  equal "exit status" 0 "$rc"
  equal "version" "resonator NEW" "$(version)"
  equal "previous kept" "resonator OLD" "$("$R/usr/local/bin/resonator.prev" --version)"
  equal "push previous kept" "resonator-push OLD" "$("$R/usr/local/bin/resonator-push.prev" --version)"
  check "services up" prod_up
  equal "snapshot of a" 1 "$(snapshots a.test)"
  equal "snapshot of b" 1 "$(snapshots b.test)"
  check "snapshot is the old database" \
    test "$(gunzip -c "$R"/var/backups/resonator/a.test/predeploy-*.db.gz | tail -n 1)" = "old data"
  check "stage removed" test ! -e "$T/stage"
  check "no staging files left" no_leftovers
  check_not "curl always has timeouts" grep -q 'curl without timeouts' "$MOCK/log"
}

prod_bad_checksum() {
  host $INSTANCES_TEST
  : >"$T/corrupt"
  prod_deploy 5 ok
  check "fails" test "$rc" != 0
  equal "version" "resonator OLD" "$(version)"
  check "services not touched" untouched
  check "no staging files left" no_leftovers
}

prod_binary_does_not_run() {
  host $INSTANCES_TEST
  prod_deploy 5 ok no
  check "fails" test "$rc" != 0
  equal "version" "resonator OLD" "$(version)"
  check "services not touched" untouched
  check "no staging files left" no_leftovers
}

prod_staging_install_fails() {
  host $INSTANCES_TEST
  : >"$MOCK/fail-install"
  prod_deploy 5 ok
  check "fails" test "$rc" != 0
  equal "version" "resonator OLD" "$(version)"
  check "services not touched" untouched
}

prod_stop_fails() {
  host $INSTANCES_TEST
  : >"$MOCK/fail-stop"
  prod_deploy 5 ok
  recovered resonator@a.test resonator@b.test resonator-push
}

prod_snapshot_fails() {
  host $INSTANCES_TEST
  : >"$MOCK/fail-backup"
  prod_deploy 5 ok
  recovered resonator@a.test resonator@b.test resonator-push
}

prod_install_fails_after_stop() {
  host $INSTANCES_TEST
  : >"$MOCK/fail-keep-prev"
  prod_deploy 5 ok
  recovered resonator@a.test resonator@b.test resonator-push
}

# The case of the review: the start fails under set -e.
prod_start_fails() {
  host $INSTANCES_TEST
  : >"$MOCK/fail-start-once"
  prod_deploy 5 ok
  recovered resonator@a.test resonator@b.test resonator-push
  equal "push is the old one too" "resonator-push OLD" "$("$R/usr/local/bin/resonator-push" --version)"
}

prod_health_fails() {
  host $INSTANCES_TEST
  prod_deploy 5 bad
  recovered resonator@a.test resonator@b.test resonator-push
  check "database not restored" test ! -e "$R"/var/backups/resonator/a.test/failed-*
  check "data of the failed build kept" grep -q 'written by resonator NEW' "$R/var/lib/resonator/a.test/resonator.db"
}

# The new build migrates the database and then fails: the old binary does
# not open schema 6, so the database goes back to the copy.
prod_migrated_then_fails() {
  host $INSTANCES_TEST
  prod_deploy 6 bad
  recovered resonator@a.test resonator@b.test resonator-push
  equal "schema of a" 5 "$(schema a.test)"
  equal "schema of b" 5 "$(schema b.test)"
  check_not "nothing of the failed build" grep -q 'resonator NEW' "$R/var/lib/resonator/a.test/resonator.db"
  equal "the failed database is kept" 6 "$(head -n 1 "$R"/var/backups/resonator/a.test/failed-*/resonator.db)"
  equal "snapshot kept" 1 "$(snapshots a.test)"
}

prod_cannot_recover() {
  host $INSTANCES_TEST
  : >"$MOCK/fail-start"
  prod_deploy 5 ok
  equal "exit status" 2 "$rc"
  equal "version" "resonator OLD" "$(version)"
  check "says so" grep -q '^NOT RECOVERED' "$T/out"
}

prod_first_deploy() {
  host $INSTANCES_TEST
  rm "$R/usr/local/bin/resonator" "$R/usr/local/bin/resonator-push" "$R"/var/lib/resonator/*/resonator.db
  rm -f "$MOCK"/active/* "$MOCK"/healthy/*
  prod_deploy 5 ok
  equal "exit status" 0 "$rc"
  equal "version" "resonator NEW" "$(version)"
  check "services up" prod_up
}

prod_snapshots_pruned() {
  host $INSTANCES_TEST
  local n
  for n in 1 2 3 4; do : >"$R/var/backups/resonator/a.test/predeploy-2026010${n}T000000Z.db.gz"; done
  KEEP_TEST=3 prod_deploy 5 ok
  equal "exit status" 0 "$rc"
  equal "snapshots kept" 3 "$(snapshots a.test)"
  check "the oldest went" test ! -e "$R/var/backups/resonator/a.test/predeploy-20260101T000000Z.db.gz"
}

dev_success() {
  host a.test:1001
  dev_deploy 5 ok
  equal "exit status" 0 "$rc"
  equal "version" "resonator NEW" "$(version)"
  equal "previous kept" "resonator OLD" "$("$R/usr/local/bin/resonator.prev" --version)"
  check "server up" all_up resonator@a.test
  equal "snapshot" 1 "$(snapshots a.test)"
  check "no staging files left" no_leftovers
  check_not "curl always has timeouts" grep -q 'curl without timeouts' "$MOCK/log"
}

dev_usage() {
  host a.test:1001
  COMMAND="deploy nonsense" dev_deploy 5 ok
  equal "exit status" 2 "$rc"
  check "server not touched" untouched
}

dev_bad_checksum() {
  host a.test:1001
  : >"$T/corrupt"
  dev_deploy 5 ok
  check "fails" test "$rc" != 0
  equal "version" "resonator OLD" "$(version)"
  check "server not touched" untouched
  check "no staging files left" no_leftovers
}

dev_binary_does_not_run() {
  host a.test:1001
  dev_deploy 5 ok no
  check "fails" test "$rc" != 0
  check "server not touched" untouched
  check "no staging files left" no_leftovers
}

# The case of the review: the server was stopped and the snapshot failed.
dev_snapshot_fails() {
  host a.test:1001
  : >"$MOCK/fail-backup"
  dev_deploy 5 ok
  recovered resonator@a.test
}

dev_stop_fails() {
  host a.test:1001
  : >"$MOCK/fail-stop"
  dev_deploy 5 ok
  recovered resonator@a.test
}

dev_install_fails_after_stop() {
  host a.test:1001
  : >"$MOCK/fail-keep-prev"
  dev_deploy 5 ok
  recovered resonator@a.test
}

dev_start_fails() {
  host a.test:1001
  : >"$MOCK/fail-start-once"
  dev_deploy 5 ok
  recovered resonator@a.test
}

dev_health_fails() {
  host a.test:1001
  dev_deploy 5 bad
  recovered resonator@a.test
  check "database not restored" test ! -e "$R"/var/backups/resonator/a.test/failed-*
}

dev_migrated_then_fails() {
  host a.test:1001
  dev_deploy 6 bad
  recovered resonator@a.test
  equal "schema" 5 "$(schema a.test)"
  equal "the failed database is kept" 6 "$(head -n 1 "$R"/var/backups/resonator/a.test/failed-*/resonator.db)"
}

dev_cannot_recover() {
  host a.test:1001
  : >"$MOCK/fail-start"
  dev_deploy 5 ok
  equal "exit status" 2 "$rc"
  check "says so" grep -q '^NOT RECOVERED' "$T/out"
}

# ---------------------------------------------------------------------
# The backup, with a real SQLite database and real rsync. The fake
# "resonator backup" is VACUUM INTO, as the real one. Hooks run at the
# points where the live server could do something:
#   hooks/before-snapshot-N, hooks/after-snapshot-N   N: the Nth database copy
#   hooks/after-rsync-N, hooks/fail-rsync-N           N: the Nth rsync

D=d.test

backup_site() {
  LIVE=$T/data/$D
  BACKUPS=$T/backups/$D
  HOOKS=$T/hooks
  mkdir -p "$LIVE/attachments/files" "$LIVE/attachments/tmp" "$BACKUPS" "$HOOKS" "$T/bin" "$T/etc"
  : >"$T/etc/$D.toml"
  sqlite3 "$LIVE/resonator.db" "CREATE TABLE attachments (id TEXT PRIMARY KEY, size INTEGER NOT NULL,
    sha256 BLOB NOT NULL, evicted INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID;"
  cat >"$T/bin/resonator" <<'SH'
#!/bin/bash
# --config FILE backup PATH
n=$(($(cat "$HOOKS/snapshots" 2>/dev/null || echo 0) + 1))
echo "$n" >"$HOOKS/snapshots"
if [[ -e "$HOOKS/before-snapshot-$n" ]]; then . "$HOOKS/before-snapshot-$n"; fi
sqlite3 "$LIVE/resonator.db" "VACUUM INTO '$4'" || exit 1
if [[ -e "$HOOKS/after-snapshot-$n" ]]; then . "$HOOKS/after-snapshot-$n"; fi
echo "$4"
SH
  cat >"$T/bin/rsync" <<SH
#!/bin/bash
n=\$((\$(cat "\$HOOKS/rsyncs" 2>/dev/null || echo 0) + 1))
echo "\$n" >"\$HOOKS/rsyncs"
if [[ -e "\$HOOKS/fail-rsync-\$n" ]]; then
  # Half a copy, then the failure.
  "$real_rsync" "\$@" --exclude='/files/[89a-f]*'
  exit 23
fi
"$real_rsync" "\$@" || exit
if [[ -e "\$HOOKS/after-rsync-\$n" ]]; then . "\$HOOKS/after-rsync-\$n"; fi
SH
  cat >"$T/bin/date" <<SH
#!/bin/sh
if [ -e "\$HOOKS/stamp" ]; then cat "\$HOOKS/stamp"; else exec "$real_date" "\$@"; fi
SH
  cat >"$T/bin/lib" <<'SH'
stem() { printf %s "$1" | sha256sum | cut -d' ' -f1; }
path_of() { local s; s=$(stem "$1"); echo "files/${s:0:2}/$s"; }
add() { # ID CONTENT
  local p=$LIVE/attachments/$(path_of "$1")
  mkdir -p "$(dirname "$p")"
  printf %s "$2" >"$p"
  sqlite3 "$LIVE/resonator.db" "INSERT INTO attachments (id, size, sha256)
    VALUES ('$1', ${#2}, x'$(printf %s "$2" | sha256sum | cut -d' ' -f1)')"
}
del() { # ID: the row first, then the file, as the server does
  sqlite3 "$LIVE/resonator.db" "DELETE FROM attachments WHERE id = '$1'"
  rm -f "$LIVE/attachments/$(path_of "$1")"
}
SH
  chmod 755 "$T/bin/resonator" "$T/bin/rsync" "$T/bin/date"
  export LIVE HOOKS
  # shellcheck source=/dev/null
  . "$T/bin/lib"
  # The hooks are sourced by bash scripts that need the helpers.
  sed -i "2i . \"$T/bin/lib\"" "$T/bin/resonator" "$T/bin/rsync"
}

backup() { # [STAMP]
  if [[ -n "${1:-}" ]]; then echo "$1" >"$HOOKS/stamp"; else rm -f "$HOOKS/stamp"; fi
  rc=0
  PATH="$T/bin:$PATH" DATA_ROOT=$T/data BACKUP_ROOT=$T/backups RESONATOR=$T/bin/resonator \
    CONFIG_DIR=$T/etc KEEP=${KEEP_TEST:-14} ATTEMPTS=${ATTEMPTS_TEST:-4} VERIFY_ALL=${VERIFY_ALL_TEST:-0} \
    sh "$deploy/resonator-backup.sh" "$D" >"$T/out" 2>&1 || rc=$?
}

stamps() { find "$BACKUPS" -maxdepth 1 -name '*.complete' -printf '%f\n' | sed -e 's/^resonator-//' -e 's/\.complete$//' | sort | tr '\n' ' '; }
newest_stamp() { stamps | tr ' ' '\n' | grep . | tail -n 1; }
manifest_value() { sed -n "s/^$2=//p" "$BACKUPS/resonator-$1.complete"; }

# Restores a generation as README.md says and checks that every row of the
# restored database has its file, with the recorded size and hash.
restores() { # STAMP
  local s=$1 r=$T/restore-$1
  rm -rf "$r"
  mkdir -p "$r/attachments"
  [[ -f "$BACKUPS/resonator-$s.complete" ]] || return 1
  [[ "$(sha256sum "$BACKUPS/resonator-$s.db.gz" | cut -d' ' -f1)" == "$(manifest_value "$s" database_sha256)" ]] || return 1
  gunzip -c "$BACKUPS/resonator-$s.db.gz" >"$r/resonator.db" || return 1
  cp -r "$BACKUPS/attachments/$s/files" "$r/attachments/files" || return 1
  [[ "$(sqlite3 "$r/resonator.db" 'PRAGMA integrity_check')" == ok ]] || return 1
  local id size hash p
  while IFS='|' read -r id size hash; do
    p=$r/attachments/$(path_of "$id")
    [[ -f "$p" && "$(stat -c %s "$p")" == "$size" ]] || { echo "restore: $id is missing" >&2; return 1; }
    [[ "$(sha256sum "$p" | cut -d' ' -f1)" == "$hash" ]] || { echo "restore: $id differs" >&2; return 1; }
  done < <(sqlite3 "$r/resonator.db" "SELECT id, size, lower(hex(sha256)) FROM attachments WHERE evicted = 0")
}
in_generation() { test -f "$BACKUPS/attachments/$1/$(path_of "$2")"; }
row_in() { [[ "$(gunzip -c "$BACKUPS/resonator-$1.db.gz" >"$T/q.db" && sqlite3 "$T/q.db" "SELECT count(*) FROM attachments WHERE id = '$2'")" == 1 ]]; }
no_debris() {
  ! find "$BACKUPS" -name '*.partial' -o -name '*.tmp' -o -name '.backup-*' -o -name 'resonator-2*.db' | grep -q .
}
# Every db.gz and attachment directory has a manifest and the reverse.
only_whole_generations() {
  local s
  for s in $(find "$BACKUPS" -maxdepth 1 -name 'resonator-2*.db.gz' -printf '%f\n' | sed -e 's/^resonator-//' -e 's/\.db\.gz$//'); do
    [[ -f "$BACKUPS/resonator-$s.complete" && -d "$BACKUPS/attachments/$s" ]] || return 1
  done
  for s in $(ls "$BACKUPS/attachments"); do
    [[ -f "$BACKUPS/resonator-$s.complete" && -f "$BACKUPS/resonator-$s.db.gz" ]] || return 1
  done
  for s in $(stamps); do
    [[ -f "$BACKUPS/resonator-$s.db.gz" && -d "$BACKUPS/attachments/$s" ]] || return 1
  done
}

backup_plain() {
  backup_site
  add one "first file"
  add two "second file"
  echo "unfinished" >"$LIVE/attachments/tmp/upload"
  backup
  equal "exit status" 0 "$rc"
  local s
  s=$(newest_stamp)
  check "restores" restores "$s"
  equal "rows" 2 "$(manifest_value "$s" attachment_rows)"
  equal "hashed" 2 "$(manifest_value "$s" hashed)"
  equal "faults" 0 "$(manifest_value "$s" source_faults)"
  check "tmp is not copied" test ! -e "$BACKUPS/attachments/$s/tmp"
  check "no debris" no_debris
  equal "one database copy" 1 "$(cat "$HOOKS/snapshots")"
}

backup_without_attachments() {
  backup_site
  rm -rf "$LIVE/attachments"
  backup
  equal "exit status" 0 "$rc"
  check "restores" test -f "$BACKUPS/resonator-$(newest_stamp).db.gz"
  equal "rows" 0 "$(manifest_value "$(newest_stamp)" attachment_rows)"
}

# The finding: deleted between the database copy and the file copy.
backup_delete_after_snapshot() {
  backup_site
  add one "first file"
  add two "second file"
  echo 'del two' >"$HOOKS/after-snapshot-1"
  backup
  equal "exit status" 0 "$rc"
  local s
  s=$(newest_stamp)
  check "the database copy has the row" row_in "$s" two
  check "the live file is gone" test ! -e "$LIVE/attachments/$(path_of two)"
  check "restores" restores "$s"
  equal "one database copy" 1 "$(cat "$HOOKS/snapshots")"
}

backup_upload_before_snapshot() {
  backup_site
  add one "first file"
  echo 'add late "uploaded after the first copy"' >"$HOOKS/after-rsync-1"
  backup
  equal "exit status" 0 "$rc"
  check "the database copy has the row" row_in "$(newest_stamp)" late
  check "restores" restores "$(newest_stamp)"
}

backup_delete_before_snapshot() {
  backup_site
  add one "first file"
  add two "second file"
  echo 'del two' >"$HOOKS/after-rsync-1"
  backup
  equal "exit status" 0 "$rc"
  check_not "the database copy has no row" row_in "$(newest_stamp)" two
  check "restores" restores "$(newest_stamp)"
}

# Uploaded after the first copy, deleted right after the database copy:
# no copy has the file, so the database is copied again.
backup_upload_then_delete() {
  backup_site
  add one "first file"
  echo 'add brief "here for a moment"' >"$HOOKS/after-rsync-1"
  echo 'del brief' >"$HOOKS/after-snapshot-1"
  echo 'add other "uploaded during the second try"' >"$HOOKS/before-snapshot-2"
  backup
  equal "exit status" 0 "$rc"
  local s
  s=$(newest_stamp)
  equal "two database copies" 2 "$(cat "$HOOKS/snapshots")"
  check_not "the row is not in the published copy" row_in "$s" brief
  check "the later upload is" row_in "$s" other
  check "restores" restores "$s"
  equal "faults" 0 "$(manifest_value "$s" source_faults)"
}

backup_never_settles() {
  backup_site
  add one "first file"
  backup 20260101T000000Z
  local n
  for n in 1 2 3; do
    echo "add brief$n 'here for a moment'" >"$HOOKS/before-snapshot-$((n + 1))"
    echo "del brief$n" >"$HOOKS/after-snapshot-$((n + 1))"
  done
  ATTEMPTS_TEST=3 backup 20260102T000000Z
  equal "exit status" 1 "$rc"
  equal "only the first generation" "20260101T000000Z " "$(stamps)"
  check "only whole generations" only_whole_generations
  check "no debris" no_debris
  check "the first still restores" restores 20260101T000000Z
}

backup_interrupted_copy() {
  backup_site
  local n
  for n in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do add "file$n" "content $n"; done
  backup 20260101T000000Z
  equal "first exit status" 0 "$rc"
  for n in 21 22 23 24 25 26 27 28 29 30 31 32 33 34 35 36 37 38 39 40; do add "file$n" "content $n"; done
  : >"$HOOKS/fail-rsync-4"   # the second copy of the second run
  backup 20260102T000000Z
  check "fails" test "$rc" != 0
  equal "no new generation" "20260101T000000Z " "$(stamps)"
  check "only whole generations" only_whole_generations
  check "no debris" no_debris
  check "the first still restores" restores 20260101T000000Z
  rm "$HOOKS/fail-rsync-4"
  backup 20260103T000000Z
  equal "next exit status" 0 "$rc"
  check "the next one restores" restores 20260103T000000Z
  equal "rows" 40 "$(manifest_value 20260103T000000Z attachment_rows)"
}

# A run that was killed leaves parts without a manifest; the next run
# removes them.
backup_killed_run() {
  backup_site
  add one "first file"
  backup 20260101T000000Z
  mkdir -p "$BACKUPS/attachments/20260102T000000Z.partial/files" "$BACKUPS/attachments/20260102T000000Z" "$BACKUPS/.backup-x"
  : >"$BACKUPS/resonator-20260102T000000Z.db"
  : >"$BACKUPS/resonator-20260102T000000Z.db.gz"
  : >"$BACKUPS/resonator-20260102T000000Z.complete.tmp"
  backup 20260103T000000Z
  equal "exit status" 0 "$rc"
  equal "generations" "20260101T000000Z 20260103T000000Z " "$(stamps)"
  check "only whole generations" only_whole_generations
  check "no debris" no_debris
}

backup_row_without_file() {
  backup_site
  add one "first file"
  add lost "its file is gone"
  rm "$LIVE/attachments/$(path_of lost)"
  backup
  equal "exit status" 3 "$rc"
  local s
  s=$(newest_stamp)
  equal "faults" 1 "$(manifest_value "$s" source_faults)"
  check "the manifest names it" grep -qx 'fault missing lost' "$BACKUPS/resonator-$s.complete"
  check "the rest is there" in_generation "$s" one
  equal "two database copies" 2 "$(cat "$HOOKS/snapshots")"
}

backup_file_differs_from_row() {
  backup_site
  add one "first file"
  add bad "right content"
  printf %s "wrong content" >"$LIVE/attachments/$(path_of bad)"
  add short "right size"
  printf %s "x" >"$LIVE/attachments/$(path_of short)"
  backup
  equal "exit status" 3 "$rc"
  local s
  s=$(newest_stamp)
  check "hash fault" grep -qx 'fault sha256 bad' "$BACKUPS/resonator-$s.complete"
  check "size fault" grep -qx 'fault size short' "$BACKUPS/resonator-$s.complete"
}

backup_evicted_row() {
  backup_site
  add one "first file"
  add cached "of another server"
  sqlite3 "$LIVE/resonator.db" "UPDATE attachments SET evicted = 1 WHERE id = 'cached'"
  rm "$LIVE/attachments/$(path_of cached)"
  backup
  equal "exit status" 0 "$rc"
  equal "rows" 1 "$(manifest_value "$(newest_stamp)" attachment_rows)"
}

backup_links_and_hashes_new_files() {
  backup_site
  add one "first file"
  backup 20260101T000000Z
  add two "second file"
  backup 20260102T000000Z
  equal "exit status" 0 "$rc"
  local p
  p=$(path_of one)
  equal "an old file is a hard link" "$(stat -c %i "$BACKUPS/attachments/20260101T000000Z/$p")" \
    "$(stat -c %i "$BACKUPS/attachments/20260102T000000Z/$p")"
  check "not a link to the live file" test "$(stat -c %i "$LIVE/attachments/$p")" != "$(stat -c %i "$BACKUPS/attachments/20260102T000000Z/$p")"
  equal "only the new file is hashed" 1 "$(manifest_value 20260102T000000Z hashed)"
  VERIFY_ALL_TEST=1 backup 20260103T000000Z
  equal "all hashed when asked" 2 "$(manifest_value 20260103T000000Z hashed)"
  check "restores" restores 20260103T000000Z
  # A second run in the same second must not touch the generation.
  backup 20260103T000000Z
  check "fails" test "$rc" != 0
  check "still restores" restores 20260103T000000Z
}

backup_prunes_whole_generations() {
  backup_site
  add one "first file"
  # A generation of the time before manifests, and a deploy snapshot.
  mkdir -p "$BACKUPS/attachments/20251231T000000Z/files"
  : >"$BACKUPS/resonator-20251231T000000Z.db.gz"
  : >"$BACKUPS/predeploy-20251230T000000Z.db.gz"
  KEEP_TEST=2 backup 20260101T000000Z
  check "the old kind stays while there are too few new ones" test -f "$BACKUPS/resonator-20251231T000000Z.db.gz"
  add two "second file"
  KEEP_TEST=2 backup 20260102T000000Z
  check "the old kind goes with enough new ones" test ! -e "$BACKUPS/resonator-20251231T000000Z.db.gz"
  check "and its files" test ! -e "$BACKUPS/attachments/20251231T000000Z"
  del one
  KEEP_TEST=2 backup 20260103T000000Z
  KEEP_TEST=2 backup 20260104T000000Z
  equal "exit status" 0 "$rc"
  equal "generations" "20260103T000000Z 20260104T000000Z " "$(stamps)"
  check "only whole generations" only_whole_generations
  check "both restore" restores 20260103T000000Z
  check "both restore" restores 20260104T000000Z
  check "deploy snapshots are not touched" test -f "$BACKUPS/predeploy-20251230T000000Z.db.gz"
  # A failing run prunes nothing, however old the generations are.
  : >"$HOOKS/fail-rsync-$(($(cat "$HOOKS/rsyncs") + 1))"
  KEEP_TEST=1 backup 20260105T000000Z
  check "fails" test "$rc" != 0
  equal "a failed run prunes nothing" "20260103T000000Z 20260104T000000Z " "$(stamps)"
}

for t in $(declare -F | sed -n 's/^declare -f \(\(prod\|dev\|backup\)_[a-z_]*\)$/\1/p'); do
  case $t in backup_site | prod_deploy | dev_deploy | prod_up) continue ;; esac
  run_test "$t"
done
echo "$passed passed, $failed failed"
[[ $failed == 0 ]]

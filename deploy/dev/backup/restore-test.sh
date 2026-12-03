#!/usr/bin/env bash
# Tries a restore: unpacks a backup into a temporary directory and checks it.
# Fails unless the database passes PRAGMA integrity_check, has a schema
# version, and federation.key is there. With RESONATOR_BIN set (a resonator
# binary on this machine), it also starts a server on the restored copy, on
# 127.0.0.1 with federation off, and waits for /healthz. The copy is deleted
# at the end; nothing reaches the dev host.
#
#   deploy/dev/backup/restore-test.sh                 # the latest backup
#   deploy/dev/backup/restore-test.sh KEY|FILE
#   EXPECT_SCHEMA=12 RESONATOR_BIN=target/release/resonator deploy/dev/backup/restore-test.sh
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=common.sh
. "$here/common.sh"
src=${1:-latest}

tmp=$(mktemp -d)
pid=""
cleanup() {
  if [[ -n "$pid" ]]; then kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; fi
  rm -rf "$tmp"
}
trap cleanup EXIT
"$here/restore.sh" "$src" "$tmp/data"

info=$(check_db "$tmp/data/resonator.db" 0)
echo "integrity: ok, $info"
version=$(sed -E 's/^schema ([0-9]+),.*/\1/' <<<"$info")
if [[ -n "${EXPECT_SCHEMA:-}" && "$version" != "$EXPECT_SCHEMA" ]]; then
  echo "schema $version, expected $EXPECT_SCHEMA" >&2
  exit 1
fi
[[ -s "$tmp/data/federation.key" ]] || { echo "federation.key is missing" >&2; exit 1; }
echo "federation.key: present"
if [[ -d "$tmp/data/attachments" ]]; then
  echo "attachments: $(find "$tmp/data/attachments" -type f | wc -l) files"
fi

if [[ -n "${RESONATOR_BIN:-}" ]]; then
  port=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')
  cat >"$tmp/server.toml" <<TOML
domain = "${DOMAIN:-1.rsntr.net}"
listen = ["127.0.0.1:$port"]
database_path = "$tmp/data/resonator.db"
TOML
  "$RESONATOR_BIN" --config "$tmp/server.toml" serve >"$tmp/server.log" 2>&1 &
  pid=$!
  ok=""
  for _ in $(seq 60); do
    if curl -fs "http://127.0.0.1:$port/healthz" >/dev/null; then ok=1; break; fi
    kill -0 "$pid" 2>/dev/null || break
    sleep 0.5
  done
  if [[ -z "$ok" ]]; then
    echo "the restored copy does not serve; server log:" >&2
    tail -n 30 "$tmp/server.log" >&2
    exit 1
  fi
  echo "server: $("$RESONATOR_BIN" --version) serves the restored copy"
fi
echo "restore test passed"

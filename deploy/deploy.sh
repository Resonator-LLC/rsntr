#!/usr/bin/env bash
# Builds the binaries here and installs them on the host of the official
# servers: tests first, then host-deploy.sh on the host. There the new
# binaries are checked before anything stops, each database is copied, the
# old binaries are kept as .prev, and a failed stop, copy, install, start
# or health check puts the old version back (and, where the old binary
# cannot open a migrated database, the copy of the database).
# Exit status: 1 failed and the old version runs again, 2 failed and the
# services need a person.
#
#   deploy/deploy.sh root@rsntr.net            # resonator and resonator-push
#   SKIP_TESTS=1 deploy/deploy.sh root@host    # when the tests just passed
#
# The host must run the same or a newer glibc than this machine (both are
# Ubuntu 26.04 for the official servers). iroh-relay is installed once:
#   cargo install iroh-relay@1.4.1 --features server --locked --root target/iroh-relay
#   scp target/iroh-relay/bin/iroh-relay root@host:/usr/local/bin/
set -euo pipefail
host=${1:?usage: deploy.sh user@host}
root=$(cd "$(dirname "$0")/.." && pwd)
INSTANCES=${INSTANCES:-"rsntr.net:9898 resonator.network:9897"}
cd "$root"

(cd client && npm ci --no-audit --no-fund >/dev/null && npm run build >/dev/null)
if [[ "${SKIP_TESTS:-0}" != 1 ]]; then
  CARGO_INCREMENTAL=0 cargo test --workspace --quiet
fi
CARGO_INCREMENTAL=0 cargo build --release -p resonator -p resonator-push
(cd target/release && sha256sum resonator resonator-push >SHA256SUMS)

stage=$(ssh "$host" mktemp -d /var/tmp/resonator-deploy.XXXXXX)
[[ "$stage" == /var/tmp/resonator-deploy.* ]] || { echo "no staging directory on $host" >&2; exit 1; }
scp -q target/release/resonator target/release/resonator-push target/release/SHA256SUMS "$host:$stage/"
ssh "$host" STAGE="'$stage'" INSTANCES="'$INSTANCES'" bash -s <"$root/deploy/host-deploy.sh"

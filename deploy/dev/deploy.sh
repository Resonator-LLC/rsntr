#!/usr/bin/env bash
# Deploys a built resonator binary to the public dev server. The host's
# forced command (host/deploy-binary.sh) snapshots the database, swaps the
# binary, restarts and checks /healthz, and rolls back when that fails.
#
#   deploy/dev/deploy.sh target/release/resonator root@1.rsntr.net
#   SSH_KEY=~/.ssh/dev-deploy KNOWN_HOSTS=./known_hosts deploy/dev/deploy.sh BIN root@HOST
#
# Build the binary with the client first (cd client && npm ci && npm run
# build; cargo build --release -p resonator), on a glibc no newer than the
# host's (Ubuntu 26.04). The dev-deploy workflow does all of this on every
# push to main. CHECK_URL (default https://<host>/healthz) is fetched at the
# end, through Caddy; set it empty to skip.
set -euo pipefail
bin=${1:?usage: deploy.sh BINARY user@host}
host=${2:?usage: deploy.sh BINARY user@host}
[[ -x "$bin" ]] || { echo "$bin is not an executable file" >&2; exit 1; }

ssh_opts=(-o BatchMode=yes -o ConnectTimeout=20 -o ServerAliveInterval=15)
if [[ -n "${SSH_KEY:-}" ]]; then ssh_opts+=(-i "$SSH_KEY" -o IdentitiesOnly=yes); fi
if [[ -n "${KNOWN_HOSTS:-}" ]]; then
  ssh_opts+=(-o UserKnownHostsFile="$KNOWN_HOSTS" -o StrictHostKeyChecking=yes)
fi

sum=$(sha256sum "$bin" | cut -d' ' -f1)
echo "deploying $("$bin" --version) ($sum) to $host"
ssh "${ssh_opts[@]}" "$host" "deploy $sum" <"$bin"

url=${CHECK_URL-https://${host#*@}/healthz}
if [[ -n "$url" ]]; then
  curl -fsS --retry 10 --retry-delay 3 --retry-all-errors -o /dev/null "$url"
  echo "ok: $url"
fi

#!/usr/bin/env bash
# Creates the droplet of the public dev server and its cloud firewall on
# DigitalOcean, and with POINT_DNS=1 its A/AAAA records. Idempotent, like
# deploy/provision.sh, whose conventions it follows. Needs doctl.
#
#   SSH_KEYS=<do key ids> deploy/dev/provision.sh       # droplet, firewall
#   POINT_DNS=1 deploy/dev/provision.sh                 # also 1.rsntr.net -> droplet
#
# Port 22 is open to all addresses: the deploys come from GitHub's runners,
# whose addresses change. setup.sh switches off password logins.
set -euo pipefail

D=(doctl --context "${DO_CONTEXT:-resonator}")
NAME=${NAME:-rsntr-dev}
REGION=${REGION:-fra1}
SIZE=${SIZE:-s-2vcpu-4gb}
IMAGE=${IMAGE:-ubuntu-26-04-x64}
SSH_KEYS=${SSH_KEYS:-}            # comma-separated DO key ids; needed to create
ZONE=${ZONE:-rsntr.net}
SUB=${SUB:-1}                       # 1.rsntr.net
FEDPORT=${FEDPORT:-7777}
RTCPORT=${RTCPORT:-7779}

droplet() { "${D[@]}" compute droplet list --format Name,"$1" --no-header | awk -v n="$NAME" '$1==n {print $2}'; }

ip=$(droplet PublicIPv4)
if [[ -z "$ip" ]]; then
  [[ -n "$SSH_KEYS" ]] || { echo "set SSH_KEYS to the DO ssh key ids for root" >&2; exit 2; }
  "${D[@]}" compute droplet create "$NAME" --region "$REGION" --size "$SIZE" --image "$IMAGE" \
    --ssh-keys "$SSH_KEYS" --enable-ipv6 --tag-names resonator,"$NAME" --wait >/dev/null
  ip=$(droplet PublicIPv4)
fi
ip6=$(droplet PublicIPv6)
id=$(droplet ID)
echo "droplet $NAME: $ip $ip6 (id $id)"

# record TYPE DATA: create or update the record SUB.ZONE.
record() {
  local type=$1 data=$2 rec
  rec=$("${D[@]}" compute domain records list "$ZONE" --format ID,Type,Name,Data --no-header |
    awk -v n="$SUB" -v t="$type" '!done && $2==t && $3==n {print $1" "$4; done=1}')
  if [[ -z "$rec" ]]; then
    "${D[@]}" compute domain records create "$ZONE" --record-type "$type" --record-name "$SUB" \
      --record-data "$data" --record-ttl 300 >/dev/null
    echo "dns: created $type $SUB.$ZONE -> $data"
  elif [[ "${rec#* }" != "$data" ]]; then
    "${D[@]}" compute domain records update "$ZONE" --record-id "${rec%% *}" --record-data "$data" \
      --record-ttl 300 >/dev/null
    echo "dns: updated $type $SUB.$ZONE -> $data (was ${rec#* })"
  else
    echo "dns: $type $SUB.$ZONE -> $data"
  fi
}
if [[ "${POINT_DNS:-0}" == 1 ]]; then
  record A "$ip"
  if [[ -n "$ip6" ]]; then record AAAA "$ip6"; fi
fi

all="address:0.0.0.0/0,address:::/0"
in="protocol:icmp,$all"
for p in 22 80 443; do in+=" protocol:tcp,ports:$p,$all"; done
for p in "$FEDPORT" "$RTCPORT"; do in+=" protocol:udp,ports:$p,$all"; done
out="protocol:tcp,ports:all,$all protocol:udp,ports:all,$all protocol:icmp,$all"
fw=$("${D[@]}" compute firewall list --format ID,Name --no-header | awk -v n="$NAME" '$2==n {print $1}')
if [[ -z "$fw" ]]; then
  "${D[@]}" compute firewall create --name "$NAME" --droplet-ids "$id" \
    --inbound-rules "$in" --outbound-rules "$out" >/dev/null
  echo "cloud firewall: created"
else
  "${D[@]}" compute firewall update "$fw" --name "$NAME" --droplet-ids "$id" \
    --inbound-rules "$in" --outbound-rules "$out" >/dev/null
  echo "cloud firewall: updated"
fi

#!/usr/bin/env bash
# Sets up the public dev server on a fresh Ubuntu host. Run as root on the
# host from a copy of the deploy directory; idempotent. The binary comes with
# the first deploy (deploy/dev/deploy.sh, or the dev-deploy workflow).
#
#   DEPLOY_PUBKEY="ssh-ed25519 AAAA... dev-deploy" \
#   BACKUP_PUBKEY="ssh-ed25519 AAAA... dev-backup" bash /root/deploy/dev/setup.sh
#
# DEPLOY_PUBKEY may only run resonator-dev-deploy (install a binary),
# BACKUP_PUBKEY only resonator-dev-snapshot (stream a backup). Either can be
# left out and added by a later run. PUBLIC_IP is read from the droplet
# metadata unless set; it is the address browsers reach WebRTC on.
# PUSH_CONTACT is the operator's contact that Web Push services are given
# (a mailto: or https: address); it must be one that is read.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
DOMAIN=${DOMAIN:-1.rsntr.net}
PORT=${PORT:-9898}
FEDPORT=${FEDPORT:-7777}
RTCPORT=${RTCPORT:-7779}
PUBLIC_IP=${PUBLIC_IP:-$(curl -fsS http://169.254.169.254/metadata/v1/interfaces/public/0/ipv4/address)}
PUSH_CONTACT=${PUSH_CONTACT:-mailto:admin@$DOMAIN}

export DEBIAN_FRONTEND=noninteractive
cloud-init status --wait >/dev/null 2>&1 || true
apt-get update -qq
apt-get install -y -qq caddy ufw unattended-upgrades sqlite3 curl >/dev/null

id resonator >/dev/null 2>&1 ||
  useradd --system --user-group --home-dir /nonexistent --shell /usr/sbin/nologin resonator
install -d -m 755 /etc/resonator
install -d -m 750 -o resonator -g resonator "/var/lib/resonator/$DOMAIN" "/var/backups/resonator/$DOMAIN"

printf 'DOMAIN=%s\nPORT=%s\n' "$DOMAIN" "$PORT" >/etc/default/resonator-dev
sed -e "s/@DOMAIN@/$DOMAIN/g" -e "s/@PORT@/$PORT/g" -e "s/@FEDPORT@/$FEDPORT/g" \
  -e "s/@RTCPORT@/$RTCPORT/g" -e "s/@PUBLIC_IP@/$PUBLIC_IP/g" \
  -e "s|@PUSH_CONTACT@|$PUSH_CONTACT|g" \
  "$here/config/server.toml.in" >"/etc/resonator/$DOMAIN.toml"
chmod 644 "/etc/resonator/$DOMAIN.toml"
sed -e "s/@DOMAIN@/$DOMAIN/g" -e "s/@PORT@/$PORT/g" "$here/Caddyfile.in" >/etc/caddy/Caddyfile
chmod 644 /etc/caddy/Caddyfile

# The same unit as the official servers.
install -m 644 "$here/../systemd/resonator@.service" /etc/systemd/system/
install -m 755 "$here/host/deploy-binary.sh" /usr/local/sbin/resonator-dev-deploy
install -m 755 "$here/host/snapshot.sh" /usr/local/sbin/resonator-dev-snapshot
systemctl daemon-reload

# ssh: keys only. Port 22 is open to everyone because the deploys come from
# GitHub's runners; the deploy and backup keys can each run one command.
cat >/etc/ssh/sshd_config.d/10-resonator-dev.conf <<'CONF'
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password
CONF
systemctl reload ssh 2>/dev/null || systemctl reload sshd
install -d -m 700 /root/.ssh
touch /root/.ssh/authorized_keys && chmod 600 /root/.ssh/authorized_keys
add_key() { # COMMAND PUBKEY
  local line="restrict,command=\"$1\" $2"
  grep -qF -- "$2" /root/.ssh/authorized_keys || echo "$line" >>/root/.ssh/authorized_keys
}
if [[ -n "${DEPLOY_PUBKEY:-}" ]]; then add_key /usr/local/sbin/resonator-dev-deploy "$DEPLOY_PUBKEY"; fi
if [[ -n "${BACKUP_PUBKEY:-}" ]]; then add_key /usr/local/sbin/resonator-dev-snapshot "$BACKUP_PUBKEY"; fi

ufw default deny incoming >/dev/null
ufw default allow outgoing >/dev/null
ufw allow 22/tcp >/dev/null
ufw allow 80/tcp >/dev/null
ufw allow 443/tcp >/dev/null
ufw allow "$FEDPORT/udp" >/dev/null
ufw allow "$RTCPORT/udp" >/dev/null
ufw --force enable >/dev/null

systemctl enable --now unattended-upgrades >/dev/null
systemctl reload-or-restart caddy
systemctl enable "resonator@$DOMAIN" >/dev/null
echo "setup done; the first deploy installs the binary and starts resonator@$DOMAIN"

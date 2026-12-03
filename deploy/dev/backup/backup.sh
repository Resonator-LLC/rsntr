#!/usr/bin/env bash
# One backup of the public dev server, run from another machine (hourly,
# by resonator-dev-backup.timer). Asks the host for a snapshot over ssh (the
# backup key can only run resonator-dev-snapshot), checks it, encrypts it
# when BACKUP_PASSPHRASE_FILE is set, and uploads it to the S3-compatible
# bucket as $S3_PREFIX/YYYY/MM/DD/<time>.tar.gz[.gpg].
#
#   deploy/dev/backup/backup.sh            # settings from $CONFIG
#
# With KEEP_DAYS > 0, objects older than that many days are deleted after
# the upload. Mind the provider's minimum storage time (Wasabi: 90 days).
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=common.sh
. "$here/common.sh"
need DEV_BACKUP_HOST S3_ENDPOINT S3_BUCKET

ssh_opts=(-o BatchMode=yes -o ConnectTimeout=20 -o ServerAliveInterval=15)
if [[ -n "${DEV_BACKUP_SSH_KEY:-}" ]]; then ssh_opts+=(-i "$DEV_BACKUP_SSH_KEY" -o IdentitiesOnly=yes); fi
if [[ -n "${DEV_BACKUP_KNOWN_HOSTS:-}" ]]; then
  ssh_opts+=(-o UserKnownHostsFile="$DEV_BACKUP_KNOWN_HOSTS" -o StrictHostKeyChecking=yes)
fi

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
ts=$(date -u +%Y%m%dT%H%M%SZ)
file=$tmp/$ts.tar.gz
ssh "${ssh_opts[@]}" "$DEV_BACKUP_HOST" snapshot >"$file"

# The archive is whole and holds a sound database.
gzip -t "$file"
tar -xzf "$file" -C "$tmp" ./resonator.db
echo "database: $(check_db "$tmp/resonator.db" 1)"
rm -f "$tmp/resonator.db"

if [[ -n "${BACKUP_PASSPHRASE_FILE:-}" ]]; then
  gpg --batch --yes --quiet --symmetric --cipher-algo AES256 --pinentry-mode loopback \
    --passphrase-file "$BACKUP_PASSPHRASE_FILE" -o "$file.gpg" "$file"
  rm -f "$file"
  file=$file.gpg
fi
key=$S3_PREFIX/$(date -u +%Y/%m/%d)/$(basename "$file")
s3 s3 cp --only-show-errors "$file" "s3://$S3_BUCKET/$key"
echo "uploaded: s3://$S3_BUCKET/$key ($(stat -c %s "$file") bytes)"

if [[ "${KEEP_DAYS:-0}" -gt 0 ]]; then
  cutoff=$S3_PREFIX/$(date -u -d "-$KEEP_DAYS days" +%Y/%m/%d)
  s3 s3 ls "s3://$S3_BUCKET/$S3_PREFIX/" --recursive | awk '{print $4}' |
    while read -r old; do
      if [[ "$old" < "$cutoff" ]]; then
        s3 s3 rm --only-show-errors "s3://$S3_BUCKET/$old"
        echo "deleted: $old"
      fi
    done
fi

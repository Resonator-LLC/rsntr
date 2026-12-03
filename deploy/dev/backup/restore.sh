#!/usr/bin/env bash
# Fetches a backup of the public dev server and unpacks it into a new
# directory: resonator.db plus the rest of the data directory, ready to be
# copied to /var/lib/resonator/<domain> on a host (see README.md).
#
#   deploy/dev/backup/restore.sh latest DIR
#   deploy/dev/backup/restore.sh 1.rsntr.net/2026/12/03/20261203T100000Z.tar.gz DIR
#   deploy/dev/backup/restore.sh ./20261203T100000Z.tar.gz.gpg DIR   # a local file
#
# Encrypted backups (.gpg) need BACKUP_PASSPHRASE_FILE.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=common.sh
. "$here/common.sh"
src=${1:?usage: restore.sh latest|KEY|FILE DIR}
dest=${2:?usage: restore.sh latest|KEY|FILE DIR}
if [[ -e "$dest" ]] && [[ -n "$(ls -A "$dest")" ]]; then
  echo "$dest is not empty" >&2
  exit 1
fi
mkdir -p "$dest"

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
if [[ -f "$src" ]]; then
  file=$src
else
  if [[ "$src" == latest ]]; then
    src=$(latest_key)
    [[ -n "$src" ]] || { echo "no backups under s3://$S3_BUCKET/$S3_PREFIX/" >&2; exit 1; }
  fi
  file=$tmp/$(basename "$src")
  s3 s3 cp --only-show-errors "s3://$S3_BUCKET/$src" "$file"
fi
echo "backup: $src"

if [[ "$file" == *.gpg ]]; then
  need BACKUP_PASSPHRASE_FILE
  gpg --batch --quiet --decrypt --pinentry-mode loopback \
    --passphrase-file "$BACKUP_PASSPHRASE_FILE" -o "$tmp/backup.tar.gz" "$file"
  file=$tmp/backup.tar.gz
fi
tar -xzf "$file" -C "$dest"
[[ -f "$dest/resonator.db" ]] || { echo "the backup holds no resonator.db" >&2; exit 1; }
echo "restored into $dest"

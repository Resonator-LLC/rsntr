#!/bin/sh
# The daily backup of resonator@<domain>, run by resonator-backup@.service
# as the user resonator: the database and the attachment files, each kept
# 14 days in /var/backups/resonator/<domain>.
#
#   resonator-<time>.db.gz     a consistent copy of the database
#   attachments/<time>/        the attachment files as they were then
#
# An attachment file is never changed once stored, so each day's directory
# holds every file but costs only the new ones: a file that the day before
# has too is a hard link to that copy (rsync --link-dest). The copies are
# real copies, not links to the live files.
#
# The database is copied first: a file uploaded in between is one more
# file than its database knows of, which a restored server sweeps away.
#
# The directories can be set for a test: DATA_ROOT, BACKUP_ROOT, RESONATOR,
# CONFIG_DIR, KEEP_DAYS.
set -eu
domain=${1:?usage: resonator-backup <domain>}
data=${DATA_ROOT:-/var/lib/resonator}/$domain
dest=${BACKUP_ROOT:-/var/backups/resonator}/$domain
resonator=${RESONATOR:-/usr/local/bin/resonator}
config=${CONFIG_DIR:-/etc/resonator}/$domain.toml
keep=${KEEP_DAYS:-14}
stamp=$(date -u +%Y%m%dT%H%M%SZ)

db=$dest/resonator-$stamp.db
"$resonator" --config "$config" backup "$db" >/dev/null
gzip "$db"
find "$dest" -maxdepth 1 -name 'resonator-*.db.gz' -mtime +"$keep" -delete

# The attachments (without tmp/, the uploads not finished). The directory
# gets its name only when the copy is whole.
if [ -d "$data/attachments" ]; then
  snaps=$dest/attachments
  mkdir -p "$snaps"
  rm -rf "$snaps"/*.partial
  last=$(find "$snaps" -mindepth 1 -maxdepth 1 -type d -name '2*' | sort | tail -n 1)
  rsync -a --exclude=/tmp/ ${last:+--link-dest="$last"} "$data/attachments/" "$snaps/$stamp.partial/"
  mv "$snaps/$stamp.partial" "$snaps/$stamp"
  # A directory keeps the time of the one it was copied from, so the old
  # ones are told by their names: the newest $keep stay.
  find "$snaps" -mindepth 1 -maxdepth 1 -type d -name '2*' | sort | head -n -"$keep" |
    while read -r old; do rm -rf "$old"; done
fi

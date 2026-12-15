#!/bin/sh
# The daily backup of resonator@<domain>, run by resonator-backup@.service
# as the user resonator. It writes one generation to
# /var/backups/resonator/<domain> and keeps the newest 14:
#
#   resonator-<time>.db.gz     a consistent copy of the database
#   attachments/<time>/        the attachment files that database names
#   resonator-<time>.complete  the manifest, written last
#
# Only a generation with a manifest is a backup. The three parts belong
# together and are removed together.
#
# An attachment file is never changed once stored, so each generation
# holds every file but costs only the new ones: a file that the last
# generation has too is a hard link to that copy (rsync --link-dest). The
# copies are real copies, not links to the live files.
#
# The server stores a file before its row and deletes the row before the
# file, and it runs during the backup. So:
#
# 1. The files are copied.
# 2. The database is copied.
# 3. The files are copied again, without removing any: this adds what was
#    uploaded between 1 and 2. A file deleted after 2 is in the copy of 1.
# 4. Every attachment row of the database copy is checked against the
#    copied files: present, the recorded size, and for a file new in this
#    generation the recorded SHA-256 (VERIFY_ALL=1 hashes every file).
#
# A row whose file is missing in 4 was uploaded during 1 and deleted after
# 2. Then 2 to 4 run again with a new database copy, which no longer has
# the row. A file in the copy without a row is harmless: a restored server
# sweeps it away.
#
# If the same rows fail twice in a row, the fault is in the live data (a
# row without its file, or a file that differs from its row). The
# generation is still published, the manifest lists those rows, and the
# exit status is 3 so the unit shows as failed.
#
# A failed run leaves no manifest and removes what it wrote.
#
# Needs rsync, python3 and gzip. The directories can be set for a test:
# DATA_ROOT, BACKUP_ROOT, RESONATOR, CONFIG_DIR, KEEP (generations),
# ATTEMPTS.
set -eu
domain=${1:?usage: resonator-backup <domain>}
data=${DATA_ROOT:-/var/lib/resonator}/$domain
dest=${BACKUP_ROOT:-/var/backups/resonator}/$domain
resonator=${RESONATOR:-/usr/local/bin/resonator}
config=${CONFIG_DIR:-/etc/resonator}/$domain.toml
keep=${KEEP:-${KEEP_DAYS:-14}}
attempts=${ATTEMPTS:-4}
stamp=$(date -u +%Y%m%dT%H%M%SZ)
[ "$keep" -ge 1 ] || { echo "KEEP must be at least 1" >&2; exit 2; }

snaps=$dest/attachments
db=$dest/resonator-$stamp.db
partial=$snaps/$stamp.partial
manifest=$dest/resonator-$stamp.complete
if [ -e "$manifest" ] || [ -e "$snaps/$stamp" ]; then
  echo "there is a generation $stamp already" >&2
  exit 1
fi
rm -rf "$dest"/.backup-*
work=$(mktemp -d "$dest/.backup-$stamp.XXXXXX")

published=0
cleanup() {
  rm -rf "$work"
  if [ "$published" = 0 ]; then
    rm -rf "$db" "$db.gz" "$partial" "$snaps/$stamp" "$manifest" "$manifest.tmp"
  fi
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

# The stamps of the complete generations, oldest first.
complete() {
  find "$dest" -maxdepth 1 -name 'resonator-2*.complete' -printf '%f\n' |
    sed -e 's/^resonator-//' -e 's/\.complete$//' | sort
}

# The stamp in the name of a part of a generation.
stamp_of() {
  basename "$1" | sed -e 's/^resonator-//' -e 's/\.db\.gz$//' -e 's/\.db$//' \
    -e 's/\.complete$//' -e 's/\.complete\.tmp$//' -e 's/\.partial$//'
}

parts() {
  find "$dest" -maxdepth 1 \( -name 'resonator-2*.db.gz' -o -name 'resonator-2*.db' \
    -o -name 'resonator-2*.complete' -o -name 'resonator-2*.complete.tmp' \)
  if [ -d "$snaps" ]; then find "$snaps" -mindepth 1 -maxdepth 1 -type d -name '2*'; fi
}

# What an interrupted run left behind: everything newer than the newest
# complete generation. (Generations made before there were manifests are
# all older than the first manifest, so they are not touched here.)
mkdir -p "$snaps"
newest=$(complete | tail -n 1)
if [ -n "$newest" ]; then
  parts | while read -r part; do
    s=$(stamp_of "$part")
    if [ "$s" \> "$newest" ] && [ "$s" != "$stamp" ]; then rm -rf "$part"; fi
  done
fi
rm -rf "$snaps"/*.partial

# Links go to the newest generation that is there. Its files were hashed
# when it was made only if it has a manifest.
last=$(find "$snaps" -mindepth 1 -maxdepth 1 -type d -name '2*' | sort | tail -n 1)
verify=new
if [ "${VERIFY_ALL:-0}" = 1 ] || [ -z "$last" ] || [ ! -f "$dest/resonator-$(basename "$last").complete" ]; then
  verify=all
fi

# The attachments, without tmp/ (the uploads not finished).
copy() {
  mkdir -p "$partial"
  if [ -d "$data/attachments" ]; then
    rsync -a --exclude=/tmp/ ${last:+--link-dest="$last"} "$data/attachments/" "$partial/"
  fi
}

# Checks the rows of the database copy against the copied files. Writes
# one line per faulty row to the file named last and prints the counts.
check() {
  python3 - "$db" "$partial" "$verify" "$1" <<'PY'
import hashlib, os, sqlite3, sys

db, root, mode, out = sys.argv[1:5]
con = sqlite3.connect("file:" + db + "?mode=ro", uri=True)
has_table = con.execute(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'attachments'"
).fetchone()
columns = [r[1] for r in con.execute("PRAGMA table_info(attachments)")] if has_table else []
where = " WHERE evicted = 0" if "evicted" in columns else ""
rows = con.execute("SELECT id, size, sha256 FROM attachments" + where) if has_table else []
count = hashed = size_total = 0
faults = []
for ident, size, digest in rows:
    count += 1
    stem = hashlib.sha256(ident.encode()).hexdigest()
    path = os.path.join(root, "files", stem[:2], stem)
    try:
        st = os.stat(path)
    except FileNotFoundError:
        faults.append("missing " + ident)
        continue
    size_total += st.st_size
    if st.st_size != size:
        faults.append("size " + ident)
        continue
    if mode == "all" or st.st_nlink == 1:
        h = hashlib.sha256()
        with open(path, "rb") as f:
            for block in iter(lambda: f.read(1 << 20), b""):
                h.update(block)
        hashed += 1
        if h.digest() != bytes(digest):
            faults.append("sha256 " + ident)
with open(out, "w") as f:
    for line in sorted(faults):
        f.write(line.replace("\n", " ") + "\n")
print("attachment_rows=%d\nattachment_bytes=%d\nhashed=%d" % (count, size_total, hashed))
PY
}

copy
attempt=1
source_faults=0
while :; do
  rm -f "$db"
  "$resonator" --config "$config" backup "$db" >/dev/null
  copy
  check "$work/faults" >"$work/counts"
  if [ ! -s "$work/faults" ]; then break; fi
  if [ -f "$work/faults.before" ] && cmp -s "$work/faults" "$work/faults.before"; then
    source_faults=$(wc -l <"$work/faults")
    break
  fi
  if [ "$attempt" -ge "$attempts" ]; then
    echo "the copied files do not match the database copy after $attempt tries:" >&2
    cat "$work/faults" >&2
    exit 1
  fi
  mv "$work/faults" "$work/faults.before"
  attempt=$((attempt + 1))
done

gzip "$db"
mv "$partial" "$snaps/$stamp"
{
  echo "stamp=$stamp"
  echo "database=resonator-$stamp.db.gz"
  echo "database_sha256=$(sha256sum "$db.gz" | cut -d' ' -f1)"
  echo "attachments=attachments/$stamp"
  cat "$work/counts"
  echo "verified=$verify"
  echo "source_faults=$source_faults"
  sed -e 's/^/fault /' "$work/faults"
} >"$manifest.tmp"
sync "$manifest.tmp" "$db.gz" 2>/dev/null || sync
mv "$manifest.tmp" "$manifest"
published=1

# Keep the newest $keep complete generations. Once there are that many,
# everything older than the oldest of them goes, with or without a
# manifest (so the backups made before there were manifests stay until
# $keep new ones exist). The newest complete generation always stays.
if [ "$(complete | wc -l)" -ge "$keep" ]; then
  oldest=$(complete | tail -n "$keep" | head -n 1)
  parts | while read -r part; do
    if [ "$(stamp_of "$part")" \< "$oldest" ]; then rm -rf "$part"; fi
  done
fi

if [ "$source_faults" != 0 ]; then
  echo "the backup $stamp is published, but $source_faults attachment rows do not match their live files:" >&2
  cat "$work/faults" >&2
  exit 3
fi

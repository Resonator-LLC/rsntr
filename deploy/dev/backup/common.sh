# Shared by backup.sh, restore.sh and restore-test.sh; sourced, not run.
# Reads the settings file named by CONFIG (see env.example). It lives
# outside the repository, as do the files it names.
# shellcheck shell=bash
CONFIG=${CONFIG:-$HOME/.config/resonator-dev-backup/env}
if [[ -f "$CONFIG" ]]; then
  # shellcheck source=/dev/null
  . "$CONFIG"
fi
S3_PREFIX=${S3_PREFIX:-1.rsntr.net}
if [[ -n "${AWS_SHARED_CREDENTIALS_FILE:-}" ]]; then export AWS_SHARED_CREDENTIALS_FILE; fi
if [[ -n "${AWS_PROFILE:-}" ]]; then export AWS_PROFILE; fi

# need VAR...: stop unless each variable is set.
need() {
  local v
  for v in "$@"; do
    [[ -n "${!v:-}" ]] || { echo "$v is not set (in $CONFIG or the environment)" >&2; exit 2; }
  done
}

s3() {
  need S3_ENDPOINT S3_BUCKET
  aws --endpoint-url "$S3_ENDPOINT" "$@"
}

# latest_key: the newest backup's object key.
latest_key() {
  s3 s3 ls "s3://$S3_BUCKET/$S3_PREFIX/" --recursive | awk '{print $4}' | grep -E '\.tar\.gz(\.gpg)?$' | sort | tail -1
}

# check_db FILE QUICK: integrity check (quick_check when QUICK is 1) and
# schema version, read only. Prints "schema N, M tables"; fails on damage.
check_db() {
  python3 -I - "$1" "${2:-0}" <<'PY'
import sqlite3, sys
from urllib.parse import quote
path, quick = sys.argv[1], sys.argv[2] == "1"
try:
    conn = sqlite3.connect("file:" + quote(path) + "?mode=ro", uri=True)
    rows = conn.execute("PRAGMA quick_check" if quick else "PRAGMA integrity_check").fetchall()
    if rows != [("ok",)]:
        print("integrity check failed:", rows[:10], file=sys.stderr)
        sys.exit(1)
    version = conn.execute("PRAGMA user_version").fetchone()[0]
    tables = conn.execute("SELECT count(*) FROM sqlite_master WHERE type = 'table'").fetchone()[0]
except sqlite3.DatabaseError as e:
    print("integrity check failed:", e, file=sys.stderr)
    sys.exit(1)
if version < 1 or tables < 1:
    print(f"not a resonator database: schema {version}, {tables} tables", file=sys.stderr)
    sys.exit(1)
print(f"schema {version}, {tables} tables")
PY
}

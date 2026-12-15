#!/usr/bin/env bash
# Uploads a signed Android App Bundle to a Google Play track through the
# Play Developer API (androidpublisher v3), with curl, openssl and jq only.
# Used by the android job of .github/workflows/release.yml.
#
#   PLAY_SERVICE_ACCOUNT_JSON_FILE=key.json deploy/play-upload.sh app-release.aab [NAME]
#
# PLAY_PACKAGE   default am.resonator.client.android
# PLAY_TRACK     default internal
# PLAY_STATUS    default completed; Play wants draft while the app itself
#                is still a draft (never published on any track)
# PLAY_NOTES     what is new, in English, shown to testers (500 characters
#                at most); none when empty
# NAME is the release name shown in the console (e.g. the version).
# A bundle whose versionCode Play already has is reported and skipped, so
# a release can be built again.
set -euo pipefail
aab=${1:?usage: play-upload.sh BUNDLE.aab [NAME]}
name=${2:-}
key_file=${PLAY_SERVICE_ACCOUNT_JSON_FILE:?set PLAY_SERVICE_ACCOUNT_JSON_FILE}
package=${PLAY_PACKAGE:-am.resonator.client.android}
track=${PLAY_TRACK:-internal}
status=${PLAY_STATUS:-completed}
api=${PLAY_API:-https://androidpublisher.googleapis.com}
[[ -f "$aab" ]] || { echo "$aab does not exist" >&2; exit 1; }

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
b64url() { openssl base64 -A | tr '+/' '-_' | tr -d '='; }

# An OAuth token from a JWT signed with the service account's key.
email=$(jq -er .client_email "$key_file")
token_uri=$(jq -r '.token_uri // "https://oauth2.googleapis.com/token"' "$key_file")
jq -er .private_key "$key_file" >"$tmp/key.pem"
now=$(date +%s)
header=$(printf '{"alg":"RS256","typ":"JWT"}' | b64url)
claims=$(jq -cn --arg iss "$email" --arg aud "$token_uri" --argjson iat "$now" \
  '{iss: $iss, scope: "https://www.googleapis.com/auth/androidpublisher", aud: $aud, iat: $iat, exp: ($iat + 3600)}' | b64url)
signature=$(printf '%s.%s' "$header" "$claims" | openssl dgst -sha256 -sign "$tmp/key.pem" -binary | b64url)
rm -f "$tmp/key.pem"
token=$(curl -fsS "$token_uri" \
  --data-urlencode grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer \
  --data-urlencode "assertion=$header.$claims.$signature" | jq -er .access_token)
printf 'header = "Authorization: Bearer %s"\n' "$token" >"$tmp/auth"

# call METHOD URL [curl args...]: prints the body; fails with it on errors.
call() {
  local method=$1 url=$2 code
  shift 2
  code=$(curl -sS -K "$tmp/auth" -X "$method" -o "$tmp/body" -w '%{http_code}' "$@" "$url")
  if [[ "$code" != 2* ]]; then
    echo "$method $url: HTTP $code" >&2
    cat "$tmp/body" >&2
    echo >&2
    return 1
  fi
  cat "$tmp/body"
}

base=$api/androidpublisher/v3/applications/$package
edit=$(call POST "$base/edits" -H 'Content-Type: application/json' -d '{}' | jq -er .id)
abort() { call DELETE "$base/edits/$edit" >/dev/null 2>&1 || true; }

if ! out=$(call POST "$api/upload/androidpublisher/v3/applications/$package/edits/$edit/bundles?uploadType=media" \
  -H 'Content-Type: application/octet-stream' --data-binary "@$aab" 2>"$tmp/err"); then
  abort
  if grep -q "already been used" "$tmp/err"; then
    echo "Play already has this bundle's version code; nothing uploaded"
    exit 0
  fi
  cat "$tmp/err" >&2
  exit 1
fi
version_code=$(jq -er .versionCode <<<"$out")

release=$(jq -cn --arg track "$track" --arg code "$version_code" --arg status "$status" --arg name "$name" \
  --arg notes "${PLAY_NOTES:-}" \
  '{track: $track, releases: [{versionCodes: [$code], status: $status}
    + (if $name == "" then {} else {name: $name} end)
    + (if $notes == "" then {} else {releaseNotes: [{language: "en-US", text: $notes}]} end)]}')
call PUT "$base/edits/$edit/tracks/$track" -H 'Content-Type: application/json' -d "$release" >/dev/null || { abort; exit 1; }
call POST "$base/edits/$edit:commit" >/dev/null || { abort; exit 1; }
echo "uploaded versionCode $version_code of $package to the $track track ($status)"

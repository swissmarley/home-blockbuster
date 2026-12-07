#!/usr/bin/env bash
# Submits macOS artifacts to the Apple notary service, waits for the verdict and staples the ticket.
#
#   notarize.sh <App.app | Image.dmg | Installer.pkg> [...]
#
# An .app is zipped with ditto for the upload and the ticket is stapled to the .app itself. A rejected submission
# prints Apple's log (which names every offending binary) and fails. Credentials come from NOTARY_PROFILE, from
# APPLE_API_KEY/APPLE_API_KEY_ID/APPLE_API_ISSUER, or from APPLE_ID/APPLE_APP_SPECIFIC_PASSWORD/APPLE_TEAM_ID
# (see lib.sh). NOTARY_TIMEOUT (default 45m) bounds the wait for Apple; KIT_RETRY_DELAY (seconds) shortens retries in tests.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
. "$here/lib.sh"

[[ $# -gt 0 ]] || die "Usage: notarize.sh <App.app|Image.dmg|Installer.pkg>..."
require_macos
need xcrun
need python3
notary_setup || die "No notarization credentials. Set NOTARY_PROFILE, or APPLE_API_KEY + APPLE_API_KEY_ID + APPLE_API_ISSUER, or APPLE_ID + APPLE_APP_SPECIFIC_PASSWORD + APPLE_TEAM_ID."

json_field() {
  python3 -c 'import json,sys
try:
    print(json.load(sys.stdin).get(sys.argv[1], ""))
except Exception:
    print("")' "$1"
}

notarize_one() {
  local path="$1" upload="$1" tmp="" out errf id status attempt=1
  case "$path" in
    *.app | *.dmg | *.pkg) ;;
    *) die "Cannot notarize '$path': expected an .app, .dmg or .pkg." ;;
  esac
  [[ -e "$path" ]] || die "'$path' does not exist."

  if [[ "$path" == *.app ]]; then
    tmp="$(mktemp -d)"
    upload="$tmp/$(basename "$path").zip"
    ditto -c -k --sequesterRsrc --keepParent "$path" "$upload"
  fi

  out="$(mktemp)"
  errf="$(mktemp)"
  info "Submitting $(basename "$path") to the Apple notary service."
  while :; do
    if xcrun notarytool submit "$upload" ${NOTARY_ARGS[@]+"${NOTARY_ARGS[@]}"} \
      --wait --timeout "${NOTARY_TIMEOUT:-45m}" --output-format json > "$out" 2> "$errf"; then
      break
    fi
    id="$(json_field id < "$out")"
    # Once Apple has issued a submission id the upload is done: report on it, never submit it a second time.
    if [[ -n "$id" ]]; then break; fi
    if [[ "$attempt" -ge 3 ]]; then
      cat "$errf" >&2
      die "Submitting $(basename "$path") to the notary service failed three times (see the output above)."
    fi
    warn "The submission failed (attempt $attempt of 3): $(tail -n 1 "$errf"). Retrying in ${KIT_RETRY_DELAY:-30}s."
    attempt=$((attempt + 1))
    sleep "${KIT_RETRY_DELAY:-30}"
  done

  id="$(json_field id < "$out")"
  status="$(json_field status < "$out")"
  info "Submission ${id:-?}: ${status:-no status}."

  if [[ "$status" != "Accepted" ]]; then
    if [[ -n "$id" ]]; then
      log "---- Apple notary log for $id ----"
      xcrun notarytool log "$id" ${NOTARY_ARGS[@]+"${NOTARY_ARGS[@]}"} || true
      log "----------------------------------"
    else
      cat "$errf" >&2
    fi
    summary "### Notarization failed: \`$(basename "$path")\` (submission \`${id:-unknown}\`, status \`${status:-unknown}\`)"
    rm -rf "$out" "$errf" ${tmp:+"$tmp"}
    die "Apple did not accept $(basename "$path"): status '${status:-unknown}'. The log above lists the problems."
  fi

  # The ticket can take a moment to reach the CDN after "Accepted", so stapling is retried.
  retry 6 "${KIT_RETRY_DELAY:-20}" xcrun stapler staple "$path" || die "Stapling the notarization ticket to $(basename "$path") failed."
  xcrun stapler validate "$path" || die "The stapled ticket on $(basename "$path") does not validate."
  info "Notarized and stapled: $(basename "$path")"
  summary "- Notarized and stapled \`$(basename "$path")\` (submission \`$id\`)"
  rm -rf "$out" "$errf" ${tmp:+"$tmp"}
}

for artifact in "$@"; do
  notarize_one "$artifact"
done

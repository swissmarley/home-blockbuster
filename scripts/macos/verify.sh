#!/usr/bin/env bash
# Verifies, the way Gatekeeper will, that macOS artifacts open on a Mac without any warning.
#
#   verify.sh [--signed-only] [--allow-other-team <regex>]... <App.app | Image.dmg | Archive.zip>...
#
# For every app (also the ones inside a .dmg or .zip) it checks:
#   - the code signature is valid for the whole bundle (codesign --verify --deep --strict)
#   - it is signed with a "Developer ID Application" certificate, with a team identifier and a secure timestamp
#   - the hardened runtime is on, for the app and for every nested Mach-O binary, all from the same team
#   - no debug entitlement (get-task-allow), which Apple's notary service rejects
#   - the notarization ticket is stapled (so the check also passes offline)
#   - Gatekeeper accepts it as "Notarized Developer ID" (spctl --assess)
# A .dmg is checked itself as well: signature, stapled ticket and spctl's "open" assessment.
# --signed-only skips the notarization checks (builds that are signed but deliberately not notarized).
# --allow-other-team <regex> (repeatable; also KIT_ALLOW_OTHER_TEAM, and one regex per line in allow-other-team.txt
# next to this script, a file that belongs to the app repository and that install.sh never touches) lets nested files whose path inside the app matches
# the extended regex carry another team's Developer ID signature: a vendor's binary that keeps its own signature
# (Conductor's bundled Claude Code). Those files still need a Developer ID, a timestamp and the hardened runtime.
# Every check runs; the exit status is 1 when any failed. A Markdown report goes to the job summary.
set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
. "$here/lib.sh"

SIGNED_ONLY=0
ALLOW_OTHER_TEAM="${KIT_ALLOW_OTHER_TEAM:-}"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --signed-only) SIGNED_ONLY=1; shift ;;
    --allow-other-team)
      [[ -n "${2:-}" ]] || die "--allow-other-team needs a regular expression"
      ALLOW_OTHER_TEAM="${ALLOW_OTHER_TEAM:+$ALLOW_OTHER_TEAM|}$2"
      shift 2
      ;;
    *) break ;;
  esac
done
if [[ -f "$here/allow-other-team.txt" ]]; then
  while IFS= read -r line || [[ -n "$line" ]]; do
    case "$line" in '' | '#'*) continue ;; esac
    ALLOW_OTHER_TEAM="${ALLOW_OTHER_TEAM:+$ALLOW_OTHER_TEAM|}$line"
  done < "$here/allow-other-team.txt"
fi
[[ $# -gt 0 ]] || die "Usage: verify.sh [--signed-only] [--allow-other-team <regex>]... <App.app|Image.dmg|Archive.zip>..."
require_macos
need codesign
need xcrun
need spctl

FAILS=0
CURRENT=""
WORK="$(mktemp -d)"
ROWS="$WORK/rows.md"
: > "$ROWS"
MOUNTS=()

cleanup() {
  local m
  for m in ${MOUNTS[@]+"${MOUNTS[@]}"}; do hdiutil detach "$m" -force > /dev/null 2>&1 || true; done
  rm -rf "$WORK"
}
trap cleanup EXIT

# shellcheck disable=SC2016  # the backticks are Markdown, not command substitution
record() {
  local status="$1" label="$2" detail="${3:-}"
  if [[ "$status" == ok ]]; then
    printf '  ✓ %s\n' "$label"
    printf '| `%s` | %s | ✅ |\n' "$CURRENT" "$label" >> "$ROWS"
  else
    FAILS=$((FAILS + 1))
    printf '  ✗ %s\n' "$label"
    if [[ -n "$detail" ]]; then printf '%s\n' "$detail" | sed 's/^/      /'; fi
    printf '| `%s` | %s | ❌ |\n' "$CURRENT" "$label" >> "$ROWS"
    if [[ -n "${GITHUB_ACTIONS:-}" ]]; then printf '::error::%s: %s\n' "$CURRENT" "$label"; fi
  fi
}

# check <label> <command...>: passes when the command succeeds.
check() {
  local label="$1" out
  shift
  if out="$("$@" 2>&1)"; then record ok "$label"; else record fail "$label" "$out"; fi
}

# check_text <label> <text> <regex>: passes when a line of the text matches.
check_text() {
  local label="$1" text="$2" regex="$3"
  if grep -Eq -- "$regex" <<< "$text"; then record ok "$label"; else record fail "$label" "$text"; fi
}

# check_spctl <label> <spctl arguments...>: Gatekeeper must accept, and as a notarized Developer ID app.
check_spctl() {
  local label="$1" out
  shift
  out="$(spctl "$@" 2>&1 || true)"
  if grep -q ': accepted' <<< "$out" && grep -q '^source=Notarized Developer ID' <<< "$out"; then
    record ok "$label"
  else
    record fail "$label" "$out"
  fi
}

verify_nested() {
  local app="$1" team="$2" f rel d total=0 foreign=0 bad=""
  while IFS= read -r -d '' f; do
    [[ "$(file -b "$f")" == *Mach-O* ]] || continue
    total=$((total + 1))
    rel="${f#"$app"/}"
    d="$(codesign -dvv "$f" 2>&1 || true)"
    if ! grep -q "^TeamIdentifier=$team\$" <<< "$d"; then
      # Another team's signature is accepted only for the paths listed with --allow-other-team, and then it must
      # still be a Developer ID signature with a timestamp (what the notary service demands of every binary).
      if [[ -n "$ALLOW_OTHER_TEAM" ]] && grep -Eq -- "$ALLOW_OTHER_TEAM" <<< "$rel" \
        && grep -Eq '^TeamIdentifier=[A-Z0-9]{10}$' <<< "$d" && grep -q '^Authority=Developer ID Application: ' <<< "$d" \
        && grep -q '^Timestamp=' <<< "$d"; then
        foreign=$((foreign + 1))
      else
        bad="$bad$rel: not signed by team $team"$'\n'
        continue
      fi
    fi
    if ! grep -Eq 'flags=0x[0-9a-f]+\([^)]*runtime' <<< "$d"; then
      bad="$bad$rel: hardened runtime is off"$'\n'
    fi
  done < <(find "$app" -type f \( -perm -u+x -o -name '*.dylib' -o -name '*.node' -o -name '*.so' \) -print0)
  if [[ -z "$bad" ]]; then
    if [[ "$foreign" -gt 0 ]]; then
      record ok "all $total nested binaries have the hardened runtime and are signed by the same team ($foreign by another team, allowed)"
    else
      record ok "all $total nested binaries are signed by the same team with the hardened runtime"
    fi
  else
    record fail "nested binaries are signed by the same team with the hardened runtime" "$(printf '%s' "$bad" | head -n 10)"
  fi
}

verify_app() {
  local app="$1" label="$2" signature team entitlements
  CURRENT="$label"
  printf '\n%s\n' "$label"
  check "signature is valid for the whole bundle" codesign --verify --deep --strict --verbose=2 "$app"
  signature="$(codesign -dvv "$app" 2>&1 || true)"
  check_text "signed with a Developer ID Application certificate" "$signature" '^Authority=Developer ID Application: '
  check_text "secure timestamp" "$signature" '^Timestamp='
  check_text "hardened runtime is enabled" "$signature" 'flags=0x[0-9a-f]+\([^)]*runtime[^)]*\)'
  team="$(printf '%s\n' "$signature" | sed -n 's/^TeamIdentifier=\([A-Z0-9]\{10\}\)$/\1/p' | head -n 1)"
  if [[ -n "$team" ]]; then
    record ok "team identifier $team"
    verify_nested "$app" "$team"
  else
    record fail "team identifier is set" "$signature"
  fi
  entitlements="$(codesign -d --entitlements :- "$app" 2> /dev/null | tr -d '[:space:]' || true)"
  if grep -q 'com.apple.security.get-task-allow</key><true/>' <<< "$entitlements"; then
    record fail "no debug entitlement (com.apple.security.get-task-allow)" "The app is a debug build; Apple does not notarize it."
  else
    record ok "no debug entitlement (com.apple.security.get-task-allow)"
  fi
  if [[ "$SIGNED_ONLY" -eq 0 ]]; then
    check "notarization ticket is stapled" xcrun stapler validate "$app"
    check_spctl "Gatekeeper accepts it as Notarized Developer ID" --assess --type execute --verbose=4 "$app"
  fi
}

verify_dmg() {
  local dmg="$1" mnt app signature
  CURRENT="$(basename "$dmg")"
  printf '\n%s\n' "$CURRENT"
  check "disk image signature is valid" codesign --verify --verbose=2 "$dmg"
  signature="$(codesign -dvv "$dmg" 2>&1 || true)"
  check_text "disk image signed with a Developer ID Application certificate" "$signature" '^Authority=Developer ID Application: '
  if [[ "$SIGNED_ONLY" -eq 0 ]]; then
    check "disk image notarization ticket is stapled" xcrun stapler validate "$dmg"
    check_spctl "Gatekeeper accepts the disk image" --assess --type open --context context:primary-signature --verbose=4 "$dmg"
  fi
  mnt="$WORK/mnt-$$-${#MOUNTS[@]}"
  mkdir -p "$mnt"
  if ! hdiutil attach "$dmg" -nobrowse -readonly -noverify -noautoopen -mountpoint "$mnt" > /dev/null 2> "$WORK/attach.log"; then
    CURRENT="$(basename "$dmg")"
    record fail "disk image mounts" "$(cat "$WORK/attach.log")"
    return
  fi
  MOUNTS+=("$mnt")
  local found=0
  while IFS= read -r -d '' app; do
    found=1
    verify_app "$app" "$(basename "$dmg") ▸ $(basename "$app")"
  done < <(find "$mnt" -maxdepth 2 -name '*.app' -print0)
  if [[ "$found" -eq 0 ]]; then
    CURRENT="$(basename "$dmg")"
    record fail "disk image contains an app" "No .app bundle found inside."
  fi
}

verify_zip() {
  local zip="$1" dir app found=0
  dir="$WORK/zip-$$-$RANDOM"
  mkdir -p "$dir"
  if ! ditto -x -k "$zip" "$dir"; then
    CURRENT="$(basename "$zip")"
    record fail "archive extracts" "ditto could not extract $zip"
    return
  fi
  while IFS= read -r -d '' app; do
    found=1
    verify_app "$app" "$(basename "$zip") ▸ $(basename "$app")"
  done < <(find "$dir" -maxdepth 2 -name '*.app' -print0)
  if [[ "$found" -eq 0 ]]; then
    CURRENT="$(basename "$zip")"
    record fail "archive contains an app" "No .app bundle found inside."
  fi
}

for artifact in "$@"; do
  [[ -e "$artifact" ]] || { CURRENT="$artifact"; record fail "artifact exists" "$artifact was not found."; continue; }
  case "$artifact" in
    *.app) verify_app "$artifact" "$(basename "$artifact")" ;;
    *.dmg) verify_dmg "$artifact" ;;
    *.zip) verify_zip "$artifact" ;;
    *)
      CURRENT="$artifact"
      record fail "artifact type is supported" "Expected .app, .dmg or .zip."
      ;;
  esac
done

summary "### macOS Gatekeeper verification"
summary ""
summary "| Artifact | Check | Result |"
summary "| --- | --- | --- |"
if [[ -s "$ROWS" ]]; then
  while IFS= read -r line; do summary "$line"; done < "$ROWS"
fi

printf '\n'
if [[ "$FAILS" -gt 0 ]]; then
  err "$FAILS macOS verification check(s) failed."
  exit 1
fi
info "Every macOS verification check passed."

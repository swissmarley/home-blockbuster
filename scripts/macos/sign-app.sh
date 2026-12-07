#!/usr/bin/env bash
# Signs a macOS app bundle that no packager signs for you (Flutter, Xcode projects built without a team, ...)
# with the Developer ID Application identity, hardened runtime and a secure timestamp, from the inside out.
#
#   sign-app.sh --entitlements <app.entitlements> [--inherit-entitlements <helper.entitlements>] <App.app>
#
# Nested code (loose Mach-O files, frameworks, XPC services, helper apps) is signed first, deepest first, because
# a bundle's signature seals what is inside it; the app itself is signed last, with its entitlements. Nested code
# gets no entitlements unless --inherit-entitlements is given (then only helper apps and XPC services get them).
# Electron apps do not need this: electron-builder signs them.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
. "$here/lib.sh"

entitlements=""
inherit=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --entitlements) entitlements="${2:?--entitlements needs a file}"; shift 2 ;;
    --inherit-entitlements) inherit="${2:?--inherit-entitlements needs a file}"; shift 2 ;;
    -*) die "Unknown option $1" ;;
    *) break ;;
  esac
done
app="${1:-}"
[[ -n "$app" && -d "$app" && "$app" == *.app ]] || die "Usage: sign-app.sh --entitlements <file> [--inherit-entitlements <file>] <App.app>"
[[ -z "$entitlements" || -f "$entitlements" ]] || die "Entitlements file '$entitlements' not found."
[[ -z "$inherit" || -f "$inherit" ]] || die "Entitlements file '$inherit' not found."
require_macos
need codesign
resolve_identity

sign() { # sign <path> [entitlements-file]
  local target="$1" ent="${2:-}" args
  args=(--force --timestamp --options runtime --sign "$SIGN_IDENTITY")
  if [[ ${#SIGN_KEYCHAIN_ARGS[@]} -gt 0 ]]; then args+=("${SIGN_KEYCHAIN_ARGS[@]}"); fi
  if [[ -n "$ent" ]]; then args+=(--entitlements "$ent"); fi
  codesign "${args[@]}" "$target"
}

depth() { awk -F/ '{print NF}' <<< "$1"; }

# 1. Loose Mach-O files, deepest first. Files that are the main executable of a bundle are signed again with the
#    bundle in step 2, which is harmless.
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
find "$app/Contents" -type f \( -perm -u+x -o -name '*.dylib' -o -name '*.so' -o -name '*.node' \) -print0 |
  while IFS= read -r -d '' f; do
    [[ "$(file -b "$f")" == *Mach-O* ]] && printf '%s %s\n' "$(depth "$f")" "$f"
  done | sort -rn | cut -d' ' -f2- > "$tmp/files.txt" || true
while IFS= read -r f; do
  [[ -n "$f" ]] && sign "$f"
done < "$tmp/files.txt"

# 2. Nested bundles, deepest first.
find "$app/Contents" -type d \( -name '*.framework' -o -name '*.xpc' -o -name '*.app' -o -name '*.appex' -o -name '*.bundle' \) -print0 |
  while IFS= read -r -d '' b; do printf '%s %s\n' "$(depth "$b")" "$b"; done | sort -rn | cut -d' ' -f2- > "$tmp/bundles.txt" || true
while IFS= read -r b; do
  [[ -n "$b" ]] || continue
  case "$b" in
    *.app | *.xpc) sign "$b" "$inherit" ;;
    *) sign "$b" ;;
  esac
done < "$tmp/bundles.txt"

# 3. The app itself, with its entitlements.
sign "$app" "$entitlements"

codesign --verify --deep --strict --verbose=2 "$app"
info "Signed $(basename "$app") with the Developer ID Application identity and the hardened runtime."

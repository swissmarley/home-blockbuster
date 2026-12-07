#!/usr/bin/env bash
# Builds, signs, notarizes and verifies the macOS artifacts on your own Mac, with exactly the checks CI runs.
#
#   release-local.sh --build-cmd "npm run package:mac" --output-dir dist
#
# One-time setup (docs/MACOS-SIGNING.md):
#   1. a "Developer ID Application" certificate in your login keychain
#   2. xcrun notarytool store-credentials swissmarley-notary ...   (stores the notarization credentials in the keychain)
#   3. export NOTARY_PROFILE=swissmarley-notary                    (or APPLE_API_KEY... / APPLE_ID... as in CI)
#
# The build command must produce the .dmg and .zip files in --output-dir and must sign the app itself
# (electron-builder does, using the identity in your keychain and the credentials in the environment).
# This script then signs, notarizes and staples every .dmg and verifies the .dmg and .zip files like Gatekeeper.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
. "$here/lib.sh"

build_cmd=""
output_dir=""
skip_build=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --build-cmd) build_cmd="${2:?--build-cmd needs a command}"; shift 2 ;;
    --output-dir) output_dir="${2:?--output-dir needs a folder}"; shift 2 ;;
    --skip-build) skip_build=1; shift ;;
    *) die "Unknown option $1. Usage: release-local.sh --build-cmd \"<command>\" --output-dir <folder> [--skip-build]" ;;
  esac
done
[[ -n "$output_dir" ]] || die "--output-dir is required."
[[ "$skip_build" -eq 1 || -n "$build_cmd" ]] || die "--build-cmd is required (or --skip-build to only sign and verify)."

require_macos
resolve_identity
info "Signing identity: $(security find-identity -v -p codesigning | grep "$SIGN_IDENTITY" | sed -E 's/^[^"]*"(.*)"$/\1/' | head -n 1)"

has_notary_credentials || die "No notarization credentials. Run: xcrun notarytool store-credentials swissmarley-notary (then export NOTARY_PROFILE=swissmarley-notary), or set APPLE_API_KEY/APPLE_API_KEY_ID/APPLE_API_ISSUER, or APPLE_ID/APPLE_APP_SPECIFIC_PASSWORD/APPLE_TEAM_ID."

# electron-builder reads the keychain profile from these two names.
if [[ -n "${NOTARY_PROFILE:-}" ]]; then export APPLE_KEYCHAIN_PROFILE="$NOTARY_PROFILE"; fi
# An identity must be found; never fall back to an unsigned build.
unset CSC_IDENTITY_AUTO_DISCOVERY || true
# Make electron-builder sign with the identity this script verified (a hash selects it), unless the caller chose one.
if [[ -z "${CSC_NAME:-}" && -z "${CSC_LINK:-}" ]]; then export CSC_NAME="$SIGN_IDENTITY"; fi
if [[ -n "${MACOS_KEYCHAIN_PATH:-}" && -z "${CSC_KEYCHAIN:-}" ]]; then export CSC_KEYCHAIN="$MACOS_KEYCHAIN_PATH"; fi

if [[ "$skip_build" -eq 0 ]]; then
  info "Building: $build_cmd"
  bash -c "$build_cmd"
fi

shopt -s nullglob
dmgs=("$output_dir"/*.dmg)
zips=("$output_dir"/*.zip)
[[ ${#dmgs[@]} -gt 0 || ${#zips[@]} -gt 0 ]] || die "The build produced no .dmg or .zip in '$output_dir'."

if [[ ${#dmgs[@]} -gt 0 ]]; then bash "$here/finalize-dmg.sh" "${dmgs[@]}"; fi
bash "$here/verify.sh" ${dmgs[@]+"${dmgs[@]}"} ${zips[@]+"${zips[@]}"}
info "Done. Everything in '$output_dir' is signed, notarized, stapled and accepted by Gatekeeper."

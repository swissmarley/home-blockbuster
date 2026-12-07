#!/usr/bin/env bash
# Signs a disk image with the Developer ID Application identity, notarizes it and staples the ticket.
#
#   finalize-dmg.sh <Image.dmg> [...]
#
# The app inside the image must already be signed, notarized and stapled (electron-builder does that for the
# Electron apps; notarize.sh does it for the others). Signing and notarizing the image itself lets Gatekeeper
# accept the .dmg too, offline. Stapling rewrites the file, so compute checksums only after this script.
# Uses MACOS_SIGN_IDENTITY (ci-keychain.sh) or the first Developer ID Application identity of the current user.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
. "$here/lib.sh"

[[ $# -gt 0 ]] || die "Usage: finalize-dmg.sh <Image.dmg>..."
require_macos
need codesign
resolve_identity

for dmg in "$@"; do
  [[ "$dmg" == *.dmg && -f "$dmg" ]] || die "'$dmg' is not a .dmg file."
  info "Signing $(basename "$dmg")"
  codesign --force --sign "$SIGN_IDENTITY" ${SIGN_KEYCHAIN_ARGS[@]+"${SIGN_KEYCHAIN_ARGS[@]}"} --timestamp "$dmg"
  codesign --verify --verbose=2 "$dmg"
  bash "$here/notarize.sh" "$dmg"
done

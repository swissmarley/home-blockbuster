#!/usr/bin/env bash
# Prepares and cleans up the code-signing material on a GitHub-hosted macOS runner.
#
#   ci-keychain.sh check     fail (listing the missing secrets) unless a release can be signed and notarized
#   ci-keychain.sh import    import the Developer ID Application certificate into a temporary keychain
#   ci-keychain.sh cleanup   delete that keychain and the temporary files (run it in an `if: always()` step)
#
# Environment (map these from GitHub Secrets; docs/MACOS-SIGNING.md has the table):
#   CSC_LINK                      base64 of the Developer ID Application certificate exported as .p12
#   CSC_KEY_PASSWORD              password of that .p12
#   APPLE_API_KEY, APPLE_API_KEY_ID, APPLE_API_ISSUER     notarization with an App Store Connect API key
#   APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD, APPLE_TEAM_ID  or notarization with an app-specific password
#
# `import` exports, through $GITHUB_ENV, for the next steps of the job:
#   MACOS_SIGN_IDENTITY (SHA-1 of the identity), MACOS_SIGN_IDENTITY_NAME, MACOS_TEAM_ID,
#   MACOS_KEYCHAIN_PATH, MACOS_KEYCHAIN_DIR and, when APPLE_API_KEY was the key's text or base64, APPLE_API_KEY as a file path
#   (electron-builder wants a path). Do not map APPLE_API_KEY again in a later step's `env:`: that would override this one.
# The runner is a throw-away VM; the keychain still gets deleted so that a self-hosted runner stays clean.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
. "$here/lib.sh"

cmd="${1:-}"

missing_secrets() {
  local missing=()
  [[ -n "${CSC_LINK:-}" ]] || missing+=("CSC_LINK")
  [[ -n "${CSC_KEY_PASSWORD:-}" ]] || missing+=("CSC_KEY_PASSWORD")
  if ! has_notary_credentials; then
    missing+=("APPLE_API_KEY + APPLE_API_KEY_ID + APPLE_API_ISSUER  (or  APPLE_ID + APPLE_APP_SPECIFIC_PASSWORD + APPLE_TEAM_ID)")
  fi
  # printf of an empty array is guarded for bash 3.2.
  if [[ ${#missing[@]} -gt 0 ]]; then printf '%s\n' "${missing[@]}"; fi
}

do_check() {
  local missing
  missing="$(missing_secrets)"
  if [[ -n "$missing" ]]; then
    err "Signing and notarization need repository secrets that are not set:"
    while IFS= read -r line; do printf '  - %s\n' "$line" >&2; done <<< "$missing"
    summary "### macOS signing credentials are missing"
    summary ""
    summary "A macOS build that is released must be signed and notarized. Set these repository secrets (see docs/MACOS-SIGNING.md):"
    summary ""
    while IFS= read -r line; do summary "- \`$line\`"; done <<< "$missing"
    exit 1
  fi
  info "Signing and notarization credentials are present."
}

do_import() {
  require_macos
  need security
  need openssl
  [[ -n "${CSC_LINK:-}" ]] || die "CSC_LINK (the base64 .p12 certificate) is empty."
  [[ -n "${CSC_KEY_PASSWORD:-}" ]] || die "CSC_KEY_PASSWORD is empty."

  local dir keychain keychain_password p12 identities line hash name team count
  dir="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/macos-signing.XXXXXX")"
  keychain="$dir/signing.keychain-db"
  keychain_password="$(openssl rand -base64 24)"
  # The password only guards a keychain that is deleted at the end of the job; it never leaves this process.
  printf '::add-mask::%s\n' "$keychain_password"

  # Remember the user's keychain setup so that `cleanup` can restore it on a self-hosted runner.
  security list-keychains -d user | tr -d '"' | sed -e 's/^[[:space:]]*//' > "$dir/keychains.list"
  security default-keychain -d user | tr -d '"' | sed -e 's/^[[:space:]]*//' > "$dir/default.keychain"

  security create-keychain -p "$keychain_password" "$keychain"
  security set-keychain-settings -lut 21600 "$keychain"
  security unlock-keychain -p "$keychain_password" "$keychain"

  p12="$dir/certificate.p12"
  if [[ -f "$CSC_LINK" ]]; then
    cp "$CSC_LINK" "$p12"
  else
    (umask 077 && printf '%s' "$CSC_LINK" | tr -d '[:space:]' | openssl base64 -d -A > "$p12") ||
      die "CSC_LINK is not valid base64. Store the .p12 as base64 on one line (docs/MACOS-SIGNING.md)."
  fi
  [[ -s "$p12" ]] || die "CSC_LINK decoded to an empty file."

  security import "$p12" -k "$keychain" -P "$CSC_KEY_PASSWORD" -f pkcs12 \
    -T /usr/bin/codesign -T /usr/bin/security -T /usr/bin/productsign > /dev/null ||
    die "Could not import the certificate: wrong CSC_KEY_PASSWORD, or CSC_LINK is not a .p12 with its private key."
  rm -f "$p12"
  # Without this, codesign would block on a keychain password prompt that nobody can answer.
  security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$keychain_password" "$keychain" > /dev/null

  # Put the temporary keychain first on the search list and make it the default one.
  # shellcheck disable=SC2046
  security list-keychains -d user -s "$keychain" $(cat "$dir/keychains.list")
  security default-keychain -d user -s "$keychain"

  identities="$(security find-identity -v -p codesigning "$keychain" || true)"
  count="$(printf '%s\n' "$identities" | grep -c 'Developer ID Application' || true)"
  if [[ "$count" -eq 0 ]]; then
    err "The certificate in CSC_LINK has no 'Developer ID Application' identity. Identities found:"
    printf '%s\n' "$identities" >&2
    die "Only a Developer ID Application certificate can sign apps distributed outside the Mac App Store. Apple Development and Mac App Distribution certificates cannot be notarized."
  fi
  if [[ "$count" -gt 1 ]]; then warn "The keychain holds $count Developer ID Application identities; the first one is used."; fi

  line="$(printf '%s\n' "$identities" | grep 'Developer ID Application' | head -n 1)"
  hash="$(printf '%s\n' "$line" | awk '{print $2}')"
  name="$(printf '%s\n' "$line" | sed -E 's/^[^"]*"(.*)"$/\1/')"
  team="$(printf '%s\n' "$name" | sed -nE 's/.*\(([A-Z0-9]{10})\)$/\1/p')"

  # A certificate that is expired (or about to be) fails at the worst moment, so say so now.
  if ! security find-certificate -c "$name" -p "$keychain" | openssl x509 -noout -checkend 0 > /dev/null; then
    die "The Developer ID Application certificate '$name' has expired. Create a new one and update CSC_LINK."
  fi
  if ! security find-certificate -c "$name" -p "$keychain" | openssl x509 -noout -checkend 2592000 > /dev/null; then
    warn "The Developer ID Application certificate '$name' expires within 30 days. Renew it soon (docs/MACOS-SIGNING.md)."
  fi

  # A certificate from another team than the notarization credentials is rejected by Apple much later.
  if [[ -n "${APPLE_TEAM_ID:-}" && -n "$team" && "$APPLE_TEAM_ID" != "$team" ]]; then
    die "The certificate belongs to team $team but APPLE_TEAM_ID is $APPLE_TEAM_ID."
  fi

  export_env MACOS_SIGN_IDENTITY "$hash"
  export_env MACOS_SIGN_IDENTITY_NAME "$name"
  export_env MACOS_TEAM_ID "$team"
  export_env MACOS_KEYCHAIN_PATH "$keychain"
  export_env MACOS_KEYCHAIN_DIR "$dir"

  # electron-builder wants APPLE_API_KEY as a path; the secret holds the file's text or base64.
  if [[ -n "${APPLE_API_KEY:-}" && ! -f "$APPLE_API_KEY" ]]; then
    export_env APPLE_API_KEY "$(api_key_path)"
  fi

  info "Imported the signing identity '$name' into a temporary keychain."
  summary "Signing identity: \`$name\`"
}

do_cleanup() {
  local dir="${MACOS_KEYCHAIN_DIR:-}" keychain="${MACOS_KEYCHAIN_PATH:-}"
  if [[ -z "$keychain" ]]; then
    info "No temporary keychain to remove."
    return 0
  fi
  if [[ -f "$dir/keychains.list" ]]; then
    # shellcheck disable=SC2046
    security list-keychains -d user -s $(cat "$dir/keychains.list") || true
  fi
  if [[ -s "$dir/default.keychain" ]]; then
    security default-keychain -d user -s "$(cat "$dir/default.keychain")" || true
  fi
  security delete-keychain "$keychain" 2> /dev/null || true
  if [[ -n "${APPLE_API_KEY:-}" && -f "${APPLE_API_KEY}" && "$APPLE_API_KEY" == */AuthKey_*.p8 ]]; then rm -f "$APPLE_API_KEY"; fi
  if [[ -n "$dir" && -d "$dir" ]]; then rm -rf "$dir"; fi
  info "Removed the temporary keychain."
}

case "$cmd" in
  check) do_check ;;
  import) do_import ;;
  cleanup) do_cleanup ;;
  *) die "Usage: ci-keychain.sh check|import|cleanup" ;;
esac

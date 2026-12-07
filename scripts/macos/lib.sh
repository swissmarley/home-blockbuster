#!/usr/bin/env bash
# Shared helpers for the macOS release kit. Source this file; do not execute it.
#
# Written for bash 3.2 (the /bin/bash of every Mac and of the GitHub macOS runners): no mapfile, no
# associative arrays, and arrays are expanded with ${arr[@]+"${arr[@]}"} so that `set -u` is safe.
# shellcheck shell=bash
# shellcheck disable=SC2034  # SIGN_IDENTITY, SIGN_KEYCHAIN_ARGS and NOTARY_ARGS are read by the scripts that source this file

log() { printf '%s\n' "$*"; }
info() { printf '• %s\n' "$*"; }

warn() {
  if [[ -n "${GITHUB_ACTIONS:-}" ]]; then printf '::warning::%s\n' "$*"; else printf 'warning: %s\n' "$*" >&2; fi
}

err() {
  if [[ -n "${GITHUB_ACTIONS:-}" ]]; then printf '::error::%s\n' "$*"; else printf 'error: %s\n' "$*" >&2; fi
}

die() {
  err "$*"
  exit 1
}

# KIT_ALLOW_NON_MACOS=1 exists only for the test suite, which runs the scripts against stub tools on Linux.
require_macos() {
  if [[ "$(uname -s)" != Darwin && -z "${KIT_ALLOW_NON_MACOS:-}" ]]; then
    die "This step needs macOS: it uses codesign, notarytool, stapler and spctl."
  fi
}

need() {
  command -v "$1" > /dev/null 2>&1 || die "'$1' is required but was not found."
}

# Appends KEY=VALUE to the GitHub Actions environment file when running in Actions; prints it otherwise.
export_env() {
  local key="$1" value="$2"
  if [[ -n "${GITHUB_ENV:-}" ]]; then
    printf '%s=%s\n' "$key" "$value" >> "$GITHUB_ENV"
  fi
  export "$key=$value"
}

# Writes a block of Markdown to the job summary (no-op outside GitHub Actions).
summary() {
  if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then printf '%s\n' "$*" >> "$GITHUB_STEP_SUMMARY"; fi
}

# ---------------------------------------------------------------------------------------------------------
# Code-signing identity
# ---------------------------------------------------------------------------------------------------------

# Prints the SHA-1 of the first "Developer ID Application" identity on the keychain search list. Returns 1 when
# there is none (an Apple Development or Mac Developer certificate does not count).
detect_identity() {
  local line
  line="$(security find-identity -v -p codesigning 2> /dev/null | grep 'Developer ID Application' | head -n 1)"
  [[ -n "$line" ]] || return 1
  printf '%s\n' "$line" | awk '{print $2}'
}

# Resolves the identity used for signing: MACOS_SIGN_IDENTITY (set by ci-keychain.sh) or the first Developer ID
# Application identity of the current user. Sets SIGN_IDENTITY and SIGN_KEYCHAIN_ARGS.
resolve_identity() {
  SIGN_KEYCHAIN_ARGS=()
  if [[ -n "${MACOS_SIGN_IDENTITY:-}" ]]; then
    SIGN_IDENTITY="$MACOS_SIGN_IDENTITY"
    if [[ -n "${MACOS_KEYCHAIN_PATH:-}" ]]; then SIGN_KEYCHAIN_ARGS=(--keychain "$MACOS_KEYCHAIN_PATH"); fi
    return 0
  fi
  SIGN_IDENTITY="$(detect_identity)" || die "No 'Developer ID Application' identity found in your keychains. See docs/MACOS-SIGNING.md (one-time setup)."
}

# ---------------------------------------------------------------------------------------------------------
# Notarization credentials
# ---------------------------------------------------------------------------------------------------------

# Returns the path of the App Store Connect API key (.p8). APPLE_API_KEY is a file path, the text of the file, or
# its base64 (the forms a GitHub secret can hold); the last two are written to a private temporary file.
api_key_path() {
  local target
  if [[ -f "${APPLE_API_KEY:-}" ]]; then
    printf '%s\n' "$APPLE_API_KEY"
    return 0
  fi
  target="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/AuthKey_${APPLE_API_KEY_ID:-key}.p8"
  (
    umask 077
    if [[ "$APPLE_API_KEY" == *"BEGIN PRIVATE KEY"* ]]; then
      printf '%s\n' "$APPLE_API_KEY" > "$target"
    else
      printf '%s' "$APPLE_API_KEY" | tr -d '[:space:]' | openssl base64 -d -A > "$target"
    fi
  ) || die "APPLE_API_KEY is neither a file, nor a .p8 text, nor valid base64."
  grep -q 'BEGIN PRIVATE KEY' "$target" || die "APPLE_API_KEY does not contain a .p8 private key."
  printf '%s\n' "$target"
}

# Fills NOTARY_ARGS with the credential arguments of `xcrun notarytool`, from the first complete set of:
#   NOTARY_PROFILE                                       a profile saved with `xcrun notarytool store-credentials`
#   APPLE_API_KEY + APPLE_API_KEY_ID + APPLE_API_ISSUER  App Store Connect API key (recommended for CI)
#   APPLE_ID + APPLE_APP_SPECIFIC_PASSWORD + APPLE_TEAM_ID
# Returns 1 when none is complete.
notary_setup() {
  NOTARY_ARGS=()
  if [[ -n "${NOTARY_PROFILE:-}" ]]; then
    NOTARY_ARGS=(--keychain-profile "$NOTARY_PROFILE")
  elif [[ -n "${APPLE_API_KEY:-}" && -n "${APPLE_API_KEY_ID:-}" && -n "${APPLE_API_ISSUER:-}" ]]; then
    NOTARY_ARGS=(--key "$(api_key_path)" --key-id "$APPLE_API_KEY_ID" --issuer "$APPLE_API_ISSUER")
  elif [[ -n "${APPLE_ID:-}" && -n "${APPLE_APP_SPECIFIC_PASSWORD:-}" && -n "${APPLE_TEAM_ID:-}" ]]; then
    NOTARY_ARGS=(--apple-id "$APPLE_ID" --password "$APPLE_APP_SPECIFIC_PASSWORD" --team-id "$APPLE_TEAM_ID")
  else
    return 1
  fi
}

has_notary_credentials() {
  [[ -n "${NOTARY_PROFILE:-}" ]] && return 0
  [[ -n "${APPLE_API_KEY:-}" && -n "${APPLE_API_KEY_ID:-}" && -n "${APPLE_API_ISSUER:-}" ]] && return 0
  [[ -n "${APPLE_ID:-}" && -n "${APPLE_APP_SPECIFIC_PASSWORD:-}" && -n "${APPLE_TEAM_ID:-}" ]] && return 0
  return 1
}

# Runs a command up to N times, sleeping between attempts. Usage: retry <attempts> <sleep-seconds> <command...>
retry() {
  local attempts="$1" delay="$2" n=1
  shift 2
  until "$@"; do
    if [[ "$n" -ge "$attempts" ]]; then return 1; fi
    warn "Attempt $n of $attempts failed: $*. Retrying in ${delay}s."
    sleep "$delay"
    n=$((n + 1))
  done
}

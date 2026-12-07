# macOS signing and notarization

Every macOS build of this app is signed with a **Developer ID Application** certificate, uses the
**hardened runtime**, is **notarized** by Apple and has the notarization ticket **stapled**. A Mac that
downloads the app from [Swissmarley Store](https://swissmarley-store.vercel.app) opens it with no
warning and no detour through System Settings → Privacy & Security.

The scripts in `scripts/macos/` are a vendored copy of the shared kit in
[swissmarley-store](https://github.com/swissmarley/swissmarley-store/tree/main/tools/macos-release-kit).
Do not edit them here: change the kit and run its `install.sh` for this repository.

## What runs where

| Step                                                   | Local (your Mac)               | CI (GitHub Actions, `macos-*` runner)        |
| ------------------------------------------------------ | ------------------------------ | -------------------------------------------- |
| Certificate                                            | login keychain                 | temporary keychain from `CSC_LINK`           |
| Sign the app (hardened runtime, timestamp)             | the packager, or `sign-app.sh` | the packager, or `sign-app.sh`               |
| Notarize and staple the app                            | the packager, or `notarize.sh` | the packager, or `notarize.sh`               |
| Sign, notarize and staple the `.dmg`                   | `finalize-dmg.sh`              | `finalize-dmg.sh`                            |
| Verify like Gatekeeper (`verify.sh`)                   | `release-local.sh`             | the release workflow, before publishing      |
| Checksums (`SHA256SUMS`) of the **finished** files     | after `finalize-dmg.sh`        | after `finalize-dmg.sh`                      |
| Verify the published files as a visitor downloads them | -                              | `.github/workflows/verify-macos-release.yml` |

Stapling rewrites the `.dmg`, so the checksum of a disk image is only final after `finalize-dmg.sh`.
The store compares each downloaded file with `SHA256SUMS`; a checksum taken before stapling would not match.

A provisioning profile is **not** needed: it is only required for restricted entitlements (iCloud,
push notifications, Sign in with Apple, ...) that this app does not use. If that changes, embed the
profile in the app before signing and add it to the entitlements review.

## One-time setup

### 1. The certificate

You need a paid Apple Developer Program membership (Account Holder or Admin role to create the
certificate).

1. Keychain Access → Certificate Assistant → **Request a Certificate From a Certificate Authority**
   → save to disk (this creates the private key in your login keychain).
2. [developer.apple.com → Certificates](https://developer.apple.com/account/resources/certificates/list)
   → **+** → **Developer ID Application** → upload the request → download the `.cer` and double-click it.
3. In Keychain Access → My Certificates, select **Developer ID Application: Your Name (TEAMID)**
   (with its private key below it) → File → Export Items → `.p12`, with a strong password.

`security find-identity -v -p codesigning` must now list a `Developer ID Application` identity.
Apple Development and Mac Developer certificates are **not** accepted for distribution.

### 2. The notarization credentials

Pick one. The App Store Connect API key is the recommended one for CI: it is not tied to a person's
password and can be revoked on its own.

- **API key** (recommended): [App Store Connect → Users and Access → Integrations → Team Keys](https://appstoreconnect.apple.com/access/integrations/api)
  → generate a key with the **Developer** role → download `AuthKey_XXXXXXXXXX.p8` (Apple lets you
  download it once) and note the **Key ID** and the **Issuer ID**.
- **Apple ID**: your Apple ID, an [app-specific password](https://account.apple.com) and your 10
  character Team ID.

### 3. The GitHub secrets

Secrets are per repository (a personal account has no organization-wide secrets). The helper in the
store repository sets them in all app repositories without the values ever being printed:

```bash
tools/macos-release-kit/setup-secrets.sh --p12 ~/Developer-ID.p12 \
  --api-key ~/AuthKey_XXXXXXXXXX.p8 --key-id XXXXXXXXXX --issuer 00000000-0000-0000-0000-000000000000 \
  swissmarley/conductor swissmarley/agentstudio swissmarley/home-blockbuster swissmarley/geniustransfer
```

| Secret                        | Content                                                       |
| ----------------------------- | ------------------------------------------------------------- |
| `CSC_LINK`                    | the `.p12` file, base64 encoded                               |
| `CSC_KEY_PASSWORD`            | the password of that `.p12`                                   |
| `APPLE_API_KEY`               | the `.p8` file (its text, or base64 of it)                    |
| `APPLE_API_KEY_ID`            | the Key ID of the API key                                     |
| `APPLE_API_ISSUER`            | the Issuer ID of the API key                                  |
| `APPLE_ID`                    | alternative to the API key: your Apple ID                     |
| `APPLE_APP_SPECIFIC_PASSWORD` | alternative to the API key: the app-specific password         |
| `APPLE_TEAM_ID`               | the Team ID (also used to check that the certificate matches) |

Run the helper with `--check` to list which secrets each repository has. Secrets are never exposed to
pull requests from forks, and release builds fail early, naming the missing secrets, instead of
publishing an unsigned app.

## Releasing

Push a tag `v<version>` (or run the release workflow by hand). The workflow imports the certificate
into a temporary keychain, builds, signs, notarizes, staples, verifies with `verify.sh`, writes the
checksums and publishes the GitHub release, which the store picks up. The keychain is deleted at the
end of the job, whatever the outcome.

Locally, with the certificate in your keychain and the credentials stored once with
`xcrun notarytool store-credentials swissmarley-notary` (or the same environment variables as CI):

```bash
export NOTARY_PROFILE=swissmarley-notary
scripts/macos/release-local.sh --build-cmd "<the build command of this repo>" --output-dir <where the .dmg and .zip land>
```

## Checking an app by hand

```bash
scripts/macos/verify.sh path/to/App.dmg path/to/App-mac.zip
# or the individual commands it runs:
codesign --verify --deep --strict --verbose=2 App.app
codesign -dvv App.app 2>&1 | grep -E 'Authority|flags|Timestamp|TeamIdentifier'   # flags=0x10000(runtime)
xcrun stapler validate App.app
spctl --assess --type execute --verbose=4 App.app                                 # source=Notarized Developer ID
```

## Troubleshooting

| Symptom                                    | Cause and fix                                                                                                                                       |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `No Developer ID Application identity`     | The `.p12` holds an Apple Development certificate, or no private key. Export again from My Certificates.                                            |
| `MAC verification failed` when importing   | `CSC_KEY_PASSWORD` is wrong, or `CSC_LINK` is not base64 of the `.p12`.                                                                             |
| Notarization `Invalid`                     | `notarytool log` (printed by the scripts) names the file: usually a nested binary without the hardened runtime or a timestamp, or `get-task-allow`. |
| `The signature of the binary is invalid`   | Something was modified after signing. Sign last, and do not repack the app afterwards.                                                              |
| `spctl`: `source=Unnotarized Developer ID` | Signed but not notarized, or the ticket was lost. Run `notarize.sh` and check the credentials.                                                      |
| `stapler`: `Record not found`              | Apple's ticket is not yet published. The scripts retry; if it persists, wait a minute and run again.                                                |
| Store shows a checksum mismatch            | `SHA256SUMS` was computed before stapling. Compute it after `finalize-dmg.sh`.                                                                      |
| Certificate expired                        | Developer ID certificates last 5 years. Create a new one (step 1), replace `CSC_LINK` and `CSC_KEY_PASSWORD`. Already notarized apps keep working.  |

## Security notes

- Only secrets hold credentials; nothing sensitive is written to the repository or the logs. The API
  key file is created with mode 600 in the runner's temporary folder and deleted with the keychain.
- The `.p12` and the `.p8` stay out of the repository (`.gitignore`). Keep a backup of the `.p12` in a
  password manager: the private key cannot be recovered from Apple.
- Only workflows of this repository on protected refs and tags should have access to the secrets.
  Prefer a GitHub **environment** named `release` with required reviewers if more people get write access.
- Rotate the API key from App Store Connect (revoke the old key) and run the helper again.

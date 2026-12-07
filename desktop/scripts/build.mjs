// Builds the desktop installers for one platform and architecture.
//
//   npm run dist                       this computer's platform and architecture
//   npm run dist -- --mac --arm64      macOS on Apple silicon (.dmg and .zip)
//   npm run dist -- --mac --x64        macOS on Intel
//   npm run dist -- --win --x64        Windows (.exe installer)
//   npm run dist -- --linux --x64      Linux (.AppImage and .deb), also --arm64
//   add --skip-web-build to reuse an existing ../dist, --dir for an unpacked app only
//
// Installers are written to desktop/release. Code signing is picked up from the usual
// electron-builder environment variables (CSC_NAME/CSC_KEYCHAIN or CSC_LINK, APPLE_API_KEY…, APPLE_ID…);
// without them the macOS app is signed ad hoc and the Windows installer is unsigned. Release builds of
// the macOS app go through .github/workflows/desktop.yml or scripts/macos/release-local.sh,
// which sign, notarize, staple and verify them (docs/MACOS-SIGNING.md).
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Arch, Platform, build } from 'electron-builder';
import { stageFfmpeg, stageServer } from './stage.mjs';

const desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(desktopDir, '..');
const has = (flag) => process.argv.includes(`--${flag}`);

const platform = has('mac') ? 'darwin' : has('win') ? 'win32' : has('linux') ? 'linux' : process.platform;
const arch = has('arm64') ? 'arm64' : has('x64') ? 'x64' : process.arch;

if (!has('skip-web-build')) {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  execFileSync(npm, ['run', 'build'], { cwd: repoRoot, stdio: 'inherit', shell: process.platform === 'win32' });
}
await stageServer();
await stageFfmpeg(platform, arch);

const targetPlatform = { darwin: Platform.MAC, win32: Platform.WINDOWS, linux: Platform.LINUX }[platform];
const targets = has('dir') ? ['dir'] : undefined;

await build({
  projectDir: desktopDir,
  config: createRequire(import.meta.url)('../electron-builder.config.cjs'),
  targets: targetPlatform.createTarget(targets, Arch[arch]),
  publish: 'never',
});

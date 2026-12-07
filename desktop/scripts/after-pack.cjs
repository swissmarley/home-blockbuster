// Runs after electron-builder has laid out the app, before it is signed and packed into installers.
const { execFileSync } = require('node:child_process');
const { cpSync, existsSync } = require('node:fs');
const path = require('node:path');

exports.default = async function afterPack(context) {
  const isMac = context.electronPlatformName === 'darwin';
  const appBundle = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  const resources = isMac ? path.join(appBundle, 'Contents', 'Resources') : path.join(context.appOutDir, 'resources');

  // 1. The server's dependencies. electron-builder never copies node_modules folders from
  //    "extraResources", so they are added here.
  const from = path.join(__dirname, '..', '.stage', 'server', 'node_modules');
  const to = path.join(resources, 'server', 'node_modules');
  if (!existsSync(from)) throw new Error('Server dependencies missing: run the build through "npm run dist".');
  cpSync(from, to, { recursive: true });
  console.log(`  • copied server dependencies to ${path.relative(context.appOutDir, to)}`);

  // 2. macOS without a Developer ID certificate: sign ad hoc. Apple silicon refuses to run unsigned
  //    code at all, and an ad-hoc signature is enough for "Open Anyway" in System Settings. With a
  //    certificate (CSC_LINK / CSC_NAME, the latter set by the release workflow and release-local.sh),
  //    electron-builder signs the app after this hook.
  if (isMac && !process.env.CSC_LINK && !process.env.CSC_NAME) {
    console.log(`  • no signing certificate: signing ${path.basename(appBundle)} ad hoc`);
    execFileSync('codesign', ['--force', '--deep', '--sign', '-', appBundle], { stdio: 'inherit' });
  }
};

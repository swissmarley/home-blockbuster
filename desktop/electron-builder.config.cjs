// Packaging for the desktop app. Use `npm run dist` (scripts/build.mjs): it stages the server and
// ffmpeg in .stage before electron-builder runs.
const notarize = Boolean(process.env.APPLE_ID && process.env.APPLE_APP_SPECIFIC_PASSWORD && process.env.APPLE_TEAM_ID);

/** @type {import('electron-builder').Configuration} */
module.exports = {
  appId: 'com.swissmarley.homeblockbuster.desktop',
  productName: 'Home Blockbuster',
  copyright: 'Copyright © swissmarley',
  artifactName: 'HomeBlockbuster-${version}-${os}-${arch}.${ext}',
  directories: { output: 'release', buildResources: 'build' },
  // Installers are attached to GitHub Releases by the workflow; no auto-update feed.
  publish: null,
  files: ['package.json', 'src/**', 'assets/**'],
  extraResources: [
    // The server's node_modules is added by scripts/after-pack.cjs: electron-builder always leaves
    // node_modules folders out of extra resources.
    { from: '.stage/server', to: 'server' },
    { from: '.stage/ffmpeg/${platform}-${arch}', to: 'ffmpeg' },
  ],
  asar: true,
  electronLanguages: ['en', 'en-US', 'en-GB', 'de', 'fr', 'it', 'es'],
  afterPack: 'scripts/after-pack.cjs',

  mac: {
    icon: 'build/icon-mac.png',
    category: 'public.app-category.entertainment',
    target: ['dmg', 'zip'],
    hardenedRuntime: true,
    entitlements: 'build/entitlements.mac.plist',
    entitlementsInherit: 'build/entitlements.mac.plist',
    notarize,
    extendInfo: {
      NSLocalNetworkUsageDescription: 'Home Blockbuster serves your movies and shows to phones, tablets and TVs on your network.',
    },
  },
  dmg: { title: 'Home Blockbuster ${version}' },

  win: { icon: 'build/icon.png', target: ['nsis'] },
  nsis: {
    oneClick: false,
    perMachine: false,
    allowToChangeInstallationDirectory: true,
    shortcutName: 'Home Blockbuster',
    deleteAppDataOnUninstall: false,
  },

  linux: {
    icon: 'build/icon.png',
    executableName: 'home-blockbuster',
    syncDesktopName: true,
    category: 'AudioVideo',
    synopsis: 'Netflix-style streaming for the movies and shows you own',
    target: ['AppImage', 'deb'],
    maintainer: 'swissmarley',
  },
  deb: { depends: ['libnotify4', 'libxtst6', 'libnss3', 'libayatana-appindicator3-1'] },
};

// Home Blockbuster desktop app: runs the media server in the background, shows the web app in a
// window, and lives in the tray (menu bar on macOS) so phones, tablets and TVs keep working while the
// window is closed.
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BrowserWindow,
  Menu,
  Notification,
  Tray,
  app,
  clipboard,
  dialog,
  ipcMain,
  nativeImage,
  powerSaveBlocker,
  screen,
  session,
  shell,
} from 'electron';
import { isOpenAtLoginEnabled, launchedAtLogin, setOpenAtLogin } from './autostart.js';
import { ServerController } from './server.js';
import { SettingsStore } from './settings.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const assetsDir = path.join(here, '..', 'assets');
const isMac = process.platform === 'darwin';
const isWindows = process.platform === 'win32';

app.setName('Home Blockbuster');
if (isWindows) app.setAppUserModelId('com.swissmarley.homeblockbuster');

// One copy at a time: a second launch (e.g. from the Start menu while the app sits in the tray)
// just brings the window back.
if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

/** The server and ffmpeg are copied next to the app by electron-builder ("extraResources"). */
const resourcesDir = app.isPackaged ? process.resourcesPath : null;
const repoRoot = path.resolve(here, '..', '..');

const serverEntry = resourcesDir
  ? path.join(resourcesDir, 'server', 'dist', 'server', 'index.js')
  : path.join(repoRoot, 'dist', 'server', 'index.js');

function bundledFfmpeg() {
  const dir = resourcesDir
    ? path.join(resourcesDir, 'ffmpeg')
    : path.join(here, '..', '.stage', 'ffmpeg', `${process.platform}-${process.arch}`);
  const exe = (name) => path.join(dir, isWindows ? `${name}.exe` : name);
  return existsSync(exe('ffmpeg')) ? { ffmpeg: exe('ffmpeg'), ffprobe: existsSync(exe('ffprobe')) ? exe('ffprobe') : null } : null;
}

const settings = new SettingsStore(path.join(app.getPath('userData'), 'desktop.json'));
const defaultDataDir = () => path.join(app.getPath('userData'), 'data');
const dataDir = () => settings.get().dataDir || defaultDataDir();
const logFile = () => path.join(app.getPath('logs'), 'server.log');

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

function serverEnv() {
  const s = settings.get();
  const env = { ...process.env };
  // Values this app decides; a stray variable from the user's shell must not change them.
  for (const key of ['PORT', 'HOST', 'DATA_DIR', 'WEB_DIR', 'FFMPEG_PATH', 'FFPROBE_PATH', 'ELECTRON_RUN_AS_NODE']) delete env[key];
  Object.assign(env, {
    NODE_ENV: 'production',
    PORT: String(s.port),
    HOST: s.allowNetwork ? '0.0.0.0' : '127.0.0.1',
    DATA_DIR: dataDir(),
    HB_DESKTOP: '1',
  });
  if (s.ffmpegMode === 'custom') {
    env.FFMPEG_PATH = s.ffmpegPath;
  } else if (s.ffmpegMode === 'bundled') {
    const bundled = bundledFfmpeg();
    if (bundled) {
      env.FFMPEG_PATH = bundled.ffmpeg;
      if (bundled.ffprobe) env.FFPROBE_PATH = bundled.ffprobe;
    }
  }
  // "system": the server looks on the PATH and in the usual install folders (Homebrew, C:\ffmpeg…).
  return env;
}

const server = new ServerController({ entry: serverEntry, logFile: logFile(), env: serverEnv });
const localUrl = () => `http://127.0.0.1:${server.port ?? settings.get().port}/`;

function lanAddresses() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    // Virtual adapters (Docker, VirtualBox, WSL…) are not reachable from a phone.
    if (/^(docker|br-|veth|virbr|vboxnet|vmnet|utun|llw|awdl)/i.test(name) || /vEthernet|VirtualBox|VMware/i.test(name)) continue;
    for (const addr of list ?? []) {
      if (addr.family === 'IPv4' && !addr.internal && !addr.address.startsWith('169.254.')) out.push(addr.address);
    }
  }
  return [...new Set(out)];
}

const networkUrls = () => (settings.get().allowNetwork ? lanAddresses().map((ip) => `http://${ip}:${server.port ?? settings.get().port}`) : []);

// Keep the computer awake while someone is watching (on this computer or another device).
let sleepBlocker = null;
server.on('activity', ({ playing }) => {
  if (playing && sleepBlocker === null) sleepBlocker = powerSaveBlocker.start('prevent-app-suspension');
  if (!playing && sleepBlocker !== null) {
    powerSaveBlocker.stop(sleepBlocker);
    sleepBlocker = null;
  }
});

let errorDialogOpen = false;
server.on('state', (state, detail) => {
  updateTray();
  const shown = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
  if (state === 'starting' && shown && isServerUrl(shown.webContents.getURL())) {
    void shown.loadFile(path.join(here, 'loading.html'), { query: { state: 'starting' } });
  }
  if (state === 'running') {
    const win = mainWindow;
    if (win && !win.isDestroyed() && !win.webContents.getURL().startsWith(localUrl())) void win.loadURL(localUrl());
  }
  if (state === 'error') {
    if (mainWindow && !mainWindow.isDestroyed()) void mainWindow.loadFile(path.join(here, 'loading.html'), { query: { state: 'error' } });
    void showServerError(detail);
  }
});

async function showServerError(detail) {
  if (errorDialogOpen || quitting) return;
  errorDialogOpen = true;
  const port = detail?.port ?? settings.get().port;
  let message = 'The Home Blockbuster server could not start.';
  let extra = detail?.message ?? '';
  if (detail?.code === 'EADDRINUSE') {
    message = `Port ${port} is already in use.`;
    extra =
      'Another program is using it — possibly Home Blockbuster running in Docker, or a second copy of the server. ' +
      'Stop the other server, or choose another port in Settings.';
  } else if (detail?.code === 'EACCES') {
    message = `Not allowed to use port ${port}.`;
    extra = 'Ports below 1024 need administrator rights. Choose another port in Settings.';
  }
  const { response } = await dialog.showMessageBox({
    type: 'error',
    title: 'Home Blockbuster',
    message,
    detail: extra,
    buttons: ['Open Settings…', 'Try Again', 'Show Log', 'Quit'],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  });
  errorDialogOpen = false;
  if (response === 0) openSettings();
  else if (response === 1) void server.restart();
  else if (response === 2) void shell.openPath(logFile());
  else app.quit();
}

// ---------------------------------------------------------------------------
// Main window
// ---------------------------------------------------------------------------

/** @type {BrowserWindow | null} */
let mainWindow = null;
let quitting = false;

const isServerUrl = (url) => url.startsWith(localUrl());

function openExternal(url) {
  try {
    const { protocol } = new URL(url);
    if (protocol === 'http:' || protocol === 'https:' || protocol === 'mailto:') void shell.openExternal(url);
  } catch {
    // ignore malformed URLs
  }
}

function restoreBounds() {
  const saved = settings.get().windowBounds;
  if (!saved) return { width: 1280, height: 800 };
  // Only reuse the position if it is still on a connected display.
  const visible = screen.getAllDisplays().some(({ workArea: a }) =>
    saved.x < a.x + a.width && saved.x + saved.width > a.x && saved.y < a.y + a.height && saved.y + saved.height > a.y,
  );
  return visible ? saved : { width: saved.width, height: saved.height };
}

function createMainWindow() {
  const bounds = restoreBounds();
  const win = new BrowserWindow({
    ...bounds,
    minWidth: 800,
    minHeight: 500,
    show: false,
    title: 'Home Blockbuster',
    backgroundColor: '#141414',
    autoHideMenuBar: true,
    icon: isMac ? undefined : path.join(assetsDir, 'icon.png'),
    webPreferences: {
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });
  if (bounds.maximized) win.maximize();

  win.webContents.setWindowOpenHandler(({ url }) => {
    openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    if (!isServerUrl(url) && !url.startsWith('file:')) {
      event.preventDefault();
      openExternal(url);
    }
  });

  let saveTimer = null;
  const saveBounds = () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      if (win.isDestroyed() || win.isMinimized() || win.isFullScreen()) return;
      settings.update({ windowBounds: { ...win.getNormalBounds(), maximized: win.isMaximized() } });
    }, 500);
  };
  win.on('resize', saveBounds);
  win.on('move', saveBounds);

  // Closing the window keeps the server running; quit from the tray / menu bar icon.
  win.on('close', (event) => {
    if (quitting) return;
    event.preventDefault();
    if (win.isFullScreen()) {
      win.once('leave-full-screen', () => win.hide());
      win.setFullScreen(false);
    } else {
      win.hide();
    }
    if (isMac) app.dock?.hide();
    showBackgroundNotice();
  });
  // Windows log off / shut down: save the library before the process is killed.
  win.on('session-end', () => void server.stop());
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null;
  });
  win.once('ready-to-show', () => win.show());

  if (server.state === 'running') void win.loadURL(localUrl());
  else void win.loadFile(path.join(here, 'loading.html'), { query: { state: server.state === 'error' ? 'error' : 'starting' } });
  return win;
}

function showMainWindow() {
  if (isMac) void app.dock?.show();
  if (!mainWindow || mainWindow.isDestroyed()) {
    mainWindow = createMainWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function showBackgroundNotice() {
  if (settings.get().backgroundNoticeShown || !Notification.isSupported()) return;
  settings.update({ backgroundNoticeShown: true });
  const where = isMac ? 'menu bar' : 'system tray';
  new Notification({
    title: 'Home Blockbuster is still running',
    body: `Your phones, tablets and TVs can keep watching. Use the icon in the ${where} to open it again or to quit.`,
    silent: true,
  }).show();
}

// ---------------------------------------------------------------------------
// Settings window
// ---------------------------------------------------------------------------

/** @type {BrowserWindow | null} */
let settingsWindow = null;

function openSettings() {
  if (isMac) void app.dock?.show();
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    settingsWindow.show();
    settingsWindow.focus();
    return;
  }
  settingsWindow = new BrowserWindow({
    width: 560,
    height: 720,
    minWidth: 460,
    minHeight: 480,
    title: 'Home Blockbuster Settings',
    backgroundColor: '#181818',
    autoHideMenuBar: true,
    show: false,
    icon: isMac ? undefined : path.join(assetsDir, 'icon.png'),
    webPreferences: {
      preload: path.join(here, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  settingsWindow.webContents.setWindowOpenHandler(({ url }) => {
    openExternal(url);
    return { action: 'deny' };
  });
  settingsWindow.webContents.on('will-navigate', (event) => event.preventDefault());
  settingsWindow.once('ready-to-show', () => settingsWindow?.show());
  settingsWindow.on('closed', () => {
    settingsWindow = null;
    if (isMac && !mainWindow?.isVisible()) app.dock?.hide();
  });
  void settingsWindow.loadFile(path.join(here, 'settings.html'));
}

const SERVER_KEYS = ['port', 'allowNetwork', 'dataDir', 'ffmpegMode', 'ffmpegPath'];
const EDITABLE_KEYS = [...SERVER_KEYS, 'openAtLogin', 'showWindowOnStart'];

function desktopInfo() {
  return {
    settings: settings.get(),
    appVersion: app.getVersion(),
    serverVersion: server.version,
    serverState: server.state,
    defaultDataDir: defaultDataDir(),
    dataDir: dataDir(),
    logFile: logFile(),
    bundledFfmpeg: Boolean(bundledFfmpeg()),
    localUrl: localUrl(),
    networkUrls: networkUrls(),
    platform: process.platform,
  };
}

function registerIpc() {
  const fromSettings = (event) => settingsWindow && event.sender === settingsWindow.webContents;
  const handle = (channel, fn) =>
    ipcMain.handle(channel, (event, ...args) => {
      if (!fromSettings(event)) throw new Error('Not allowed');
      return fn(...args);
    });

  handle('desktop:get', () => desktopInfo());

  handle('desktop:save', async (patch) => {
    const clean = {};
    for (const key of EDITABLE_KEYS) if (patch && key in patch) clean[key] = patch[key];
    if (typeof clean.dataDir === 'string' && clean.dataDir.trim() && !path.isAbsolute(clean.dataDir.trim())) {
      return { ok: false, error: 'The data folder must be a full path.' };
    }
    if (clean.ffmpegMode === 'custom' && !(typeof clean.ffmpegPath === 'string' && existsSync(clean.ffmpegPath.trim()))) {
      return { ok: false, error: 'Choose the ffmpeg program to use.' };
    }
    const port = Number(clean.port);
    if ('port' in clean && !(Number.isInteger(port) && port >= 1 && port <= 65535)) {
      return { ok: false, error: 'The port must be a number between 1 and 65535.' };
    }
    const changed = settings.update(clean);
    if (changed.includes('openAtLogin')) await setOpenAtLogin(settings.get().openAtLogin).catch(() => undefined);
    const restart = changed.some((k) => SERVER_KEYS.includes(k));
    if (restart) void server.restart();
    updateTray();
    return { ok: true, restarted: restart, info: desktopInfo() };
  });

  handle('desktop:choose-folder', async (current) => {
    const { canceled, filePaths } = await dialog.showOpenDialog(settingsWindow, {
      title: 'Choose the data folder',
      defaultPath: typeof current === 'string' && current ? current : dataDir(),
      properties: ['openDirectory', 'createDirectory'],
    });
    return canceled ? null : filePaths[0];
  });

  handle('desktop:choose-ffmpeg', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(settingsWindow, {
      title: 'Choose ffmpeg',
      properties: ['openFile'],
      filters: isWindows ? [{ name: 'Programs', extensions: ['exe'] }] : [],
    });
    return canceled ? null : filePaths[0];
  });

  handle('desktop:open', (what) => {
    if (what === 'data') return shell.openPath(dataDir());
    if (what === 'log') return shell.openPath(logFile());
    if (what === 'app') return void showMainWindow();
    return undefined;
  });

  handle('desktop:copy', (text) => {
    if (typeof text === 'string' && text.length < 500) clipboard.writeText(text);
  });

  handle('desktop:close', () => settingsWindow?.close());
}

// ---------------------------------------------------------------------------
// Tray / menu bar icon and app menu
// ---------------------------------------------------------------------------

/** @type {Tray | null} */
let tray = null;

function trayImage() {
  if (isMac) {
    const img = nativeImage.createFromPath(path.join(assetsDir, 'trayTemplate.png'));
    img.setTemplateImage(true);
    return img;
  }
  return nativeImage.createFromPath(path.join(assetsDir, isWindows ? 'tray.ico' : 'tray.png'));
}

function statusLabel() {
  switch (server.state) {
    case 'running':
      return `Server running on port ${server.port}`;
    case 'starting':
      return 'Server starting…';
    case 'error':
      return 'Server stopped — see the log';
    default:
      return 'Server stopped';
  }
}

function trayMenu() {
  const urls = server.state === 'running' ? networkUrls() : [];
  /** @type {Electron.MenuItemConstructorOptions[]} */
  const items = [
    { label: statusLabel(), enabled: false },
    { type: 'separator' },
    { label: 'Open Home Blockbuster', click: showMainWindow },
    { label: 'Open in Browser', enabled: server.state === 'running', click: () => openExternal(localUrl()) },
    { type: 'separator' },
  ];
  if (!settings.get().allowNetwork) {
    items.push({ label: 'Only this computer can connect', enabled: false });
  } else if (urls.length) {
    items.push({ label: 'Phones, tablets and TVs connect to:', enabled: false });
    for (const url of urls) items.push({ label: `${url}  (click to copy)`, click: () => clipboard.writeText(url) });
  } else if (server.state === 'running') {
    items.push({ label: 'Not connected to a network', enabled: false });
  }
  items.push(
    { type: 'separator' },
    {
      label: 'Start at Login',
      type: 'checkbox',
      checked: settings.get().openAtLogin,
      enabled: app.isPackaged,
      click: (item) => {
        settings.update({ openAtLogin: item.checked });
        void setOpenAtLogin(item.checked);
      },
    },
    { label: isMac ? 'Settings…' : 'Settings', click: openSettings },
    { label: 'Show Server Log', click: () => void shell.openPath(logFile()) },
    { label: 'Restart Server', enabled: server.state !== 'starting', click: () => void server.restart() },
    { type: 'separator' },
    { label: 'Quit Home Blockbuster', click: () => app.quit() },
  );
  return Menu.buildFromTemplate(items);
}

function updateTray() {
  if (!tray || tray.isDestroyed()) return;
  tray.setContextMenu(trayMenu());
  tray.setToolTip(`Home Blockbuster — ${statusLabel()}`);
}

function createTray() {
  tray = new Tray(trayImage());
  updateTray();
  // Windows: a left click opens the app, a right click shows the menu.
  if (isWindows) tray.on('click', showMainWindow);
  // Network addresses change (Wi-Fi, VPN…): refresh them now and then.
  setInterval(updateTray, 30_000).unref();
}

function appMenu() {
  /** @type {Electron.MenuItemConstructorOptions[]} */
  const template = [];
  if (isMac) {
    template.push({
      label: app.name,
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        { label: 'Settings…', accelerator: 'Cmd+,', click: openSettings },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    });
  } else {
    template.push({
      label: 'File',
      submenu: [{ label: 'Settings', accelerator: 'Ctrl+,', click: openSettings }, { type: 'separator' }, { role: 'quit' }],
    });
  }
  template.push(
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    { role: 'windowMenu' },
  );
  return Menu.buildFromTemplate(template);
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

app.on('second-instance', showMainWindow);
app.on('activate', showMainWindow); // macOS: Dock icon or Finder relaunch
app.on('window-all-closed', () => {
  // Keep running in the tray.
});

let serverStopped = false;
app.on('before-quit', (event) => {
  quitting = true;
  if (serverStopped) return;
  event.preventDefault();
  if (tray && !tray.isDestroyed()) tray.setToolTip('Home Blockbuster — shutting down…');
  void Promise.allSettled([server.dispose(), settings.flush()]).then(() => {
    serverStopped = true;
    app.quit();
  });
});

// Linux logout / `kill`: quit cleanly so the server saves the library first.
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => app.quit());

app.whenReady().then(async () => {
  Menu.setApplicationMenu(appMenu());
  registerIpc();

  // The window only shows the local server; refuse camera, microphone, location… requests.
  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(['fullscreen', 'clipboard-sanitized-write', 'notifications'].includes(permission));
  });

  createTray();
  // The user may have removed the login item in the system settings.
  if (app.isPackaged && settings.get().openAtLogin !== isOpenAtLoginEnabled()) {
    await setOpenAtLogin(settings.get().openAtLogin).catch(() => undefined);
  }

  const startHidden = launchedAtLogin() || !settings.get().showWindowOnStart;
  if (startHidden) {
    if (isMac) app.dock?.hide();
  } else {
    showMainWindow();
  }
  await server.start();
});

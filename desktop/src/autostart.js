// "Start at login". macOS and Windows have an Electron API for it; on Linux the freedesktop way is a
// .desktop file in ~/.config/autostart.
import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app } from 'electron';

export const HIDDEN_ARG = '--hidden';

function linuxAutostartFile() {
  const configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(configHome, 'autostart', 'home-blockbuster.desktop');
}

/** The command that starts this copy of the app (an AppImage runs from a temporary mount). */
function linuxExecutable() {
  return process.env.APPIMAGE || process.execPath;
}

const quote = (s) => `"${s.replace(/(["\\`$])/g, '\\$1')}"`;

export async function setOpenAtLogin(enabled) {
  if (!app.isPackaged) return; // would register the bare Electron binary
  if (process.platform === 'linux') {
    const file = linuxAutostartFile();
    if (!enabled) {
      await fs.rm(file, { force: true });
      return;
    }
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(
      file,
      [
        '[Desktop Entry]',
        'Type=Application',
        'Name=Home Blockbuster',
        'Comment=Home Blockbuster media server',
        `Exec=${quote(linuxExecutable())} ${HIDDEN_ARG}`,
        'Icon=home-blockbuster',
        'Terminal=false',
        'X-GNOME-Autostart-enabled=true',
        '',
      ].join('\n'),
      'utf8',
    );
    return;
  }
  app.setLoginItemSettings({ openAtLogin: enabled, args: [HIDDEN_ARG] });
}

/** True when this launch was started by the login item rather than by the user. */
export function launchedAtLogin() {
  if (process.argv.includes(HIDDEN_ARG)) return true;
  if (process.platform === 'darwin') {
    try {
      return Boolean(app.getLoginItemSettings().wasOpenedAtLogin);
    } catch {
      return false;
    }
  }
  return false;
}

export function isOpenAtLoginEnabled() {
  if (process.platform === 'linux') return existsSync(linuxAutostartFile());
  try {
    return app.getLoginItemSettings().openAtLogin;
  } catch {
    return false;
  }
}

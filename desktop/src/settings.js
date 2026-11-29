// Desktop-only preferences (port, network access, start at login…), stored next to the server data
// in the app's user-data folder. Everything about the media library itself stays in the server.
import { promises as fs, readFileSync } from 'node:fs';
import path from 'node:path';

export const DEFAULTS = Object.freeze({
  /** HTTP port the server listens on. */
  port: 8585,
  /** Listen on every network interface (phones, tablets, TVs) instead of this computer only. */
  allowNetwork: true,
  /** Start the app when the user logs in. */
  openAtLogin: false,
  /** Open the window when the app starts (otherwise it only shows the tray / menu bar icon). */
  showWindowOnStart: true,
  /** Folder for the database, artwork cache and thumbnails; empty means the default one. */
  dataDir: '',
  /** "bundled", "system" (the ffmpeg installed on this computer) or "custom". */
  ffmpegMode: 'bundled',
  /** Path to ffmpeg when ffmpegMode is "custom". */
  ffmpegPath: '',
  /** Last window position and size. */
  windowBounds: null,
  /** The "still running in the background" notice is shown once. */
  backgroundNoticeShown: false,
});

const FFMPEG_MODES = new Set(['bundled', 'system', 'custom']);

/** Returns a clean copy of `raw` with every field present and valid. */
export function normalize(raw) {
  const input = raw && typeof raw === 'object' ? raw : {};
  const out = { ...DEFAULTS };
  const port = Number(input.port);
  if (Number.isInteger(port) && port >= 1 && port <= 65535) out.port = port;
  for (const key of ['allowNetwork', 'openAtLogin', 'showWindowOnStart', 'backgroundNoticeShown']) {
    if (typeof input[key] === 'boolean') out[key] = input[key];
  }
  if (typeof input.dataDir === 'string') out.dataDir = input.dataDir.trim();
  if (FFMPEG_MODES.has(input.ffmpegMode)) out.ffmpegMode = input.ffmpegMode;
  if (typeof input.ffmpegPath === 'string') out.ffmpegPath = input.ffmpegPath.trim();
  if (out.ffmpegMode === 'custom' && !out.ffmpegPath) out.ffmpegMode = 'bundled';
  const b = input.windowBounds;
  if (b && [b.x, b.y, b.width, b.height].every(Number.isFinite) && b.width >= 400 && b.height >= 300) {
    out.windowBounds = { x: b.x, y: b.y, width: b.width, height: b.height, maximized: Boolean(b.maximized) };
  }
  return out;
}

export class SettingsStore {
  constructor(file) {
    this.file = file;
    this.data = normalize(this.#read());
    this.writing = Promise.resolve();
  }

  #read() {
    try {
      return JSON.parse(readFileSync(this.file, 'utf8'));
    } catch {
      return {};
    }
  }

  get() {
    return { ...this.data };
  }

  /** Merges `patch` in, saves, and returns the keys whose value changed. */
  update(patch) {
    const next = normalize({ ...this.data, ...patch });
    const changed = Object.keys(next).filter((k) => JSON.stringify(next[k]) !== JSON.stringify(this.data[k]));
    this.data = next;
    if (changed.length) this.#save();
    return changed;
  }

  #save() {
    const json = JSON.stringify(this.data, null, 2);
    this.writing = this.writing.then(async () => {
      const tmp = `${this.file}.tmp`;
      try {
        await fs.mkdir(path.dirname(this.file), { recursive: true });
        await fs.writeFile(tmp, json, 'utf8');
        await fs.rename(tmp, this.file);
      } catch (err) {
        console.error(`Could not save ${this.file}:`, err);
      }
    });
    return this.writing;
  }

  flush() {
    return this.writing;
  }
}

// Runs the Home Blockbuster server (the same code as the Docker image) in an Electron utility
// process: a separate Node.js process that keeps serving phones, tablets and TVs while the window is
// closed, and that can be restarted without restarting the app.
import { EventEmitter } from 'node:events';
import { createWriteStream, existsSync, promises as fs, statSync } from 'node:fs';
import path from 'node:path';
import { utilityProcess } from 'electron';

const LOG_MAX_BYTES = 5 * 1024 * 1024;
const LOG_TAIL_LINES = 400;
const STOP_TIMEOUT_MS = 8000;
const CRASH_WINDOW_MS = 60_000;
const MAX_CRASH_RESTARTS = 3;

/**
 * States: "stopped" → "starting" → "running"; "error" when the server could not start (or kept
 * crashing). Emits "state" (state, detail), "activity" ({ playing }) and "log" (line).
 */
export class ServerController extends EventEmitter {
  /**
   * @param {object} opts
   * @param {string} opts.entry   dist/server/index.js
   * @param {string} opts.logFile where the server's output is written
   * @param {() => Record<string, string>} opts.env environment for the next start
   */
  constructor({ entry, logFile, env }) {
    super();
    this.entry = entry;
    this.logFile = logFile;
    this.makeEnv = env;
    this.state = 'stopped';
    /** Details of the last failure: { code, message, port } */
    this.lastError = null;
    this.port = null;
    this.version = null;
    this.child = null;
    this.tail = [];
    this.crashes = [];
    this.stopping = null;
    this.log = null;
  }

  #setState(state, detail = null) {
    this.state = state;
    this.emit('state', state, detail);
  }

  async #openLog() {
    if (this.log) return;
    await fs.mkdir(path.dirname(this.logFile), { recursive: true });
    try {
      if (statSync(this.logFile).size > LOG_MAX_BYTES) await fs.rename(this.logFile, `${this.logFile}.1`);
    } catch {
      // no log yet
    }
    this.log = createWriteStream(this.logFile, { flags: 'a' });
  }

  #write(text) {
    this.log?.write(text);
    for (const line of text.split(/\r?\n/)) {
      if (!line) continue;
      this.tail.push(line);
      this.emit('log', line);
    }
    if (this.tail.length > LOG_TAIL_LINES) this.tail.splice(0, this.tail.length - LOG_TAIL_LINES);
  }

  /** The last lines the server printed. */
  recentLog() {
    return this.tail.join('\n');
  }

  async start() {
    if (this.child) return;
    if (!existsSync(this.entry)) {
      this.lastError = { code: 'MISSING', message: `Server files not found: ${this.entry}` };
      this.#setState('error', this.lastError);
      return;
    }
    await this.#openLog();
    const env = this.makeEnv();
    this.lastError = null;
    this.port = Number(env.PORT);
    this.#write(`\n--- ${new Date().toISOString()} starting server on ${env.HOST}:${env.PORT} ---\n`);
    this.#setState('starting');

    const child = utilityProcess.fork(this.entry, [], {
      env,
      stdio: 'pipe',
      serviceName: 'Home Blockbuster Server',
    });
    this.child = child;
    child.stdout?.on('data', (chunk) => this.#write(chunk.toString()));
    child.stderr?.on('data', (chunk) => this.#write(chunk.toString()));

    child.on('message', (msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'ready') {
        this.version = msg.version ?? null;
        this.#setState('running');
      } else if (msg.type === 'error') {
        this.lastError = { code: msg.code ?? null, message: msg.message ?? 'Unknown error', port: msg.port ?? this.port };
      } else if (msg.type === 'activity') {
        this.emit('activity', { playing: Boolean(msg.playing) });
      }
    });

    child.on('exit', (code) => {
      const wasRunning = this.state === 'running';
      const expected = Boolean(this.stopping);
      this.child = null;
      this.emit('activity', { playing: false });
      this.#write(`--- server exited with code ${code} ---\n`);
      if (expected) {
        this.#setState('stopped');
        return;
      }
      if (wasRunning && this.#mayRestart()) {
        this.#write('--- restarting after an unexpected exit ---\n');
        setTimeout(() => void this.start(), 1500);
        this.#setState('starting');
        return;
      }
      this.lastError ??= { code: 'EXIT', message: `The server stopped (exit code ${code}).` };
      this.#setState('error', this.lastError);
    });
  }

  #mayRestart() {
    const now = Date.now();
    this.crashes = this.crashes.filter((t) => now - t < CRASH_WINDOW_MS);
    this.crashes.push(now);
    return this.crashes.length <= MAX_CRASH_RESTARTS;
  }

  /** Asks the server to save its data and exit; kills it if it does not within a few seconds. */
  stop() {
    if (!this.child) return Promise.resolve();
    if (this.stopping) return this.stopping;
    const child = this.child;
    this.stopping = new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.#write('--- server did not stop in time, killing it ---\n');
        child.kill();
      }, STOP_TIMEOUT_MS);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        child.postMessage({ type: 'shutdown' });
      } catch {
        child.kill();
      }
    }).finally(() => {
      this.stopping = null;
    });
    return this.stopping;
  }

  async restart() {
    this.crashes = [];
    await this.stop();
    await this.start();
  }

  async dispose() {
    await this.stop();
    await new Promise((resolve) => (this.log ? this.log.end(resolve) : resolve()));
    this.log = null;
  }
}

// Prepares what electron-builder copies next to the app (desktop/.stage):
//   .stage/server                     the built server + web app (../dist) with production dependencies
//   .stage/ffmpeg/<platform>-<arch>   static ffmpeg and ffprobe for that platform
//
//   node scripts/stage.mjs [--platform darwin|win32|linux] [--arch x64|arm64] [--no-ffmpeg]
// The repository must be built first (npm run build in the repository root).
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

const desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(desktopDir, '..');
export const stageDir = path.join(desktopDir, '.stage');
const cacheDir = path.join(desktopDir, '.cache');

// Static ffmpeg builds published by the ffmpeg-static project (GPL-3.0). The checksums pin the
// exact files, so a changed download fails the build instead of shipping silently.
const FFMPEG_RELEASE = 'https://github.com/eugeneware/ffmpeg-static/releases/download/b6.1.1';
const FFMPEG_SHA256 = {
  'ffmpeg-darwin-arm64.gz': '8923876afa8db5585022d7860ec7e589af192f441c56793971276d450ed3bbfa',
  'ffmpeg-darwin-x64.gz': '929b375c1182d956c51f7ac25e0b2b0411fb01f6f407aa15c9758efeb4242106',
  'ffmpeg-linux-arm64.gz': '754a678672298bc68156adff58aa7385a592c2b30b1d0ae8750c45c915c4bac0',
  'ffmpeg-linux-x64.gz': 'bfe8a8fc511530457b528c48d77b5737527b504a3797a9bc4866aeca69c2dffa',
  'ffmpeg-win32-x64.gz': '8883a3dffbd0a16cf4ef95206ea05283f78908dbfb118f73c83f4951dcc06d77',
  'ffprobe-darwin-arm64.gz': 'd986a8ec7b030899fe66a8a288ed809a3543338705a3ce178cfb85869c5d80be',
  'ffprobe-darwin-x64.gz': 'd4da574d6e2e197bd259b47d69cf262df9e312af24ad960444f6d806d3d4c186',
  'ffprobe-linux-arm64.gz': '2ab6aba60ee84412dff9188720703376cb4e7aaf7e0b5e43aa8249f2acae5bf8',
  'ffprobe-linux-x64.gz': '25d9b6ccb05e3d9de9e04e31e2506d8dd7f9f0418981965ac6df12e8d3afd067',
  'ffprobe-win32-x64.gz': 'f309e6223ad89d2fe54bccd420a7709b66fd27540674e92309578ed491a43c8d',
};

const FFMPEG_NOTICE = `This folder contains static builds of FFmpeg (https://ffmpeg.org) published by the
ffmpeg-static project (https://github.com/eugeneware/ffmpeg-static, release b6.1.1).

FFmpeg is free software licensed under the GNU General Public License version 3 (GPL-3.0) for
these builds. Home Blockbuster runs it as a separate program; it is not linked into the app.
The FFmpeg source code is available at https://ffmpeg.org/download.html and the build scripts at
https://github.com/eugeneware/ffmpeg-static. The license text: https://www.gnu.org/licenses/gpl-3.0.txt
`;

const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';

/** Copies the built server and web app and installs the server's production dependencies. */
export async function stageServer() {
  const dist = path.join(repoRoot, 'dist');
  if (!existsSync(path.join(dist, 'server', 'index.js')) || !existsSync(path.join(dist, 'web', 'index.html'))) {
    throw new Error('Build the server and web app first: run "npm ci && npm run build" in the repository root.');
  }
  const target = path.join(stageDir, 'server');
  await fs.rm(target, { recursive: true, force: true });
  await fs.mkdir(target, { recursive: true });
  await fs.cp(dist, path.join(target, 'dist'), {
    recursive: true,
    filter: (src) => !src.endsWith('.map'),
  });
  for (const file of ['package.json', 'package-lock.json', 'LICENSE']) {
    await fs.copyFile(path.join(repoRoot, file), path.join(target, file));
  }
  // Only express and music-metadata (plain JavaScript, no native modules), so one install fits every platform.
  execFileSync(npm, ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], {
    cwd: target,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  console.log(`Server staged in ${path.relative(process.cwd(), target)}`);
}

async function download(name) {
  const cached = path.join(cacheDir, name);
  let data = existsSync(cached) ? await fs.readFile(cached) : null;
  if (!data) {
    console.log(`Downloading ${name}…`);
    const res = await fetch(`${FFMPEG_RELEASE}/${name}`);
    if (!res.ok) throw new Error(`Download of ${name} failed: HTTP ${res.status}`);
    data = Buffer.from(await res.arrayBuffer());
  }
  const sha = createHash('sha256').update(data).digest('hex');
  if (sha !== FFMPEG_SHA256[name]) {
    await fs.rm(cached, { force: true });
    throw new Error(`Checksum mismatch for ${name}: got ${sha}`);
  }
  await fs.mkdir(cacheDir, { recursive: true });
  await fs.writeFile(cached, data);
  return gunzipSync(data);
}

/** Puts ffmpeg and ffprobe for one platform in .stage/ffmpeg/<platform>-<arch>. */
export async function stageFfmpeg(platform, arch) {
  const key = `${platform}-${arch}`;
  if (!FFMPEG_SHA256[`ffmpeg-${key}.gz`]) throw new Error(`No bundled ffmpeg for ${key}`);
  const target = path.join(stageDir, 'ffmpeg', key);
  await fs.rm(target, { recursive: true, force: true });
  await fs.mkdir(target, { recursive: true });
  const ext = platform === 'win32' ? '.exe' : '';
  for (const tool of ['ffmpeg', 'ffprobe']) {
    const file = path.join(target, `${tool}${ext}`);
    await fs.writeFile(file, await download(`${tool}-${key}.gz`));
    await fs.chmod(file, 0o755);
  }
  await fs.writeFile(path.join(target, 'FFMPEG-LICENSE.txt'), FFMPEG_NOTICE);
  console.log(`ffmpeg staged in ${path.relative(process.cwd(), target)}`);
}

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await stageServer();
  if (!process.argv.includes('--no-ffmpeg')) await stageFfmpeg(arg('platform') ?? process.platform, arg('arch') ?? process.arch);
}

// Script for settings.html. `window.desktop` comes from preload.cjs.
const $ = (id) => document.getElementById(id);
let info = null;

function setMessage(text, isError = false) {
  const el = $('message');
  el.textContent = text;
  el.classList.toggle('error', isError);
}

function renderUrls() {
  const list = $('urls');
  list.replaceChildren();
  const urls = info.settings.allowNetwork ? info.networkUrls : [];
  for (const url of urls) {
    const li = document.createElement('li');
    const code = document.createElement('code');
    code.textContent = url;
    const copy = document.createElement('button');
    copy.type = 'button';
    copy.textContent = 'Copy';
    copy.addEventListener('click', async () => {
      await window.desktop.copy(url);
      copy.textContent = 'Copied';
      setTimeout(() => (copy.textContent = 'Copy'), 1500);
    });
    li.append(code, copy);
    list.append(li);
  }
  $('urlsBlock').hidden = !info.settings.allowNetwork || urls.length === 0;
  $('noUrls').hidden = !info.settings.allowNetwork || urls.length > 0;
}

function ffmpegMode() {
  return document.querySelector('input[name=ffmpegMode]:checked')?.value ?? 'bundled';
}

function syncFfmpegField() {
  $('ffmpegPathField').hidden = ffmpegMode() !== 'custom';
}

function render() {
  const s = info.settings;
  $('allowNetwork').checked = s.allowNetwork;
  $('port').value = String(s.port);
  $('openAtLogin').checked = s.openAtLogin;
  $('showWindowOnStart').checked = s.showWindowOnStart;
  $('dataDir').value = s.dataDir || info.defaultDataDir;
  $('ffmpegPath').value = s.ffmpegPath;
  for (const input of document.querySelectorAll('input[name=ffmpegMode]')) input.checked = input.value === s.ffmpegMode;
  if (!info.bundledFfmpeg) {
    $('ffBundled').disabled = true;
    $('bundledHint').textContent = 'Not included in this build: the ffmpeg installed on this computer is used.';
  }
  if (info.platform === 'darwin') $('trayHint').textContent = 'Otherwise only the icon in the menu bar appears.';
  $('versions').textContent = `Home Blockbuster Desktop ${info.appVersion}${info.serverVersion ? ` · server ${info.serverVersion}` : ''}`;
  syncFfmpegField();
  renderUrls();
}

async function load() {
  info = await window.desktop.get();
  render();
}

function collect() {
  const dataDir = $('dataDir').value.trim();
  return {
    allowNetwork: $('allowNetwork').checked,
    port: Number($('port').value),
    openAtLogin: $('openAtLogin').checked,
    showWindowOnStart: $('showWindowOnStart').checked,
    dataDir: dataDir === info.defaultDataDir ? '' : dataDir,
    ffmpegMode: ffmpegMode(),
    ffmpegPath: $('ffmpegPath').value.trim(),
  };
}

$('save').addEventListener('click', async () => {
  $('save').disabled = true;
  try {
    const result = await window.desktop.save(collect());
    if (!result.ok) {
      setMessage(result.error, true);
      return;
    }
    info = result.info;
    render();
    setMessage(result.restarted ? 'Saved. The server is restarting…' : 'Saved.');
  } catch (err) {
    setMessage(String(err?.message ?? err), true);
  } finally {
    $('save').disabled = false;
  }
});

$('cancel').addEventListener('click', () => window.desktop.close());
for (const input of document.querySelectorAll('input[name=ffmpegMode]')) input.addEventListener('change', syncFfmpegField);

$('chooseFfmpeg').addEventListener('click', async () => {
  const file = await window.desktop.chooseFfmpeg();
  if (file) $('ffmpegPath').value = file;
});
$('chooseData').addEventListener('click', async () => {
  const dir = await window.desktop.chooseFolder($('dataDir').value);
  if (dir) $('dataDir').value = dir;
});
$('resetData').addEventListener('click', () => ($('dataDir').value = info.defaultDataDir));
$('openData').addEventListener('click', () => window.desktop.open('data'));
$('openLog').addEventListener('click', () => window.desktop.open('log'));
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') window.desktop.close();
});

void load();

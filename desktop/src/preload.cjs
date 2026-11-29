// Bridge for the desktop settings window (settings.html). The main window shows the web app served
// by the local server and gets no preload at all.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('desktop', {
  get: () => ipcRenderer.invoke('desktop:get'),
  save: (patch) => ipcRenderer.invoke('desktop:save', patch),
  chooseFolder: (current) => ipcRenderer.invoke('desktop:choose-folder', current),
  chooseFfmpeg: () => ipcRenderer.invoke('desktop:choose-ffmpeg'),
  open: (what) => ipcRenderer.invoke('desktop:open', what),
  copy: (text) => ipcRenderer.invoke('desktop:copy', text),
  close: () => ipcRenderer.invoke('desktop:close'),
});

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('journalNative', {
  openFile: () => ipcRenderer.invoke('open-file'),
  readFile: (p) => ipcRenderer.invoke('read-file', p),
  writeFile: (p, bytes) => ipcRenderer.invoke('write-file', p, bytes),
  saveAs: (bytes, suggested) => ipcRenderer.invoke('save-as', bytes, suggested),
  getLastPath: () => ipcRenderer.invoke('get-last-path'),
  forgetLastPath: () => ipcRenderer.invoke('forget-last-path'),
  onBeforeClose: (fn) => ipcRenderer.on('before-close', () => fn()),
  readyToClose: () => ipcRenderer.send('ready-to-close'),
  odSignIn: (clientId) => ipcRenderer.invoke('od-sign-in', clientId),
  odToken: (clientId) => ipcRenderer.invoke('od-token', clientId),
  odAccount: (clientId) => ipcRenderer.invoke('od-account', clientId),
  odSignOut: () => ipcRenderer.invoke('od-sign-out'),
  http: (req) => ipcRenderer.invoke('http', req),
});

const { contextBridge, ipcRenderer, webUtils } = require('electron');

// Рендерер не видит токен и не ходит в сеть напрямую: все запросы к серверу
// выполняет главный процесс (без CORS-префлайтов → меньше операций на сервере).
contextBridge.exposeInMainWorld('holo', {
  getSession: () => ipcRenderer.invoke('holo:getSession'),
  login: (serverUrl, login, password) => ipcRenderer.invoke('holo:login', { serverUrl, login, password }),
  logout: () => ipcRenderer.invoke('holo:logout'),
  setupInfo: (serverUrl) => ipcRenderer.invoke('holo:setupInfo', { serverUrl }),
  register: (serverUrl, code, login, password) =>
    ipcRenderer.invoke('holo:register', { serverUrl, code, login, password }),
  request: (method, path, body) => ipcRenderer.invoke('holo:request', { method, path, body }),
  upload: (opts) => ipcRenderer.invoke('holo:upload', opts),
  uploadAvatar: (data, mime) => ipcRenderer.invoke('holo:uploadAvatar', { data, mime }),
  uploadThumb: (fileId, version, data, mime) => ipcRenderer.invoke('holo:uploadThumb', { fileId, version, data, mime }),
  fetchBinary: (path) => ipcRenderer.invoke('holo:fetchBinary', { path }),
  download: (fileId, name, version) => ipcRenderer.invoke('holo:download', { fileId, name, version }),
  openExternal: (url) => ipcRenderer.invoke('holo:openExternal', { url }),
  capturedList: (partition) => ipcRenderer.invoke('holo:capturedList', { partition }),
  capturedSave: (partition, id) => ipcRenderer.invoke('holo:capturedSave', { partition, id }),
  capturedClear: (partition) => ipcRenderer.invoke('holo:capturedClear', { partition }),
  capturedFetch: (partition, id) => ipcRenderer.invoke('holo:capturedFetch', { partition, id }),
  saveFiles: (folder, files) => ipcRenderer.invoke('holo:saveFiles', { folder, files }),
  openLoginWindow: (partition, url, title) => ipcRenderer.invoke('holo:openLoginWindow', { partition, url, title }),
  appVersion: () => ipcRenderer.invoke('holo:appVersion'),
  wsSend: (msg) => ipcRenderer.invoke('holo:wsSend', msg),
  monoAi: {
    status: () => ipcRenderer.invoke('holo:monoAi:status'),
    connect: () => ipcRenderer.invoke('holo:monoAi:connect'),
    disconnect: () => ipcRenderer.invoke('holo:monoAi:disconnect'),
    ask: (id, prompt) => ipcRenderer.invoke('holo:monoAi:ask', { id, prompt }),
    cancel: (id) => ipcRenderer.invoke('holo:monoAi:cancel', { id }),
  },
  screenSources: () => ipcRenderer.invoke('holo:screenSources'),
  setScreenSource: (id) => ipcRenderer.invoke('holo:setScreenSource', { id }),
  pathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file) || null;
    } catch {
      return null;
    }
  },
  on: (channel, handler) => {
    const allowed = ['holo:event', 'holo:connection', 'holo:resync', 'holo:loggedOut', 'holo:presence', 'holo:downloaded', 'holo:captured', 'holo:loginWindowClosed', 'holo:loginRedirected', 'holo:monoAi:progress', 'holo:fileProgress', 'holo:wsReply', 'holo:wsHello'];
    if (!allowed.includes(channel)) return () => {};
    const listener = (_e, payload) => handler(payload);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  },
});

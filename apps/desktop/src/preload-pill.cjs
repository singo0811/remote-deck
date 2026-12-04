const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('remoteDeckDesktop', {
  isDesktopApp: true,
  platform: process.platform,
  getHostStatus: () => ipcRenderer.invoke('rd:get-host-status'),
  setPermissions: (perms) => ipcRenderer.invoke('rd:set-permissions', perms),
  showMainWindow: () => ipcRenderer.invoke('rd:show-main-window'),
  disconnectAllSessions: () => ipcRenderer.invoke('rd:disconnect-all-sessions'),
  onHostStatus: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const listener = (_ev, payload) => cb(payload);
    ipcRenderer.on('rd:host-status', listener);
    return () => ipcRenderer.removeListener('rd:host-status', listener);
  },
});

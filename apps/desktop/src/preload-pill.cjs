const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('remoteDeckDesktop', {
  isDesktopApp: true,
  platform: process.platform,
  getHostStatus: () => ipcRenderer.invoke('rd:get-host-status'),
  setPermissions: (perms) => ipcRenderer.invoke('rd:set-permissions', perms),
  showMainWindow: () => ipcRenderer.invoke('rd:show-main-window'),
  disconnectAllSessions: () => ipcRenderer.invoke('rd:disconnect-all-sessions'),
  setPillExpanded: (expanded) => ipcRenderer.invoke('rd:pill-set-expanded', Boolean(expanded)),
  hidePill: (hidden = true) => ipcRenderer.invoke('rd:pill-hide', Boolean(hidden)),
  dragPillBy: (dx, dy) => ipcRenderer.invoke('rd:pill-drag-by', { dx, dy }),
  snapPill: () => ipcRenderer.invoke('rd:pill-snap'),
  onHostStatus: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const listener = (_ev, payload) => cb(payload);
    ipcRenderer.on('rd:host-status', listener);
    return () => ipcRenderer.removeListener('rd:host-status', listener);
  },
  onPillState: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const listener = (_ev, payload) => cb(payload);
    ipcRenderer.on('rd:pill-state', listener);
    return () => ipcRenderer.removeListener('rd:pill-state', listener);
  },
});

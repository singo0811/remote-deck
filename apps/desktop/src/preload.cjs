const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('remoteDeckDesktop', {
  isDesktopApp: true,
  platform: process.platform,
  getHostStatus: () => ipcRenderer.invoke('rd:get-host-status'),
  regeneratePin: () => ipcRenderer.invoke('rd:regenerate-pin'),
  setPermissions: (perms) => ipcRenderer.invoke('rd:set-permissions', perms),
  setSecurity: (sec) => ipcRenderer.invoke('rd:set-security', sec),
  setPermanentPassword: (payload) => ipcRenderer.invoke('rd:set-permanent-password', payload),
  setDeviceName: (name) => ipcRenderer.invoke('rd:set-device-name', name),
  setPrivacy: (enabled) => ipcRenderer.invoke('rd:set-privacy', enabled),
  probeNat: () => ipcRenderer.invoke('rd:probe-nat'),
  relaunchAdmin: () => ipcRenderer.invoke('rd:relaunch-admin'),
  relaunchSafeGpu: () => ipcRenderer.invoke('rd:relaunch-safe-gpu'),
  setQuickTunnel: (enabled) => ipcRenderer.invoke('rd:set-quick-tunnel', enabled),
  setTunnelConfig: (cfg) => ipcRenderer.invoke('rd:set-tunnel-config', cfg),
  getTunnelConfig: () => ipcRenderer.invoke('rd:get-tunnel-config'),
  getAdminAutostart: () => ipcRenderer.invoke('rd:get-admin-autostart'),
  setAdminAutostart: (enabled) => ipcRenderer.invoke('rd:set-admin-autostart', enabled),
  getServiceStatus: () => ipcRenderer.invoke('rd:get-service-status'),
  installService: (mode) => ipcRenderer.invoke('rd:install-service', mode),
  uninstallService: () => ipcRenderer.invoke('rd:uninstall-service'),
  setRelayConfig: (cfg) => ipcRenderer.invoke('rd:set-relay-config', cfg),
  getRelayConfig: () => ipcRenderer.invoke('rd:get-relay-config'),
  setTsnetConfig: (cfg) => ipcRenderer.invoke('rd:set-tsnet-config', cfg),
  logoutTsnet: () => ipcRenderer.invoke('rd:logout-tsnet'),
  getAutoLaunch: () => ipcRenderer.invoke('rd:get-auto-launch'),
  setAutoLaunch: (enabled) => ipcRenderer.invoke('rd:set-auto-launch', enabled),
  sendWol: (payload) => ipcRenderer.invoke('rd:send-wol', payload),
  sendHostChat: (payload) => ipcRenderer.invoke('rd:send-host-chat', payload),
  disconnectAllSessions: () => ipcRenderer.invoke('rd:disconnect-all-sessions'),
  showMainWindow: () => ipcRenderer.invoke('rd:show-main-window'),
  winMinimize: () => ipcRenderer.invoke('rd:win-minimize'),
  winToggleMaximize: () => ipcRenderer.invoke('rd:win-toggle-maximize'),
  winClose: () => ipcRenderer.invoke('rd:win-close'),
  winIsMaximized: () => ipcRenderer.invoke('rd:win-is-maximized'),
  onWinMaximized: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const listener = (_ev, maximized) => cb(Boolean(maximized));
    ipcRenderer.on('rd:win-maximized', listener);
    return () => ipcRenderer.removeListener('rd:win-maximized', listener);
  },
  onHostChat: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const listener = (_ev, msg) => cb(msg);
    ipcRenderer.on('rd:host-chat', listener);
    return () => ipcRenderer.removeListener('rd:host-chat', listener);
  },
  localFsRoots: () => ipcRenderer.invoke('rd:local-fs-roots'),
  localFsList: (dirPath) => ipcRenderer.invoke('rd:local-fs-list', dirPath),
  localFsMkdir: (dirPath) => ipcRenderer.invoke('rd:local-fs-mkdir', dirPath),
  localFsRename: (oldPath, newPath) => ipcRenderer.invoke('rd:local-fs-rename', { oldPath, newPath }),
  localFsDelete: (targetPath) => ipcRenderer.invoke('rd:local-fs-delete', targetPath),
  localFsReadChunk: (filePath, offset, length) => ipcRenderer.invoke('rd:local-fs-read-chunk', { filePath, offset, length }),
  localFsWriteChunk: (filePath, offset, bytes, truncate, baseDir) => ipcRenderer.invoke('rd:local-fs-write-chunk', { filePath, offset, bytes, truncate, baseDir }),
  onHostStatus: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const listener = (_ev, payload) => cb(payload);
    ipcRenderer.on('rd:host-status', listener);
    return () => ipcRenderer.removeListener('rd:host-status', listener);
  },
  getUpdateState: () => ipcRenderer.invoke('rd:update-get-state'),
  checkForUpdates: () => ipcRenderer.invoke('rd:update-check'),
  downloadUpdate: () => ipcRenderer.invoke('rd:update-download'),
  installUpdate: () => ipcRenderer.invoke('rd:update-install'),
  openUpdateRelease: () => ipcRenderer.invoke('rd:update-open-release'),
  setAutoUpdate: (enabled) => ipcRenderer.invoke('rd:update-set-auto', enabled),
  onUpdateState: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const listener = (_ev, payload) => cb(payload);
    ipcRenderer.on('rd:update-state', listener);
    return () => ipcRenderer.removeListener('rd:update-state', listener);
  },
});

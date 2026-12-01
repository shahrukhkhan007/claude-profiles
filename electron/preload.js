'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  envInfo: () => ipcRenderer.invoke('env:info'),
  list: () => ipcRenderer.invoke('instances:list'),
  add: (data) => ipcRenderer.invoke('instances:add', data),
  update: (id, patch) => ipcRenderer.invoke('instances:update', { id, patch }),
  logs: () => ipcRenderer.invoke('app:logs'),
  remove: (id, keepData) => ipcRenderer.invoke('instances:remove', { id, keepData }),
  launch: (id) => ipcRenderer.invoke('instances:launch', id),
  rebuild: (id) => ipcRenderer.invoke('instances:rebuild', id),
  status: (id) => ipcRenderer.invoke('instances:status', id),
  detail: (id) => ipcRenderer.invoke('instances:detail', id),
  bridgePreview: (id) => ipcRenderer.invoke('instances:bridgePreview', id),
  bridgeApply: (id, only) => ipcRenderer.invoke('instances:bridgeApply', { id, only }),
  sessionList: (id) => ipcRenderer.invoke('instances:sessionList', id),
  archive: (id) => ipcRenderer.invoke('instances:archive', id),
  restore: (id) => ipcRenderer.invoke('instances:restore', id),
  bringToFront: (id) => ipcRenderer.invoke('instances:front', id),
  reveal: (id) => ipcRenderer.invoke('instances:reveal', id),
  stop: (id) => ipcRenderer.invoke('instances:stop', id),
  pickIcon: () => ipcRenderer.invoke('dialog:pickIcon'),
  setGlass: (on) => ipcRenderer.invoke('app:setGlass', on),
  appVersion: () => ipcRenderer.invoke('app:version'),
  openExternal: (url) => ipcRenderer.invoke('app:openExternal', url),
  // Test mode: lets the renderer skip splash/onboarding so e2e can drive the UI.
  e2e: !!(process.env.CP_E2E || process.env.CP_TEST),
  getSettings: () => ipcRenderer.invoke('app:getSettings'),
  setSettings: (patch) => ipcRenderer.invoke('app:setSettings', patch),
  checkUpdate: () => ipcRenderer.invoke('update:check'),
  updateState: () => ipcRenderer.invoke('update:state'),
  downloadUpdate: () => ipcRenderer.invoke('update:download'),
  installUpdate: () => ipcRenderer.invoke('update:install'),
  // Main-process watcher noticed a profile stop on its own; the renderer refreshes.
  onProfilesChanged: (cb) => {
    const h = (_e, ev) => cb(ev);
    ipcRenderer.on('profiles:changed', h);
    return () => ipcRenderer.removeListener('profiles:changed', h);
  },
  onUpdate: (cb) => {
    const a = (_e, info) => cb({ type: 'available', info });
    const p = (_e, progress) => cb({ type: 'progress', progress });
    ipcRenderer.on('update:available', a);
    ipcRenderer.on('update:progress', p);
    return () => { ipcRenderer.removeListener('update:available', a); ipcRenderer.removeListener('update:progress', p); };
  },
  showManager: (screen) => ipcRenderer.invoke('app:showManager', screen),
  // Navigation pushed from the tray menu (Preferences/About). Returns an unsubscribe fn.
  onNav: (cb) => {
    const h = (_e, screen) => cb(screen);
    ipcRenderer.on('app:nav', h);
    return () => ipcRenderer.removeListener('app:nav', h);
  },
});

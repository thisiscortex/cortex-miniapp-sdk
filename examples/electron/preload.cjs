'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('miniAppCli', Object.freeze({
  request: (method, params) => {
    if (method === 'status') return ipcRenderer.invoke('miniapp-cli:status');
    if (method === 'run') return ipcRenderer.invoke('miniapp-cli:run', params);
    return Promise.reject(Object.assign(new Error('Unsupported CLI bridge method.'), { code: 'method_not_found' }));
  },
}));

import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import type { Api } from '@shared/ipc'

function subscribe<A extends unknown[]>(channel: string, cb: (...args: A) => void): () => void {
  const listener = (_e: IpcRendererEvent, ...args: unknown[]) => cb(...(args as A))
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}

const api: Api = {
  clipboardRead: () => ipcRenderer.invoke('clipboard:read'),
  clipboardWrite: (text) => ipcRenderer.invoke('clipboard:write', text),
  lldpAutoStatus: () => ipcRenderer.invoke('lldp:auto-status'),
  onLldpAutoStatus: (cb) => subscribe('lldp:auto-status', cb),
  lldpRead: (hostId, requestId) => ipcRenderer.invoke('lldp:read', hostId, requestId),
  lldpCancel: (requestId) => ipcRenderer.invoke('lldp:cancel', requestId),
  loadStore: () => ipcRenderer.invoke('store:load'),
  saveStore: (store) => ipcRenderer.invoke('store:save', store),
  setSecret: (id, value) => ipcRenderer.invoke('store:secret', id, value),
  onStoreChanged: (cb) => subscribe('store:changed', cb),
  exportConfig: (password) => ipcRenderer.invoke('config:export', password),
  importPick: () => ipcRenderer.invoke('config:import-pick'),
  importApply: (token, mode, password, trustKeys) => ipcRenderer.invoke('config:import-apply', token, mode, password, trustKeys),
  foreignPick: () => ipcRenderer.invoke('foreign:pick'),
  foreignPlan: (token, opts) => ipcRenderer.invoke('foreign:plan', token, opts),
  foreignApply: (token, opts) => ipcRenderer.invoke('foreign:apply', token, opts),
  connect: (hostId, cols, rows, address) => ipcRenderer.invoke('ssh:connect', hostId, cols, rows, address),
  reconnect: (sessionId, hostId, address) => ipcRenderer.invoke('ssh:reconnect', sessionId, hostId, address),
  onHostKeyPrompt: (cb) => subscribe('hostkey:ask', cb),
  onHostKeyCancel: (cb) => subscribe('hostkey:cancel', cb),
  answerHostKey: (requestId, accept) => ipcRenderer.send('hostkey:answer', requestId, accept),
  scrollback: (id) => ipcRenderer.invoke('ssh:scrollback', id),
  write: (id, data) => ipcRenderer.send('ssh:write', id, data),
  broadcast: (ids, data) => ipcRenderer.send('ssh:broadcast', ids, data),
  resize: (id, cols, rows) => ipcRenderer.send('ssh:resize', id, cols, rows),
  close: (id) => ipcRenderer.send('ssh:close', id),
  popout: (session) => ipcRenderer.send('win:popout', session),
  ready: () => ipcRenderer.send('app:ready'),
  setTheme: (source) => ipcRenderer.send('app:theme', source),
  setChrome: (color, symbolColor, height) => ipcRenderer.send('app:chrome', color, symbolColor, height),
  monitorAll: () => ipcRenderer.invoke('monitor:all'),
  monitorProbe: (ids) => ipcRenderer.send('monitor:probe', ids),
  vmScan: (hostId) => ipcRenderer.invoke('vm:scan', hostId),
  vmScanAll: () => ipcRenderer.invoke('vm:scan-all'),
  onMonitor: (cb) => subscribe('monitor:update', cb),
  openInBrowser: (hostId, address) => ipcRenderer.invoke('host:browser', hostId, address),
  openWinbox: (hostId, address) => ipcRenderer.invoke('host:winbox', hostId, address),
  openVnc: (hostId, address) => ipcRenderer.invoke('host:vnc', hostId, address),
  openTransfer: (hostId, address) => ipcRenderer.invoke('host:sftp', hostId, address),
  transferConfig: () => ipcRenderer.invoke('transfer:config'),
  vncConfig: () => ipcRenderer.invoke('vnc:config'),
  transferPickLocal: () => ipcRenderer.invoke('transfer:pick-local'),
  transferLocal: (path) => ipcRenderer.invoke('transfer:local', path),
  transferRemote: (path, sudoPassword) => ipcRenderer.invoke('transfer:remote', path, sudoPassword),
  transferUpload: (local, remoteDir, sudoPassword, jobId) => ipcRenderer.invoke('transfer:upload', local, remoteDir, sudoPassword, jobId),
  transferDownload: (remote, localDir, sudoPassword, jobId) => ipcRenderer.invoke('transfer:download', remote, localDir, sudoPassword, jobId),
  onTransferProgress: (cb) => subscribe('transfer:progress', cb),
  vncStart: () => ipcRenderer.invoke('vnc:start'),
  vncReady: (sessionId) => ipcRenderer.send('vnc:ready', sessionId),
  vncSend: (sessionId, data) => ipcRenderer.send('vnc:send', sessionId, data),
  vncClose: (sessionId) => ipcRenderer.send('vnc:close', sessionId),
  onVncData: (cb) => subscribe('vnc:data', cb),
  onVncClosed: (cb) => subscribe('vnc:closed', cb),
  openRdp: (hostId, address) => ipcRenderer.invoke('host:rdp', hostId, address),
  forgetRdpCredential: (hostId) => ipcRenderer.invoke('host:rdp-forget', hostId),
  onData: (cb) => subscribe('ssh:data', cb),
  onClosed: (cb) => subscribe('ssh:closed', cb),
  onReturned: (cb) => subscribe('session:returned', cb),
  toolStart: (runId, kind, params) => ipcRenderer.send('tools:start', runId, kind, params),
  toolStop: (runId) => ipcRenderer.send('tools:stop', runId),
  onToolEvent: (cb) => subscribe('tools:event', cb),
  dnsQuery: (q) => ipcRenderer.invoke('tools:dns', q),
  pickMapBackground: () => ipcRenderer.invoke('mapbg:pick'),
  loadMapBackground: (file) => ipcRenderer.invoke('mapbg:load', file)
}

if (process.isMainFrame) {
  contextBridge.exposeInMainWorld('api', api)
  contextBridge.exposeInMainWorld('platform', process.platform)
}

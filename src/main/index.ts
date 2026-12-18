import { receiveFile } from './sftp/atomic'
import { app, BrowserWindow, clipboard, dialog, ipcMain, nativeTheme, session, type BrowserWindowConstructorOptions, type WebContents } from 'electron'
import { randomUUID } from 'crypto'
import { basename, isAbsolute, join, relative, resolve, sep } from 'path'
import { existsSync, readdirSync, realpathSync, statSync, writeFileSync } from 'fs'
import { Socket } from 'net'
import { effectiveRemote, effectiveSettings, remotePasswordOwner, renderUrl, resolveLogin, snmpCommunityOwner } from '@shared/inherit'
import { hostAddresses, remoteSecretId, snmpSecretId } from '@shared/types'
import { collectLldp } from './lldp/snmp'
import { AutomaticLldp } from './lldp/automatic'
import type { EffectiveSettings, Host, HostKeyPrompt, HostStatus, ForeignOptions, ImportMode, SessionInfo, Store } from '@shared/types'
import { SessionManager, type Pair } from './ssh/session-manager'
import { openWithKexRetry } from './ssh/kex-retry'
import { openFirstReachable } from './ssh/addresses'
import { fingerprint, keyType } from './ssh/host-key'
import { OpenQueue } from './ssh/open-queue'
import { tcpConnect } from './ssh/tcp'
import { getKnownKeys, getSecret, loadStore, saveStore, saveAutomaticLldp, saveVmResult, setSecret, trustHost } from './store/json-store'
import { exportConfig, importApply, importPick } from './store/transfer'
import { foreignApply, foreignPick, foreignPlan } from './store/foreign'
import { loadBackground, pickBackground, pruneBackgrounds } from './store/backgrounds'
import { openInBrowser } from './integrations/browser'
import { launchWinbox } from './integrations/winbox'
import { deleteWindowsRdpCredentials, launchMstsc, rdpDestination, rdpUser } from './integrations/mstsc'
import { rdpTargetsAfterSecretChange, rdpTargetsAfterStoreChange } from './integrations/rdp-credential-cleanup'
import { scanLinuxHost, scanLinuxVm, scanWindowsHost, scanWindowsVm, stopVmScans } from './vm/scan'
import { Monitor } from './monitor/monitor'
import { dnsQuery, Tools } from './tools/tools'
import { isSplash, showSplash } from './splash'
import { closeMainWindow } from './shutdown'
import { downloadSudo, listRemote, listSudo, upload, uploadTargetExists, withSftp } from './sftp/transfer'
import type { ToolEvent, ToolKind, ToolParams } from '@shared/tools'

// The app was called "SSH Client" before Pult. Keep its data folder (%APPDATA%\ssh-client: hosts, passwords,
// and the key that decrypts them) whatever the product name is, so the rename loses nothing.
app.setPath('userData', join(app.getPath('appData'), 'ssh-client'))
// package.json "name" is still ssh-client; this is what Windows shows for the app (taskbar, notifications).
app.setName('Pult')
// Same id electron-builder gives the Start menu shortcut, so Windows ties notifications to the Pult icon.
if (process.platform === 'win32') app.setAppUserModelId('local.sshclient')

let mainWin: BrowserWindow | null = null
const shutdownState = { quitting: false }
/** sessionId → its own window, for sessions popped out of the main one. */
const popouts = new Map<string, BrowserWindow>()
const vncConfigs = new Map<number, { hostId: string; address: string; port: number; password?: string; username?: string; viewOnly: boolean; title: string }>()
const transferConfigs = new Map<number, { hostId: string; address: string; title: string }>()
const transferRoots = new Map<number, string>()
const vncSockets = new Map<string, { owner: WebContents; socket: Socket }>()

/** Pult's own windows (main and popped-out sessions), not the start-up logo window. */
const allWindows = () => BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed() && !isSplash(w))
const sendAll = (channel: string, ...args: unknown[]) => allWindows().forEach((w) => w.webContents.send(channel, ...args))

const detachedHosts = new Map<string, string>()
function sendTerminal(channel: string, id: string, ...args: unknown[]): void {
  const owner = popouts.get(id) ?? mainWin
  if (owner && !owner.isDestroyed()) owner.webContents.send(channel, id, ...args)
}

type Sender = Pick<Electron.IpcMainEvent, 'sender' | 'senderFrame'>
function fromMain(e: Sender): boolean {
  return e.sender === mainWin?.webContents && e.senderFrame === e.sender.mainFrame
}
function ownsTerminal(e: Sender, id: string): boolean {
  return typeof id === 'string' && e.senderFrame === e.sender.mainFrame &&
    (fromMain(e) || popouts.get(id)?.webContents === e.sender)
}

const sessions = new SessionManager({
  data: (id, data, end) => sendTerminal('ssh:data', id, data, end),
  closed: (id, reason) => sendTerminal('ssh:closed', id, reason)
})

/** Limit simultaneous handshakes when a folder, map sheet or workspace opens many hosts. */
const directQueue = new OpenQueue(8)
const shutdownAbort = new AbortController()

const toolWindows = new WeakSet<WebContents>()
const lldpRequests = new Map<string, { owner: WebContents; controller: AbortController }>()

const tools = new Tools()

const monitor = new Monitor(loadStore, getSecret, (changed: HostStatus[]) => sendAll('monitor:update', changed))

function hostById(id: string): Host {
  const host = loadStore().hosts.find((h) => h.id === id)
  if (!host) throw new Error(`Хост не найден: ${id}`)
  return host
}

const automaticLldp = new AutomaticLldp({
  store: loadStore,
  secret: getSecret,
  collect: collectLldp,
  save: (hostId, snapshot) => sendAll('store:changed', saveAutomaticLldp(hostId, snapshot)),
  emit: (status) => sendAll('lldp:auto-status', status)
})
app.on('before-quit', () => automaticLldp.stop())

const vmRunning = new Map<string, Promise<void>>()
let vmTimer: ReturnType<typeof setInterval> | undefined

function scanVm(hostId: string): Promise<void> {
  const current = vmRunning.get(hostId)
  if (current) return current
  const task = (async () => {
    const store = loadStore()
    const host = store.hosts.find((h) => h.id === hostId)
    if (!host?.vm) throw new Error('Для хоста не включено определение имени.')
    const kind = host.vm.kind
    const physical = kind.endsWith('-host')
    try {
      const placement = kind.startsWith('windows')
        ? await (async () => {
            const config = effectiveRemote(store.folders, host).rdp
            if (!config && !physical) throw new Error('Для Windows VM сначала включите RDP в карточке хоста.')
            const credential = config?.credentialId ? store.credentials.find((c) => c.id === config.credentialId) : undefined
            if (config?.credentialId && !credential) throw new Error('Сохранённая учётка RDP не найдена.')
            const username = credential?.username ?? rdpUser(config?.username, config?.domain)
            const owner = config ? remotePasswordOwner(store.folders, host, 'rdp', store.secretIds) : undefined
            const password = credential ? getSecret(credential.id) : owner ? getSecret(remoteSecretId('rdp', owner)) : undefined
            return physical ? scanWindowsHost(host.address, username, password) : scanWindowsVm(host.address, username, password)
          })()
        : await (async () => {
            if (host.sshEnabled === false) throw new Error('Для Linux-хоста включите SSH в карточке хоста.')
            const settings = effectiveSettings(store.folders, host)
            const login = resolveLogin(store.folders, store.credentials, host, store.secretIds)
            return physical ? scanLinuxHost(host, settings, login.username, getSecret(login.secretId)) : scanLinuxVm(host, settings, login.username, getSecret(login.secretId))
          })()
      const latestStore = loadStore()
      const latest = latestStore.hosts.find((h) => h.id === hostId)
      // A host may have been edited while the scan was in flight.
      if (!latest || latest.vm?.kind !== kind || latest.address !== host.address || JSON.stringify(effectiveRemote(latestStore.folders, latest).rdp) !== JSON.stringify(effectiveRemote(store.folders, host).rdp) || JSON.stringify(latest.overrides) !== JSON.stringify(host.overrides)) return
      sendAll('store:changed', saveVmResult(hostId, kind, placement))
    } catch (e) {
      const message = e instanceof Error ? e.message.slice(0, 500) : 'Не удалось определить имя хоста.'
      const latest = loadStore().hosts.find((h) => h.id === hostId)
      if (latest?.vm?.kind === kind && latest.address === host.address) sendAll('store:changed', saveVmResult(hostId, kind, undefined, message))
      throw new Error(message)
    }
  })()
  vmRunning.set(hostId, task)
  void task.finally(() => vmRunning.delete(hostId)).catch(() => {})
  return task
}

function vmTick(): void {
  const store = loadStore()
  const requested = store.settings?.vmIntervalMinutes ?? 0
  if (!Number.isFinite(requested) || requested <= 0) return
  const minutes = Math.max(5, Math.min(1440, requested))
  for (const host of store.hosts) {
    if (vmRunning.size >= 2) break
    if (!host.vm || vmRunning.has(host.id)) continue
    const last = Math.max(host.vm.placement?.checkedAt ?? 0, host.vm.errorAt ?? 0)
    if (last + minutes * 60000 <= Date.now()) void scanVm(host.id).catch(() => {})
  }
}

/** Title bar colours; the renderer sends the active theme's --bg-chrome / --label-1. */
let chrome = { color: '#1e1a17', symbolColor: '#f1e7dc', height: 48 }

function windowOptions(extra: BrowserWindowConstructorOptions): BrowserWindowConstructorOptions {
  return {
    backgroundColor: chrome.color,
    titleBarStyle: 'hidden',
    titleBarOverlay: chrome,
    trafficLightPosition: { x: 16, y: 16 },
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    },
    ...extra
  }
}

function load(win: BrowserWindow, query: Record<string, string> = {}): void {
  // Nothing but our own UI ever loads in these windows.
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', (e) => e.preventDefault())
  const qs = new URLSearchParams(query).toString()
  if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) win.loadURL(`${process.env.ELECTRON_RENDERER_URL}?${qs}`)
  else win.loadFile(join(__dirname, '../renderer/index.html'), { search: qs })
}

/** Called once the main window's UI has loaded the base and is ready to be seen. */
let onMainReady: (() => void) | undefined

/** withSplash: at start, the window stays hidden behind the logo window until its UI is ready. */
function createMainWindow(withSplash = false): void {
  mainWin = new BrowserWindow(windowOptions({ width: 1360, height: 860, minWidth: 900, minHeight: 560, title: 'Pult', show: !withSplash }))
  // While hidden behind the splash Chromium would throttle its timers and slow the start; normal again once shown.
  if (withSplash) {
    mainWin.webContents.setBackgroundThrottling(false)
    mainWin.once('show', () => mainWin?.webContents.setBackgroundThrottling(true))
  }
  if (withSplash) showSplash(mainWin, (cb) => (onMainReady = cb))
  load(mainWin)
  mainWin.on('close', (event) => {
    const resources = {
      ssh: sessions.activeCount(),
      remoteWindows: [...popouts.values()].filter((w) => !w.isDestroyed()).length + transferConfigs.size,
      opening: directQueue.busy
    }
    closeMainWindow(shutdownState, resources, () => event.preventDefault(), () => dialog.showMessageBoxSync(mainWin!, {
      type: 'warning', title: 'Закрыть Pult?',
      message: 'Закрыть Pult и все подключения?',
      detail: `SSH-сессий: ${resources.ssh}. Отдельных терминалов и VNC-окон: ${resources.remoteWindows}.${resources.opening ? ' Есть подключения в процессе открытия.' : ''} Все соединения будут завершены.`,
      buttons: ['Отмена', 'Закрыть Pult'], defaultId: 0, cancelId: 0, noLink: true
    }) === 1, () => app.quit())
  })
  mainWin.on('closed', () => {
    mainWin = null
    // The main window owns the app; detached sessions go with it.
    for (const w of popouts.values()) w.destroy()
  })
}

function showMainWindow(): void {
  if (!mainWin || mainWin.isDestroyed()) createMainWindow()
  if (!mainWin) return
  if (mainWin.isMinimized()) mainWin.restore()
  mainWin.show()
  mainWin.focus()
}

function popout(s: SessionInfo): void {
  const existing = popouts.get(s.sessionId)
  if (existing) return existing.focus()
  const win = new BrowserWindow(windowOptions({ width: 900, height: 600, minWidth: 420, minHeight: 260, title: s.title }))
  detachedHosts.set(s.sessionId, s.hostId)
  popouts.set(s.sessionId, win)
  const { design, theme } = loadStore().settings ?? {}
  load(win, { session: s.sessionId, host: s.hostId, title: s.title, ...(s.address ? { address: s.address } : {}), ...(design ? { design } : {}), ...(theme ? { theme } : {}) })
  win.on('closed', () => {
    detachedHosts.delete(s.sessionId)
    popouts.delete(s.sessionId)
    if (sessions.has(s.sessionId)) mainWin?.webContents.send('session:returned', s)
    else sessions.forget(s.sessionId)
  })
}

/* ── Host key confirmation ─────────────────────────────────── */

const pendingKeys = new Map<string, (accept: boolean) => void>()

/** Debug lines of a failed handshake → userData\ssh-debug.txt (one file, overwritten). Only algorithm lists and idents. */
function saveHandshakeLog(host: Host, lines: string[]): string | undefined {
  if (!lines.length) return undefined
  const file = join(app.getPath('userData'), 'ssh-debug.txt')
  try {
    writeFileSync(file, [`${new Date().toISOString()} ${host.name} ${host.address}`, ...lines, ''].join('\r\n'))
    return file
  } catch {
    return undefined
  }
}

/**
 * Known key: go on silently. New key: ask. Changed key: ask with a warning; the default
 * button in the dialog is "cancel". Nothing is remembered unless the user accepts.
 * Keys are kept per type, like OpenSSH: a switch with DSA and RSA keys offers DSA under the
 * "Старые" profile and RSA under the others, and that is a new key to confirm, not a changed one.
 */
function verifyHostKey(asker: WebContents, host: Host, port: number, blob: Buffer, asked?: string[], overrideType?: string): Promise<boolean> {
  const fp = fingerprint(blob)
  const type = overrideType ?? keyType(blob)
  const known = getKnownKeys(host.address, port)
  if (known.some((k) => k.keyType === type && k.fingerprint === fp)) return Promise.resolve(true)
  const previous = known.find((k) => k.keyType === type)
  const prompt: HostKeyPrompt = {
    protocol: overrideType === 'RDP TLS' ? 'rdp' : 'ssh',
    requestId: randomUUID(),
    hostName: host.name,
    address: host.address,
    port,
    keyType: type,
    fingerprint: fp,
    previous,
    otherTypes: previous ? undefined : known.map((k) => k.keyType)
  }
  return new Promise((resolve) => {
    asked?.push(prompt.requestId)
    pendingKeys.set(prompt.requestId, (accept) => {
      if (accept) trustHost(host.address, port, { keyType: type, fingerprint: fp })
      resolve(accept)
    })
    if (asker.isDestroyed()) { pendingKeys.delete(prompt.requestId); return resolve(false) }
    asker.send('hostkey:ask', prompt)
    if (!asker.isFocused()) BrowserWindow.fromWebContents(asker)?.show()
    if (overrideType === 'RDP TLS') BrowserWindow.fromWebContents(asker)?.focus()
  })
}

/** Questions about host keys of a connection that already gave up (timeout, closed) leave the window. */
function dropKeyQuestions(asker: WebContents, ids: string[]): void {
  for (const id of ids) {
    const answer = pendingKeys.get(id)
    if (!answer) continue
    pendingKeys.delete(id)
    answer(false)
    if (!asker.isDestroyed()) asker.send('hostkey:cancel', id)
  }
}

/**
 * A login typed in a session's terminal becomes the host's own (username + password on the host itself, in
 * place of a saved account it had), and every window gets the new base so its next save does not undo it.
 */
function rememberLogin(hostId: string, username: string, password: string): void {
  const { secretIds: _s, ...store } = loadStore()
  const host = store.hosts.find((h) => h.id === hostId)
  if (!host) throw new Error('хост удалён')
  host.overrides = { ...host.overrides, username, credentialId: undefined }
  saveStore(store)
  sendAll('store:changed', setSecret(host.id, password))
}

/** The host as seen at one of its addresses: the one asked for, else the one monitoring saw answer. */
function pickAddress(host: Host, address?: string): Host {
  const all = hostAddresses(host)
  const a = address && all.includes(address) ? address : monitor.addressOrder(host)[0]
  return a ? { ...host, address: a } : host
}

function assertMainSender(e: Sender): void {
  if (!mainWin || mainWin.isDestroyed() || !fromMain(e)) {
    throw new Error('Операция разрешена только из главного окна.')
  }
}

/** Detached terminals need the read-only snapshot for their theme and host tint. */
function assertStoreReader(sender: WebContents): void {
  if (sender === mainWin?.webContents || transferConfigs.has(sender.id) || [...popouts.values()].some((w) => !w.isDestroyed() && w.webContents === sender)) return
  throw new Error('Окно не может читать настройки Pult.')
}

function registerIpc(): void {
  ipcMain.handle('clipboard:read', (e) => {
    if (!allWindows().some((w) => w.webContents === e.sender)) throw new Error('Окно недоступно')
    return clipboard.readText()
  })
  ipcMain.handle('clipboard:write', (e, value: string) => {
    if (!allWindows().some((w) => w.webContents === e.sender) || typeof value !== 'string') throw new Error('Некорректный буфер обмена')
    clipboard.writeText(value)
  })
  ipcMain.handle('vm:scan', (e, hostId: string) => {
    assertMainSender(e)
    return scanVm(hostId)
  })
  ipcMain.handle('vm:scan-all', async (e) => {
    assertMainSender(e)
    const ids = loadStore().hosts.filter((h) => !!h.vm).map((h) => h.id)
    let next = 0, failed = 0
    await Promise.all(Array.from({ length: Math.min(2, ids.length) }, async () => {
      while (next < ids.length) {
        const id = ids[next++]
        try { await scanVm(id) } catch { failed++ }
      }
    }))
    return { total: ids.length, failed }
  })
  ipcMain.handle('lldp:auto-status', (e) => {
    assertMainSender(e)
    return automaticLldp.all()
  })
  ipcMain.handle('store:load', (e) => {
    assertStoreReader(e.sender)
    return loadStore()
  })
  ipcMain.handle('store:save', async (e, next: Store) => {
    assertMainSender(e)
    const previous = loadStore()
    const saved = saveStore(next)
    try { await deleteWindowsRdpCredentials(rdpTargetsAfterStoreChange(previous, saved)) }
    catch (error) { void dialog.showMessageBox({ type: 'warning', title: 'RDP', message: 'Настройки Pult сохранены, но учётные данные mstsc не удалось удалить из Windows.', detail: String(error) }) }
    automaticLldp.refresh()
    sendAll('store:changed', saved)
    return saved
  })
  ipcMain.handle('lldp:read', async (e, hostId: string, requestId: string) => {
    assertMainSender(e)
    if (typeof hostId !== 'string' || typeof requestId !== 'string' || requestId.length > 100 || !requestId) throw new Error('Некорректный запрос LLDP.')
    if (!allWindows().some((w) => w.webContents === e.sender)) throw new Error('Окно недоступно.')
    if (lldpRequests.size >= 4 || lldpRequests.has(requestId) || [...lldpRequests.values()].some((r) => r.owner === e.sender)) throw new Error('Дождитесь завершения текущего чтения LLDP.')
    const store = loadStore()
    const host = store.hosts.find((h) => h.id === hostId)
    if (!host) throw new Error('Хост не найден. Сначала сохраните хост.')
    if (!effectiveSettings(store.folders, host).snmp) throw new Error('Сначала включите и сохраните SNMP у хоста или папки.')
    const owner = snmpCommunityOwner(store.folders, host, store.secretIds)
    const community = owner ? getSecret(snmpSecretId(owner)) : undefined
    if (!community) throw new Error('Сначала сохраните SNMP community у хоста или папки.')
    const controller = new AbortController()
    const cancel = () => controller.abort()
    lldpRequests.set(requestId, { owner: e.sender, controller })
    e.sender.once('destroyed', cancel)
    try {
      // Uses saved settings only; no discovery-triggered connections to advertised neighbor addresses.
      return await collectLldp(monitor.addressOrder(host)[0], community, controller.signal)
    } finally {
      e.sender.removeListener('destroyed', cancel)
      lldpRequests.delete(requestId)
    }
  })
  ipcMain.handle('lldp:cancel', (e, requestId: string) => {
    const request = lldpRequests.get(requestId)
    if (request?.owner === e.sender) request.controller.abort()
  })
  ipcMain.handle('store:secret', async (e, id: string, value: string | null) => {
    assertMainSender(e)
    const targets = rdpTargetsAfterSecretChange(loadStore(), id)
    const saved = setSecret(id, value)
    try { await deleteWindowsRdpCredentials(targets) }
    catch (error) { void dialog.showMessageBox({ type: 'warning', title: 'RDP', message: 'Пароль Pult сохранён, но старые учётные данные mstsc не удалось удалить из Windows.', detail: String(error) }) }
    automaticLldp.refresh()
    return saved
  })
  ipcMain.handle('config:export', (e, password?: string) => {
    assertMainSender(e)
    return exportConfig(BrowserWindow.fromWebContents(e.sender), password)
  })
  ipcMain.handle('config:import-pick', (e) => {
    assertMainSender(e)
    return importPick(BrowserWindow.fromWebContents(e.sender))
  })
  ipcMain.handle('config:import-apply', async (e, token: string, mode: ImportMode, password?: string, trustKeys?: boolean) => {
    assertMainSender(e)
    const previous = loadStore()
    const saved = importApply(token, mode, password, trustKeys)
    try { await deleteWindowsRdpCredentials(rdpTargetsAfterStoreChange(previous, saved)) }
    catch (error) { void dialog.showMessageBox({ type: 'warning', title: 'RDP', message: 'Импорт выполнен, но старые учётные данные mstsc не удалось удалить из Windows.', detail: String(error) }) }
    automaticLldp.refresh()
    return saved
  })
  ipcMain.handle('foreign:pick', (e) => {
    assertMainSender(e)
    return foreignPick(BrowserWindow.fromWebContents(e.sender))
  })
  ipcMain.handle('foreign:plan', (e, token: string, opts: ForeignOptions) => {
    assertMainSender(e)
    return foreignPlan(token, opts)
  })
  ipcMain.handle('foreign:apply', (e, token: string, opts: ForeignOptions) => {
    assertMainSender(e)
    const result = foreignApply(token, opts)
    automaticLldp.refresh()
    return result
  })
  ipcMain.handle('mapbg:pick', (e) => {
    assertMainSender(e)
    return pickBackground(BrowserWindow.fromWebContents(e.sender))
  })
  ipcMain.handle('mapbg:load', (e, file: string) => {
    assertMainSender(e)
    return loadBackground(file)
  })

  ipcMain.handle('ssh:connect', (e, hostId: string, cols: number, rows: number, address?: string) => {
    assertMainSender(e)
    return connectHost(e.sender, hostId, cols, rows, address)
  })
  ipcMain.handle('ssh:reconnect', (e, sessionId: string, hostId: string, address?: string) => {
    if (!ownsTerminal(e, sessionId) || (!fromMain(e) && detachedHosts.get(sessionId) !== hostId)) throw new Error('Чужая сессия')
    const size = sessions.endedSize(sessionId) ?? { cols: 120, rows: 32 }
    // Only the main window renders the host key confirmation sheet.
    return connectHost(mainWin!.webContents, hostId, size.cols, size.rows, address, sessionId)
  })
  ipcMain.on('hostkey:answer', (e, requestId: string, accept: boolean) => {
    if (!fromMain(e) || typeof accept !== 'boolean') return
    pendingKeys.get(requestId)?.(accept)
    pendingKeys.delete(requestId)
  })
  ipcMain.handle('ssh:scrollback', (e, id: string) => {
    if (!ownsTerminal(e, id)) throw new Error('Чужая сессия')
    return sessions.scrollback(id)
  })
  ipcMain.on('ssh:write', (e, id: string, data: string) => {
    if (ownsTerminal(e, id) && typeof data === 'string') sessions.write(id, data)
  })
  ipcMain.on('ssh:broadcast', (e, ids: string[], data: string) => {
    if (fromMain(e) && Array.isArray(ids) && typeof data === 'string') sessions.broadcast(ids, data)
  })
  ipcMain.on('ssh:resize', (e, id: string, cols: number, rows: number) => {
    if (ownsTerminal(e, id) && Number.isInteger(cols) && Number.isInteger(rows) && cols > 0 && rows > 0) sessions.resize(id, cols, rows)
  })
  ipcMain.on('ssh:close', (e, id: string) => {
    if (ownsTerminal(e, id)) sessions.forget(id)
  })
  ipcMain.on('win:popout', (e, s: SessionInfo) => {
    if (fromMain(e) && s && sessions.has(s.sessionId)) popout(s)
  })
  ipcMain.on('app:ready', (e) => {
    if (!fromMain(e)) return
    onMainReady?.()
    onMainReady = undefined
  })

  ipcMain.handle('monitor:all', (e) => { assertMainSender(e); return monitor.all() })
  ipcMain.on('monitor:probe', (e, ids: string[]) => { if (fromMain(e) && Array.isArray(ids)) void monitor.probe(ids) })

  // Setting themeSource also flips prefers-color-scheme in every renderer.
  ipcMain.on('app:theme', (e, source: 'system' | 'dark' | 'light') => {
    if (fromMain(e) && ['system', 'dark', 'light'].includes(source)) nativeTheme.themeSource = source
  })
  ipcMain.on('app:chrome', (e, color: string, symbolColor: string, height?: number) => {
    if (!fromMain(e) || typeof color !== 'string' || typeof symbolColor !== 'string') return
    chrome = { ...chrome, color, symbolColor, height: height && height >= 24 && height <= 64 ? Math.round(height) : chrome.height }
    allWindows().forEach((w) => (w.setTitleBarOverlay?.(chrome), w.setBackgroundColor(color)))
  })

  ipcMain.handle('host:browser', async (e, hostId: string, address?: string) => {
    assertMainSender(e)
    const host = pickAddress(hostById(hostId), address)
    const s = effectiveSettings(loadStore().folders, host)
    const url = new URL(renderUrl(s.webUrl, host, s))
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`Не http(s) адрес: ${url.toString()}`)
    return openInBrowser(url.toString())
  })
  ipcMain.on('tools:start', (e, runId: string, kind: ToolKind, params: ToolParams[ToolKind]) => {
    if (!fromMain(e)) return
    const sender = e.sender
    if (!toolWindows.has(sender)) toolWindows.add(sender), sender.once('destroyed', () => tools.stopOwner(sender.id))
    tools.start(runId, kind, params, sender.id, (ev: ToolEvent) => !sender.isDestroyed() && sender.send('tools:event', runId, ev))
  })
  ipcMain.on('tools:stop', (e, runId: string) => {
    if (!fromMain(e)) return
    tools.stop(runId)
  })
  ipcMain.handle('tools:dns', (e, q) => {
    assertMainSender(e)
    return dnsQuery(q)
  })

  ipcMain.handle('host:winbox', async (e, hostId: string, address?: string) => {
    assertMainSender(e)
    const store = loadStore()
    const host = pickAddress(hostById(hostId), address)
    const s = effectiveSettings(store.folders, host)
    const login = resolveLogin(store.folders, store.credentials, host, store.secretIds)
    const path = store.settings?.winboxPath ?? 'C:\\Program Files\\MikroTik\\winbox64.exe'
    const password = store.settings?.winboxPassPassword === true ? getSecret(login.secretId) : undefined
    launchWinbox(path, host.address, login.username, password)
  })
  ipcMain.handle('host:vnc', async (e, hostId: string, address?: string) => {
    assertMainSender(e)
    const host = pickAddress(hostById(hostId), address)
    const store = loadStore()
    const config = effectiveRemote(store.folders, host).vnc
    if (!config) throw new Error('VNC для этого хоста не настроен')
    const port = config.port ?? 5900
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Неверный порт VNC')
    const win = new BrowserWindow(windowOptions({ width: 1100, height: 760, minWidth: 500, minHeight: 360, title: `${host.name} — VNC` }))
    const id = win.webContents.id
    const owner = remotePasswordOwner(store.folders, host, 'vnc', store.secretIds)
    vncConfigs.set(id, {
      hostId,
      address: host.address, port, password: owner ? getSecret(remoteSecretId('vnc', owner)) : undefined, username: config.username,
      viewOnly: !!config.viewOnly, title: `${host.name} — VNC`
    })
    transferConfigs.set(id, { hostId, address: host.address, title: host.name })
    win.on('closed', () => {
      vncConfigs.delete(id)
      transferConfigs.delete(id)
      transferRoots.delete(id)
      for (const [sessionId, session] of vncSockets) if (session.owner.id === id) {
        session.socket.destroy()
        vncSockets.delete(sessionId)
      }
    })
    load(win, { vnc: '1' })
  })
  ipcMain.handle('host:sftp', (e, hostId: string, address?: string) => {
    assertMainSender(e)
    const host = pickAddress(hostById(hostId), address)
    if (host.sshEnabled === false) throw new Error('Для SFTP включите SSH у хоста')
    const win = new BrowserWindow(windowOptions({ width: 1060, height: 700, minWidth: 650, minHeight: 420, title: `${host.name} — SFTP` }))
    const id = win.webContents.id
    transferConfigs.set(id, { hostId, address: host.address, title: host.name })
    win.on('closed', () => { transferConfigs.delete(id); transferRoots.delete(id) })
    load(win, { transfer: '1' })
  })
  ipcMain.handle('transfer:config', (e) => {
    const config = transferConfigs.get(e.sender.id)
    if (!config) throw new Error('Окно SFTP не найдено')
    return { title: config.title }
  })
  ipcMain.handle('vnc:config', (e) => {
    const config = vncConfigs.get(e.sender.id)
    if (!config) throw new Error('Окно VNC не найдено')
    const { hostId: _hostId, address: _address, port: _port, ...publicConfig } = config
    return publicConfig
  })
  const transferContext = (sender: WebContents) => {
    const config = transferConfigs.get(sender.id)
    if (!config) throw new Error('Окно SFTP не найдено')
    const store = loadStore()
    const host = pickAddress(hostById(config.hostId), config.address)
    if (host.sshEnabled === false) throw new Error('SSH для хоста отключён')
    const settings = effectiveSettings(store.folders, host)
    const login = resolveLogin(store.folders, store.credentials, host, store.secretIds)
    const verify = async (blob: Buffer) => {
      const fp = fingerprint(blob), type = keyType(blob)
      const known = getKnownKeys(host.address, settings.port)
      if (known.some((key) => key.keyType === type && key.fingerprint === fp)) return true
      const previous = known.find((key) => key.keyType === type)
      const win = BrowserWindow.fromWebContents(sender)
      if (!win) return false
      const answer = await dialog.showMessageBox(win, { type: 'warning', title: 'Ключ SSH-сервера',
        message: previous ? 'Ключ SSH-сервера изменился' : 'Новый ключ SSH-сервера',
        detail: `${host.name} (${host.address}:${settings.port})\n${type} ${fp}${previous ? `\nРанее: ${previous.fingerprint}` : ''}`,
        buttons: ['Отмена', 'Доверять'], defaultId: 0, cancelId: 0 })
      if (answer.response !== 1) return false
      trustHost(host.address, settings.port, { keyType: type, fingerprint: fp })
      return true
    }
    return { host, settings, username: login.username ?? '', password: getSecret(login.secretId), verify }
  }
  const localPath = (sender: WebContents, path: string) => {
    const root = transferRoots.get(sender.id)
    if (!root || typeof path !== 'string' || !isAbsolute(path)) throw new Error('Выберите локальную папку')
    const full = realpathSync(resolve(path)), rel = relative(root, full)
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error('Путь вне выбранной папки')
    return full
  }
  const remotePath = (path: string) => {
    if (typeof path !== 'string' || !path.startsWith('/') || path.includes('\0')) throw new Error('Неверный путь Linux')
    return path
  }
  ipcMain.handle('transfer:pick-local', async (e) => {
    if (!transferConfigs.has(e.sender.id)) throw new Error('Окно SFTP не найдено')
    const win = BrowserWindow.fromWebContents(e.sender)!
    const picked = await dialog.showOpenDialog(win, { properties: ['openDirectory'] })
    if (picked.canceled || !picked.filePaths[0]) return null
    const root = realpathSync(picked.filePaths[0])
    transferRoots.set(e.sender.id, root)
    return root
  })
  ipcMain.handle('transfer:local', (e, path: string) => {
    const full = localPath(e.sender, path)
    return readdirSync(full, { withFileTypes: true }).map((entry) => ({ name: entry.name, directory: entry.isDirectory(),
      size: entry.isFile() ? statSync(join(full, entry.name)).size : 0 })).sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name))
  })
  ipcMain.handle('transfer:remote', (e, path: string, sudoPassword?: string) => {
    const context = transferContext(e.sender)
    return withSftp(context.host, context.settings, context.username, context.password, context.verify,
      async (client, sftp) => sudoPassword !== undefined ? listSudo(client, remotePath(path), sudoPassword) : listRemote(sftp, remotePath(path)))
  })
  ipcMain.handle('transfer:upload', async (e, local: string, remoteDir: string, sudoPassword?: string, jobId?: string) => {
    const context = transferContext(e.sender)
    const full = localPath(e.sender, local)
    if (!statSync(full).isFile()) throw new Error('Выберите файл')
    if (sudoPassword !== undefined && typeof sudoPassword !== 'string') throw new Error('Неверный пароль sudo')
    return withSftp(context.host, context.settings, context.username, context.password, context.verify,
      async (client, sftp) => {
        const destination = `${remotePath(remoteDir).replace(/\/$/, '')}/${basename(full)}`
        const exists = await uploadTargetExists(sftp, client, remoteDir, basename(full), sudoPassword)
        if (exists) {
          const win = BrowserWindow.fromWebContents(e.sender)!
          const result = await dialog.showMessageBox(win, { type: 'question', message: `Заменить файл ${destination}?`, buttons: ['Отмена', 'Заменить'], defaultId: 0, cancelId: 0 })
          if (result.response !== 1) throw new Error('Передача отменена')
        }
        return upload(sftp, full, remoteDir, sudoPassword, client,
          (transferred, total) => { if (typeof jobId === 'string' && jobId.length <= 100 && !e.sender.isDestroyed()) e.sender.send('transfer:progress', jobId, transferred, total) })
      })
  })
  ipcMain.handle('transfer:download', async (e, remote: string, localDir: string, sudoPassword?: string, jobId?: string) => {
    const context = transferContext(e.sender)
    const destination = join(localPath(e.sender, localDir), basename(remotePath(remote)))
    if (existsSync(destination)) {
      const win = BrowserWindow.fromWebContents(e.sender)!
      const result = await dialog.showMessageBox(win, { type: 'question', message: `Заменить файл ${destination}?`, buttons: ['Отмена', 'Заменить'], defaultId: 0, cancelId: 0 })
      if (result.response !== 1) throw new Error('Передача отменена')
    }
    return withSftp(context.host, context.settings, context.username, context.password, context.verify,
      async (client, sftp) => {
        const progress = (transferred: number, total: number) => {
          if (typeof jobId === 'string' && jobId.length <= 100 && !e.sender.isDestroyed()) e.sender.send('transfer:progress', jobId, transferred, total)
        }
        return receiveFile(destination, async (temp) => {
          if (sudoPassword !== undefined) return downloadSudo(client, remote, temp, sudoPassword, (n) => progress(n, 0))
          await new Promise<void>((resolve, reject) => sftp.fastGet(remote, temp,
            { step: (transferred, _chunk, total) => progress(transferred, total) },
            (error) => error ? reject(error) : resolve()))
        })
      })
  })
  ipcMain.handle('vnc:start', async (e) => {
    const config = vncConfigs.get(e.sender.id)
    if (!config) throw new Error('Окно VNC не найдено')
    const socket = new Socket()
    socket.setTimeout(10000)
    socket.pause()
    const sessionId = randomUUID()
    vncSockets.set(sessionId, { owner: e.sender, socket })
    socket.on('data', (data) => { if (!e.sender.isDestroyed()) e.sender.send('vnc:data', sessionId, data) })
    socket.on('close', () => {
      vncSockets.delete(sessionId)
      if (!e.sender.isDestroyed()) e.sender.send('vnc:closed', sessionId)
    })
    socket.on('error', () => socket.destroy())
    socket.on('timeout', () => socket.destroy())
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once('connect', () => {
          socket.setTimeout(0)
          socket.setKeepAlive(true, 15000)
          socket.setNoDelay(true)
          resolve()
        })
        socket.once('error', reject)
        socket.once('timeout', () => reject(new Error('VNC-сервер не ответил за 10 секунд')))
        socket.connect(config.port, config.address)
      })
      return sessionId
    } catch (error) {
      socket.destroy()
      vncSockets.delete(sessionId)
      throw error
    }
  })
  ipcMain.on('vnc:ready', (e, sessionId: string) => {
    const session = vncSockets.get(sessionId)
    if (session?.owner === e.sender) session.socket.resume()
  })
  ipcMain.on('vnc:send', (e, sessionId: string, data: unknown) => {
    const session = vncSockets.get(sessionId)
    if (session?.owner !== e.sender || session.socket.destroyed) return
    if (data instanceof ArrayBuffer) session.socket.write(Buffer.from(data))
    else if (ArrayBuffer.isView(data)) session.socket.write(Buffer.from(data.buffer, data.byteOffset, data.byteLength))
  })
  ipcMain.on('vnc:close', (e, sessionId: string) => {
    const session = vncSockets.get(sessionId)
    if (session?.owner === e.sender) session.socket.destroy()
  })
  ipcMain.handle('host:rdp', async (e, hostId: string, address?: string) => {
    assertMainSender(e)
    const host = pickAddress(hostById(hostId), address)
    const store = loadStore()
    const config = effectiveRemote(store.folders, host).rdp
    if (!config) throw new Error('RDP для этого хоста не настроен')
    const port = config.port ?? 3389
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Неверный порт RDP')
    const credential = config.credentialId ? store.credentials.find((c) => c.id === config.credentialId) : undefined
    const username = credential?.username ?? config.username
    const owner = remotePasswordOwner(store.folders, host, 'rdp', store.secretIds)
    const password = credential ? getSecret(credential.id) : owner ? getSecret(remoteSecretId('rdp', owner)) : undefined
    const passwordNeedsEntry = await launchMstsc(host.address, port, username, credential ? undefined : config.domain, password)
    if (passwordNeedsEntry) void dialog.showMessageBox({ type: 'warning', title: 'RDP', message: 'mstsc открыт. Не удалось подставить сохранённый пароль; введите его в окне Windows.' })
  })
  ipcMain.handle('host:rdp-forget', async (e, hostId: string) => {
    assertMainSender(e)
    const store = loadStore()
    const host = store.hosts.find((item) => item.id === hostId)
    if (!host) throw new Error('Хост не найден')
    const port = effectiveRemote(store.folders, host).rdp?.port ?? 3389
    const targets = hostAddresses(host).flatMap((address) => [...new Set([port, 3389])].map((value) => `TERMSRV/${rdpDestination(address, value)}`))
    await deleteWindowsRdpCredentials(targets)
  })
}

/** Opens an SSH session to the host; with reuseId it is a reconnect of that closed session. */
async function connectHost(asker: WebContents, hostId: string, cols: number, rows: number, address?: string, reuseId?: string): Promise<SessionInfo> {
  if (shutdownAbort.signal.aborted) throw new Error('Pult закрывается')
  const store = loadStore()
  const host = hostById(hostId)
  if (host.sshEnabled === false) throw new Error('SSH для этого хоста отключён')
  const s = effectiveSettings(store.folders, host)
  const login = resolveLogin(store.folders, store.credentials, host, store.secretIds)
  // A chosen address is the only one tried; otherwise the one monitoring saw answer goes first, then the rest.
  if (address && !hostAddresses(host).includes(address)) throw new Error('Адрес отсутствует в настройках хоста')
  const order = address ? [address] : monitor.addressOrder(host)
  const asked: string[] = []
  const openAt = (addr: string) => {
    const at: Host = { ...host, address: addr }
    const open = async (only?: Pair) => {
      const sock = await tcpConnect(addr, s.port, undefined, shutdownAbort.signal)
      try {
        if (shutdownAbort.signal.aborted) throw new Error('Pult закрывается')
        return await sessions.open(
          at,
          s,
          { username: login.username, password: getSecret(login.secretId) },
          cols,
          rows,
          (blob) => verifyHostKey(asker, at, s.port, blob, asked),
          sock,
          only,
          (username, password) => rememberLogin(hostId, username, password),
          reuseId
        )
      } catch (err) {
        if (!sock.destroyed) sock.destroy()
        throw err
      }
    }
    return openWithKexRetry(`${addr}:${s.port}`, open, (last, tried, log) => {
      const file = saveHandshakeLog(at, log)
      return new Error(
        `${last.message}\n` +
          (tried.length > 1 ? `Перепробовал ${tried.length} сочетаний (${tried.map((p) => `${p.kex} + ${p.hostKey}`).join('; ')}), подпись не сошлась ни в одном.\n` : '') +
          (file ? `Журнал рукопожатия: ${file}` : '')
      )
    })
  }
  const { result: sessionId, address: used } = await directQueue
    .open(() => openFirstReachable(order, openAt))
    .finally(() => dropKeyQuestions(asker, asked))
  if (shutdownAbort.signal.aborted) {
    sessions.forget(sessionId)
    throw new Error('Pult закрывается')
  }
  return { sessionId, hostId, title: host.name, address: used }
}

// A second launch brings the existing window forward instead of opening another copy.
const hasSingleInstanceLock = app.requestSingleInstanceLock()
if (!hasSingleInstanceLock) app.quit()
else {
  app.on('second-instance', () => {
    const splash = BrowserWindow.getAllWindows().find(isSplash)
    if (splash) splash.focus()
    else if (mainWin) showMainWindow()
  })

  app.whenReady().then(() => {
    session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false))
    session.defaultSession.setPermissionCheckHandler(() => false)
    try { loadStore() } catch (error) {
      dialog.showErrorBox('Pult • Не удалось открыть базу', String(error))
      app.quit()
      return
    }
    const theme = loadStore().settings?.theme ?? 'system'
    nativeTheme.themeSource = theme === 'system' ? 'system' : /light|^oat$|^mist$/.test(theme) ? 'light' : 'dark'
    registerIpc()
    createMainWindow(true)
    monitor.start()
    automaticLldp.start()
    vmTimer = setInterval(vmTick, 10000)
    vmTick()
    setTimeout(() => {
      try {
        pruneBackgrounds(loadStore())
      } catch {
        /* not important enough to stop the start */
      }
    }, 10000)
    app.on('activate', showMainWindow)
  })
}

app.on('before-quit', () => {
  shutdownState.quitting = true
  monitor.stop()
  clearInterval(vmTimer)
  stopVmScans()
  tools.stopAll()
  shutdownAbort.abort()
  directQueue.stop()
  for (const { controller } of lldpRequests.values()) controller.abort()
  lldpRequests.clear()
  for (const { socket } of vncSockets.values()) socket.destroy()
  vncSockets.clear()
  sessions.closeAll()
})

app.on('window-all-closed', () => app.quit())

import { app, safeStorage } from 'electron'
import { copyFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { join } from 'path'
import type { Host, Store, StoreSnapshot, VmPlacement } from '@shared/types'
import { cleanHostLldp, retainLldpBindings, type LldpSnapshot } from '@shared/lldp'

// A JSON file in userData: one per Windows account, never synced anywhere.
const file = () => join(app.getPath('userData'), 'store.json')

export interface KnownHost {
  keyType: string
  fingerprint: string
  addedAt: string
  /**
   * Keys of other types trusted for the same address:port. A device often has several (DSA, RSA,
   * ECDSA) and offers a different one per algorithm profile; files written before 0.3.3 have none.
   */
  others?: Omit<KnownHost, 'others'>[]
}

interface OnDisk extends Store {
  /** Secret id → value encrypted with safeStorage (DPAPI on Windows), base64. See snmpSecretId. */
  secrets: Record<string, string>
  /** "address:port" → trusted host key. */
  knownHosts: Record<string, KnownHost>
}

const SAMPLE: OnDisk = {
  folders: [
    { id: 'f-hq', parentId: null, name: 'Главный офис', kind: 'building', tint: 'blue', defaults: {} },
    { id: 'f-hq-1', parentId: 'f-hq', name: 'Этаж 1', kind: 'floor', tint: 'indigo', defaults: {} },
    { id: 'f-hq-1-srv', parentId: 'f-hq-1', name: 'Серверная', kind: 'room', tint: 'purple', defaults: { username: 'admin' } },
    { id: 'f-hq-1-srv-k1', parentId: 'f-hq-1-srv', name: 'Кросс 1', kind: 'cross', tint: 'orange', defaults: {} },
    { id: 'f-mikrotik', parentId: null, name: 'MikroTik', tint: 'teal', defaults: { username: 'admin', winbox: true, webUrl: 'http://{address}' } }
  ],
  hosts: [
    { id: 'h-1', folderId: 'f-hq-1-srv', name: 'sw-core-01', address: '192.168.1.10', overrides: {} },
    { id: 'h-2', folderId: 'f-hq-1-srv-k1', name: 'sw-access-01', address: '192.168.1.11', overrides: {} },
    { id: 'h-3', folderId: 'f-mikrotik', name: 'gw-office', address: '192.168.1.1', overrides: {} }
  ],
  credentials: [],
  maps: [],
  workspaces: [],
  secrets: {},
  knownHosts: {}
}

let disk: OnDisk

/** Old installations may still contain jump-host settings; the removed feature must not be re-exported. */
function withoutLegacyJump<T extends object>(value: T): T {
  if (!('jump' in value)) return value
  const { jump: _jump, ...rest } = value
  return rest as T
}

function vmDescription(placement: VmPlacement): string {
  return `${placement.hostName}${placement.hostIp ? ` (${placement.hostIp})` : ''}`
}

function replaceVmDescription(description: string | undefined, previous: string | undefined, next: string): string {
  const rest = (description ?? '').split(/\r?\n/).filter((line) => line.trim() && line.trim() !== previous).join('\n')
  return [next, rest].filter(Boolean).join('\n')
}

/** Saved placements gain the current description format before another network check. */
function ensureVmFields(host: Host): Host {
  const vm = host.vm
  if (!vm?.placement || vm.kind.endsWith('-host')) return host
  const placement = vm.placement
  const managedDescription = vmDescription(placement)
  if (vm.managedDescription === managedDescription) return host
  return {
    ...host,
    name: placement.vmName?.trim() || host.name,
    description: replaceVmDescription(host.description, vm.managedDescription, managedDescription),
    vm: { ...vm, managedDescription }
  }
}

function read(): OnDisk {
  if (!disk) {
    let loaded: Partial<OnDisk> = {}
    if (existsSync(file())) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(file(), 'utf8'))
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('формат базы')
        loaded = parsed as Partial<OnDisk>
        if (!Array.isArray(loaded.hosts) || !Array.isArray(loaded.folders) ||
          loaded.hosts.some(h => !h || !h.overrides || typeof h.overrides !== 'object') ||
          loaded.folders.some(f => !f || !f.defaults || typeof f.defaults !== 'object') ||
          [loaded.credentials, loaded.maps, loaded.workspaces].some(v => v !== undefined && !Array.isArray(v)) ||
          [loaded.knownHosts, loaded.secrets, loaded.settings].some(v => v !== undefined && (!v || typeof v !== 'object' || Array.isArray(v)))) {
          throw new Error('структура базы')
        }
      } catch {
        throw new Error(`Не удалось прочитать ${file()}. Проверьте права доступа и целостность файла. Сохраните его копию перед восстановлением из резервной копии ${file()}.bak.`)
      }
    } else {
      loaded = JSON.parse(JSON.stringify(SAMPLE))
    }
    // Files from older versions lack the newer collections.
    disk = {
      folders: [],
      hosts: [],
      credentials: [],
      maps: [],
      workspaces: [],
      secrets: {},
      knownHosts: {},
      ...loaded
    }
    if (!Array.isArray(disk.folders)) disk.folders = []
    if (!Array.isArray(disk.hosts)) disk.hosts = []
    if (!Array.isArray(disk.credentials)) disk.credentials = []
    if (!Array.isArray(disk.maps)) disk.maps = []
    if (!Array.isArray(disk.workspaces)) disk.workspaces = []
    if (!disk.secrets || typeof disk.secrets !== 'object' || Array.isArray(disk.secrets)) disk.secrets = {}
    if (!disk.knownHosts || typeof disk.knownHosts !== 'object' || Array.isArray(disk.knownHosts)) disk.knownHosts = {}
    const hadJump = !!disk.settings && 'jump' in disk.settings
      || disk.folders.some((folder) => 'jump' in folder.defaults)
      || disk.hosts.some((host) => 'jump' in host.overrides)
    if (disk.settings) disk.settings = withoutLegacyJump(disk.settings)
    disk.folders = disk.folders.map((folder) => ({ ...folder, defaults: withoutLegacyJump(folder.defaults) }))
    disk.hosts = disk.hosts.map((host) => ({ ...host, overrides: withoutLegacyJump(host.overrides) }))
    const cleaned = cleanHostLldp(disk.hosts)
    disk.hosts = cleaned.map(ensureVmFields)
    let migrated = false
    for (const [id, value] of Object.entries(disk.secrets)) {
      if (typeof value === 'string' && value.startsWith('plain:') && canEncrypt()) {
        disk.secrets[id] = encrypt(Buffer.from(value.slice(6), 'base64').toString())
        migrated = true
      }
    }
    if (migrated || hadJump || disk.hosts.some((host, i) => host !== cleaned[i])) write(migrated)
  }
  return disk
}

function write(migrated = false): void {
  const tmp = file() + '.tmp'
  writeFileSync(tmp, JSON.stringify(disk, null, 2), { mode: 0o600 })
  if (existsSync(file())) {
    copyFileSync(migrated ? tmp : file(), file() + '.bak.tmp')
    renameSync(file() + '.bak.tmp', file() + '.bak')
  }
  renameSync(tmp, file())
}

export function loadStore(): StoreSnapshot {
  const { secrets, knownHosts: _k, ...rest } = read()
  return { ...JSON.parse(JSON.stringify(rest)), secretIds: Object.keys(secrets) }
}

/** Renderer sends the editable collections; secrets are kept, minus those of deleted items. */
export function saveStore(next: Store, importing = false): StoreSnapshot {
  const d = read()
  const alive = new Set([...next.folders, ...next.hosts, ...next.credentials].map((x) => x.id))
  const owner = (secretId: string) => secretId.replace(/^(snmp|vnc|rdp|rdp-token):/, '')
  const secrets = Object.fromEntries(Object.entries(d.secrets).filter(([id]) => !id.startsWith('rdp-token:') && alive.has(owner(id))))
  const previous = new Map(d.hosts.map((h) => [h.id, h]))
  const hosts = cleanHostLldp(next.hosts).map((h) => {
    const old = previous.get(h.id)
    // A background VM check may have finished while the host editor was open.
    const freshVm = !importing && old?.vm && h.vm?.kind === old.vm.kind && h.vm.revision !== old.vm.revision
    const vm: Host['vm'] = freshVm && old?.vm && h.vm
      ? { ...h.vm, placement: old.vm.placement, managedDescription: old.vm.managedDescription, error: old.vm.error, errorAt: old.vm.errorAt, revision: old.vm.revision }
      : h.vm
    const name = freshVm && old?.vm?.placement?.vmName ? old.name : h.name
    let description = freshVm && old?.vm?.managedDescription
      ? replaceVmDescription(h.description, h.vm?.managedDescription, old.vm.managedDescription)
      : h.description
    if (!importing && old?.vm?.kind !== h.vm?.kind && old?.vm?.managedDescription) {
      description = replaceVmDescription(description, old.vm.managedDescription, '')
    }
    if (!importing && old && (h.lldpRevision ?? 0) !== (old.lldpRevision ?? 0)) {
      return ensureVmFields({ ...h, name, description, vm, lldp: old.lldp, lldpRevision: old.lldpRevision })
    }
    const changed = importing || JSON.stringify(h.lldp) !== JSON.stringify(old?.lldp)
    return ensureVmFields({ ...h, name, description, vm, lldpRevision: (old?.lldpRevision ?? 0) + (changed ? 1 : 0) })
  })
  disk = {
    ...d,
    folders: next.folders.map((folder) => ({ ...folder, defaults: withoutLegacyJump(folder.defaults) })),
    hosts: cleanHostLldp(hosts).map((host) => ({ ...host, overrides: withoutLegacyJump(host.overrides) })),
    credentials: next.credentials, maps: next.maps, workspaces: next.workspaces ?? [],
    settings: next.settings && withoutLegacyJump(next.settings), secrets
  }
  write()
  return loadStore()
}

/** Apply a VM scan to the latest host without replacing edits made in the UI. */
export function saveVmResult(hostId: string, kind: NonNullable<Host['vm']>['kind'], placement?: Omit<VmPlacement, 'previousHostName' | 'movedAt'>, error?: string): StoreSnapshot {
  const host = read().hosts.find((h) => h.id === hostId)
  if (!host || host.vm?.kind !== kind) return loadStore()
  const previous = host.vm.placement
  const physical = kind.endsWith('-host')
  const moved = !physical && !!(previous && placement && previous.hostName.toLowerCase() !== placement.hostName.toLowerCase())
  const managedDescription = physical ? undefined : placement ? vmDescription(placement) : host.vm.managedDescription
  if (placement) {
    host.name = placement.vmName?.trim() || host.name
    if (!physical) host.description = replaceVmDescription(host.description, host.vm.managedDescription, managedDescription!)
  }
  host.vm = {
    ...host.vm,
    managedDescription,
    placement: placement ? {
      ...placement,
      previousHostName: moved ? previous!.hostName : previous?.previousHostName,
      movedAt: moved ? placement.checkedAt : previous?.movedAt
    } : previous,
    error: error || undefined,
    errorAt: error ? Date.now() : undefined,
    revision: (host.vm.revision ?? 0) + 1
  }
  write()
  return loadStore()
}

/** Patch only the latest host, preserving concurrent edits and user bindings. */
export function saveAutomaticLldp(hostId: string, snapshot: LldpSnapshot): StoreSnapshot {
  const d = read()
  const host = d.hosts.find((h) => h.id === hostId)
  if (!host) return loadStore()
  host.lldp = retainLldpBindings(snapshot, host.lldp)
  host.lldpRevision = (host.lldpRevision ?? 0) + 1
  write()
  return loadStore()
}

export function setSecret(id: string, value: string | null): StoreSnapshot {
  const d = read()
  if (value === null || value === '') delete d.secrets[id]
  else d.secrets[id] = encrypt(value)
  write()
  return loadStore()
}

export function getSecret(id: string | undefined): string | undefined {
  const v = id ? read().secrets[id] : undefined
  return v === undefined ? undefined : decrypt(v)
}

/** Every key trusted for address:port, one per key type. */
export function getKnownKeys(address: string, port: number): Omit<KnownHost, 'others'>[] {
  const k = read().knownHosts[`${address}:${port}`]
  if (!k) return []
  const { others, ...main } = k
  return [main, ...(others ?? [])]
}

/** Trust a key: it replaces the key of the same type and keeps keys of other types. */
export function trustHost(address: string, port: number, key: Omit<KnownHost, 'addedAt' | 'others'>): void {
  const id = `${address}:${port}`
  const rest = getKnownKeys(address, port).filter((k) => k.keyType !== key.keyType)
  read().knownHosts[id] = { ...key, addedAt: new Date().toISOString(), ...(rest.length ? { others: rest } : {}) }
  write()
}

/** For export: the editable collections, trusted host keys and, only when asked, secrets in plain text. */
export function dumpStore(withSecrets: boolean): { store: Store; knownHosts: Record<string, KnownHost>; secrets?: Record<string, string> } {
  const { secrets, knownHosts, ...store } = JSON.parse(JSON.stringify(read())) as OnDisk
  const plainSecrets = withSecrets
    ? Object.fromEntries(
        Object.keys(secrets).flatMap((id) => {
          const v = decrypt(secrets[id])
          if (v === undefined) throw new Error('Не удалось расшифровать один из паролей. Экспорт отменён.')
          return [[id, v]]
        })
      )
    : undefined
  return {
    store,
    knownHosts,
    secrets: plainSecrets
  }
}

/**
 * Writes an imported store. Secrets come in plain text and are encrypted for this machine;
 * known host keys only fill gaps, so a key trusted here is never replaced from a file.
 */
export function applyImport(next: Store, knownHosts: Record<string, KnownHost>, secrets: Record<string, string>, replace = false): StoreSnapshot {
  const d = read()
  const nextSecrets: Record<string, string> = replace ? {} : { ...d.secrets }
  for (const [id, v] of Object.entries(secrets)) if (v) nextSecrets[id] = encrypt(v)
  disk = { ...d, secrets: nextSecrets, knownHosts: { ...knownHosts, ...d.knownHosts } }
  try { return saveStore(next, true) }
  catch (error) { disk = d; throw error }
}

function canEncrypt(): boolean {
  return safeStorage.isEncryptionAvailable() &&
    (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend?.() !== 'basic_text')
}

function encrypt(v: string): string {
  if (!canEncrypt()) throw new Error('Защищённое хранилище ОС недоступно. Пароль не сохранён.')
  return safeStorage.encryptString(v).toString('base64')
}

function decrypt(v: string): string | undefined {
  try {
    if (v.startsWith('plain:')) return Buffer.from(v.slice(6), 'base64').toString()
    return safeStorage.decryptString(Buffer.from(v, 'base64'))
  } catch {
    return undefined
  }
}

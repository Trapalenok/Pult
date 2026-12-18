import { useState, type ReactNode } from 'react'
import type { Host, StoreSnapshot } from '@shared/types'
import { Field, Group, Row, Select, Sheet, Toggle } from '../design/components'

export interface BulkHostChanges {
  sshEnabled?: boolean
  sshPort?: number
  sshCredentialId?: string | null
  vncEnabled?: boolean
  vncPort?: number
  vncUsername?: string
  vncViewOnly?: boolean
  vncPassword?: string
  rdpEnabled?: boolean
  rdpPort?: number
  rdpCredentialId?: string | null
  rdpUsername?: string
  rdpDomain?: string
  rdpPassword?: string
}

export function applyBulkHostChanges(host: Host, c: BulkHostChanges): Host {
  const overrides = { ...host.overrides }
  if (c.sshPort !== undefined) overrides.port = c.sshPort
  if (c.sshCredentialId !== undefined) {
    overrides.credentialId = c.sshCredentialId || undefined
    if (c.sshCredentialId) overrides.username = undefined
  }
  const remote = { ...host.remote }
  if (c.vncEnabled === false) remote.vnc = null
  else if (c.vncEnabled === true || c.vncPort !== undefined || c.vncUsername !== undefined || c.vncViewOnly !== undefined)
    remote.vnc = {
      ...remote.vnc, port: c.vncPort ?? remote.vnc?.port ?? 5900,
      username: c.vncUsername !== undefined ? c.vncUsername || undefined : remote.vnc?.username,
      viewOnly: c.vncViewOnly ?? remote.vnc?.viewOnly
    }
  if (c.rdpEnabled === false) remote.rdp = null
  else if (c.rdpEnabled === true || c.rdpPort !== undefined || c.rdpCredentialId !== undefined || c.rdpUsername !== undefined || c.rdpDomain !== undefined)
    remote.rdp = {
      ...remote.rdp, port: c.rdpPort ?? remote.rdp?.port ?? 3389,
      credentialId: c.rdpCredentialId !== undefined ? c.rdpCredentialId || undefined : remote.rdp?.credentialId,
      username: c.rdpUsername !== undefined ? c.rdpUsername || undefined : remote.rdp?.username,
      domain: c.rdpDomain !== undefined ? c.rdpDomain || undefined : remote.rdp?.domain
    }
  return { ...host, overrides, remote, sshEnabled: c.sshEnabled ?? host.sshEnabled }
}

export function BulkHostSheet({ store, hostIds, onCancel, onApply }: {
  store: StoreSnapshot
  hostIds: string[]
  onCancel(): void
  onApply(changes: BulkHostChanges): void
}) {
  const [selected, setSelected] = useState<Set<keyof BulkHostChanges>>(new Set())
  const [values, setValues] = useState({
    sshEnabled: true, sshPort: '22', sshCredentialId: '',
    vncEnabled: true, vncPort: '5900', vncUsername: '', vncViewOnly: false, vncPassword: '',
    rdpEnabled: true, rdpPort: '3389', rdpCredentialId: '', rdpUsername: '', rdpDomain: '', rdpPassword: ''
  })
  const set = <K extends keyof typeof values>(key: K, value: (typeof values)[K]) => setValues((v) => ({ ...v, [key]: value }))
  const row = (key: keyof BulkHostChanges, label: string, control: ReactNode) => (
    <Row label={<label className="bulk-row-label"><input type="checkbox" checked={selected.has(key)} onChange={(e) => setSelected((old) => { const next = new Set(old); e.target.checked ? next.add(key) : next.delete(key); return next })} />{label}</label>}>
      <span className="bulk-row-control">{control}</span>
    </Row>
  )
  const port = (key: 'sshPort' | 'vncPort' | 'rdpPort') => <Field inputMode="numeric" value={values[key]} onChange={(e) => set(key, e.target.value.replace(/\D/g, ''))} />
  const valid = [...selected].every((key) => !(['sshPort', 'vncPort', 'rdpPort'] as string[]).includes(key) || (Number(values[key as 'sshPort']) >= 1 && Number(values[key as 'sshPort']) <= 65535))
  const apply = () => {
    const changes: BulkHostChanges = {}
    for (const key of selected) {
      const value = values[key]
      ;(changes as Record<string, unknown>)[key] = key.endsWith('Port') ? Number(value) : key.endsWith('CredentialId') ? value || null : value
    }
    onApply(changes)
  }
  return <Sheet title={`Изменить хосты (${hostIds.length})`} onCancel={onCancel} onDone={apply} doneDisabled={!selected.size || !valid} doneLabel="Применить">
    <Group footer="Галочка слева выбирает поле для изменения. Остальные настройки каждого хоста сохраняются.">
      {row('sshEnabled', 'SSH', <Toggle checked={values.sshEnabled} onChange={(v) => set('sshEnabled', v)} label="SSH включён" />)}
      {row('sshPort', 'Порт SSH', port('sshPort'))}
      {row('sshCredentialId', 'Учётка SSH', <Select value={values.sshCredentialId} onChange={(v) => set('sshCredentialId', v)} options={[{ value: '', label: 'Без сохранённой учётки' }, ...store.credentials.map((c) => ({ value: c.id, label: `${c.name} · ${c.username}` }))]} />)}
    </Group>
    <Group header="VNC">
      {row('vncEnabled', 'VNC', <Toggle checked={values.vncEnabled} onChange={(v) => set('vncEnabled', v)} label="VNC включён" />)}
      {row('vncPort', 'Порт', port('vncPort'))}
      {row('vncUsername', 'Пользователь', <Field value={values.vncUsername} onChange={(e) => set('vncUsername', e.target.value)} />)}
      {row('vncViewOnly', 'Режим', <Select value={values.vncViewOnly ? 'view' : 'control'} onChange={(v) => set('vncViewOnly', v === 'view')} options={[{ value: 'control', label: 'Управление' }, { value: 'view', label: 'Только просмотр' }]} />)}
      {row('vncPassword', 'Новый пароль', <Field type="password" value={values.vncPassword} onChange={(e) => set('vncPassword', e.target.value)} placeholder="Пусто — удалить пароль" />)}
    </Group>
    <Group header="RDP">
      {row('rdpEnabled', 'RDP', <Toggle checked={values.rdpEnabled} onChange={(v) => set('rdpEnabled', v)} label="RDP включён" />)}
      {row('rdpPort', 'Порт', port('rdpPort'))}
      {row('rdpCredentialId', 'Учётка Windows', <Select value={values.rdpCredentialId} onChange={(v) => set('rdpCredentialId', v)} options={[{ value: '', label: 'Логин из карточки хоста' }, ...store.credentials.map((c) => ({ value: c.id, label: `${c.name} · ${c.username}` }))]} />)}
      {row('rdpUsername', 'Пользователь', <Field value={values.rdpUsername} onChange={(e) => set('rdpUsername', e.target.value)} />)}
      {row('rdpDomain', 'Домен', <Field value={values.rdpDomain} onChange={(e) => set('rdpDomain', e.target.value)} />)}
      {row('rdpPassword', 'Новый пароль', <Field type="password" value={values.rdpPassword} onChange={(e) => set('rdpPassword', e.target.value)} placeholder="Пусто — удалить пароль" />)}
    </Group>
  </Sheet>
}

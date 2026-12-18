import { useEffect, useState } from 'react'
import { retainLldpBindings } from '@shared/lldp'
import { effectiveRemote, effectiveSettings, remotePasswordOwner } from '@shared/inherit'
import { MAX_ADDRESSES, remoteSecretId, type Host, type HostIcon, type StoreSnapshot } from '@shared/types'
import { Button, Field, Group, IconButton, Row, Select, Sheet, Toggle } from '../design/components'
import { folderPath, HOST_ICONS, newId } from '../util'
import { CommunityRow, connectionRows, FolderSelect, IconChoice, inheritedLogin, initialLogin, LoginRows, TintPicker, type LoginDraft } from './fields'
import { LldpHostSection } from './LldpHostSection'

export interface SecretEdits {
  login: LoginDraft
  /** undefined = unchanged, null = remove, string = set. */
  community: string | null | undefined
  vnc?: string | null
  rdp?: string | null
}

interface Props {
  store: StoreSnapshot
  host: Host | null
  defaultFolderId: string | null
  onCancel(): void
  onSave(host: Host, secrets: SecretEdits): void
  onDelete(host: Host): void
}

export function HostSheet({ store, host, defaultFolderId, onCancel, onSave, onDelete }: Props) {
  const [draft, setDraft] = useState<Host>(host ?? { id: newId(), folderId: defaultFolderId, name: '', address: '', overrides: {} })
  const [login, setLogin] = useState<LoginDraft>(() => initialLogin(draft.id, draft.overrides, store.secretIds))
  const [community, setCommunity] = useState('')
  const [clearCommunity, setClearCommunity] = useState(false)
  const [remotePasswords, setRemotePasswords] = useState({ vnc: '', rdp: '' })
  const [clearRemote, setClearRemote] = useState({ vnc: false, rdp: false })
  const liveHost = store.hosts.find((h) => h.id === draft.id)
  useEffect(() => {
    if (!liveHost) return
    setDraft((d) => (d.lldpRevision ?? 0) === (liveHost.lldpRevision ?? 0) ? d : {
      ...d, lldpRevision: liveHost.lldpRevision,
      lldp: liveHost.lldp ? retainLldpBindings(liveHost.lldp, d.lldp) : undefined
    })
  }, [liveHost?.lldpRevision])

  // What the host gets from its folders if a field is left empty.
  const inherited = effectiveSettings(store.folders, { ...draft, overrides: {} })
  const inheritedRemote = effectiveRemote(store.folders, { ...draft, remote: undefined })
  const rows = connectionRows({ value: draft.overrides, inherited, onChange: (overrides) => setDraft({ ...draft, overrides }) })
  const snmpOn = draft.overrides.snmp ?? inherited.snmp
  const validPort = (p?: number) => p === undefined || (Number.isInteger(p) && p >= 1 && p <= 65535)
  const valid = draft.address.trim().length > 0 && validPort(draft.overrides.port) && validPort(draft.remote?.vnc?.port) && validPort(draft.remote?.rdp?.port)

  const extra = draft.addresses ?? []
  const setExtra = (list: string[]) => setDraft({ ...draft, addresses: list })

  const save = () => {
    const address = draft.address.trim()
    const more = [...new Set(extra.map((a) => a.trim()).filter((a) => a && a !== address))].slice(0, MAX_ADDRESSES - 1)
    const { addresses: _old, ...rest } = draft
    onSave(
      { ...rest, ...(more.length ? { addresses: more } : {}), name: draft.name.trim() || address, address, description: draft.description?.trim() || undefined },
      { login, community: community ? community : clearCommunity ? null : undefined,
        vnc: remotePasswords.vnc || (clearRemote.vnc ? null : undefined),
        rdp: remotePasswords.rdp || (clearRemote.rdp ? null : undefined) }
    )
  }

  return (
    <Sheet title={host ? 'Изменить хост' : 'Новый хост'} onCancel={onCancel} onDone={save} doneDisabled={!valid} doneLabel={host ? 'Готово' : 'Сохранить'}>
      <Group
        footer={
          extra.length
            ? 'Мониторинг пингует каждый адрес. Подключение, браузер и WinBox идут на первый ответивший по порядку; другой адрес можно выбрать в меню хоста «•••».'
            : undefined
        }
      >
        <Row label={extra.length ? 'Адрес 1' : 'Адрес'}>
          <Field autoFocus value={draft.address} placeholder="192.168.1.10 или sw-core.corp.local" onChange={(e) => setDraft({ ...draft, address: e.target.value })} />
        </Row>
        {extra.map((a, i) => (
          <Row key={i} label={`Адрес ${i + 2}`}>
            <span className="addr-row">
              <Field value={a} placeholder="другой адрес этого же устройства" onChange={(e) => setExtra(extra.map((x, j) => (j === i ? e.target.value : x)))} />
              <IconButton icon="xmark" label="Убрать адрес" onClick={() => setExtra(extra.filter((_, j) => j !== i))} />
            </span>
          </Row>
        ))}
        {extra.length < MAX_ADDRESSES - 1 && (
          <Row label="">
            <Button variant="plain" size="sm" icon="plus" onClick={() => setExtra([...extra, ''])}>Ещё адрес</Button>
          </Row>
        )}
        <Row label="Название">
          <Field value={draft.name} placeholder={draft.address || 'sw-core-01'} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
        </Row>
        <Row label="Описание">
          <textarea className="ds-field host-description-input" value={draft.description ?? ''} placeholder="Показывается в списке хостов, если заполнено" onChange={(e) => setDraft({ ...draft, description: e.target.value })} />
        </Row>
        {rows.port}
        <Row label="Папка" icon="folder" tint="gray">
          <FolderSelect folders={store.folders} value={draft.folderId} onChange={(folderId) => setDraft({ ...draft, folderId })} />
        </Row>
      </Group>

      <Group header="Учётные данные" footer="Выберите сохранённую учётку или введите логин и пароль. Пароли хранятся зашифрованными средствами Windows (DPAPI).">
        <LoginRows store={store} ownerId={draft.id} draft={login} onChange={setLogin} inherited={inheritedLogin(store, draft.folderId)} />
        <Row label="Ключ">
          <Field value={draft.privateKeyPath ?? ''} placeholder="C:\Users\…\.ssh\id_rsa (необязательно)" onChange={(e) => setDraft({ ...draft, privateKeyPath: e.target.value || undefined })} />
        </Row>
      </Group>

      <Group header="Подключение" footer="«Авто» подходит для нового и старого оборудования. В профиле «Старые в приоритете» старые шифры и HMAC предпочтительны, а современные методы обмена ключами пробуются первыми для быстрого подключения; старые DH остаются запасным вариантом.">
        {rows.algo}
      </Group>

      <Group header="Мониторинг" footer="Ping и SNMP (UDP 161) идут мимо SSH и не занимают VTY-линии. SNMP показывает имя, аптайм и температуру.">
        {rows.ping}
        {rows.snmp}
        {snmpOn && (
          <CommunityRow
            store={store}
            ownerId={draft.id}
            probe={{ ...draft }}
            value={community}
            cleared={clearCommunity}
            onChange={(v) => { setCommunity(v); if (v) setClearCommunity(false) }}
            onClear={() => setClearCommunity(true)}
          />
        )}
      </Group>

      <Group header="Автоматический LLDP" footer="При включённом SNMP и сохранённом community соседи читаются автоматически раз в 5 минут. Community может наследоваться от папки. Настройка применяется кнопкой «Готово».">
        <Row label="Обновлять LLDP автоматически">
          <Toggle checked={draft.lldpAuto !== false} onChange={(lldpAuto) => setDraft((d) => ({ ...d, lldpAuto }))} label="Обновлять LLDP автоматически" />
        </Row>
      </Group>
      <LldpHostSection hostId={draft.id} saved={!!host} value={draft.lldp} store={store} onChange={(lldp) => setDraft((d) => ({ ...d, lldp }))} />

      <Group header="Интеграции" footer="В веб-адресе можно использовать {address}, {port}, {name}.">
        {rows.web}
        {rows.winbox}
      </Group>

      <Group header="Протоколы подключения" footer="Отключённый SSH не запускается по двойному щелчку или из меню. VNC открывается в Pult, RDP — в системном mstsc Windows. Пароли протоколов хранятся отдельно.">
        <Row label="SSH"><Toggle checked={draft.sshEnabled !== false} label="SSH включён" onChange={(on) => setDraft((d) => ({ ...d, sshEnabled: on }))} /></Row>
        {(['vnc', 'rdp'] as const).map((protocol) => {
          const ownConfig = draft.remote?.[protocol]
          const config = ownConfig === undefined ? inheritedRemote[protocol] : ownConfig
          const rdpConfig = protocol === 'rdp' ? config as { credentialId?: string; domain?: string } | null | undefined : undefined
          const vncConfig = protocol === 'vnc' ? config as { viewOnly?: boolean } | null | undefined : undefined
          const mode = ownConfig === null ? 'off' : ownConfig ? 'on' : 'inherit'
          const port = protocol === 'vnc' ? 5900 : 3389
          const saved = store.secretIds.includes(remoteSecretId(protocol, draft.id)) && !clearRemote[protocol]
          const inheritedPassword = !saved && remotePasswordOwner(store.folders, draft, protocol, store.secretIds)
          const update = (patch: Record<string, unknown>) => setDraft((d) => ({ ...d, remote: {
            ...d.remote, [protocol]: { ...config, ...patch }
          } }))
          return <div key={protocol}>
            <Row label={protocol.toUpperCase()}>
              <Select value={mode} onChange={(value) => setDraft((d) => ({ ...d, remote: {
                ...d.remote, [protocol]: value === 'inherit' ? undefined : value === 'off' ? null : { ...config, port: config?.port ?? port }
              } }))} options={[
                { value: 'inherit', label: inheritedRemote[protocol] ? 'Из папки (включён)' : 'Из папки (выключен)' },
                { value: 'on', label: 'Включить для хоста' },
                { value: 'off', label: 'Выключить для хоста' }
              ]} />
            </Row>
            {config && <>
              <Row label="Порт"><Field inputMode="numeric" value={config.port ?? port} onChange={(e) => update({ port: Number(e.target.value.replace(/\D/g, '')) || undefined })} /></Row>
              {protocol === 'rdp' && <Row label="Учётка Windows"><Select value={rdpConfig?.credentialId ?? ''} onChange={(credentialId) => update({ credentialId: credentialId || undefined })} options={[{ value: '', label: 'Логин и пароль для хоста или папки' }, ...store.credentials.map((c) => ({ value: c.id, label: `${c.name} · ${c.username}` }))]} /></Row>}
              {(protocol === 'vnc' || !('credentialId' in config && config.credentialId)) && <Row label="Пользователь"><Field value={config.username ?? ''} placeholder={protocol === 'vnc' ? 'если сервер требует' : 'логин Windows'} onChange={(e) => update({ username: e.target.value || undefined })} /></Row>}
              {protocol === 'rdp' && !rdpConfig?.credentialId && <Row label="Домен"><Field value={rdpConfig?.domain ?? ''} placeholder="необязательно" onChange={(e) => update({ domain: e.target.value || undefined })} /></Row>}
              {protocol === 'vnc' && <Row label="Режим"><Select value={vncConfig?.viewOnly ? 'view' : 'control'} onChange={(v) => update({ viewOnly: v === 'view' })} options={[{ value: 'control', label: 'Управление' }, { value: 'view', label: 'Только просмотр' }]} /></Row>}
              {(protocol === 'vnc' || !('credentialId' in config && config.credentialId)) && <Row label="Пароль"><span className="addr-row"><Field type="password" value={remotePasswords[protocol]} placeholder={saved ? 'Сохранён; пусто — оставить' : inheritedPassword ? 'Пароль из папки; пусто — оставить' : 'необязательно'} onChange={(e) => { const v = e.target.value; setRemotePasswords((p) => ({ ...p, [protocol]: v })); if (v) setClearRemote((p) => ({ ...p, [protocol]: false })) }} />{saved && <Button variant="plain" size="sm" onClick={() => setClearRemote((p) => ({ ...p, [protocol]: true }))}>Удалить</Button>}</span></Row>}
            </>}
          </div>
        })}
      </Group>

      <Group header="Определение имени" footer="Для VM Pult узнаёт имя физического сервера через Hyper-V KVP или VMware. Для физического хоста читает его собственное имя: Windows через WMI/DCOM с учёткой RDP или текущей учёткой Windows, Linux через SSH. Опрос запускается вручную или по интервалу в настройках.">
        <Row label="Тип хоста">
          <Select value={draft.vm?.kind ?? 'off'} onChange={(kind) => setDraft((d) => ({ ...d, vm: kind === 'off' ? undefined : d.vm?.kind === kind ? d.vm : { kind: kind as 'windows' | 'linux' | 'windows-host' | 'linux-host' } }))} options={[{ value: 'off', label: 'Выключено' }, { value: 'windows', label: 'Windows VM' }, { value: 'linux', label: 'Linux VM' }, { value: 'windows-host', label: 'Физический Windows' }, { value: 'linux-host', label: 'Физический Linux' }]} />
        </Row>
        {draft.vm?.placement && <Row label="Последний результат" detail={`${draft.vm.placement.hostName}${draft.vm.placement.hostIp ? ` · ${draft.vm.placement.hostIp}` : ''}`} />}
      </Group>

      <Group header="Значок и цвет" footer={draft.folderId ? `Без цвета берётся цвет папки «${folderPath(store.folders, draft.folderId)}». «Авто»: роутер для хостов с WinBox, иначе сервер.` : '«Авто»: роутер для хостов с WinBox, иначе сервер.'}>
        <Row
          label={
            <IconChoice<HostIcon | 'auto'>
              label="Значок"
              value={draft.icon ?? 'auto'}
              onChange={(icon) => setDraft({ ...draft, icon: icon === 'auto' ? undefined : icon })}
              options={[{ value: 'auto', label: 'Авто', icon: 'dash' }, ...HOST_ICONS.map((x) => ({ value: x.icon, label: x.label, icon: x.icon }))]}
            />
          }
        />
        <Row label={<TintPicker value={draft.tint} onChange={(tint) => setDraft({ ...draft, tint })} />} />
      </Group>

      {host && (
        <div className="sheet-danger">
          <Button variant="destructive" icon="trash" onClick={() => onDelete(host)}>Удалить хост</Button>
        </div>
      )}
    </Sheet>
  )
}

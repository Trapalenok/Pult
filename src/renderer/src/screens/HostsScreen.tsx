import { useEffect, useMemo, useState, type DragEvent, type MouseEvent } from 'react'
import { effectiveRemote, effectiveSettings, folderChain, INHERIT_LABEL, ownFields, resolveLogin } from '@shared/inherit'
import { hostAddresses, type AppSettings, type Folder, type Host, type HostStatus, type StoreSnapshot } from '@shared/types'
import { Badge, Button, EmptyState, HealthDot, IconButton, MenuButton, openActionMenu, openContextMenu, SearchField, Segmented, Select, Sparkline, StatusDot, Tile, type MenuItem } from '../design/components'
import { Icon } from '../design/icons'
import { HOST_TYPE, dropTarget, startDrag, TYPE, type MoveItems } from '../dnd'
import { addressAlive, compareHostIp, folderPath, formatRtt, formatUptime, health, healthSummary, hostIcon, hostSearchText, hostsInSubtree, hostTint, kindMeta, perAddress, preferredAddress, subtreeIds } from '../util'

interface Props {
  store: StoreSnapshot
  status: Map<string, HostStatus>
  folderId: string | null
  onOpenFolder(id: string | null): void
  /** "Назад": the folder opened before this one, else one level up. Absent at the top with nothing to go back to. */
  onBack?(): void
  /** hostId → number of open sessions, for the session dot. */
  openCount: Map<string, number>
  connecting: Set<string>
  /** address: one of the host's addresses; none = the first that answers. */
  onConnect(hostId: string, address?: string): void
  onConnectFolder(folderId: string): void
  onEditHost(host: Host | null): void
  /** New host in this folder (null: top level). */
  onNewHost(folderId: string | null): void
  onEditFolder(folder: Folder | null, parentId?: string | null): void
  onDeleteHost(host: Host): void
  onDeleteFolder(folder: Folder): void
  /** Picked hosts and folders, folders with everything inside. */
  onDeleteItems(hostIds: string[], folderIds: string[]): void
  onBrowser(hostId: string, address?: string): void
  onWinbox(hostId: string, address?: string): void
  onVnc(hostId: string, address?: string): void
  onTransfer(hostId: string, address?: string): void
  onRdp(hostId: string, address?: string): void
  onForgetRdp(hostId: string): void
  onVmScan(hostId: string): void
  vmScanning: Set<string>
  onTools?(hostId: string, address?: string): void
  /** Several hosts at once, side by side and grouped for broadcast. */
  onConnectMany(hostIds: string[]): void
  /** Icon and colour for everything picked with Ctrl + click. */
  onAppearance(folderIds: string[], hostIds: string[]): void
  /** Drag and drop onto a folder card or a breadcrumb. */
  onMove: MoveItems
  onReorder(hostIds: string[], targetId: string, after: boolean): void
  onBulkEdit(hostIds: string[]): void
  /** Drop own connection settings and take them from the folders again. */
  onInherit(hostIds: string[], folderIds: string[]): void
  onListSettingsChange(patch: Pick<AppSettings, 'hostSort' | 'hostView'>): void
  /** New workspace from these hosts. */
  onNewWorkspace(hostIds: string[]): void
}

type HostSection = 'all' | 'ssh' | 'remote' | 'vm'
const SECTION_KEY = 'hosts.section'

function inSection(h: Host, folders: Folder[], section: HostSection): boolean {
  if (section === 'ssh') return h.sshEnabled !== false
  if (section === 'remote') {
    const remote = effectiveRemote(folders, h)
    return !!(remote.rdp || remote.vnc)
  }
  if (section === 'vm') return !!h.vm && !h.vm.kind.endsWith('-host')
  return true
}

export function HostsScreen(p: Props) {
  const { store, folderId, status } = p
  const [query, setQuery] = useState('')
  const [section, setSection] = useState<HostSection>(() => {
    const saved = localStorage.getItem(SECTION_KEY)
    return saved === 'ssh' || saved === 'remote' || saved === 'vm' ? saved : 'all'
  })
  useEffect(() => localStorage.setItem(SECTION_KEY, section), [section])
  const current = store.folders.find((f) => f.id === folderId) ?? null
  const crumbs = folderChain(store.folders, folderId)
  const sortMode = store.settings?.hostSort ?? 'manual'
  const view = store.settings?.hostView ?? (store.settings?.design === 'ferrum' ? 'list' : 'tiles')

  const q = query.trim().toLowerCase()
  const scopeHosts = useMemo(() => {
    const scope = folderId ? subtreeIds(store.folders, folderId) : null
    return scope ? store.hosts.filter((h) => h.folderId && scope.has(h.folderId)) : store.hosts
  }, [store, folderId])
  const sectionHosts = useMemo(() => scopeHosts.filter((h) => inSection(h, store.folders, section)), [scopeHosts, store.folders, section])
  const sectionCounts = useMemo(() => ({
    all: scopeHosts.length,
    ssh: scopeHosts.filter((h) => inSection(h, store.folders, 'ssh')).length,
    remote: scopeHosts.filter((h) => inSection(h, store.folders, 'remote')).length,
    vm: scopeHosts.filter((h) => inSection(h, store.folders, 'vm')).length
  }), [scopeHosts, store.folders])
  const folders = useMemo(() => {
    if (q) return []
    const children = store.folders.filter((f) => f.parentId === folderId)
    if (section === 'all') return children
    return children.filter((f) => hostsInSubtree(store, f.id).some((h) => inSection(h, store.folders, section)))
  }, [store, folderId, q, section])
  const hosts = useMemo(() => {
    if (!q) {
      const here = sectionHosts.filter((h) => h.folderId === folderId)
      return sortMode === 'ip' ? here.sort(compareHostIp) : here
    }
    // Search covers the current folder and everything below it.
    const found = sectionHosts.filter((h) => hostSearchText(h).includes(q))
    return sortMode === 'ip' ? found.sort(compareHostIp) : found
  }, [sectionHosts, folderId, q, sortMode])

  // Ctrl + click picks cards instead of opening them; "f:" folders, "h:" hosts.
  const [picked, setPicked] = useState<Set<string>>(new Set())
  useEffect(() => setPicked(new Set()), [folderId, section])
  const pickedFolders = folders.filter((f) => picked.has(`f:${f.id}`)).map((f) => f.id)
  const pickedHosts = hosts.filter((h) => picked.has(`h:${h.id}`)).map((h) => h.id)
  const pickCount = pickedFolders.length + pickedHosts.length
  /** True when the click was a Ctrl + click and only toggled the pick. */
  const togglePick = (e: MouseEvent, key: string) => {
    if (section !== 'all' && key.startsWith('f:')) return false
    if (!e.ctrlKey && !e.metaKey) return false
    e.preventDefault()
    setPicked((cur) => {
      const next = new Set(cur)
      if (!next.delete(key)) next.add(key)
      return next
    })
    return true
  }
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).closest('input, textarea, select, [role="dialog"]')) return
      if (e.key === 'Escape') setPicked(new Set())
      else if ((e.ctrlKey || e.metaKey) && e.code === 'KeyA') {
        e.preventDefault()
        setPicked(new Set([...(section === 'all' ? folders.map((f) => `f:${f.id}`) : []), ...hosts.map((h) => `h:${h.id}`)]))
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [folders, hosts, section])

  /** A search typed here is undone first, then the folder history. */
  const back = query ? () => setQuery('') : p.onBack
  // Alt + ← and the mouse's back button, like in Explorer.
  useEffect(() => {
    if (!back) return
    const onKey = (e: KeyboardEvent) => {
      if (!(e.altKey && e.key === 'ArrowLeft') || (e.target instanceof Element && e.target.closest('input, textarea, select, [role="dialog"]'))) return
      e.preventDefault()
      back()
    }
    const onMouse = (e: globalThis.MouseEvent) => {
      if (e.button !== 3 || (e.target instanceof Element && e.target.closest('[role="dialog"]'))) return
      e.preventDefault()
      back()
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('mouseup', onMouse)
    return () => (window.removeEventListener('keydown', onKey), window.removeEventListener('mouseup', onMouse))
  }, [back])

  // Dragging a picked card drags everything picked with it.
  const drag = (e: DragEvent, key: string) => startDrag(e, picked.has(key) ? [...picked] : [key])
  const [over, setOver] = useState<string | null | undefined>(undefined)
  const drop = (target: string | null) => dropTarget(target, p.onMove, setOver)
  const dropCls = (target: string | null) => (over === target ? 'is-drop-target' : '')
  const [hostDrop, setHostDrop] = useState<{ id: string; after: boolean } | null>(null)
  const hostDropHandlers = (target: Host) => ({
    onDragOver: (e: DragEvent<HTMLDivElement>) => {
      if (q || !e.dataTransfer.types.includes(HOST_TYPE)) return
      e.preventDefault()
      e.dataTransfer.dropEffect = 'move'
      const r = e.currentTarget.getBoundingClientRect()
      const after = e.clientY >= r.top + r.height / 2
      setHostDrop((prev) => (prev?.id === target.id && prev.after === after ? prev : { id: target.id, after }))
    },
    onDragLeave: (e: DragEvent<HTMLDivElement>) => {
      if (!(e.currentTarget as Node).contains(e.relatedTarget as Node)) setHostDrop((prev) => (prev === null ? prev : null))
    },
    onDrop: (e: DragEvent<HTMLDivElement>) => {
      e.preventDefault()
      e.stopPropagation()
      setHostDrop(null)
      try {
        const keys = JSON.parse(e.dataTransfer.getData(TYPE)) as string[]
        if (Array.isArray(keys) && keys.length && keys.every((k) => typeof k === 'string' && k.startsWith('h:')))
          p.onReorder(keys.map((k) => k.slice(2)), target.id, e.clientY >= e.currentTarget.getBoundingClientRect().top + e.currentTarget.getBoundingClientRect().height / 2)
      } catch { /* foreign drag */ }
    }
  })

  /** Clicked host: highlighted; a double click chooses among its enabled protocols. */
  const [focused, setFocused] = useState<string | null>(null)

  const connectionChoices = (h: Host): MenuItem[] => {
    const remote = effectiveRemote(store.folders, h)
    return [
      ...(section !== 'remote' && h.sshEnabled !== false ? [{ label: 'SSH', icon: 'terminal' as const, onSelect: () => p.onConnect(h.id) }] : []),
      ...(h.sshEnabled !== false ? [{ label: 'SFTP · файлы', icon: 'folder' as const, onSelect: () => p.onTransfer(h.id) }] : []),
      ...(section !== 'ssh' && remote.rdp ? [{ label: 'RDP · mstsc', icon: 'pc' as const, onSelect: () => p.onRdp(h.id) }] : []),
      ...(section !== 'ssh' && remote.vnc ? [{ label: 'VNC', icon: 'pc' as const, onSelect: () => p.onVnc(h.id) }] : [])
    ]
  }
  const openHost = (h: Host, x: number, y: number) => {
    const choices = connectionChoices(h)
    if (choices.length === 1) choices[0].onSelect()
    else if (choices.length) openActionMenu(x, y, choices, h.name)
    else p.onEditHost(h)
  }

  const hostMenu = (h: Host): MenuItem[] => {
    const s = effectiveSettings(store.folders, h)
    const st = status.get(h.id)
    const own = ownFields(h.id, h.overrides, store.secretIds)
    return [
      ...(h.sshEnabled !== false ? perAddress(h, st, { label: 'Открыть SSH', icon: 'terminal' }, (a) => p.onConnect(h.id, a)) : []),
      ...(h.sshEnabled !== false ? perAddress(h, st, { label: 'SFTP · файлы', icon: 'folder' }, (a) => p.onTransfer(h.id, a)) : []),
      ...perAddress(h, st, { label: 'Открыть в браузере', icon: 'globe' }, (a) => p.onBrowser(h.id, a)),
      ...(s.winbox ? perAddress(h, st, { label: 'Открыть в WinBox', icon: 'winbox' }, (a) => p.onWinbox(h.id, a)) : []),
      ...(effectiveRemote(store.folders, h).vnc ? perAddress(h, st, { label: 'Открыть VNC', icon: 'pc' }, (a) => p.onVnc(h.id, a)) : []),
      ...(effectiveRemote(store.folders, h).rdp ? perAddress(h, st, { label: 'Открыть RDP', icon: 'pc' }, (a) => p.onRdp(h.id, a)) : []),
      { label: 'Забыть вход mstsc в Windows', icon: 'key', onSelect: () => p.onForgetRdp(h.id) },
      ...(h.vm ? [{ label: h.vm.kind.endsWith('-host') ? 'Обновить имя хоста' : 'Обновить физический сервер VM', icon: 'activity' as const, onSelect: () => p.onVmScan(h.id) }] : []),
      ...(p.onTools ? [{ label: 'Сетевые инструменты', icon: 'wrench' as const, onSelect: () => p.onTools!(h.id, preferredAddress(h, st)) }] : []),
      { label: 'Изменить', icon: 'pencil', sep: true, onSelect: () => p.onEditHost(h) },
      ...(!q && sortMode === 'manual' && hosts.length > 1 ? [
        { label: 'Выше в папке', onSelect: () => { const i = hosts.findIndex((x) => x.id === h.id); if (i > 0) p.onReorder([h.id], hosts[i - 1].id, false) } },
        { label: 'Ниже в папке', icon: 'chevronDown' as const, onSelect: () => { const i = hosts.findIndex((x) => x.id === h.id); if (i < hosts.length - 1) p.onReorder([h.id], hosts[i + 1].id, true) } }
      ] : []),
      { label: 'Значок и цвет', icon: 'palette', onSelect: () => p.onAppearance([], [h.id]) },
      { label: 'В Workspace', icon: 'grid', onSelect: () => p.onNewWorkspace([h.id]) },
      ...(own.length && h.folderId ? [{ label: 'Взять настройки папки', icon: 'folder' as const, onSelect: () => p.onInherit([h.id], []) }] : []),
      { label: 'Удалить хост', icon: 'trash', destructive: true, sep: true, onSelect: () => p.onDeleteHost(h) }
    ]
  }
  const folderMenu = (f: Folder): MenuItem[] => [
    { label: 'Открыть', icon: 'folder', onSelect: () => p.onOpenFolder(f.id) },
    ...(section === 'all' || section === 'ssh' ? [{ label: 'Открыть SSH для всех', icon: 'play' as const, onSelect: () => p.onConnectFolder(f.id) }] : []),
    { label: 'Новая подпапка', icon: 'folder', sep: true, onSelect: () => p.onEditFolder(null, f.id) },
    { label: 'Новый хост здесь', icon: 'plus', onSelect: () => p.onNewHost(f.id) },
    { label: 'Изменить', icon: 'pencil', sep: true, onSelect: () => p.onEditFolder(f) },
    { label: 'Значок и цвет', icon: 'palette', onSelect: () => p.onAppearance([f.id], []) },
    ...(section === 'all' ? [{ label: 'Удалить папку', icon: 'trash' as const, destructive: true, sep: true, onSelect: () => p.onDeleteFolder(f) }] : [])
  ]
  /** Right click on one of several picked cards: the menu acts on all of them, like the pick bar. */
  const pickedMenu = (key: string): MenuItem[] | undefined => {
    if (pickCount < 2 || !picked.has(key)) return undefined
    return [
      ...((section === 'all' || section === 'ssh') && pickedHosts.length > 1 ? [{ label: `Открыть SSH для ${pickedHosts.length}`, icon: 'play' as const, onSelect: () => p.onConnectMany(pickedHosts) }] : []),
      ...((section === 'all' || section === 'ssh') && pickedHosts.length > 0 ? [{ label: 'В Workspace', icon: 'grid' as const, onSelect: () => p.onNewWorkspace(pickedHosts) }] : []),
      ...(pickedHosts.length > 0 ? [{ label: `Изменить настройки хостов (${pickedHosts.length})`, icon: 'pencil' as const, onSelect: () => p.onBulkEdit(pickedHosts) }] : []),
      { label: 'Значок и цвет', icon: 'palette', onSelect: () => p.onAppearance(pickedFolders, pickedHosts) },
      { label: 'Настройки из папок', icon: 'folder', onSelect: () => (p.onInherit(pickedHosts, pickedFolders), setPicked(new Set())) },
      { label: `Удалить выбранные (${pickCount})`, icon: 'trash', destructive: true, sep: true, onSelect: () => p.onDeleteItems(pickedHosts, pickedFolders) }
    ]
  }
  const backgroundMenu: MenuItem[] = [
    { label: 'Новый хост', icon: 'plus', onSelect: () => p.onNewHost(folderId) },
    { label: current ? 'Новая подпапка' : 'Новая папка', icon: 'folder', onSelect: () => p.onEditFolder(null, folderId) },
    ...(current && (section === 'all' || section === 'ssh') ? [{ label: 'Открыть SSH для всех', icon: 'play' as const, sep: true, onSelect: () => p.onConnectFolder(current.id) }] : []),
    ...(current ? [{ label: 'Изменить папку', icon: 'pencil' as const, onSelect: () => p.onEditFolder(current) }] : [])
  ]

  const sum = healthSummary(sectionHosts.map((h) => h.id), status)

  return (
    <div className="screen">
      <div className="screen__bar drag">
        <IconButton icon="chevronLeft" label={query ? 'Назад: сбросить поиск (Alt + ←)' : 'Назад (Alt + ←)'} className="no-drag crumbs__back" disabled={!back} onClick={back} />
        {/* Breadcrumbs: Здание › Этаж › Серверная */}
        <nav className="crumbs no-drag" aria-label="Путь">
          <button className={`${!current ? 'is-current' : ''} ${dropCls(null)}`} onClick={() => p.onOpenFolder(null)} {...drop(null)}>Хосты</button>
          {crumbs.map((f) => (
            <span key={f.id} className="crumbs__item">
              <Icon name="chevronRight" size={12} />
              <button className={`${f.id === folderId ? 'is-current' : ''} ${dropCls(f.id)}`} onClick={() => p.onOpenFolder(f.id)} {...drop(f.id)}>
                <Icon name={kindMeta(f.kind).icon} size={14} />
                {f.name}
              </button>
            </span>
          ))}
        </nav>
        <span className="screen__spacer" />
        <div className="no-drag toolbar">
          <SearchField value={query} onChange={setQuery} placeholder={current ? `Поиск в «${current.name}»` : 'Поиск в разделе'} />
          <Button variant="tinted" icon="folder" onClick={() => p.onEditFolder(null, folderId)}>{current ? 'Подпапка' : 'Папка'}</Button>
          <Button variant="filled" icon="plus" onClick={() => p.onEditHost(null)}>Хост</Button>
        </div>
      </div>

      <div className="screen__scroll" onContextMenu={(e) => openContextMenu(e, backgroundMenu, current?.name)} onClick={(e) => e.target === e.currentTarget && setFocused(null)}>
        <div className="screen__head">
          {current && <Tile tint={current.tint ?? 'gray'} icon={kindMeta(current.kind).icon} size="lg" />}
          <div>
            <h1>{current?.name ?? 'Хосты'}</h1>
            {sectionHosts.length > 0 && (
              <div className="screen__sub">
                {current && <span>{kindMeta(current.kind).label} · </span>}
                <span className="ok">{sum.up} в сети</span>
                {sum.down > 0 && <span className="bad"> · {sum.down} недоступно</span>}
                {sum.unknown > 0 && <span> · {sum.unknown} не проверено</span>}
              </div>
            )}
          </div>
          {current && (
            <div className="screen__head-actions">
              {(section === 'all' || section === 'ssh') && <Button variant="tinted" size="sm" icon="play" onClick={() => p.onConnectFolder(current.id)}>
                Открыть SSH для всех
              </Button>}
              <IconButton icon="pencil" label="Изменить папку" onClick={() => p.onEditFolder(current)} />
            </div>
          )}
        </div>

        <div className="host-sections" role="tablist" aria-label="Типы хостов">
          {([
            ['all', 'Все'],
            ['ssh', 'SSH'],
            ['remote', 'VNC / RDP'],
            ['vm', 'VM']
          ] as const).map(([id, label]) => (
            <button key={id} type="button" role="tab" aria-selected={section === id} className={`host-sections__tab ${section === id ? 'is-active' : ''}`} onClick={() => setSection(id)}>
              {label}<span className="host-sections__count">{sectionCounts[id]}</span>
            </button>
          ))}
        </div>

        {folders.length > 0 && (
          <section className="cards-section">
            <h2>Папки</h2>
            <div className="cards cards--folders">
              {folders.map((f) => {
                const ids = hostsInSubtree(store, f.id).filter((h) => inSection(h, store.folders, section)).map((h) => h.id)
                const s = healthSummary(ids, status)
                const subCount = store.folders.filter((x) => x.parentId === f.id).length
                return (
                  <div key={f.id} className={`card ${picked.has(`f:${f.id}`) ? 'is-picked' : ''} ${dropCls(f.id)}`} onContextMenu={(e) => openContextMenu(e, pickedMenu(`f:${f.id}`) ?? folderMenu(f), f.name)} draggable={section === 'all'} onDragStart={(e) => section === 'all' && drag(e, `f:${f.id}`)} {...drop(f.id)} role="button" tabIndex={0} aria-pressed={picked.has(`f:${f.id}`)} onClick={(e) => togglePick(e, `f:${f.id}`) || p.onOpenFolder(f.id)} onKeyDown={(e) => e.key === 'Enter' && p.onOpenFolder(f.id)}>
                    <Tile tint={f.tint ?? 'gray'} icon={kindMeta(f.kind).icon} />
                    <div className="card__text">
                      <div className="card__title">{f.name}</div>
                      <div className="card__sub">
                        {kindMeta(f.kind).label}
                        {subCount > 0 && ` · ${subCount} ${plural(subCount, 'подпапка', 'подпапки', 'подпапок')}`}
                        {` · ${ids.length} ${plural(ids.length, 'хост', 'хоста', 'хостов')}`}
                      </div>
                      {s.down > 0 && (
                        <div className="card__badges">
                          <Badge tint="red">{s.down} недоступно</Badge>
                        </div>
                      )}
                    </div>
                    {ids.length > 0 && <HealthDot health={s.down ? 'down' : s.up ? 'up' : 'unknown'} title={`${s.up} в сети, ${s.down} недоступно`} />}
                    <MenuButton items={folderMenu(f)} />
                  </div>
                )
              })}
            </div>
          </section>
        )}

        {hosts.length > 0 && (
          <section className="cards-section">
            <div className="host-list-toolbar">
              <h2>{q ? 'Найдено' : section === 'ssh' ? 'SSH-хосты' : section === 'remote' ? 'VNC / RDP-хосты' : section === 'vm' ? 'Виртуальные машины' : 'Хосты'}</h2>
              <div className="host-list-toolbar__actions">
                <label className="host-list-sort">Сортировка <Select value={sortMode} onChange={(hostSort) => p.onListSettingsChange({ hostSort })} options={[{ value: 'manual', label: 'Вручную' }, { value: 'ip', label: 'IP ↑' }]} /></label>
                <Segmented value={view} onChange={(hostView) => p.onListSettingsChange({ hostView })} size="sm" options={[{ value: 'tiles', label: 'Плитки' }, { value: 'compact', label: 'Мелкие' }, { value: 'list', label: 'Список' }]} />
              </div>
            </div>
            <div className={`cards cards--hosts cards--hosts--${view}`}>
              {/* Column header of the Ferrum host table; hidden in Shellwise, where hosts are cards. */}
              <div className="cards__head" aria-hidden>
                <span className="cards__head-icon" />
                <span className="cards__cols"><span>Имя</span><span>Адрес</span><span>Состояние</span></span>
                <span className="cards__head-menu" />
              </div>
              {hosts.map((h) => {
                const s = effectiveSettings(store.folders, h)
                const st = status.get(h.id)
                const login = resolveLogin(store.folders, store.credentials, h, store.secretIds)
                const open = p.openCount.get(h.id) ?? 0
                const own = ownFields(h.id, h.overrides, store.secretIds)
                const addrs = hostAddresses(h)
                const pref = preferredAddress(h, st)
                const remote = effectiveRemote(store.folders, h)
                return (
                  <div
                    key={h.id}
                    className={`card card--host ${picked.has(`h:${h.id}`) ? 'is-picked' : ''} ${focused === h.id ? 'is-focused' : ''} ${hostDrop?.id === h.id ? hostDrop.after ? 'is-drop-after' : 'is-drop-before' : ''}`}
                    draggable
                    onDragStart={(e) => drag(e, `h:${h.id}`)}
                    {...(sortMode === 'manual' ? hostDropHandlers(h) : {})}
                    role="button"
                    tabIndex={0}
                    aria-pressed={picked.has(`h:${h.id}`)}
                    title="Двойной клик: выбрать подключение · Ctrl + клик: выбрать · правый клик: меню"
                    onClick={(e) => togglePick(e, `h:${h.id}`) || setFocused(h.id)}
                    onDoubleClick={(e) => !e.ctrlKey && !e.metaKey && openHost(h, e.clientX, e.clientY)}
                    onContextMenu={(e) => (setFocused(h.id), openContextMenu(e, pickedMenu(`h:${h.id}`) ?? hostMenu(h), h.name))}
                    onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); const r = e.currentTarget.getBoundingClientRect(); openHost(h, r.left + r.width / 2, r.top + r.height / 2) } }}
                  >
                    <div className="card__icon">
                      <Tile tint={hostTint(store, h)} icon={hostIcon(store, h)} size={view === 'tiles' ? 'md' : 'sm'} />
                      <HealthDot health={health(st)} title={health(st) === 'down' ? 'Недоступен' : health(st) === 'up' ? 'В сети' : 'Не проверялся'} />
                    </div>
                    <div className="card__text">
                      <div className="card__name">
                        <div className="card__title">
                          {h.name}
                          {p.connecting.has(h.id) ? <StatusDot state="connecting" /> : open > 0 && <Badge tint="green">SSH</Badge>}
                        </div>
                        {h.description?.trim() && <div className="card__description" title={h.description}>{h.description}</div>}
                        {(section === 'remote' || h.sshEnabled !== false) && <div className="card__protocols">
                          {h.sshEnabled !== false && <button type="button" onClick={(e) => { e.stopPropagation(); p.onTransfer(h.id) }} onDoubleClick={(e) => e.stopPropagation()}>SFTP ↗</button>}
                          {remote.rdp && <button type="button" onClick={(e) => { e.stopPropagation(); p.onRdp(h.id) }} onDoubleClick={(e) => e.stopPropagation()}>RDP ↗</button>}
                          {remote.vnc && <button type="button" onClick={(e) => { e.stopPropagation(); p.onVnc(h.id) }} onDoubleClick={(e) => e.stopPropagation()}>VNC ↗</button>}
                        </div>}
                        {h.vm && <div className={`card__vm ${h.vm.error ? 'has-error' : ''}`}>
                          <span title={h.vm.error || h.vm.placement?.hostFqdn || h.vm.placement?.hostName || 'Имя ещё не проверялось'}>
                            {h.vm.kind.endsWith('-host')
                              ? h.vm.error ? 'Хост · ошибка проверки' : h.vm.placement ? `Хост · ${h.vm.placement.hostName}` : 'Хост · имя неизвестно'
                              : h.vm.error ? 'VM · ошибка проверки' : h.vm.placement ? `VM · сервер ${h.vm.placement.hostName}` : 'VM · расположение неизвестно'}
                          </span>
                          <button type="button" disabled={p.vmScanning.has(h.id)} title={h.vm.kind.endsWith('-host') ? 'Обновить имя хоста' : 'Обновить физический сервер VM'} onClick={(e) => { e.stopPropagation(); p.onVmScan(h.id) }} onDoubleClick={(e) => e.stopPropagation()}>{p.vmScanning.has(h.id) ? 'Проверка…' : 'Обновить'}</button>
                        </div>}
                      </div>
                      <div className={`card__address card__sub mono ${addrs.length > 1 ? 'card__sub--addrs' : ''}`}>
                        {addrs.length < 2
                          ? h.address
                          : addrs.map((a, i) => {
                              const ok = addressAlive(st, a)
                              return (
                                <span key={a} className={['host-addr', a === pref && 'is-pref', ok === false && 'is-down'].filter(Boolean).join(' ')} title={`Адрес ${i + 1}${ok === undefined ? '' : ok ? ': отвечает' : ': не отвечает'}${a === pref ? '. По умолчанию подключение идёт сюда' : ''}`}>
                                  {a}
                                </span>
                              )
                            })}
                        {h.sshEnabled !== false && s.port !== 22 ? `:${s.port}` : ''}
                      </div>
                      <div className="card__state">
                        <span className="card__health-label">{health(st) === 'up' ? 'В сети' : health(st) === 'down' ? 'Недоступен' : 'Не проверялся'}</span>
                        <div className="card__metrics">
                        {st?.history.length ? (
                          <span className="metric" title={st.probe ? `Пинг: ${st.probe}, последние 30 проверок` : 'Ping, последние 30 проверок'}>
                            <Sparkline values={st.history} width={48} height={14} />
                            {st.alive ? formatRtt(st.rtt) : st.rtt === undefined && st.snmp?.ok ? 'ICMP закрыт' : 'нет ответа'}
                          </span>
                        ) : null}
                        {st?.snmp?.ok && st.snmp.temp !== undefined && (
                          <span className={`metric ${st.snmp.temp >= 70 ? 'bad' : st.snmp.temp >= 55 ? 'warn' : ''}`} title="Температура по SNMP">
                            <Icon name="thermometer" size={12} />
                            {Math.round(st.snmp.temp)}°
                          </span>
                        )}
                        {st?.snmp?.ok && st.snmp.uptime !== undefined && <span className="metric" title="Аптайм по SNMP">↑ {formatUptime(st.snmp.uptime)}</span>}
                        {st?.snmp?.ok && st.snmp.noTemp && (
                          <span className="metric dim" title="Устройство отвечает по SNMP, но не отдаёт температуру">
                            <Icon name="thermometer" size={12} />
                            нет данных
                          </span>
                        )}
                        {st?.snmp && !st.snmp.ok && (
                          <span className="metric dim" title={`${st.snmp.error ?? 'нет ответа'}${st.snmp.quiet ? '. Опрашивается реже, раз в 10 проверок, пока не ответит' : ''}`}>SNMP: нет данных</span>
                        )}
                        {s.algoProfile === 'legacy' && <Badge tint="orange">legacy</Badge>}
                        {login.source?.kind === 'credential' && <span className="metric" title="Вход по сохранённой учётке"><Icon name="key" size={12} />{login.source.name}</span>}
                        {own.length > 0 && h.folderId && (
                          <Badge tint="gray" title={`Задано у самого хоста, папка на это не действует: ${own.map((f) => INHERIT_LABEL[f]).join(', ')}`}>свои настройки</Badge>
                        )}
                        </div>
                      </div>
                      {q && h.folderId && <div className="card__path"><Icon name="folder" size={12} /> {folderPath(store.folders, h.folderId)}</div>}
                    </div>
                    <MenuButton items={hostMenu(h)} />
                  </div>
                )
              })}
            </div>
          </section>
        )}

        {folders.length === 0 && hosts.length === 0 && (
          <EmptyState
            icon={q ? 'search' : current ? kindMeta(current.kind).icon : 'building'}
            title={q ? 'Ничего не найдено' : 'Здесь пока пусто'}
            message={
              q
                ? `Нет хостов с «${query}» в имени или адресе.`
                : section === 'all'
                  ? 'Стройте дерево как в жизни: здание → этаж → серверная → кросс, а хосты кладите на нужный уровень. Логин, пароль и мониторинг задаются на папку и действуют на всё внутри.'
                  : 'В этой папке пока нет хостов выбранного типа. Можно перейти в другой раздел или добавить хост.'
            }
            action={
              !q && (
                <div className="toolbar">
                  <Button variant="tinted" icon="folder" onClick={() => p.onEditFolder(null, folderId)}>{current ? 'Подпапка' : 'Папка'}</Button>
                  <Button variant="filled" icon="plus" onClick={() => p.onEditHost(null)}>Хост</Button>
                </div>
              )
            }
          />
        )}
      </div>

      {pickCount > 0 && (
        <div className="pick-bar" role="toolbar" aria-label="Выбранные">
          <span className="pick-bar__count">Выбрано: {pickCount}</span>
          <Button variant="filled" size="sm" icon="palette" onClick={() => p.onAppearance(pickedFolders, pickedHosts)}>Значок и цвет</Button>
              {(section === 'all' || section === 'ssh') && pickedHosts.length > 1 && (
            <Button variant="tinted" size="sm" icon="play" onClick={() => p.onConnectMany(pickedHosts)}>Подключиться к {pickedHosts.length}</Button>
          )}
              {(section === 'all' || section === 'ssh') && pickedHosts.length > 0 && (
            <Button variant="tinted" size="sm" icon="grid" onClick={() => p.onNewWorkspace(pickedHosts)}>В Workspace</Button>
          )}
          {pickedHosts.length > 0 && <Button variant="tinted" size="sm" icon="pencil" onClick={() => p.onBulkEdit(pickedHosts)}>Изменить хосты ({pickedHosts.length})</Button>}
          <Button variant="tinted" size="sm" icon="folder" onClick={() => (p.onInherit(pickedHosts, pickedFolders), setPicked(new Set()))}>Настройки из папок</Button>
          <Button variant="destructive" size="sm" icon="trash" onClick={() => p.onDeleteItems(pickedHosts, pickedFolders)}>Удалить</Button>
          <Button variant="plain" size="sm" onClick={() => setPicked(new Set())}>Снять выбор</Button>
        </div>
      )}
    </div>
  )
}

function plural(n: number, one: string, few: string, many: string): string {
  const m10 = n % 10
  const m100 = n % 100
  if (m10 === 1 && m100 !== 11) return one
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few
  return many
}

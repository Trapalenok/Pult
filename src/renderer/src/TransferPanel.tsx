import { useEffect, useRef, useState, type MouseEvent } from 'react'
import { Button, Field } from './design/components'

type Entry = { name: string; directory: boolean; size: number }
type Job = { id: string; direction: 'upload' | 'download'; total: number; completed: number; name: string; bytes: number; size: number; errors: string[]; status: 'running' | 'done' | 'cancelled'; cancelRequested: boolean }
const localJoin = (base: string, name: string) => `${base.replace(/[\\/]$/, '')}\\${name}`
const remoteJoin = (base: string, name: string) => `${base.replace(/\/$/, '')}/${name}`
const parentLocal = (path: string) => path.replace(/[\\/][^\\/]+$/, '')
const parentRemote = (path: string) => path.replace(/\/[^/]+$/, '') || '/'

export function TransferPanel() {
  const [local, setLocal] = useState('')
  const [localRoot, setLocalRoot] = useState('')
  const [remote, setRemote] = useState('/')
  const [localItems, setLocalItems] = useState<Entry[]>([])
  const [remoteItems, setRemoteItems] = useState<Entry[]>([])
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('Выберите папку Windows и откройте каталог Linux.')
  const [sudo, setSudo] = useState(false)
  const [sudoPassword, setSudoPassword] = useState('')
  const [localSelected, setLocalSelected] = useState<Set<string>>(new Set())
  const [remoteSelected, setRemoteSelected] = useState<Set<string>>(new Set())
  const localAnchor = useRef(0)
  const remoteAnchor = useRef(0)
  const cancelRequested = useRef(false)
  const [job, setJob] = useState<Job | null>(null)
  useEffect(() => window.api.onTransferProgress((id, bytes, total) => {
    setJob((current) => current?.id === id && current.status === 'running' ? { ...current, bytes, size: total || current.size } : current)
  }), [])
  useEffect(() => {
    let active = true
    void window.api.transferRemote('/').then((items) => { if (active) { setRemoteItems(items); setMessage('SFTP подключён. Выберите папку Windows для передачи.') } },
      (error) => { if (active) setMessage(`SFTP: ${error instanceof Error ? error.message : String(error)}`) })
    return () => { active = false }
  }, [])
  const refreshLocal = async (path: string) => { setLocalItems(await window.api.transferLocal(path)); setLocal(path); setLocalSelected(new Set()) }
  const refreshRemote = async (path: string) => { setRemoteItems(await window.api.transferRemote(path, sudo ? sudoPassword : undefined)); setRemote(path); setRemoteSelected(new Set()) }
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true)
    try { await action() } catch (error) { setMessage(error instanceof Error ? error.message : String(error)) }
    finally { setBusy(false) }
  }
  const select = (side: 'local' | 'remote', item: Entry, index: number, event: MouseEvent) => {
    const items = side === 'local' ? localItems : remoteItems
    const selected = side === 'local' ? localSelected : remoteSelected
    const update = side === 'local' ? setLocalSelected : setRemoteSelected
    const anchor = side === 'local' ? localAnchor : remoteAnchor
    if (item.directory) { update(new Set()); anchor.current = index; return }
    if (event.shiftKey) {
      const next = new Set(event.ctrlKey ? selected : [])
      for (let i = Math.min(anchor.current, index); i <= Math.max(anchor.current, index); i++) if (!items[i].directory) next.add(items[i].name)
      update(next)
    } else if (event.ctrlKey || event.metaKey) {
      const next = new Set(selected)
      if (!next.delete(item.name)) next.add(item.name)
      update(next); anchor.current = index
    } else { update(new Set([item.name])); anchor.current = index }
  }
  const transfer = async (direction: 'upload' | 'download', names: string[]) => {
    if (busy) return
    if (!local) { setMessage('Сначала выберите папку Windows'); return }
    const items = direction === 'upload' ? localItems : remoteItems
    const files = names.map((name) => items.find((item) => item.name === name && !item.directory)).filter((item): item is Entry => !!item)
    if (!files.length) { setMessage('Выберите один или несколько файлов'); return }
    const id = crypto.randomUUID()
    const errors: string[] = []
    let completed = 0
    cancelRequested.current = false
    setBusy(true)
    setJob({ id, direction, total: files.length, completed: 0, name: files[0].name, bytes: 0, size: files[0].size, errors: [], status: 'running', cancelRequested: false })
    for (const file of files) {
      if (cancelRequested.current) break
      setJob((current) => current ? { ...current, name: file.name, bytes: 0, size: file.size, completed } : current)
      try {
        if (direction === 'upload') await window.api.transferUpload(localJoin(local, file.name), remote, sudo ? sudoPassword : undefined, id)
        else await window.api.transferDownload(remoteJoin(remote, file.name), local, sudo ? sudoPassword : undefined, id)
        completed++
      } catch (error) {
        errors.push(`${file.name}: ${error instanceof Error ? error.message : String(error)}`)
      }
      setJob((current) => current ? { ...current, completed, errors: [...errors] } : current)
    }
    try { if (direction === 'upload') await refreshRemote(remote); else await refreshLocal(local) }
    catch (error) { errors.push(`Обновление списка: ${error instanceof Error ? error.message : String(error)}`) }
    setBusy(false)
    setJob((current) => current ? { ...current, completed, errors: [...errors], status: cancelRequested.current ? 'cancelled' : 'done' } : current)
    setMessage(`Передано: ${completed} из ${files.length}${errors.length ? ` · ошибок: ${errors.length}` : ''}`)
  }
  const sendSelected = () => void transfer('upload', [...localSelected])
  const receiveSelected = () => void transfer('download', [...remoteSelected])
  return <section className="transfer-panel no-drag">
    <div className="transfer-panel__toolbar">
      <label><input type="checkbox" checked={sudo} onChange={(e) => setSudo(e.target.checked)} /> sudo для системных папок</label>
      {sudo && <Field type="password" value={sudoPassword} placeholder="Пароль sudo" onChange={(e) => setSudoPassword(e.target.value)} />}
      <span>{busy ? 'Передача…' : message}</span>
    </div>
    <div className="transfer-panel__columns">
      <div className="transfer-panel__column">
        <div className="transfer-panel__path"><strong>Windows</strong><Button size="sm" onClick={() => run(async () => { const path = await window.api.transferPickLocal(); if (path) { setLocalRoot(path); await refreshLocal(path) } })}>Выбрать папку</Button><Button size="sm" disabled={busy || !localSelected.size} onClick={sendSelected}>Передать {localSelected.size || ''} →</Button></div>
        <div className="transfer-panel__path"><span title={local}>{local || 'Папка не выбрана'}</span>{local && local !== localRoot && <Button size="sm" onClick={() => run(() => refreshLocal(parentLocal(local)))}>↑</Button>}</div>
        <div className="transfer-panel__list">{localItems.map((item, index) => <div key={item.name} className={`transfer-panel__item ${localSelected.has(item.name) ? 'is-selected' : ''}`} draggable={!item.directory && !busy} onDragStart={(e) => e.dataTransfer.setData('application/x-pult-local', JSON.stringify(localSelected.has(item.name) ? [...localSelected] : [item.name]))}>
          <button disabled={busy} onClick={(e) => select('local', item, index, e)} onDoubleClick={() => item.directory ? void run(() => refreshLocal(localJoin(local, item.name))) : void transfer('upload', [item.name])}>{item.directory ? '📁' : '📄'} {item.name}</button>
          {!item.directory && <Button size="sm" disabled={busy} onClick={() => void transfer('upload', [item.name])}>→</Button>}
        </div>)}</div>
      </div>
      <div className="transfer-panel__column" onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); try { const names = JSON.parse(e.dataTransfer.getData('application/x-pult-local')); if (Array.isArray(names)) void transfer('upload', names) } catch { /* Other drag source. */ } }}>
        <div className="transfer-panel__path"><strong>Linux · SFTP</strong><Button size="sm" disabled={busy || !remoteSelected.size} onClick={receiveSelected}>← Скачать {remoteSelected.size || ''}</Button><Button size="sm" disabled={busy} onClick={() => void run(() => refreshRemote(remote))}>Обновить</Button></div>
        <div className="transfer-panel__path"><Field value={remote} onChange={(e) => setRemote(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') void run(() => refreshRemote(remote)) }} /><Button size="sm" onClick={() => void run(() => refreshRemote(parentRemote(remote)))}>↑</Button></div>
        <div className="transfer-panel__list">{remoteItems.map((item, index) => <div key={item.name} className={`transfer-panel__item ${remoteSelected.has(item.name) ? 'is-selected' : ''}`}>
          <button disabled={busy} onClick={(e) => select('remote', item, index, e)} onDoubleClick={() => item.directory ? void run(() => refreshRemote(remoteJoin(remote, item.name))) : void transfer('download', [item.name])}>{item.directory ? '📁' : '📄'} {item.name}</button>
          {!item.directory && <Button size="sm" disabled={busy} onClick={() => void transfer('download', [item.name])}>←</Button>}
        </div>)}</div>
      </div>
    </div>
    {job && <div className="transfer-progress" role="dialog" aria-modal="true" aria-label="Передача файлов">
      <div className="transfer-progress__card">
        <strong>{job.status === 'running' ? job.direction === 'upload' ? 'Загрузка файлов' : 'Скачивание файлов' : job.status === 'cancelled' ? 'Очередь остановлена' : 'Передача завершена'}</strong>
        <span>{job.name}</span>
        <progress value={job.size ? Math.min(job.bytes, job.size) : undefined} max={job.size || 1} />
        <small>{job.size ? `${Math.round(job.bytes / job.size * 100)}% · ` : ''}{(job.bytes / 1048576).toFixed(1)} МБ из {job.size ? `${(job.size / 1048576).toFixed(1)} МБ` : 'неизвестного размера'}</small>
        <span>Готово: {job.completed} из {job.total}</span>
        <progress value={job.completed} max={job.total} />
        {job.errors.length > 0 && <div className="transfer-progress__errors">{job.errors.map((error, index) => <div key={index}>{error}</div>)}</div>}
        {job.status === 'running' ? <Button disabled={job.cancelRequested} onClick={() => { cancelRequested.current = true; setJob((current) => current && { ...current, cancelRequested: true }) }}>{job.cancelRequested ? 'Остановка после текущего файла…' : 'Остановить после текущего файла'}</Button> : <Button variant="filled" onClick={() => setJob(null)}>Закрыть</Button>}
      </div>
    </div>}
  </section>
}

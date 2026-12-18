import { useEffect, useState } from 'react'
import { TransferPanel } from './TransferPanel'
import { applyTheme } from './design/themes'

export function TransferWindow() {
  const [title, setTitle] = useState('SFTP')
  useEffect(() => {
    void window.api.transferConfig().then((config) => { setTitle(config.title); document.title = `${config.title} — SFTP` })
    let active = true
    void window.api.loadStore().then((store) => { if (active) applyTheme(store.settings) })
    const off = window.api.onStoreChanged((store) => applyTheme(store.settings))
    return () => { active = false; off() }
  }, [])
  return <main className="transfer-window">
    <header className="transfer-window__bar drag"><strong>SFTP · файлы</strong><span>{title}</span></header>
    <TransferPanel />
  </main>
}

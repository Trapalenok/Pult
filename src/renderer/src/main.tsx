import { createRoot } from 'react-dom/client'
import { lazy, Suspense } from 'react'
import '@xterm/xterm/css/xterm.css'
import './design/tokens.css'
import './design/components.css'
import './app.css'
import './design/ferrum.css'
import { App } from './App'
import { DetachedWindow } from './DetachedWindow'
import { applyTheme, themesFor } from './design/themes'
import type { DesignSystem } from '@shared/types'
const VncWindow = lazy(() => import('./VncWindow').then((m) => ({ default: m.VncWindow })))
const TransferWindow = lazy(() => import('./TransferWindow').then((m) => ({ default: m.TransferWindow })))

document.documentElement.dataset.platform = window.platform

// A popped-out window is the same page with ?session=… in the URL.
const q = new URLSearchParams(location.search)
const sessionId = q.get('session')
// Match the parent window on the first frame; DetachedWindow refreshes all appearance settings from the store.
const design = q.get('design')
const theme = q.get('theme')
if (sessionId && (design === 'ferrum' || design === 'shellwise')) {
  document.documentElement.dataset.ds = design
  const selected = themesFor(design as DesignSystem).find((t) => t.id === theme)
  applyTheme({ design, theme: selected?.id ?? 'system' })
}

createRoot(document.getElementById('root')!).render(<Suspense fallback={null}>
  {q.has('vnc') ? <VncWindow /> : q.has('transfer') ? <TransferWindow /> : sessionId ? (
    <DetachedWindow session={{ sessionId, hostId: q.get('host') ?? '', title: q.get('title') ?? 'SSH', address: q.get('address') ?? undefined }} />
  ) : (
    <App />
  )}
</Suspense>)

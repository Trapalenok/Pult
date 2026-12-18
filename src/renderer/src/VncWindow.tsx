import { useEffect, useRef, useState } from 'react'
import RFB from '@novnc/novnc'
import { VncChannel } from './VncChannel'
import { Button, Field } from './design/components'
import { TransferPanel } from './TransferPanel'
import { applyTheme } from './design/themes'

export function VncWindow() {
  const target = useRef<HTMLDivElement>(null)
  const rfb = useRef<RFB | null>(null)
  const channel = useRef<VncChannel | null>(null)
  const [state, setState] = useState('Подключение…')
  const [disconnected, setDisconnected] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [required, setRequired] = useState<string[]>([])
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [serverKey, setServerKey] = useState('')
  const [files, setFiles] = useState(false)

  useEffect(() => {
    let active = true
    void window.api.loadStore().then((store) => { if (active) applyTheme(store.settings) })
    const off = window.api.onStoreChanged((store) => applyTheme(store.settings))
    return () => { active = false; off() }
  }, [])

  useEffect(() => {
    let live = true
    let keepalive: number | undefined
    let reconnectTimer: number | undefined
    setDisconnected(false)
    setState('Подключение…')
    setRequired([])
    setServerKey('')
    window.api.vncConfig().then((config) => {
      if (!live || !target.current) return
      document.title = config.title
      const transport = new VncChannel()
      channel.current = transport
      const client = new RFB(target.current, transport, { credentials: { username: config.username, password: config.password } })
      rfb.current = client
      client.viewOnly = config.viewOnly
      const cursorClient = client as RFB & { showDotCursor: boolean }
      cursorClient.showDotCursor = true
      client.scaleViewport = true
      client.resizeSession = true
      const stopKeepalive = () => {
        if (keepalive !== undefined) { window.clearInterval(keepalive); keepalive = undefined }
      }
      // Send a minimal RFB FramebufferUpdateRequest (incremental 1x1) every 30s while connected
      // so VNC servers/proxies/BMCs with application-level idle timeouts do not drop static sessions.
      const pingRfb = new Uint8Array([3, 1, 0, 0, 0, 0, 0, 1, 0, 1]).buffer
      client.addEventListener('connect', () => {
        setState('Подключено'); setDisconnected(false); setRequired([])
        stopKeepalive()
        keepalive = window.setInterval(() => {
          if (live && transport.readyState === 1) transport.send(pingRfb)
        }, 30000)
      })
      client.addEventListener('disconnect', (event) => {
        stopKeepalive(); setState(event.detail?.clean ? 'Отключено' : 'Соединение прервано'); setDisconnected(true)
        if (!event.detail?.clean && live) reconnectTimer = window.setTimeout(() => { if (live) setAttempt((a) => a + 1) }, 5000)
      })
      client.addEventListener('securityfailure', (event) => { stopKeepalive(); setState(`Ошибка защиты: ${event.detail?.reason ?? event.detail?.status ?? ''}`); setDisconnected(true) })
      client.addEventListener('credentialsrequired', (event) => {
        setUsername(config.username ?? '')
        setRequired(event.detail?.types ?? ['password'])
        setState('Сервер запрашивает учётные данные')
      })
      client.addEventListener('serververification', (event) => {
        const key = event.detail?.publickey as Uint8Array | undefined
        setServerKey(key ? [...key].map((byte) => byte.toString(16).padStart(2, '0')).join(':') : 'Неизвестный ключ')
        setState('Подтвердите ключ VNC-сервера')
      })
      void transport.connect()
    }).catch((error) => { if (live) { setState(String(error)); setDisconnected(true) } })
    return () => { live = false; if (keepalive !== undefined) window.clearInterval(keepalive); if (reconnectTimer !== undefined) window.clearTimeout(reconnectTimer); rfb.current?.disconnect(); channel.current?.close(); rfb.current = null; channel.current = null }
  }, [attempt])

  return <div className="vnc-window">
    <div className="vnc-window__bar drag">
      <strong>VNC</strong>
      <span>{state}</span>
      <Button size="sm" className="no-drag" onClick={() => setFiles((value) => !value)}>{files ? 'Скрыть файлы' : 'Файлы SFTP'}</Button>
      {disconnected && <Button variant="filled" size="sm" icon="reconnect" className="no-drag" onClick={() => setAttempt((a) => a + 1)}>Переподключить</Button>}
    </div>
    <div className="vnc-window__screen" ref={target} />
    {files && <TransferPanel />}
    {required.length > 0 && <form className="vnc-window__prompt" onSubmit={(event) => { event.preventDefault(); rfb.current?.sendCredentials({ username, password }); setRequired([]); setPassword(''); setState('Проверка данных…') }}>
      <strong>Вход на VNC-сервер</strong>
      {required.includes('username') && <Field autoFocus value={username} placeholder="Пользователь" onChange={(event) => setUsername(event.target.value)} />}
      {required.includes('password') && <Field type="password" autoFocus={!required.includes('username')} value={password} placeholder="Пароль" onChange={(event) => setPassword(event.target.value)} />}
      <Button type="submit" variant="filled">Войти</Button>
    </form>}
    {serverKey && <div className="vnc-window__prompt"><strong>Ключ сервера</strong><code>{serverKey}</code><Button variant="filled" onClick={() => { rfb.current?.approveServer(); setServerKey('') }}>Доверять для этого подключения</Button></div>}
  </div>
}

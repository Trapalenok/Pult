// Repeated SSH opens and closes must release server connections and retained scrollback.
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import ssh2 from 'ssh2'
import { SessionManager } from '../src/main/ssh/session-manager.ts'

const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' }
})
const peers = new Set()
const server = new ssh2.Server({ hostKeys: [privateKey] }, (client) => {
  peers.add(client)
  client.on('close', () => peers.delete(client))
  client.on('error', () => {})
  client.on('authentication', (ctx) => ctx.method === 'password' ? ctx.accept() : ctx.reject(['password']))
  client.on('session', (accept) => {
    const channel = accept()
    channel.on('pty', (reply) => reply())
    channel.on('shell', (reply) => reply().write('ready\r\n'))
  })
})
const port = await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)))
const manager = new SessionManager({ data() {}, closed() {} })
const host = { id: 'h', folderId: null, name: 'local', address: '127.0.0.1', overrides: {} }
const settings = { port, algoProfile: 'modern' }
const wait = async (condition, label) => {
  const until = Date.now() + 5000
  while (!condition()) {
    assert.ok(Date.now() < until, `timed out: ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

try {
  for (let batch = 0; batch < 4; batch++) {
    const ids = await Promise.all(Array.from({ length: 8 }, () =>
      manager.open(host, settings, { username: 'admin', password: 'secret' }, 80, 24, async () => true)))
    await wait(() => peers.size === 8, 'all SSH peers open')
    ids.forEach((id) => manager.forget(id))
    await wait(() => peers.size === 0, 'SSH peers close after forgetting tabs')
    for (const id of ids) {
      assert.equal(manager.has(id), false)
      assert.deepEqual(manager.scrollback(id), { data: '', end: 0 })
      assert.equal(manager.endedSize(id), undefined)
    }
  }

  const ids = await Promise.all(Array.from({ length: 8 }, () =>
    manager.open(host, settings, { username: 'admin', password: 'secret' }, 80, 24, async () => true)))
  manager.closeAll()
  await wait(() => peers.size === 0, 'SSH peers close after application shutdown')
  for (const id of ids) assert.deepEqual(manager.scrollback(id), { data: '', end: 0 })
  console.log('ok  repeated tab close and application shutdown release SSH connections and scrollback')
} finally {
  manager.closeAll()
  for (const peer of peers) peer.end()
  await new Promise((resolve) => server.close(resolve))
}

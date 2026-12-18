import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { rdpDestination, rdpUser, rdpLaunchArgs } = require('../out/test/main/integrations/mstsc.cjs')
const { rdpTargetsAfterSecretChange, rdpTargetsAfterStoreChange } = require('../out/test/main/integrations/rdp-credential-cleanup.cjs')
const { VncChannel } = require('../out/test/renderer/src/VncChannel.cjs')

assert.equal(rdpDestination('server.example', 3389), 'server.example')
assert.equal(rdpDestination('2001:db8::1', 3390), '[2001:db8::1]:3390')
assert.equal(rdpUser('admin', 'DOMAIN'), 'DOMAIN\\admin')
assert.equal(rdpUser('OTHER\\admin', 'DOMAIN'), 'OTHER\\admin')
assert.throws(() => rdpDestination('server\r\npassword:s:secret', 3389))
assert.deepEqual(rdpLaunchArgs(rdpDestination('server.example', 3389)), ['/v:server.example'])
assert.deepEqual(rdpLaunchArgs(rdpDestination('server.example', 3390)), ['/v:server.example:3390'])

const folder = { id: 'folder', parentId: null, name: 'Servers', defaults: {}, remote: { rdp: { port: 3390, username: 'admin' } } }
const host = { id: 'host', folderId: 'folder', name: 'Server', address: '192.0.2.10', addresses: ['192.0.2.11'], overrides: {} }
const before = { folders: [folder], hosts: [host], credentials: [], secretIds: ['rdp:folder'] }
assert.deepEqual(rdpTargetsAfterSecretChange(before, 'rdp:folder'), ['TERMSRV/192.0.2.10:3390', 'TERMSRV/192.0.2.11:3390'])
assert.deepEqual(rdpTargetsAfterSecretChange(before, 'vnc:folder'), [])
assert.deepEqual(rdpTargetsAfterStoreChange(before, { ...before, hosts: [{ ...host, name: 'Renamed' }] }), [])
assert.deepEqual(rdpTargetsAfterStoreChange(before, { ...before, folders: [{ ...folder, remote: { rdp: null } }] }), ['TERMSRV/192.0.2.10:3390', 'TERMSRV/192.0.2.11:3390'])
assert.deepEqual(rdpTargetsAfterStoreChange(before, { ...before, hosts: [] }), ['TERMSRV/192.0.2.10:3390', 'TERMSRV/192.0.2.11:3390'])
assert.deepEqual(rdpTargetsAfterStoreChange(before, { ...before, hosts: [{ ...host, address: '192.0.2.12' }] }), ['TERMSRV/192.0.2.10:3390', 'TERMSRV/192.0.2.11:3390'])
assert.deepEqual(rdpTargetsAfterStoreChange(before, { ...before, folders: [{ ...folder, remote: { rdp: { port: 3391, username: 'admin' } } }] }), ['TERMSRV/192.0.2.10:3390', 'TERMSRV/192.0.2.11:3390'])
const withAccount = { ...before, folders: [{ ...folder, remote: { rdp: { credentialId: 'account' } } }], credentials: [{ id: 'account', name: 'Windows', username: 'admin' }], secretIds: ['account'] }
assert.deepEqual(rdpTargetsAfterSecretChange(withAccount, 'account'), ['TERMSRV/192.0.2.10', 'TERMSRV/192.0.2.11'])
assert.deepEqual(rdpTargetsAfterStoreChange(withAccount, { ...withAccount, credentials: [] }), ['TERMSRV/192.0.2.10', 'TERMSRV/192.0.2.11'])

let dataHandler
let closeHandler
const sent = []
globalThis.window = { api: {
  onVncData: (cb) => (dataHandler = cb, () => {}),
  onVncClosed: (cb) => (closeHandler = cb, () => {}),
  vncStart: async () => 'session',
  vncReady: (id) => sent.push(['ready', id]),
  vncSend: (id, bytes) => sent.push(['send', id, Buffer.from(bytes).toString()]),
  vncClose: (id) => sent.push(['close', id])
} }
const channel = new VncChannel()
let opened = false
let received = ''
channel.onopen = () => { opened = true }
channel.onmessage = (event) => { received = Buffer.from(event.data).toString() }
await channel.connect()
assert.equal(opened, true)
channel.send(new TextEncoder().encode('input').buffer)
dataHandler('session', Buffer.from('screen'))
assert.equal(received, 'screen')
assert.deepEqual(sent[0], ['ready', 'session'])
closeHandler('session')
assert.equal(channel.readyState, 3)
console.log('RDP launch settings and VNC IPC channel: OK')

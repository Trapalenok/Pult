import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { compareHostIp, reorderHosts } = require('../out/test/host-management/util.cjs')
const { applyBulkHostChanges } = require('../out/test/host-management/sheets/BulkHostSheet.cjs')
const host = (id, folderId) => ({ id, folderId, name: id, address: `${id}.local`, overrides: { port: 22, ping: true }, remote: { rdp: { port: 3390, username: id } } })
const original = { hosts: [host('a', 'one'), host('x', 'two'), host('b', 'one'), host('c', 'one'), host('y', 'two'), host('d', 'one')], folders: [] }

const moved = reorderHosts(original, ['b', 'd'], 'a', false)
assert.deepEqual(moved.hosts.map((h) => h.id), ['b', 'x', 'd', 'a', 'y', 'c'])
assert.deepEqual(original.hosts.map((h) => h.id), ['a', 'x', 'b', 'c', 'y', 'd'])
assert.deepEqual(reorderHosts(original, ['x'], 'a', false).hosts.map((h) => h.id), original.hosts.map((h) => h.id))
assert.deepEqual(JSON.parse(JSON.stringify(moved)).hosts.map((h) => h.id), moved.hosts.map((h) => h.id))

const changed = moved.hosts.map((h) => ['a', 'b'].includes(h.id) ? applyBulkHostChanges(h, { sshEnabled: false, rdpCredentialId: 'windows-account', vncEnabled: true, vncPort: 5901 }) : h)
for (const h of changed.filter((h) => ['a', 'b'].includes(h.id))) {
  assert.equal(h.sshEnabled, false)
  assert.equal(h.remote.rdp.credentialId, 'windows-account')
  assert.equal(h.remote.rdp.username, h.id)
  assert.equal(h.remote.vnc.port, 5901)
  assert.equal(h.overrides.ping, true)
}
assert.equal(changed.find((h) => h.id === 'c'), moved.hosts.find((h) => h.id === 'c'))
assert.equal(changed.find((h) => h.id === 'x'), moved.hosts.find((h) => h.id === 'x'))
const addresses = ['192.168.1.100', 'router.local', '10.0.0.2', '192.168.1.9', '10.0.0.10', '2001:db8::2', '2001:db8::1']
assert.deepEqual(addresses.map((address) => ({ address, name: address })).sort(compareHostIp).map((h) => h.address), [
  '10.0.0.2', '10.0.0.10', '192.168.1.9', '192.168.1.100', '2001:db8::1', '2001:db8::2', 'router.local'
])
console.log('Host ordering and selective bulk changes: OK')

import assert from 'node:assert/strict'
import { ensureHostMultiplicity, mergeSessionTabs } from '../src/renderer/src/session-tabs.ts'

const sessions = [
  { sessionId: 'one', hostId: 'same-host' },
  { sessionId: 'two', hostId: 'same-host' },
  { sessionId: 'three', hostId: 'same-host' }
]
const original = JSON.parse(JSON.stringify(sessions))
const first = mergeSessionTabs(sessions, [], ['one', 'two', 'three'], 'two', 'one', { id: 'group', title: 'SSH' })
assert.ok(first)
assert.deepEqual(first.tabs, ['g:group', 'three'])
assert.deepEqual(first.sessions.map((s) => [s.sessionId, s.groupId]), [
  ['one', 'group'], ['two', 'group'], ['three', undefined]
])
assert.deepEqual(sessions, original, 'grouping does not mutate live sessions')

const second = mergeSessionTabs(first.sessions, first.groups, first.tabs, 'three', 'g:group', { id: 'unused', title: 'unused' })
assert.ok(second)
assert.deepEqual(second.tabs, ['g:group'])
assert.deepEqual(second.sessions.map((s) => s.sessionId), ['one', 'two', 'three'], 'each connection retains its id')
assert.ok(second.sessions.every((s) => s.groupId === 'group'), 'duplicate connections may share one group')
assert.equal(second.groups.length, 1)
assert.equal(mergeSessionTabs(second.sessions, second.groups, second.tabs, 'one', 'g:group', { id: 'x', title: 'x' }), undefined)
assert.equal(mergeSessionTabs(sessions, [], ['one', 'two', 'three'], 'two', 'missing', { id: 'x', title: 'x' }), undefined)
assert.deepEqual(ensureHostMultiplicity(['same-host'], second.sessions.map((s) => s.hostId)), ['same-host', 'same-host', 'same-host'])
assert.deepEqual(ensureHostMultiplicity(['same-host', 'other'], ['same-host']), ['same-host', 'other'])
console.log('session tabs: merge existing connections, keep duplicate host sessions, reject invalid moves — ok')

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { upload, uploadTargetExists } from '../src/main/sftp/transfer.ts'

const stat = code => ({ lstat: (_, cb) => cb(code ? Object.assign(new Error('stat'), { code }) : null) })
assert.equal(await uploadTargetExists(stat(0), null, '/data', 'a'), true)
assert.equal(await uploadTargetExists(stat(2), null, '/data', 'a'), false)
await assert.rejects(uploadTargetExists(stat(3), null, '/data', 'a'), /stat/)

const sudo = {
  exec(cmd, cb) {
    const channel = new EventEmitter()
    channel.stderr = new EventEmitter()
    channel.end = () => {
      channel.emit('data', Buffer.from(['a', 'f', '12', ''].join('\0')))
      channel.emit('close', 0)
    }
    cb(null, channel)
  }
}
assert.equal(await uploadTargetExists(stat(3), sudo, '/data', 'a', 'test'), true)
assert.equal(await uploadTargetExists(stat(3), sudo, '/data', 'b', 'test'), false)
const steps = []
let dir
const sftp = {
  mkdir(path, attrs, cb) { assert.equal(attrs.mode, 0o700); dir = path; steps.push('mkdir'); cb() },
  fastPut(src, dest, opts, cb) {
    assert.equal(opts.mode, 0o600)
    assert.equal(dest, dir + '/upload')
    steps.push('transfer')
    cb(new Error('interrupted'))
  },
  unlink(path, cb) { assert.equal(path, dir + '/upload'); steps.push('unlink'); cb() },
  rmdir(path, cb) { assert.equal(path, dir); steps.push('rmdir'); cb() }
}
await assert.rejects(upload(sftp, 'file', '/data', 'test', sudo), /interrupted/)
assert.deepEqual(steps, ['mkdir', 'transfer', 'unlink', 'rmdir'])
console.log('SFTP checks and staging cleanup: ok')

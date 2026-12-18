import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { OpenQueue } from '../src/main/ssh/open-queue.ts'
import { tcpConnect } from '../src/main/ssh/tcp.ts'

const queue = new OpenQueue(1)
const abort = new AbortController()
let started = 0
const first = queue.open(() => new Promise((_resolve, reject) => {
  started++
  abort.signal.addEventListener('abort', () => reject(new Error('Pult закрывается')), { once: true })
}))
await Promise.resolve()
const waiting = queue.open(async () => { started++; return 'unexpected' })
queue.stop()
abort.abort()
assert.equal((await Promise.allSettled([first, waiting])).filter((r) => r.status === 'rejected').length, 2)
assert.equal(started, 1, 'queued connection was never started after quit')
assert.equal(queue.busy, false)

const server = createServer((socket) => socket.destroy())
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const controller = new AbortController()
const pending = tcpConnect('127.0.0.1', server.address().port, 8000, controller.signal)
controller.abort()
await assert.rejects(pending, /Pult закрывается/)
await new Promise((resolve) => server.close(resolve))
console.log('shutdown pending: ok')

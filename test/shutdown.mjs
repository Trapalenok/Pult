import assert from 'node:assert/strict'
import { closeMainWindow } from '../src/main/shutdown.ts'

const run = (resources, answer = false) => {
  const state = { quitting: false }
  let prevented = 0, asked = 0, quit = 0
  const close = () => closeMainWindow(state, resources, () => prevented++, () => (asked++, answer), () => quit++)
  close()
  return { state, prevented, asked, quit, close }
}

for (const resources of [
  { ssh: 1, remoteWindows: 0, opening: false },
  { ssh: 0, remoteWindows: 1, opening: false },
  { ssh: 0, remoteWindows: 0, opening: true }
]) {
  const cancelled = run(resources)
  assert.deepEqual([cancelled.prevented, cancelled.asked, cancelled.quit, cancelled.state.quitting], [1, 1, 0, false])
  const accepted = run(resources, true)
  assert.deepEqual([accepted.prevented, accepted.asked, accepted.quit, accepted.state.quitting], [1, 1, 1, true])
  accepted.close()
  assert.deepEqual([accepted.prevented, accepted.asked, accepted.quit], [1, 1, 1], 'second close cannot ask or quit twice')
}

const empty = run({ ssh: 0, remoteWindows: 0, opening: false })
assert.deepEqual([empty.prevented, empty.asked, empty.quit, empty.state.quitting], [1, 0, 1, true])
console.log('shutdown: ok')

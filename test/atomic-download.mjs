import assert from 'node:assert/strict'
import { mkdtemp, writeFile, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { receiveFile } from '../src/main/sftp/atomic.ts'

const dir = await mkdtemp(join(tmpdir(), 'pult-download-'))
try {
  const target = join(dir, 'original')
  await writeFile(target, 'previous')
  await assert.rejects(receiveFile(target, async temp => {
    await writeFile(temp, 'partial')
    throw new Error('interrupted')
  }), /interrupted/)
  assert.equal(await readFile(target, 'utf8'), 'previous')
  await assert.rejects(receiveFile(target, async () => {}))
  assert.equal(await readFile(target, 'utf8'), 'previous')
  await receiveFile(target, temp => writeFile(temp, 'complete'))
  assert.equal(await readFile(target, 'utf8'), 'complete')
  assert.deepEqual(await readdir(dir), ['original'])
  console.log('atomic download: ok')
} finally { await rm(dir, { recursive: true, force: true }) }

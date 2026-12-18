import { Client, type SFTPWrapper } from 'ssh2'
import { createWriteStream, readFileSync, rmSync } from 'fs'
import { basename, posix } from 'path'
import { randomUUID } from 'crypto'
import { algorithmsFor } from '../ssh/algorithms'
import type { Host, EffectiveSettings } from '@shared/types'

export interface RemoteEntry { name: string; directory: boolean; size: number }

function quote(value: string): string { return `'${value.replace(/'/g, `'\\''`)}'` }

export async function withSftp<T>(host: Host, settings: EffectiveSettings, username: string, password: string | undefined, verify: (key: Buffer) => Promise<boolean>, run: (client: Client, sftp: SFTPWrapper) => Promise<T>): Promise<T> {
  const client = new Client()
  try {
    await new Promise<void>((resolve, reject) => {
      client.once('ready', resolve).once('error', reject)
      client.connect({ host: host.address, port: settings.port, username, password,
        privateKey: host.privateKeyPath ? readFileSync(host.privateKeyPath) : undefined,
        algorithms: algorithmsFor(settings.algoProfile), hostVerifier: (key: Buffer, done: (valid: boolean) => void) => { void verify(key).then(done, () => done(false)) },
        keepaliveInterval: 15000, readyTimeout: 30000 })
    })
    const sftp = await new Promise<SFTPWrapper>((resolve, reject) => client.sftp((error, channel) => error ? reject(error) : resolve(channel)))
    return await run(client, sftp)
  } finally { client.end() }
}

export function listRemote(sftp: SFTPWrapper, path: string): Promise<RemoteEntry[]> {
  return new Promise((resolve, reject) => sftp.readdir(path, (error, items) => error ? reject(error) : resolve(items.map((item) => ({
    name: item.filename, directory: item.attrs.isDirectory(), size: item.attrs.size
  })).sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name)))))
}

export function listSudo(client: Client, path: string, password: string): Promise<RemoteEntry[]> {
  return new Promise((resolve, reject) => {
    client.exec(`sudo -S -p '' -- find ${quote(path)} -maxdepth 1 -mindepth 1 -printf '%f\\0%y\\0%s\\0'`, (error, stream) => {
      if (error) return reject(error)
      const chunks: Buffer[] = []
      let stderr = ''
      stream.on('error', reject)
      stream.on('data', (data: Buffer) => chunks.push(data))
      stream.stderr.on('data', (data: Buffer) => { stderr += data.toString().slice(0, 1000) })
      stream.on('close', (code: number) => {
        if (code !== 0) return reject(new Error(stderr.trim() || `sudo завершился с кодом ${code}`))
        const fields = Buffer.concat(chunks).toString('utf8').split('\0')
        const entries: RemoteEntry[] = []
        for (let i = 0; i + 2 < fields.length; i += 3) entries.push({ name: fields[i], directory: fields[i + 1] === 'd', size: Number(fields[i + 2]) || 0 })
        resolve(entries.sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name)))
      })
      stream.end(password + '\n')
    })
  })
}

export async function uploadTargetExists(sftp: SFTPWrapper, client: Client, dir: string, name: string, sudoPassword?: string): Promise<boolean> {
  if (sudoPassword !== undefined) {
    const entries = await listSudo(client, dir, sudoPassword)
    return entries.some(entry => entry.name === name)
  }
  return new Promise<boolean>((resolve, reject) => sftp.lstat(posix.join(dir, name), error => {
    if (!error) resolve(true)
    else if ('code' in error && Number(error.code) === 2) resolve(false) // SSH_FX_NO_SUCH_FILE
    else reject(error)
  }))
}

export async function upload(sftp: SFTPWrapper, local: string, remoteDir: string, sudoPassword?: string, client?: Client, progress?: (transferred: number, total: number) => void): Promise<string> {
  const name = basename(local)
  const destination = posix.join(remoteDir, name)
  const staging = sudoPassword === undefined ? undefined : '/tmp/.pult-' + randomUUID()
  const temp = staging ? posix.join(staging, 'upload') : destination
  if (staging && !client) throw new Error('Для sudo требуется SSH')
  if (staging) {
    await new Promise<void>((resolve, reject) => sftp.mkdir(staging, { mode: 0o700 }, error => error ? reject(error) : resolve()))
  }
  try {
    await new Promise<void>((resolve, reject) => sftp.fastPut(local, temp, {
      ...(staging ? { mode: 0o600 } : {}),
      step: (transferred, _chunk, total) => progress?.(transferred, total)
    }, error => error ? reject(error) : resolve()))
    if (client && sudoPassword !== undefined) await sudoMove(client, temp, destination, sudoPassword)
    return destination
  } finally {
    if (staging) {
      await new Promise<void>(done => sftp.unlink(temp, () => done()))
      await new Promise<void>(done => sftp.rmdir(staging, () => done()))
    }
  }
}

function sudoMove(client: Client, source: string, target: string, password: string): Promise<void> {
  return new Promise((resolve, reject) => {
    client.exec(`sudo -S -p '' -- mv -- ${quote(source)} ${quote(target)}`, (error, stream) => {
      if (error) return reject(error)
      stream.on('error', reject)
      let output = ''
      stream.stderr.on('data', (data: Buffer) => { output += data.toString().slice(0, 1000) })
      stream.on('close', (code: number) => code === 0 ? resolve() : reject(new Error(output.trim() || `sudo завершился с кодом ${code}`)))
      stream.end(password + '\n')
    })
  })
}

export function downloadSudo(client: Client, remote: string, local: string, password: string, progress?: (transferred: number) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    client.exec(`sudo -S -p '' -- cat -- ${quote(remote)}`, (error, stream) => {
      if (error) return reject(error)
      const file = createWriteStream(local, { mode: 0o600 })
      let stderr = ''
      let settled = false
      let finished = false
      let exitCode: number | undefined
      let transferred = 0
      const complete = () => { if (!settled && finished && exitCode === 0) { settled = true; resolve() } }
      const fail = (reason: Error) => {
        if (settled) return
        settled = true
        file.once('close', () => { try { rmSync(local, { force: true }) } catch { /* Preserve the original error. */ } })
        file.destroy()
        reject(reason)
      }
      file.on('error', fail)
      file.on('close', () => { finished = true; complete() })
      stream.on('error', fail)
      stream.on('data', (data: Buffer) => { transferred += data.length; progress?.(transferred) })
      stream.stderr.on('data', (data: Buffer) => { stderr += data.toString().slice(0, 1000) })
      stream.pipe(file)
      stream.on('close', (code: number) => {
        if (code !== 0) return fail(new Error(stderr.trim() || `sudo завершился с кодом ${code}`))
        exitCode = code
        complete()
      })
      stream.end(password + '\n')
    })
  })
}

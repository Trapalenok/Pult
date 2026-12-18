import { spawn, type ChildProcess } from 'child_process'
import { lookup } from 'dns/promises'
import { readFileSync } from 'fs'
import { join } from 'path'
import type { Duplex } from 'stream'
import type { Client, ConnectConfig } from 'ssh2'
import type { EffectiveSettings, Host, VmPlacement } from '@shared/types'
import { algorithmsFor } from '../ssh/algorithms'
import { fingerprint, keyType } from '../ssh/host-key'
import { ssh2 } from '../ssh/session-manager'
import { getKnownKeys } from '../store/json-store'

export type FoundVm = Omit<VmPlacement, 'previousHostName' | 'movedAt'>

/** VM discovery can outlive a window. Shut its external work down when Pult quits. */
const windowsScans = new Set<ChildProcess>()
const linuxScans = new Set<Client>()

export function stopVmScans(): void {
  for (const child of windowsScans) child.kill()
  for (const client of linuxScans) client.destroy()
}

// Adapted from vm.ps1: read Hyper-V guest KVP over CIM/DCOM, with credentials only on stdin.
export const windowsScript = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$session = $null
$phase = 'подготовка параметров'
try {
  $inputData = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())) | ConvertFrom-Json
  $phase = 'подключение WMI/DCOM'
  $option = New-CimSessionOption -Protocol Dcom
  $args = @{ ComputerName = $inputData.address; SessionOption = $option; ErrorAction = 'Stop' }
  if ($inputData.username) {
    if (-not $inputData.password) { throw 'Для WMI/DCOM сохраните пароль учётки RDP или уберите логин, чтобы использовать текущую учётку Windows.' }
    $secure = New-Object System.Security.SecureString
    foreach ($character in ([char[]][string]$inputData.password)) { $secure.AppendChar($character) }
    $secure.MakeReadOnly()
    $args.Credential = New-Object System.Management.Automation.PSCredential ([string]$inputData.username, $secure)
  }
  $session = New-CimSession @args
  $phase = 'чтение Win32_OperatingSystem'
  $name = (Get-CimInstance -CimSession $session -ClassName Win32_OperatingSystem -ErrorAction Stop).CSName
  $common = @{ hDefKey = [uint32]2147483650; sSubKeyName = 'SOFTWARE\Microsoft\Virtual Machine\Guest\Parameters' }
  $phase = 'чтение Hyper-V HostName (root/default)'
  $h = Invoke-CimMethod -CimSession $session -Namespace 'root\default' -ClassName 'StdRegProv' -MethodName 'GetStringValue' -Arguments ($common + @{ sValueName = 'HostName' }) -ErrorAction Stop
  $phase = 'чтение Hyper-V FQDN (root/default)'
  $fq = Invoke-CimMethod -CimSession $session -Namespace 'root\default' -ClassName 'StdRegProv' -MethodName 'GetStringValue' -Arguments ($common + @{ sValueName = 'PhysicalHostNameFullyQualified' }) -ErrorAction SilentlyContinue
  $hostName = if ($h.ReturnValue -eq 0) { [string]$h.sValue } else { '' }
  $hostFqdn = if ($fq -and $fq.ReturnValue -eq 0) { [string]$fq.sValue } else { '' }
  if (-not $hostName -and -not $hostFqdn) { throw 'Hyper-V KVP не вернул имя физического сервера. Проверьте службу обмена данными на VM.' }
  [PSCustomObject]@{ vmName = [string]$name; hostName = $hostName; hostFqdn = $hostFqdn } | ConvertTo-Json -Compress
} catch {
  [PSCustomObject]@{ error = [string]$_.Exception.Message; phase = $phase; errorId = [string]$_.FullyQualifiedErrorId } | ConvertTo-Json -Compress
  exit 1
} finally {
  if ($session) { Remove-CimSession -CimSession $session -ErrorAction SilentlyContinue }
}
`

// The physical machine reports its own name; Hyper-V guest registry keys are irrelevant.
export const windowsHostScript = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$session = $null
$phase = 'подготовка параметров'
try {
  $inputData = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())) | ConvertFrom-Json
  $phase = 'подключение WMI/DCOM'
  $option = New-CimSessionOption -Protocol Dcom
  $args = @{ ComputerName = $inputData.address; SessionOption = $option; ErrorAction = 'Stop' }
  if ($inputData.username) {
    if (-not $inputData.password) { throw 'Для WMI/DCOM сохраните пароль учётки RDP или уберите логин, чтобы использовать текущую учётку Windows.' }
    $secure = New-Object System.Security.SecureString
    foreach ($character in ([char[]][string]$inputData.password)) { $secure.AppendChar($character) }
    $secure.MakeReadOnly()
    $args.Credential = New-Object System.Management.Automation.PSCredential ([string]$inputData.username, $secure)
  }
  $session = New-CimSession @args
  $phase = 'чтение Win32_ComputerSystem'
  $computer = Get-CimInstance -CimSession $session -ClassName Win32_ComputerSystem -ErrorAction Stop
  $name = [string]$computer.Name
  if (-not $name.Trim()) { throw 'Сервер не вернул имя компьютера.' }
  $fqdn = if ($computer.PartOfDomain -and $computer.Domain) { "$name.$($computer.Domain)" } else { '' }
  [PSCustomObject]@{ vmName = $name; hostName = $name; hostFqdn = $fqdn } | ConvertTo-Json -Compress
} catch {
  [PSCustomObject]@{ error = [string]$_.Exception.Message; phase = $phase; errorId = [string]$_.FullyQualifiedErrorId } | ConvertTo-Json -Compress
  exit 1
} finally {
  if ($session) { Remove-CimSession -CimSession $session -ErrorAction SilentlyContinue }
}
`

// Adapted from vm_linux.ps1. The command is static; the VM address and credentials never enter shell text.
export const linuxScript = String.raw`VM=$(hostname 2>/dev/null || uname -n)
HOST=''
FQDN=''
for f in /var/lib/hyperv/.kvp_pool_3 /var/opt/hyperv/.kvp_pool_3; do
  if [ -r "$f" ]; then
    data=$(strings "$f" 2>/dev/null)
    h=$(printf '%s\n' "$data" | grep -A 1 '^HostName$' | tail -n 1)
    fq=$(printf '%s\n' "$data" | grep -A 1 '^PhysicalHostNameFullyQualified$' | tail -n 1)
    [ -n "$h" ] && HOST="$h"
    [ -n "$fq" ] && FQDN="$fq"
  fi
done
if [ -z "$HOST" ] && [ -z "$FQDN" ] && command -v vmtoolsd >/dev/null 2>&1; then
  h=$(vmtoolsd --cmd 'info-get vmx.host.name' 2>/dev/null)
  [ "$h" != 'No value found' ] && HOST="$h"
fi
printf '%s|%s|%s\n' "$VM" "$HOST" "$FQDN"
`

export const linuxHostScript = String.raw`NAME=$(hostname 2>/dev/null || uname -n)
[ -n "$NAME" ] || exit 1
printf '%s|%s|\n' "$NAME" "$NAME"
`

export function parseVmLine(line: string): { vmName?: string; hostName: string; hostFqdn?: string } {
  const [vmName, hostName, hostFqdn] = line.trim().split('|').map((x) => x.trim())
  const name = hostName || hostFqdn
  if (!name || name === '—' || /[\r\n\0]/.test(name)) throw new Error('Сервер не сообщил имя. Проверьте доступ к системе и, для VM, Hyper-V KVP / linux-cloud-tools.')
  return { vmName: vmName || undefined, hostName: name, hostFqdn: hostFqdn || undefined }
}

export function parseWindowsOutput(output: string): { vmName?: string; hostName: string; hostFqdn?: string } {
  const data = JSON.parse(output) as { vmName?: unknown; hostName?: unknown; hostFqdn?: unknown }
  if (!data || typeof data !== 'object') throw new Error('Пустой ответ Windows-хоста.')
  return parseVmLine([data.vmName, data.hostName, data.hostFqdn].map((x) => typeof x === 'string' ? x : '').join('|'))
}

/** PowerShell -EncodedCommand writes progress/errors as CLIXML on stderr; prefer our structured stdout. */
export function windowsVmError(stdout: string, stderr: string, code: number | null): Error {
  let phase = ''
  let detail = ''
  try {
    const data = JSON.parse(stdout.trim().split(/\r?\n/).at(-1) ?? '') as { error?: unknown; phase?: unknown }
    if (typeof data.error === 'string') detail = data.error.trim()
    if (typeof data.phase === 'string') phase = data.phase.trim()
  } catch { /* An old PowerShell may fail before the script can return JSON. */ }
  if (!detail) {
    const plain = stderr.split(/#<\s*CLIXML|<Objs\b/i)[0].trim()
    detail = plain || (/отказано в доступе|access is denied/i.test(stderr)
      ? 'Отказано в доступе.'
      : `PowerShell завершился с кодом ${code ?? 'неизвестно'}`)
  }
  if (/отказано в доступе|access (?:is )?denied|0x80070005|80070005/i.test(detail)) {
    const place = phase ? ` на этапе «${phase}»` : ''
    const advice = /root\/default|HostName|FQDN/i.test(phase)
      ? 'Проверьте права чтения WMI root/default и удалённого реестра внутри VM.'
      : /Win32_OperatingSystem/i.test(phase)
        ? 'Проверьте права WMI root/cimv2 на сервере.'
        : 'Проверьте удалённый WMI/DCOM на сервере, правила брандмауэра и ограничения UAC для локальной учётки.'
    return new Error(`Отказано в доступе${place}. ${advice}`)
  }
  return new Error(phase ? `${phase}: ${detail.slice(0, 350)}` : detail.slice(0, 350))
}

async function withHostIp(found: { vmName?: string; hostName: string; hostFqdn?: string }): Promise<FoundVm> {
  let hostIp: string | undefined
  for (const name of [found.hostFqdn, found.hostName]) {
    if (!name) continue
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      hostIp = await Promise.race([
        lookup(name, { family: 4 }).then((r) => r.address),
        new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error('DNS timeout')), 3000)))
      ])
      break
    } catch { /* DNS can be unavailable on an isolated management LAN. */ } finally {
      clearTimeout(timer)
    }
  }
  return { ...found, hostIp, checkedAt: Date.now() }
}

async function scanWindows(address: string, username: string | undefined, password: string | undefined, script: string): Promise<FoundVm> {
  if (process.platform !== 'win32') throw new Error('Опрос Windows через CIM/DCOM доступен только в Windows.')
  const exe = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  const input = Buffer.from(JSON.stringify({ address, username, password }), 'utf8').toString('base64')
  const output = await new Promise<string>((resolve, reject) => {
    const child = spawn(exe, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    windowsScans.add(child)
    child.once('close', () => windowsScans.delete(child))
    let stdout = '', stderr = ''
    const timer = setTimeout(() => { child.kill(); reject(new Error('Опрос WMI/DCOM превысил 25 секунд.')) }, 25000)
    child.stdout.on('data', (data: Buffer) => { stdout = (stdout + data.toString('utf8')).slice(0, 8192) })
    child.stderr.on('data', (data: Buffer) => { stderr = (stderr + data.toString('utf8')).slice(0, 8192) })
    child.on('error', (e) => { clearTimeout(timer); reject(e) })
    child.on('close', (code) => { clearTimeout(timer); code === 0 ? resolve(stdout.trim()) : reject(windowsVmError(stdout, stderr, code)) })
    child.stdin.on('error', () => {})
    child.stdin.end(input)
  })
  try { return await withHostIp(parseWindowsOutput(output)) }
  catch (e) { throw new Error(`Не удалось разобрать ответ Windows: ${(e as Error).message}`) }
}

export const scanWindowsVm = (address: string, username?: string, password?: string): Promise<FoundVm> => scanWindows(address, username, password, windowsScript)
export const scanWindowsHost = (address: string, username?: string, password?: string): Promise<FoundVm> => scanWindows(address, username, password, windowsHostScript)

/** Background SSH uses only host keys already approved through Pult's normal SSH connection. */
export function knownVmHostKey(address: string, port: number, blob: Buffer): boolean {
  return getKnownKeys(address, port).some((k) => k.keyType === keyType(blob) && k.fingerprint === fingerprint(blob))
}

export async function scanLinuxVm(host: Host, settings: EffectiveSettings, username: string | undefined, password: string | undefined, sock?: Duplex, physical = false): Promise<FoundVm> {
  if (!username) throw new Error('Для Linux-хоста сохраните логин SSH.')
  const { Client } = await ssh2
  const client = new Client()
  linuxScans.add(client)
  client.once('close', () => linuxScans.delete(client))
  let privateKey: Buffer | undefined
  try {
    if (host.privateKeyPath) privateKey = readFileSync(host.privateKeyPath)
  } catch (e) {
    linuxScans.delete(client)
    sock?.destroy()
    throw e
  }
  let rejectedKey = false
  const config: ConnectConfig = {
    host: host.address, port: settings.port, sock, username, password, privateKey,
    algorithms: algorithmsFor(settings.algoProfile), readyTimeout: 15000, tryKeyboard: true,
    hostVerifier: (blob: Buffer) => { const ok = knownVmHostKey(host.address, settings.port, blob); if (!ok) rejectedKey = true; return ok }
  }
  const output = await new Promise<string>((resolve, reject) => {
    let settled = false
    const done = (error?: Error, value?: string) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) {
        client.destroy()
        sock?.destroy()
      } else {
        client.end()
      }
      error ? reject(rejectedKey ? new Error('Ключ SSH неизвестен или изменился. Сначала откройте этот хост через SSH в Pult и подтвердите ключ.') : error) : resolve(value ?? '')
    }
    const timer = setTimeout(() => done(new Error('Опрос Linux VM превысил 25 секунд.')), 25000)
    client.on('error', (e) => done(e))
    client.on('close', () => done(new Error('Опрос VM прерван: SSH-соединение закрыто.')))
    client.on('keyboard-interactive', (_name, _instructions, _lang, prompts, finish) => finish(password && prompts.length === 1 ? [password] : []))
    client.on('ready', () => client.exec('sh -s', (e, stream) => {
      if (e) return done(e)
      let stdout = '', stderr = ''
      stream.on('data', (data: Buffer) => { stdout = (stdout + data.toString('utf8')).slice(0, 8192) })
      stream.stderr.on('data', (data: Buffer) => { stderr = (stderr + data.toString('utf8')).slice(0, 2048) })
      stream.on('close', (code: number) => code === 0 ? done(undefined, stdout) : done(new Error(stderr.trim().slice(0, 300) || `Команда VM завершилась с кодом ${code}`)))
      stream.end(physical ? linuxHostScript : linuxScript)
    }))
    try { client.connect(config) } catch (e) { done(e as Error) }
  })
  return withHostIp(parseVmLine(output.trim().split(/\r?\n/).at(-1) ?? ''))
}

export const scanLinuxHost = (host: Host, settings: EffectiveSettings, username: string | undefined, password: string | undefined, sock?: Duplex): Promise<FoundVm> => scanLinuxVm(host, settings, username, password, sock, true)

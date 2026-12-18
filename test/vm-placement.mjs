import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { linuxScript, linuxHostScript, windowsScript, windowsHostScript, parseVmLine, parseWindowsOutput, windowsVmError } = require('../out/test/vm/scan.cjs')

assert.deepEqual(parseVmLine('guest01|HV02|hv02.corp.local'), { vmName: 'guest01', hostName: 'HV02', hostFqdn: 'hv02.corp.local' })
assert.equal(parseWindowsOutput('{"vmName":"VM01","hostName":"HV03","hostFqdn":"hv03.corp.local"}').hostName, 'HV03')
assert.throws(() => parseVmLine('guest01||'))
assert.throws(() => parseWindowsOutput('{"hostName":null}'))
assert.match(linuxScript, /\.kvp_pool_3/)
assert.match(linuxHostScript, /hostname/)
assert.doesNotMatch(linuxHostScript, /\.kvp_pool_3/)

// Execute the actual PowerShell script with mocked CIM commands, so its syntax and JSON path are tested offline.
const mock = String.raw`
function New-CimSessionOption { param($Protocol) return @{} }
function New-CimSession { param($ComputerName, $SessionOption, $Credential) return @{ Address = $ComputerName } }
function Get-CimInstance { param($CimSession, $ClassName) return [PSCustomObject]@{ CSName = 'VM01' } }
function Invoke-CimMethod {
  param($CimSession, $Namespace, $ClassName, $MethodName, $Arguments)
  $value = if ($Arguments.sValueName -eq 'HostName') { 'HV03' } else { 'hv03.corp.local' }
  return [PSCustomObject]@{ ReturnValue = 0; sValue = $value }
}
function Remove-CimSession { param($CimSession) }
`
const encoded = Buffer.from(mock + windowsScript, 'utf16le').toString('base64')
const input = Buffer.from(JSON.stringify({ address: 'test-vm' }), 'utf8').toString('base64')
const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { input, encoding: 'utf8', timeout: 10000 })
assert.equal(result.status, 0, result.stderr)
assert.equal(parseWindowsOutput(result.stdout.trim()).hostName, 'HV03')
const withCredentials = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
  input: Buffer.from(JSON.stringify({ address: 'test-vm', username: 'DOMAIN\\admin', password: 'test-secret' }), 'utf8').toString('base64'),
  encoding: 'utf8', timeout: 10000
})
assert.equal(withCredentials.status, 0, withCredentials.stderr)
assert.equal(parseWindowsOutput(withCredentials.stdout.trim()).hostName, 'HV03')
assert.doesNotMatch(withCredentials.stdout, /test-secret/)
const physicalMock = String.raw`
function New-CimSessionOption { param($Protocol) return @{} }
function New-CimSession { param($ComputerName, $SessionOption, $Credential) return @{ Address = $ComputerName } }
function Get-CimInstance { param($CimSession, $ClassName) return [PSCustomObject]@{ Name = 'BARE01'; Domain = 'corp.local'; PartOfDomain = $true } }
function Remove-CimSession { param($CimSession) }
`
const physical = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(physicalMock + windowsHostScript, 'utf16le').toString('base64')], { input, encoding: 'utf8', timeout: 10000 })
assert.equal(physical.status, 0, physical.stderr)
assert.deepEqual(parseWindowsOutput(physical.stdout.trim()), { vmName: 'BARE01', hostName: 'BARE01', hostFqdn: 'BARE01.corp.local' })
assert.doesNotMatch(windowsHostScript, /Virtual Machine\\Guest\\Parameters/)
const deniedMock = String.raw`
function New-CimSessionOption { param($Protocol) return @{} }
function New-CimSession { throw 'Отказано в доступе.' }
`
const denied = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(deniedMock + windowsScript, 'utf16le').toString('base64')], { input, encoding: 'utf8', timeout: 10000 })
assert.equal(denied.status, 1)
const shown = windowsVmError(denied.stdout, denied.stderr, denied.status).message
assert.match(shown, /подключение WMI\/DCOM/)
assert.match(shown, /Отказано в доступе/)
assert.doesNotMatch(shown, /CLIXML|<Objs/)
const registryDeniedMock = mock.replace("return [PSCustomObject]@{ ReturnValue = 0; sValue = $value }", "throw 'Отказано в доступе.'")
const registryDenied = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(registryDeniedMock + windowsScript, 'utf16le').toString('base64')], { input, encoding: 'utf8', timeout: 10000 })
assert.equal(registryDenied.status, 1)
assert.match(windowsVmError(registryDenied.stdout, registryDenied.stderr, registryDenied.status).message, /Hyper-V HostName.*root\/default/)
console.log('Windows and Linux VM placement probes: OK')

import { spawn } from 'child_process'
import { existsSync } from 'fs'

function checkWinboxArg(value: string, label: string): string {
  const s = value.trim()
  if (!s || s.startsWith('-') || /[\r\n\0\x00-\x1f\x7f]/.test(s)) {
    throw new Error(`Недопустимое значение WinBox (${label})`)
  }
  return s
}

/**
 * WinBox 3.x/4.x: `winbox64.exe <address> [<login> [<password>]]`.
 * The password is visible in the process list; the caller decides whether to pass it.
 * On Linux, winboxPath can point at a wrapper script that runs WinBox under Wine.
 */
export function launchWinbox(winboxPath: string, address: string, login?: string, password?: string): void {
  const exe = winboxPath.trim()
  if (!exe || /[\r\n\0\x00-\x1f\x7f]/.test(exe)) throw new Error('Недопустимый путь к WinBox')
  if (!existsSync(exe)) throw new Error(`WinBox не найден: ${exe}`)
  const safeAddress = checkWinboxArg(address, 'адрес')
  const safeLogin = login ? checkWinboxArg(login, 'логин') : undefined
  const args = [safeAddress, ...(safeLogin ? [safeLogin] : []), ...(safeLogin && password ? [password] : [])]
  spawn(exe, args, { detached: true, stdio: 'ignore' }).unref()
}

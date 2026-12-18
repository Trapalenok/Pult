import { spawn } from 'child_process'

/**
 * One ICMP echo through the system ping (no admin rights, no raw sockets).
 * Resolves to the round-trip in ms, or null if there was no reply.
 * Windows prints localized text in the OEM code page; only "TTL=" and the digits are relied on.
 */
export function ping(address: string, timeoutMs = 1000, signal?: AbortSignal): Promise<number | null> {
  if (!address || /^[-/]/.test(address) || signal?.aborted) return Promise.resolve(null)
  const win = process.platform === 'win32'
  const args = win
    ? ['-n', '1', '-w', String(timeoutMs), address]
    : ['-c', '1', '-W', String(Math.max(1, Math.round(timeoutMs / 1000))), address]
  return new Promise((resolve) => {
    let out = ''
    const p = spawn('ping', args, { windowsHide: true })
    let done = false
    const finish = (value: number | null) => {
      if (done) return
      done = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      resolve(value)
    }
    const abort = () => { p.kill(); finish(null) }
    const timer = setTimeout(() => { p.kill(); finish(null) }, timeoutMs + 2000)
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
    p.stdout.on('data', (d: Buffer) => (out += d.toString('latin1')))
    p.on('error', () => finish(null))
    p.on('close', () => finish(parseRtt(out)))
  })
}

/**
 * A host counts as down only after several echoes in a row are lost. One lost echo is common on
 * a quiet LAN: with a 1-2 minute interval the ARP entries along the way have expired, and a switch
 * drops the packet that triggered ARP resolution; its CPU also rate-limits ICMP, and dozens of
 * echoes go out at once. The later tries wait longer, for a busy control plane.
 */
export async function pingRetry(address: string, tries = 3, signal?: AbortSignal): Promise<number | null> {
  for (let i = 0; i < tries && !signal?.aborted; i++) {
    const rtt = await ping(address, i === 0 ? 1000 : 2000, signal)
    if (rtt !== null) return rtt
  }
  return null
}

export function parseRtt(out: string): number | null {
  // "Destination host unreachable" replies come back without TTL: that is not alive.
  if (!/ttl=/i.test(out)) return null
  // Linux / English Windows: "time=0.045 ms", "time<1ms". Russian Windows: "время=12мс TTL=64",
  // where only the digits, the unit right after them and "TTL=" survive the code page.
  const m = out.match(/time([=<])\s*(\d+(?:\.\d+)?)/i) ?? out.match(/([=<])(\d+(?:[.,]\d+)?)[^\s\d=<]*\s+TTL=/i)
  if (!m) return 0
  const v = Number(m[2].replace(',', '.'))
  // "<1ms": under a millisecond.
  return m[1] === '<' ? v / 2 : v
}

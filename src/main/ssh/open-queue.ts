/**
 * Opening many SSH sessions at once (a map sheet, a folder, 20+ switches for broadcast) is
 * throttled here. Switches can cap how many connections sit in the handshake at the same time and silently drop the rest,
 * which ssh2 reports as "Connection lost before handshake". So sessions open a few at a time, a
 * connection dropped before the handshake is tried again after a pause, and each drop lowers the
 * number opened at once (down to one) until the pack is through.
 */

/** Sessions in the handshake at the same time. */
export const OPEN_CONCURRENCY = 3
/** Pauses before the 2nd and 3rd try, ms. */
export const RETRY_DELAYS = [1500, 3000]

export class OpenQueue {
  private active = 0
  private retrying = 0
  private waiting: { resolve: () => void; reject: (error: Error) => void }[] = []
  private limit: number
  private stopped = false
  private stopController = new AbortController()

  constructor(private max = OPEN_CONCURRENCY) {
    this.limit = max
  }

  /**
   * Opens a session with fn once a slot is free. A connection dropped before the handshake gives
   * its slot up, lowers the number opened at once, and queues again after a pause.
   */
  async open<T>(fn: () => Promise<T>, delays = RETRY_DELAYS): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      await this.acquire()
      if (attempt > 0) this.retrying--
      try {
        if (this.stopped) throw new Error('Pult закрывается')
        return await fn()
      } catch (err) {
        if (this.stopped || attempt >= delays.length || !droppedBeforeHandshake(err)) throw err
        this.limit = Math.max(1, this.limit - 1)
        this.retrying++
      } finally {
        this.release()
      }
      await this.delay(delays[attempt])
    }
  }

  /** Sessions opening or waiting to open right now. */
  get busy(): boolean {
    return this.active > 0 || this.waiting.length > 0 || this.retrying > 0
  }

  /** Reject queued openings and backoff delays during application shutdown. */
  stop(): void {
    if (this.stopped) return
    this.stopped = true
    this.stopController.abort()
    this.retrying = 0
    for (const waiter of this.waiting.splice(0)) waiter.reject(new Error('Pult закрывается'))
  }

  private delay(ms: number): Promise<void> {
    if (this.stopped) return Promise.reject(new Error('Pult закрывается'))
    return new Promise((resolve, reject) => {
      const signal = this.stopController.signal
      const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve() }, ms)
      const abort = () => { clearTimeout(timer); reject(new Error('Pult закрывается')) }
      signal.addEventListener('abort', abort, { once: true })
    })
  }

  private async acquire(): Promise<void> {
    if (this.stopped) throw new Error('Pult закрывается')
    if (this.active < this.limit && !this.waiting.length) this.active++
    else await new Promise<void>((resolve, reject) => this.waiting.push({ resolve, reject }))
  }

  private release(): void {
    this.active--
    while (this.active < this.limit && this.waiting.length) {
      this.active++
      this.waiting.shift()!.resolve()
    }
    // The pack is through: the next one starts at full speed again.
    if (this.active === 0 && !this.waiting.length && this.retrying === 0) this.limit = this.max
  }
}

/**
 * The far side hung up before SSH got going: worth another try, unlike a wrong password or a closed port.
 * A busy switch may also answer with a text line instead of the SSH version string
 * (a bare "\r" in it is ssh2's "Invalid header: expected newline") and hang up.
 */
export function droppedBeforeHandshake(err: unknown): boolean {
  const e = err as { message?: string; code?: string; sshHandshakeCompleted?: boolean }
  // ECONNRESET can also happen after SSH negotiation, for example while a device is
  // rejecting a login. Retrying those errors here adds both queue backoffs (4.5 s)
  // before the renderer can make its normal reconnect attempt. SessionManager marks
  // errors from completed handshakes so only genuinely early drops get this retry.
  if (e?.sshHandshakeCompleted === true) return false
  if (e?.code === 'ECONNRESET' || e?.code === 'EPIPE') return true
  return /lost before handshake|закрыл соединение|ECONNRESET|socket hang up|invalid header|invalid identification string|max greeting lines/i.test(
    e?.message ?? ''
  )
}

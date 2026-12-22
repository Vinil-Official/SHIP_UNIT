/**
 * Reconnecting WebSocket client used by both ends (laptop session, phone).
 *  - Sends `hello()` after every (re)connect.
 *  - App-level heartbeat: {t:'ping'} every 3 s; no answer within 12 s → the socket is treated as dead
 *    (Wi-Fi drop, sleeping laptop) and reconnected. Browsers cannot see protocol-level pings. A stall of
 *    this page's own main thread (model loading, shader compile, tab in background) is not counted as
 *    silence: the queued pong could not be read yet.
 *  - Backoff 0.5 → 3 s; connect timeout 8 s. Retries at once when the page becomes visible again or
 *    the network comes back. `close()` stops for good.
 *  - Close code 4001 (this client was replaced by a newer connection — e.g. the QR code opened in a new
 *    tab) stops this one for good, so two tabs never keep taking the session from each other.
 */
export type ConnState = 'connecting' | 'open' | 'closed'

export interface VRConnectionOptions {
  url: string
  hello: () => object
  onMessage: (m: { t: string } & Record<string, unknown>) => void
  onState?: (s: ConnState, info: { attempt: number; error?: string }) => void
  /** Return false to stop reconnecting after this close (e.g. refused / session ended). */
  shouldReconnect?: (code: number) => boolean
}

export class VRConnection {
  private ws: WebSocket | null = null
  private stopped = false
  private attempt = 0
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private pingTimer: ReturnType<typeof setInterval> | null = null
  private connectTimer: ReturnType<typeof setTimeout> | null = null
  private lastPong = 0
  /** Round-trip time of the last heartbeat (ms). */
  rtt: number | null = null
  state: ConnState = 'closed'

  private wake = () => {
    if (this.stopped || document.visibilityState === 'hidden') return
    // waiting for a backoff retry → try now
    if (this.retryTimer && !this.ws) { clearTimeout(this.retryTimer); this.retryTimer = null; this.attempt = Math.min(this.attempt, 1); this.open() }
    // came back from background: verify the link quickly instead of waiting for the next tick
    else if (this.ws?.readyState === WebSocket.OPEN) { this.lastTick = performance.now(); this.lastPong = Math.max(this.lastPong, performance.now() - 6000); this.send({ t: 'ping', ts: performance.now() }) }
  }
  private lastTick = 0

  constructor(private o: VRConnectionOptions) {
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', this.wake)
    if (typeof window !== 'undefined') window.addEventListener('online', this.wake)
    this.open()
  }

  private setState(s: ConnState, error?: string) { this.state = s; this.o.onState?.(s, { attempt: this.attempt, error }) }

  private open() {
    if (this.stopped) return
    this.setState('connecting')
    let ws: WebSocket
    try { ws = new WebSocket(this.o.url) } catch (e) { this.retry(1006, (e as Error).message); return }
    this.ws = ws
    // connect timeout; if this timer itself ran late, our thread was blocked (not the network): re-arm
    const armed = performance.now()
    const check = (due: number) => {
      this.connectTimer = setTimeout(() => {
        if (ws.readyState === WebSocket.OPEN || this.ws !== ws) return
        const late = performance.now() - armed - due
        if (late > 2000) { check(due + late + 4000); return }
        ws.close()
      }, Math.max(0, armed + due - performance.now()))
    }
    check(8000)
    ws.onopen = () => {
      if (this.connectTimer) clearTimeout(this.connectTimer)
      this.attempt = 0
      this.lastPong = this.lastTick = performance.now()
      ws.send(JSON.stringify(this.o.hello()))
      this.setState('open')
      this.pingTimer = setInterval(() => {
        const now = performance.now()
        // this timer ran late: our own thread was blocked / throttled, the pong may still be queued
        if (now - this.lastTick > 4500) this.lastPong = Math.max(this.lastPong, now - 3000)
        this.lastTick = now
        if (now - this.lastPong > 12000) { ws.close(); return }
        this.send({ t: 'ping', ts: now })
      }, 3000)
    }
    ws.onmessage = (ev) => {
      let m: { t: string } & Record<string, unknown>
      try { m = JSON.parse(String(ev.data)) } catch { return }
      if (m.t === 'pong') { this.lastPong = performance.now(); if (typeof m.ts === 'number') this.rtt = performance.now() - m.ts; return }
      this.lastPong = performance.now() // any traffic proves the link is alive
      this.o.onMessage(m)
    }
    ws.onclose = (ev) => {
      if (this.ws !== ws) return
      this.cleanupSocket()
      if (this.stopped) { this.setState('closed'); return }
      if (ev.code === 4001 || (this.o.shouldReconnect && !this.o.shouldReconnect(ev.code))) { this.stop(); this.setState('closed', ev.code === 4001 ? 'replaced' : undefined); return }
      this.retry(ev.code)
    }
    ws.onerror = () => { /* onclose follows */ }
  }

  private cleanupSocket() {
    if (this.pingTimer) clearInterval(this.pingTimer)
    if (this.connectTimer) clearTimeout(this.connectTimer)
    this.pingTimer = this.connectTimer = null
    this.ws = null
  }

  private retry(code: number, error?: string) {
    this.attempt++
    this.setState('closed', error ?? `connection closed (${code})`)
    const delay = Math.min(3000, 500 * 2 ** Math.min(3, this.attempt - 1))
    this.retryTimer = setTimeout(() => this.open(), delay)
  }

  get isOpen() { return this.ws?.readyState === WebSocket.OPEN }

  send(m: object) {
    if (this.ws?.readyState === WebSocket.OPEN) { this.ws.send(JSON.stringify(m)); return true }
    return false
  }

  /** Stop for good (no reconnect). An optional last message is sent first. */
  private stop() {
    this.stopped = true
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', this.wake)
    if (typeof window !== 'undefined') window.removeEventListener('online', this.wake)
  }

  close(last?: object) {
    this.stop()
    if (this.retryTimer) clearTimeout(this.retryTimer)
    const ws = this.ws
    if (ws && last && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(last))
    this.cleanupSocket()
    try { ws?.close(1000) } catch { /* already closed */ }
    this.setState('closed')
  }
}

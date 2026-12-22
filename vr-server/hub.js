/**
 * VR session hub — a small WebSocket relay between the laptop simulator (host) and one phone (mobile).
 *
 * It holds no simulation: the laptop stays authoritative and both devices render their own copy of
 * the scene. The hub only pairs, relays and supervises:
 *  - host `hello` creates a session: random id, pairing token (goes into the QR code) and a host key
 *    (lets the same laptop page re-attach after a network blip);
 *  - mobile `hello` must present the session id + token; one active phone per session (a second
 *    device is refused with `busy`; the same phone reconnecting — same clientId — replaces its old socket);
 *  - after the handshake, every message is relayed to the other side unchanged (camera, simulation);
 *  - heartbeat: WebSocket ping every 5 s, dead sockets are terminated (disconnect detection); clients
 *    may also send {t:'ping'} and get {t:'pong'} (browsers cannot see protocol pings);
 *  - the host ends a session with {t:'end'}; a phone leaves with {t:'bye'}; a session whose host has
 *    been gone for HOST_GRACE_MS is closed; a socket that never says hello is dropped after HELLO_MS.
 * Messages are JSON, max 256 KB. No other endpoints are exposed.
 */
import crypto from 'node:crypto'
import { WebSocketServer } from 'ws'

// generous: a phone busy building the scene / compiling shaders runs its `onopen` (which sends hello)
// only when its main thread is free again — that can take many seconds on a mid-range phone
const HELLO_MS = 60000
const HOST_GRACE_MS = 60000
const PING_MS = 5000

const rid = (n) => crypto.randomBytes(n).toString('hex')
const sid = () => crypto.randomBytes(5).toString('base64url').replace(/[-_]/g, 'x').slice(0, 6).toUpperCase()

export function createVrHub({ log = () => {} } = {}) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 })
  /** id → { id, token, hostKey, host, mobile, mobileInfo, clientId, hostGone } */
  const sessions = new Map()

  const send = (ws, msg) => { if (ws && ws.readyState === 1) ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg)) }

  function endSession(s, reason) {
    if (!sessions.has(s.id)) return
    sessions.delete(s.id)
    clearTimeout(s.hostGone)
    send(s.mobile, { t: 'end', reason })
    send(s.host, { t: 'ended', reason })
    s.mobile?.close(1000, 'session ended')
    s.mobile = null
    log(`session ${s.id} ended (${reason})`)
  }

  function onHost(ws, msg) {
    let s = msg.sessionId ? sessions.get(msg.sessionId) : null
    if (s && s.hostKey === msg.hostKey) {
      if (s.host && s.host !== ws) s.host.close(4001, 'replaced')
      clearTimeout(s.hostGone)
      s.host = ws
      send(ws, { t: 'session', id: s.id, token: s.token, hostKey: s.hostKey, resumed: true, mobile: s.mobile ? s.mobileInfo : null })
      send(s.mobile, { t: 'host', state: 'connected' })
      log(`session ${s.id}: host re-attached`)
    } else {
      s = { id: sid(), token: rid(16), hostKey: rid(16), host: ws, mobile: null, mobileInfo: null, clientId: null, hostGone: null }
      while (sessions.has(s.id)) s.id = sid()
      sessions.set(s.id, s)
      send(ws, { t: 'session', id: s.id, token: s.token, hostKey: s.hostKey, resumed: false, mobile: null })
      log(`session ${s.id} created`)
    }
    ws.vr = { role: 'host', session: s }
  }

  function onMobile(ws, msg) {
    const s = sessions.get(String(msg.sessionId ?? '').toUpperCase())
    if (!s) { send(ws, { t: 'error', code: 'no-session', message: 'This VR session does not exist any more. Scan the QR code again.' }); ws.close(4004, 'no-session'); return }
    if (typeof msg.token !== 'string' || !crypto.timingSafeEqual(Buffer.from(msg.token.padEnd(32).slice(0, 32)), Buffer.from(s.token))) {
      send(ws, { t: 'error', code: 'bad-token', message: 'Pairing code not accepted. Scan the QR code again.' }); ws.close(4003, 'bad-token'); return
    }
    const alive = s.mobile && s.mobile.readyState === 1
    if (alive && s.clientId !== msg.clientId) {
      send(ws, { t: 'error', code: 'busy', message: 'Another phone is already controlling this VR session.' }); ws.close(4009, 'busy'); return
    }
    if (alive) s.mobile.close(4001, 'replaced') // same phone reconnecting
    s.mobile = ws
    s.clientId = msg.clientId
    s.mobileInfo = { ...(msg.device ?? {}), address: ws.vrAddress, connectedAt: Date.now() }
    ws.vr = { role: 'mobile', session: s }
    send(ws, { t: 'joined', id: s.id, host: !!(s.host && s.host.readyState === 1) })
    send(s.host, { t: 'mobile', state: 'connected', device: s.mobileInfo, reconnect: alive })
    log(`session ${s.id}: phone connected from ${ws.vrAddress}`)
  }

  wss.on('connection', (ws, req) => {
    ws.isAlive = true
    ws.vrAddress = (req.socket.remoteAddress ?? '').replace(/^::ffff:/, '')
    ws.on('pong', () => { ws.isAlive = true })
    const helloTimer = setTimeout(() => { if (!ws.vr) ws.close(4008, 'no hello') }, HELLO_MS)
    ws.on('message', (data, isBinary) => {
      if (isBinary) return
      let msg
      try { msg = JSON.parse(data.toString()) } catch { return }
      if (!msg || typeof msg.t !== 'string') return
      if (msg.t === 'ping') { send(ws, { t: 'pong', ts: msg.ts }); return }
      if (!ws.vr) {
        if (msg.t !== 'hello') return
        clearTimeout(helloTimer)
        if (msg.role === 'host') onHost(ws, msg)
        else if (msg.role === 'mobile') onMobile(ws, msg)
        return
      }
      const { role, session: s } = ws.vr
      if (role === 'host') {
        if (msg.t === 'end') { endSession(s, 'host'); return }
        if (s.host === ws) send(s.mobile, data.toString())
      } else {
        if (s.mobile !== ws) return
        if (msg.t === 'bye') {
          s.mobile = null
          send(s.host, { t: 'mobile', state: 'left' })
          ws.close(1000, 'bye')
          log(`session ${s.id}: phone left`)
          return
        }
        if (msg.t === 'state' && msg.device) s.mobileInfo = { ...s.mobileInfo, ...msg.device }
        send(s.host, data.toString())
      }
    })
    ws.on('close', () => {
      clearTimeout(helloTimer)
      const v = ws.vr
      if (!v || !sessions.has(v.session.id)) return
      const s = v.session
      if (v.role === 'mobile' && s.mobile === ws) {
        s.mobile = null
        send(s.host, { t: 'mobile', state: 'lost' })
        log(`session ${s.id}: phone connection lost`)
      } else if (v.role === 'host' && s.host === ws) {
        s.host = null
        send(s.mobile, { t: 'host', state: 'lost' })
        clearTimeout(s.hostGone)
        s.hostGone = setTimeout(() => endSession(s, 'host-timeout'), HOST_GRACE_MS)
      }
    })
    ws.on('error', () => {})
  })

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) { ws.terminate(); continue }
      ws.isAlive = false
      try { ws.ping() } catch { /* closing */ }
    }
  }, PING_MS)
  heartbeat.unref?.()

  return {
    /** Attach to an http(s) server 'upgrade' for `path`; other upgrades (Vite HMR) are left alone. */
    handleUpgrade(req, socket, head) {
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req))
    },
    sessions,
    close() {
      clearInterval(heartbeat)
      for (const s of [...sessions.values()]) endSession(s, 'server-stopped')
      for (const ws of wss.clients) ws.terminate()
      wss.close()
    },
  }
}

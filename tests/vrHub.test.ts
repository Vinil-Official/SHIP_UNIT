/**
 * VR session hub (vr-server/hub.js): pairing, relay, one phone per session, reconnection, end.
 */
import http from 'node:http'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { createVrHub } from '../vr-server/hub.js'
import { lanAddresses } from '../vr-server/lan.js'
import { createSelfSignedCert } from '../vr-server/cert.js'
import { X509Certificate } from 'node:crypto'

type Msg = Record<string, unknown> & { t: string }
let server: http.Server
let hub: { handleUpgrade: (...a: unknown[]) => void; sessions: Map<string, unknown>; close: () => void }
let url = ''

class Client {
  ws: WebSocket
  inbox: Msg[] = []
  closed: { code: number } | null = null
  private waiters: { pred: (m: Msg) => boolean; res: (m: Msg) => void }[] = []
  constructor() {
    this.ws = new WebSocket(url)
    this.ws.on('message', (d) => {
      const m = JSON.parse(d.toString()) as Msg
      this.inbox.push(m)
      const w = this.waiters.find((x) => x.pred(m))
      if (w) { this.waiters.splice(this.waiters.indexOf(w), 1); w.res(m) }
    })
    this.ws.on('close', (code) => { this.closed = { code } })
  }
  open() { return new Promise<void>((r) => (this.ws.readyState === 1 ? r() : this.ws.once('open', () => r()))) }
  send(m: object) { this.ws.send(JSON.stringify(m)) }
  next(t: string, ms = 2000) {
    const have = this.inbox.find((m) => m.t === t)
    if (have) { this.inbox.splice(this.inbox.indexOf(have), 1); return Promise.resolve(have) }
    return new Promise<Msg>((res, rej) => {
      const timer = setTimeout(() => rej(new Error(`timeout waiting for ${t}`)), ms)
      this.waiters.push({ pred: (m) => m.t === t, res: (m) => { clearTimeout(timer); this.inbox.splice(this.inbox.indexOf(m), 1); res(m) } })
    })
  }
  waitClose(ms = 2000) { return new Promise<number>((res, rej) => { if (this.closed) return res(this.closed.code); const t = setTimeout(() => rej(new Error('no close')), ms); this.ws.once('close', (c) => { clearTimeout(t); res(c) }) }) }
}

beforeAll(async () => {
  hub = createVrHub()
  server = http.createServer()
  server.on('upgrade', (req, s, h) => { if (req.url === '/__vr') hub.handleUpgrade(req, s, h) })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  url = `ws://127.0.0.1:${(server.address() as { port: number }).port}/__vr`
})
afterAll(() => { hub.close(); server.close() })

async function newSession() {
  const host = new Client(); await host.open()
  host.send({ t: 'hello', role: 'host' })
  const s = await host.next('session')
  return { host, id: s.id as string, token: s.token as string, hostKey: s.hostKey as string }
}
async function phone(id: string, token: string, clientId = 'phone-A') {
  const m = new Client(); await m.open()
  m.send({ t: 'hello', role: 'mobile', sessionId: id, token, clientId, device: { model: 'test' } })
  return m
}

describe('VR hub', () => {
  it('pairs a phone with the QR token and relays both ways', async () => {
    const { host, id, token } = await newSession()
    expect(id).toMatch(/^[A-Z0-9x]{6}$/i)
    expect(token).toHaveLength(32)
    const m = await phone(id, token)
    expect((await m.next('joined')).host).toBe(true)
    const conn = await host.next('mobile')
    expect(conn.state).toBe('connected')
    expect((conn.device as { model: string }).model).toBe('test')
    m.send({ t: 'cam', seq: 1, q: [0, 0, 0, 1] })
    expect((await host.next('cam')).seq).toBe(1)
    host.send({ t: 'sim', seq: 7, patch: { status: 'RUNNING' } })
    expect((await m.next('sim')).seq).toBe(7)
    // app-level heartbeat
    m.send({ t: 'ping', ts: 5 })
    expect((await m.next('pong')).ts).toBe(5)
    host.ws.close(); m.ws.close()
  })

  it('refuses a wrong token and an unknown session', async () => {
    const { host, id } = await newSession()
    const bad = await phone(id, 'f'.repeat(32))
    expect((await bad.next('error')).code).toBe('bad-token')
    expect(await bad.waitClose()).toBe(4003)
    const none = await phone('NOPE00', 'f'.repeat(32))
    expect((await none.next('error')).code).toBe('no-session')
    host.ws.close()
  })

  it('one phone per session: a second device is refused, the same phone may reconnect', async () => {
    const { host, id, token } = await newSession()
    const a = await phone(id, token, 'phone-A')
    await a.next('joined'); await host.next('mobile')
    const b = await phone(id, token, 'phone-B')
    expect((await b.next('error')).code).toBe('busy')
    // the same phone (same clientId) replaces its old socket — reconnection
    const a2 = await phone(id, token, 'phone-A')
    await a2.next('joined')
    expect(await a.waitClose()).toBe(4001)
    const again = await host.next('mobile')
    expect(again.state).toBe('connected')
    // the old socket is gone: the host does not see it as lost
    a2.send({ t: 'cam', seq: 2 })
    expect((await host.next('cam')).seq).toBe(2)
    host.ws.close(); a2.ws.close()
  })

  it('reports a lost phone and lets another phone in afterwards', async () => {
    const { host, id, token } = await newSession()
    const a = await phone(id, token, 'phone-A')
    await a.next('joined'); await host.next('mobile')
    a.ws.terminate()
    expect((await host.next('mobile')).state).toBe('lost')
    const b = await phone(id, token, 'phone-B')
    await b.next('joined')
    expect((await host.next('mobile')).state).toBe('connected')
    host.ws.close(); b.ws.close()
  })

  it('phone bye → host told "left"; host end → phone told and disconnected, session removed', async () => {
    const { host, id, token } = await newSession()
    const a = await phone(id, token)
    await a.next('joined'); await host.next('mobile')
    a.send({ t: 'bye' })
    expect((await host.next('mobile')).state).toBe('left')
    const b = await phone(id, token, 'phone-B')
    await b.next('joined'); await host.next('mobile')
    host.send({ t: 'end' })
    expect((await b.next('end')).reason).toBe('host')
    expect((await host.next('ended')).reason).toBe('host')
    await b.waitClose()
    expect(hub.sessions.has(id)).toBe(false)
    host.ws.close()
  })

  it('the laptop page can re-attach to its session with the host key', async () => {
    const { host, id, token, hostKey } = await newSession()
    const a = await phone(id, token)
    await a.next('joined')
    host.ws.terminate()
    expect((await a.next('host')).state).toBe('lost')
    const host2 = new Client(); await host2.open()
    host2.send({ t: 'hello', role: 'host', sessionId: id, hostKey })
    const s = await host2.next('session')
    expect(s.resumed).toBe(true)
    expect(s.id).toBe(id)
    expect(s.mobile).not.toBeNull()
    expect((await a.next('host')).state).toBe('connected')
    // a wrong host key does not take the session over
    const intruder = new Client(); await intruder.open()
    intruder.send({ t: 'hello', role: 'host', sessionId: id, hostKey: 'x' })
    expect((await intruder.next('session')).id).not.toBe(id)
    host2.ws.close(); a.ws.close(); intruder.ws.close()
  })
})

describe('VR server helpers', () => {
  it('LAN addresses are detected (IPv4, not loopback / link-local)', () => {
    const ips = lanAddresses() as { address: string }[]
    for (const a of ips) expect(a.address).toMatch(/^(?!127\.|169\.254\.)\d+\.\d+\.\d+\.\d+$/)
  })
  it('self-signed certificate is valid X.509 with the LAN IPs in subjectAltName', () => {
    const c = createSelfSignedCert(['192.168.1.20', '10.0.0.4'])
    const x = new X509Certificate(c.cert)
    expect(x.verify(x.publicKey)).toBe(true)
    expect(x.subjectAltName).toContain('IP Address:192.168.1.20')
    expect(x.subjectAltName).toContain('IP Address:10.0.0.4')
    expect(x.subjectAltName).toContain('DNS:localhost')
  })
})

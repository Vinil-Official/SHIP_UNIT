/**
 * Phone side of the VR link: joins the laptop's session with the QR code's id + token, applies the
 * laptop's simulation / engineer / viewpoint stream, and sends the head orientation and view state.
 * Reconnects automatically (same clientId → the hub lets this phone back in); stops for good when the
 * session ends, the pairing is refused, or another phone owns the session.
 */
import { Vector3 } from 'three'
import type { TrainingSequenceManager } from '../procedure/TrainingSequenceManager'
import { VRConnection } from './VRConnection'
import { MobileSimSync } from './VRSynchronizationManager'
import { round, wsUrl, type CamMsg, type DeviceInfo, type EngMsg, type InitMsg, type MobileVRState, type MobileViewMode, type PoseMsg, type SimMsg } from './protocol'

export interface MobileLinkStatus {
  state: MobileVRState
  /** Shown to the user when something went wrong. */
  message: string | null
  hostOnline: boolean
  /** Received the laptop's first snapshot. */
  synced: boolean
}

/** Same id for every tab of this phone's browser: a re-scanned QR code (new tab) is the same phone and
 * takes over the session at once instead of being refused as "another phone". */
function clientId() {
  try {
    let id = localStorage.getItem('vr.clientId')
    if (!id) { id = Math.random().toString(36).slice(2) + Date.now().toString(36); localStorage.setItem('vr.clientId', id) }
    return id
  } catch { return Math.random().toString(36).slice(2) }
}

export function describeDevice(): DeviceInfo {
  const ua = navigator.userAgent
  const model = /Android[^;]*;\s*([^;)]+?)(?:\sBuild|\))/i.exec(ua)?.[1]?.trim() || (/iPhone|iPad/.exec(ua)?.[0]) || (/Android/.test(ua) ? 'Android device' : 'Device')
  const browser = /SamsungBrowser\/([\d.]+)/.exec(ua) ? `Samsung Internet ${/SamsungBrowser\/(\d+)/.exec(ua)![1]}`
    : /Firefox\/(\d+)/.exec(ua) ? `Firefox ${/Firefox\/(\d+)/.exec(ua)![1]}`
    : /EdgA?\/(\d+)/.exec(ua) ? `Edge ${/EdgA?\/(\d+)/.exec(ua)![1]}`
    : /Chrome\/(\d+)/.exec(ua) ? `Chrome ${/Chrome\/(\d+)/.exec(ua)![1]}`
    : /Version\/(\d+).*Safari/.exec(ua) ? `Safari ${/Version\/(\d+)/.exec(ua)![1]}` : 'Browser'
  return {
    model, browser, platform: (navigator as unknown as { userAgentData?: { platform?: string } }).userAgentData?.platform || navigator.platform,
    screen: `${screen.width}×${screen.height} @${devicePixelRatio.toFixed(2)}x`, secure: window.isSecureContext,
  }
}

export class MobileConnectionManager {
  private conn: VRConnection | null = null
  readonly sync: MobileSimSync
  private camSeq = 0
  private stateSeq = 0
  private lastCam = { at: 0, q: [0, 0, 0, 1] as number[] }
  private poseSeq = -1
  status: MobileLinkStatus = { state: 'connecting', message: null, hostOnline: false, synced: false }
  device: DeviceInfo = describeDevice()
  view: { state: MobileVRState; mode: MobileViewMode | null } = { state: 'connected', mode: null }
  /** Shared viewpoint from the laptop (position) + pending heading calibration. */
  readonly viewpoint = { p: new Vector3(0, 1.6, 0), received: false, calibrateYaw: null as number | null, calSeq: 0 }
  onStatus: ((s: MobileLinkStatus) => void) | null = null

  constructor(private sessionId: string, private token: string, manager: TrainingSequenceManager) {
    this.sync = new MobileSimSync(manager)
  }

  private setStatus(p: Partial<MobileLinkStatus>) { this.status = { ...this.status, ...p }; this.onStatus?.(this.status) }

  connect() {
    if (this.conn) return
    const id = clientId()
    this.setStatus({ state: 'connecting', message: null })
    this.conn = new VRConnection({
      url: wsUrl(),
      hello: () => ({ t: 'hello', role: 'mobile', sessionId: this.sessionId, token: this.token, clientId: id, device: this.device }),
      onMessage: (m) => this.onMessage(m),
      onState: (s, { attempt, error }) => {
        if (s === 'closed' && error === 'replaced') {
          this.setStatus({ state: 'ended', message: 'VR continued in another tab of this phone. This tab is closed — use the newer one.' })
          this.conn = null
          return
        }
        if (s === 'closed' && this.status.state !== 'ended' && this.status.state !== 'rejected') {
          this.setStatus({ state: 'disconnected', message: attempt > 0 ? `Connection lost — reconnecting${attempt > 1 ? ` (attempt ${attempt})` : ''}…` : null })
        }
        if (s === 'connecting' && this.status.state === 'disconnected') this.setStatus({ message: 'Reconnecting…' })
      },
      shouldReconnect: (code) => code !== 4003 && code !== 4004 && code !== 4009 && this.status.state !== 'ended' && this.status.state !== 'rejected',
    })
  }

  private onMessage(m: { t: string } & Record<string, unknown>) {
    switch (m.t) {
      case 'joined':
        this.setStatus({ state: this.view.state === 'vr-active' ? 'vr-active' : this.status.synced ? 'vr-ready' : 'connected', message: m.host ? null : 'The simulator page is offline — waiting for it…', hostOnline: !!m.host })
        this.sendState() // tell the laptop where this phone is (after a reconnect: still in VR?)
        break
      case 'error':
        this.setStatus({ state: 'rejected', message: String(m.message ?? 'Connection refused.') })
        this.conn?.close(); this.conn = null
        break
      case 'end':
        this.setStatus({ state: 'ended', message: m.reason === 'host' ? 'The simulator ended the VR session.' : m.reason === 'host-timeout' ? 'The simulator page went away — VR session closed.' : 'VR session closed.' })
        this.conn?.close(); this.conn = null
        break
      case 'host':
        this.setStatus({ hostOnline: m.state === 'connected', message: m.state === 'connected' ? null : 'The simulator page lost its connection — waiting for it…' })
        break
      case 'init': {
        const i = m as unknown as InitMsg
        this.sync.applySim(i.sim)
        this.sync.applyEng(i.eng, true)
        this.poseSeq = -1
        this.applyPose(i.pose)
        this.setStatus({ synced: true, state: this.view.state === 'vr-active' ? 'vr-active' : 'vr-ready' })
        break
      }
      case 'sim': this.sync.applySim(m as unknown as SimMsg); break
      case 'eng': this.sync.applyEng(m as unknown as EngMsg); break
      case 'pose': this.applyPose(m as unknown as PoseMsg); break
    }
  }

  private applyPose(p: PoseMsg) {
    if (p.seq <= this.poseSeq) return
    this.poseSeq = p.seq
    this.viewpoint.p.set(p.p[0], p.p[1], p.p[2])
    this.viewpoint.received = true
    if (typeof p.calibrateYaw === 'number') { this.viewpoint.calibrateYaw = p.calibrateYaw; this.viewpoint.calSeq++ }
  }

  /** View state: menu (vr-ready) or viewing (vr-active) in a mode. */
  setView(state: 'vr-ready' | 'vr-active', mode: MobileViewMode | null, device?: Partial<DeviceInfo>) {
    this.view = { state, mode }
    if (device) this.device = { ...this.device, ...device }
    if (this.status.state !== 'ended' && this.status.state !== 'rejected' && this.status.state !== 'disconnected' && this.status.state !== 'connecting') this.setStatus({ state })
    this.sendState()
  }

  updateDevice(device: Partial<DeviceInfo>) { this.device = { ...this.device, ...device }; this.sendState() }

  private sendState() {
    this.conn?.send({ t: 'state', seq: ++this.stateSeq, ts: Date.now(), state: this.view.state, mode: this.view.mode, device: { ...this.device, mode: this.view.mode } })
  }

  /** Head orientation, ≤ 30 Hz and only when it changed (> ~0.1°). */
  sendCam(q: { x: number; y: number; z: number; w: number }, yaw: number, pitch: number, mode: MobileViewMode) {
    const now = performance.now()
    if (now - this.lastCam.at < 16) return
    const l = this.lastCam.q
    const dot = Math.abs(l[0] * q.x + l[1] * q.y + l[2] * q.z + l[3] * q.w)
    if (dot > 0.9999995 && now - this.lastCam.at < 1000) return
    this.lastCam = { at: now, q: [q.x, q.y, q.z, q.w] }
    const msg: CamMsg = { t: 'cam', seq: ++this.camSeq, ts: Date.now(), q: [round(q.x), round(q.y), round(q.z), round(q.w)], yaw: round(yaw, 1e4), pitch: round(pitch, 1e4), h: round(this.viewpoint.p.y, 1e3), mode }
    this.conn?.send(msg)
  }

  /** Leave the session for good (phone "Exit VR"). */
  leave() {
    this.conn?.close({ t: 'bye' })
    this.conn = null
    this.setStatus({ state: 'ended', message: 'You left the VR session.' })
  }

  /** Rejoin after leaving (same QR link). */
  rejoin() { this.status = { state: 'connecting', message: null, hostOnline: false, synced: false }; this.connect() }
}

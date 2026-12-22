/**
 * Laptop side of a mobile VR session (one per page).
 *
 *  open()  → reads /__vr/info (LAN IP, ports), connects to the hub, creates a session (id + pairing
 *            token for the QR code). The session survives closing the popup.
 *  phone joins → `init` (viewpoint, full simulation snapshot, engineer pose), then live sync.
 *  phone enters a view mode (`state: vr-active`) → the phone owns the camera direction
 *            (trainingStore.vrCamera = true → HostCameraController); leaves it → camera given back.
 *  phone lost → camera given back at once, the session waits for the phone to reconnect.
 *  end()   → tells the phone, stops sync, closes the socket, restores the laptop camera.
 */
import { trainingStore, log } from '../state/trainingStore'
import { getManager } from '../ui/TrainingUIController'
import { VRConnection } from './VRConnection'
import { HostSimSync } from './VRSynchronizationManager'
import { vrHostStore, mobileCam, type ServerInfo } from './vrStore'
import { VR_INFO_PATH, wsUrl, type CamMsg, type InitMsg, type PoseMsg, type StateMsg, type V3 } from './protocol'

const set = vrHostStore.setState
const get = vrHostStore.getState

/** Current laptop viewpoint (position + heading), provided by HostCameraController. */
let viewpoint: () => { p: V3; yaw: number } = () => ({ p: [0, 1.6, 0], yaw: 0 })
export function provideViewpoint(f: typeof viewpoint) { viewpoint = f }

class VRSessionManagerImpl {
  private conn: VRConnection | null = null
  private keys: { id: string; hostKey: string } | null = null
  private sync: HostSimSync | null = null
  private poseSeq = 0
  private mobileStateSeq = -1
  private camSeq = -1
  private calibrationYaw: number | null = null
  mobileConnected = false

  /** Load server info (LAN IP / ports). Errors are shown in the popup, nothing throws. */
  async refreshServer(): Promise<ServerInfo | null> {
    try {
      const r = await fetch(VR_INFO_PATH, { cache: 'no-store' })
      if (!r.ok) throw new Error(`HTTP ${r.status}`)
      const info = (await r.json()) as ServerInfo
      set({ server: info, error: !info.lanListening ? 'The dev server listens on localhost only — set server.host: true in vite.config.js so phones can reach it.' : !info.ips.length ? 'No network connection: connect this PC to the Wi-Fi the phone uses.' : null })
      return info
    } catch (e) {
      set({ server: null, state: 'error', error: `VR server not available (${(e as Error).message}). Run the simulator with "npm run dev" (or "npm run preview") — the VR bridge is part of that server.` })
      return null
    }
  }

  async open() {
    set({ popupOpen: true })
    const info = await this.refreshServer()
    if (!info) return
    if (this.conn) return // session already running
    set({ state: 'starting', note: null, error: get().error })
    this.connect()
  }

  private connect() {
    this.conn = new VRConnection({
      url: wsUrl(),
      hello: () => ({ t: 'hello', role: 'host', sessionId: this.keys?.id, hostKey: this.keys?.hostKey }),
      onMessage: (m) => this.onMessage(m),
      onState: (s, { attempt, error }) => {
        set({ linked: s === 'open' })
        if (s === 'closed' && error === 'replaced') {
          this.releaseCamera('VR session taken over by another simulator tab')
          this.conn = null
          set({ state: 'error', error: 'This VR session is now controlled by another simulator tab.' })
          return
        }
        if (s === 'closed' && !this.conn) return
        if (s === 'closed') {
          this.releaseCamera('Connection to the VR server lost')
          set({ note: `Connection to the VR server lost — reconnecting${attempt > 1 ? ` (attempt ${attempt})` : ''}…`, ...(attempt > 3 && !this.keys ? { state: 'error', error: `Cannot reach the VR server: ${error ?? 'closed'}.` } : {}) })
        }
      },
    })
  }

  private onMessage(m: { t: string } & Record<string, unknown>) {
    switch (m.t) {
      case 'session': {
        this.keys = { id: m.id as string, hostKey: m.hostKey as string }
        set({ session: { id: m.id as string, token: m.token as string }, note: null, error: get().server?.ips.length ? null : get().error, state: m.mobile ? 'connected' : 'waiting', device: (m.mobile as never) ?? null })
        if (m.mobile) this.onMobileConnected()
        log('info', `VR: session ${m.id} ${m.resumed ? 'resumed' : 'started'} — waiting for the phone.`)
        break
      }
      case 'mobile': {
        if (m.state === 'connected') {
          set({ state: 'connected', device: m.device as never, note: null })
          log('info', `VR: phone connected (${(m.device as { model?: string })?.model ?? 'unknown device'}).`)
          this.onMobileConnected()
        } else {
          this.mobileConnected = false
          this.sync?.stop()
          this.releaseCamera()
          if (m.state === 'lost') { set({ state: 'lost', note: 'Phone connection lost — waiting for it to reconnect…' }); log('warn', 'VR: phone connection lost.') }
          else { set({ state: 'waiting', mode: null, note: 'The phone left the VR session. Scan the QR code to join again.' }); log('info', 'VR: phone left the session.') }
        }
        break
      }
      case 'state': {
        const s = m as unknown as StateMsg
        if (s.seq <= this.mobileStateSeq) break
        this.mobileStateSeq = s.seq
        set({ device: { ...get().device, ...(s.device ?? {}), mode: s.mode }, mode: s.mode })
        if (s.state === 'vr-active') { if (get().state !== 'active') { set({ state: 'active' }); this.takeCamera() } }
        else if (get().state === 'active') { set({ state: 'connected' }); this.releaseCamera() }
        break
      }
      case 'cam': {
        const c = m as unknown as CamMsg
        if (c.seq <= this.camSeq) break
        this.camSeq = c.seq
        mobileCam.q.set(c.q[0], c.q[1], c.q[2], c.q[3]).normalize()
        mobileCam.yaw = c.yaw; mobileCam.pitch = c.pitch; mobileCam.seq = c.seq; mobileCam.at = performance.now()
        break
      }
      case 'ended': this.finish(m.reason === 'host' ? 'VR session ended.' : `VR session ended (${String(m.reason)}).`); break
    }
  }

  private onMobileConnected() {
    this.mobileConnected = true
    // a reconnecting phone starts its sequences again
    this.mobileStateSeq = -1
    this.camSeq = -1
    const manager = getManager()
    if (!manager) return
    if (!this.sync) this.sync = new HostSimSync(manager, (msg) => this.conn?.send(msg))
    this.sync.stop()
    const init: InitMsg = { t: 'init', seq: 0, ts: Date.now(), pose: this.poseMsg(false), sim: this.sync.simMsg(true)!, eng: this.sync.engMsg() }
    this.conn?.send(init)
    this.sync.start()
  }

  private poseMsg(calibrate: boolean): PoseMsg {
    const v = viewpoint()
    if (calibrate) this.calibrationYaw = v.yaw
    return { t: 'pose', seq: ++this.poseSeq, ts: Date.now(), p: v.p, ...(calibrate ? { calibrateYaw: v.yaw } : {}) }
  }

  /** Viewpoint position for the phone (HostCameraController, throttled there). */
  sendPose(calibrate = false) { if (this.mobileConnected) this.conn?.send(this.poseMsg(calibrate)) }

  /** Recenter the phone to the heading saved when VR started. */
  recenter() {
    if (this.mobileConnected && this.calibrationYaw !== null) {
      const v = viewpoint()
      this.conn?.send({ t: 'pose', seq: ++this.poseSeq, ts: Date.now(), p: v.p, calibrateYaw: this.calibrationYaw })
    }
  }

  private takeCamera() {
    if (trainingStore.getState().vrCamera) return
    mobileCam.seq = -1
    trainingStore.setState({ vrCamera: true })
    log('info', 'VR: the phone now controls the camera direction (laptop: ↑/↓ move, H/L height).')
  }

  private releaseCamera(why?: string) {
    if (!trainingStore.getState().vrCamera) return
    trainingStore.setState({ vrCamera: false })
    log('info', `VR: laptop camera restored${why ? ` (${why})` : ''}.`)
  }

  /** Host-controlled termination. */
  end() {
    if (!this.conn) { this.finish('VR session ended.'); return }
    this.conn.send({ t: 'end' })
    // give the hub a moment to tell the phone, then close regardless
    const c = this.conn
    setTimeout(() => c.close(), 300)
    this.finish('VR session ended.')
  }

  private finish(note: string) {
    this.mobileConnected = false
    this.sync?.stop()
    this.sync = null
    this.releaseCamera()
    const c = this.conn
    this.conn = null
    if (c) setTimeout(() => c.close(), 300)
    this.keys = null
    set({ state: 'ended', session: null, device: null, mode: null, note, linked: false })
    log('info', 'VR: session ended — simulator view restored.')
  }

  /** Start again after an end / error. */
  async restart() {
    set({ state: 'idle', note: null, error: null })
    await this.open()
  }
}

export const vrSession = new VRSessionManagerImpl()
// debug handle (browser verification), like window.__training
if (typeof window !== 'undefined') (window as unknown as { __vr: unknown }).__vr = { store: vrHostStore, session: vrSession, mobileCam }

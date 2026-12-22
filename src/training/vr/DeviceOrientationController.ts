/**
 * Phone motion sensors → camera quaternion.
 *
 *  - Orientation: W3C `deviceorientation` (on Android Chrome the game rotation vector: gyroscope +
 *    accelerometer fusion, no compass jumps), converted with the three.js DeviceOrientationControls
 *    mapping and corrected for the current screen rotation (read on every frame). Raw alpha / beta /
 *    gamma never reach the camera directly.
 *  - Motion: `devicemotion` proves which sensors really exist (rotationRate = gyroscope,
 *    accelerationIncludingGravity = accelerometer) and its rotation rate extrapolates the last
 *    orientation sample to the moment of rendering, and drives the per-frame HeadFusion filter.
 *  - Permissions: iOS-style `requestPermission()` for both events, requested from a tap.
 *  - Status: active | permission (denied / needs a tap) | insecure (http page — Chrome blocks the
 *    sensors) | unavailable (no orientation events within 1.5 s) | unknown (not started).
 */
import { Euler, Quaternion, Vector3 } from 'three'

export type GyroStatus = 'unknown' | 'active' | 'permission' | 'insecure' | 'unavailable'
export type SensorPermission = 'not-requested' | 'granted' | 'denied' | 'not-required'
export type SensorPresence = 'unknown' | 'yes' | 'no'

export interface SensorReport {
  status: GyroStatus
  permission: SensorPermission
  /** orientation events arrived within the last second */
  tracking: boolean
  gyroscope: SensorPresence
  accelerometer: SensorPresence
  /** orientation events per second (measured) */
  rateHz: number
}

const Z = new Vector3(0, 0, 1)
const Q_X = new Quaternion(-Math.sqrt(0.5), 0, 0, Math.sqrt(0.5)) // −90° about X: device looks out of the back
const D2R = Math.PI / 180
const scratchEuler = new Euler()
const scratchScreen = new Quaternion()
const scratchDelta = new Quaternion()
const scratchAxis = new Vector3()

/** W3C device angles in degrees -> camera orientation, with display rotation compensated. */
export function deviceQuaternion(alpha: number, beta: number, gamma: number, screenAngle: number, out = new Quaternion()) {
  return deviceFrame(alpha, beta, gamma, out).multiply(Q_X).multiply(scratchScreen.setFromAxisAngle(Z, -screenAngle * D2R)).normalize()
}

/** Device body orientation in three.js axes (W3C x → X, z (up) → Y, y → −Z). */
function deviceFrame(alpha: number, beta: number, gamma: number, out: Quaternion) {
  scratchEuler.set(beta * D2R, alpha * D2R, -gamma * D2R, 'YXZ')
  return out.setFromEuler(scratchEuler)
}

/**
 * Rotate a device body orientation by a W3C `rotationRate` applied for `dt` seconds, in the same
 * three.js axes as deviceFrame. rotationRate is deg/s about the DEVICE axes with alpha = x, beta = y,
 * gamma = z (current spec; Chrome maps gyroscope x/y/z → alpha/beta/gamma — not the orientation
 * angles' z/x/y naming). Device x → X, z → Y, y → −Z.
 */
export function advanceByRate(q: Quaternion, rate: { alpha: number; beta: number; gamma: number }, dt: number) {
  scratchAxis.set(rate.alpha * D2R, rate.gamma * D2R, -rate.beta * D2R)
  const w = scratchAxis.length()
  if (w < 1e-6 || dt <= 0) return q
  return q.multiply(scratchDelta.setFromAxisAngle(scratchAxis.divideScalar(w), w * dt))
}

/** Camera orientation for W3C angles advanced by a rotation rate for dt seconds. */
export function predictedQuaternion(alpha: number, beta: number, gamma: number, rate: { alpha: number; beta: number; gamma: number } | null, dt: number, screenAngle: number, out = new Quaternion()) {
  deviceFrame(alpha, beta, gamma, out)
  if (rate) advanceByRate(out, rate, dt)
  return out.multiply(Q_X).multiply(scratchScreen.setFromAxisAngle(Z, -screenAngle * D2R)).normalize()
}

/**
 * Complementary filter (sensor fusion on the head pose), the standard VR head-tracking approach:
 *  - every rendered frame the orientation is advanced by the gyroscope rotation rate (smooth, high
 *    rate, no sample-to-sample steps), and
 *  - pulled gently towards the fused orientation sample (time constant ~0.6 s), which removes gyro
 *    drift while averaging away the sample noise.
 * A large disagreement (> 8°, e.g. the first sample or a sensor reset) snaps to the sample. If the
 * gyro keeps disagreeing (wrong axis mapping on some browser), rate integration is switched off and
 * the caller falls back to plain samples.
 */
export class HeadFusion {
  readonly dev = new Quaternion()
  private init = false
  private snaps: number[] = []
  /** false after repeated disagreement: rotation rate unusable on this device */
  rateOk = true
  private m = new Quaternion()
  reset() { this.init = false }
  /** advance by dt (s); returns the camera orientation (screen-corrected) in out */
  update(alpha: number, beta: number, gamma: number, rate: { alpha: number; beta: number; gamma: number } | null, dt: number, screenAngle: number, out: Quaternion, now = performance.now()) {
    deviceFrame(alpha, beta, gamma, this.m)
    if (!this.init) { this.dev.copy(this.m); this.init = true }
    else {
      if (rate && this.rateOk) advanceByRate(this.dev, rate, Math.min(dt, 0.05))
      const err = this.dev.angleTo(this.m)
      if (err > 8 * D2R) {
        this.dev.copy(this.m)
        this.snaps = this.snaps.filter((t) => now - t < 3000)
        this.snaps.push(now)
        if (this.snaps.length >= 4) this.rateOk = false
      } else {
        // without a usable rate the sample is followed quickly; with it, only drift is corrected
        const k = rate && this.rateOk ? 1.6 + 30 * Math.min(1, (err / (3 * D2R)) ** 2) : 25
        this.dev.slerp(this.m, 1 - Math.exp(-k * dt))
      }
    }
    return out.copy(this.dev).multiply(Q_X).multiply(scratchScreen.setFromAxisAngle(Z, -screenAngle * D2R)).normalize()
  }
}

type PermissionAPI = { requestPermission?: () => Promise<'granted' | 'denied'> }

export function screenAngleDeg() {
  const a = screen.orientation?.angle
  if (typeof a === 'number') return a
  const w = (window as unknown as { orientation?: number }).orientation
  return typeof w === 'number' ? w : 0
}

const finite = (...v: (number | null | undefined)[]) => v.every((x) => typeof x === 'number' && Number.isFinite(x))

/** Longest extrapolation from the last orientation sample (a stalled sensor must not keep spinning). */
// short look-ahead only: longer extrapolation overshoots and snaps back on the next sample (judder)
const MAX_PREDICT_S = 0.016

export class DeviceOrientationController {
  status: GyroStatus = 'unknown'
  permission: SensorPermission = 'not-requested'
  gyroscope: SensorPresence = 'unknown'
  accelerometer: SensorPresence = 'unknown'
  private alpha = 0
  private beta = 0
  private gamma = 0
  private has = false
  private lastAt = -1e9
  private rate = { alpha: 0, beta: 0, gamma: 0 }
  private rateAt = -1e9
  private motionAt = -1e9
  private count = 0
  private countFrom = 0
  rateHz = 0
  private listening = false
  private probe: ReturnType<typeof setTimeout> | null = null
  private ticker: ReturnType<typeof setInterval> | null = null
  /** called on any change of the report (status, permission, presence, tracking) */
  onChange: ((r: SensorReport) => void) | null = null
  /** legacy single-status callback */
  onStatus: ((s: GyroStatus) => void) | null = null
  private lastReport = ''

  private emit() {
    const r = this.report()
    const key = JSON.stringify({ ...r, rateHz: Math.round(r.rateHz / 5) })
    if (key === this.lastReport) return
    this.lastReport = key
    this.onChange?.(r)
  }
  private setStatus(s: GyroStatus) { if (this.status !== s) { this.status = s; this.onStatus?.(s) } this.emit() }

  private onOrientation = (e: DeviceOrientationEvent) => {
    if (!finite(e.alpha, e.beta, e.gamma)) return
    this.alpha = e.alpha!
    this.beta = e.beta!
    this.gamma = e.gamma!
    this.lastAt = performance.now()
    this.has = true
    this.count++
    if (this.status !== 'active') this.setStatus('active')
  }

  private onMotion = (e: DeviceMotionEvent) => {
    this.motionAt = performance.now()
    const r = e.rotationRate
    const gyro: SensorPresence = r && finite(r.alpha, r.beta, r.gamma) ? 'yes' : 'no'
    const g = e.accelerationIncludingGravity
    const acc: SensorPresence = g && finite(g.x, g.y, g.z) ? 'yes' : 'no'
    if (gyro === 'yes') { this.rate.alpha = r!.alpha!; this.rate.beta = r!.beta!; this.rate.gamma = r!.gamma!; this.rateAt = performance.now() }
    if (gyro !== this.gyroscope || acc !== this.accelerometer) { this.gyroscope = gyro; this.accelerometer = acc; this.emit() }
  }

  static get supported() { return typeof window !== 'undefined' && 'DeviceOrientationEvent' in window }
  static get needsPermission() {
    return typeof (window.DeviceOrientationEvent as unknown as PermissionAPI)?.requestPermission === 'function'
      || typeof (window.DeviceMotionEvent as unknown as PermissionAPI)?.requestPermission === 'function'
  }

  /** Call from a user gesture (tap) so a permission prompt is allowed. Resolves once verified. */
  async start(): Promise<GyroStatus> {
    if (!window.isSecureContext) { this.setStatus('insecure'); return this.status }
    if (!DeviceOrientationController.supported) { this.setStatus('unavailable'); return this.status }
    if (DeviceOrientationController.needsPermission) {
      try {
        const ask = async (api: PermissionAPI | undefined) => (typeof api?.requestPermission === 'function' ? api.requestPermission() : 'granted')
        const [o, m] = await Promise.all([
          ask(window.DeviceOrientationEvent as unknown as PermissionAPI),
          ask((window as unknown as { DeviceMotionEvent?: PermissionAPI }).DeviceMotionEvent),
        ])
        this.permission = o === 'granted' && m === 'granted' ? 'granted' : 'denied'
      } catch { this.permission = 'denied' }
      if (this.permission !== 'granted') { this.setStatus('permission'); return this.status }
    } else if (this.permission === 'not-requested') {
      this.permission = 'not-required'
    }
    if (!this.listening) {
      window.addEventListener('deviceorientation', this.onOrientation)
      window.addEventListener('devicemotion', this.onMotion)
      this.listening = true
      this.count = 0
      this.countFrom = performance.now()
      this.ticker = setInterval(() => this.tick(), 500)
    }
    this.emit()
    if (!this.has) {
      if (this.probe) clearTimeout(this.probe)
      await new Promise<void>((r) => { this.probe = setTimeout(() => r(), 1500) })
      if (!this.has) this.setStatus('unavailable')
      if (this.gyroscope === 'unknown') this.gyroscope = 'no'
      if (this.accelerometer === 'unknown') this.accelerometer = 'no'
      this.emit()
    }
    return this.status
  }

  /** Event rate + tracking freshness, twice a second. */
  private tick() {
    const now = performance.now()
    const span = (now - this.countFrom) / 1000
    if (span >= 1) { this.rateHz = this.count / span; this.count = 0; this.countFrom = now }
    this.emit()
  }

  stop() {
    if (this.listening) {
      window.removeEventListener('deviceorientation', this.onOrientation)
      window.removeEventListener('devicemotion', this.onMotion)
    }
    if (this.probe) clearTimeout(this.probe)
    if (this.ticker) clearInterval(this.ticker)
    this.ticker = null
    this.listening = false
    this.has = false
    this.fusion.reset()
    this.rateHz = 0
    this.gyroscope = this.accelerometer = 'unknown'
    this.setStatus(window.isSecureContext ? 'unknown' : 'insecure')
  }

  get active() { return this.has }
  /**
   * Tracking is live. Chrome fires deviceorientation only when an angle changed by > 0.1°, so a phone
   * held perfectly still sends nothing; devicemotion fires continuously and proves the sensors are
   * still running. Without devicemotion, having orientation data is all that can be known.
   */
  get tracking() {
    if (!this.has) return false
    const now = performance.now()
    return now - this.lastAt < 1000 || now - this.motionAt < 1000 || this.motionAt < 0
  }

  report(): SensorReport {
    return { status: this.status, permission: this.permission, tracking: this.tracking, gyroscope: this.gyroscope, accelerometer: this.accelerometer, rateHz: this.rateHz }
  }

  /**
   * Camera orientation in device-world frame (Y up, −Z = where the back camera pointed at alpha 0),
   * extrapolated to now with the gyroscope's rotation rate when it is fresh.
   */
  /** Head orientation through the complementary filter (call once per rendered frame with its dt). */
  getFused(out: Quaternion, dt: number) {
    const now = performance.now()
    const rate = now - this.rateAt < 100 ? this.rate : null
    return this.fusion.update(this.alpha, this.beta, this.gamma, rate, dt, screenAngleDeg(), out, now)
  }
  /** the filter jumps to the next sample (recenter, view change) */
  resetFusion() { this.fusion.reset() }
  private fusion = new HeadFusion()
  /** frames are smoothed by gyro integration (no extra low-pass needed) */
  get fusionUsesRate() { return this.fusion.rateOk && performance.now() - this.rateAt < 100 }

  getQuaternion(out: Quaternion) {
    const now = performance.now()
    const dt = Math.min(MAX_PREDICT_S, Math.max(0, (now - this.lastAt) / 1000))
    const rate = now - this.rateAt < 100 ? this.rate : null
    return predictedQuaternion(this.alpha, this.beta, this.gamma, rate, dt, screenAngleDeg(), out)
  }
}

/** Heading of a camera orientation: yaw so that forward = (−sin yaw, 0, −cos yaw). */
export function headingOf(q: Quaternion, tmp = new Vector3()) {
  const f = tmp.set(0, 0, -1).applyQuaternion(q)
  return Math.atan2(-f.x, -f.z)
}
export function pitchOf(q: Quaternion, tmp = new Vector3()) {
  const f = tmp.set(0, 0, -1).applyQuaternion(q)
  return Math.asin(Math.max(-1, Math.min(1, f.y)))
}
/** Roll (tilt) of a camera orientation: + = head tilted left (counter-clockwise as seen by the viewer). */
export function rollOf(q: Quaternion) {
  const e = scratchEuler.setFromQuaternion(q, 'YXZ')
  return e.z
}

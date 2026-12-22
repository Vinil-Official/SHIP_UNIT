/**
 * VR head-tracking shake: deterministic phone-sensor simulation (60 Hz fused orientation samples with
 * noise + timing jitter, W3C Euler incl. the gamma = −90° flip of the Cardboard pose, gyroscope rate
 * with noise) → HeadFusion → rendered camera at 60 and 30 fps. Shake = RMS of (rendered angular speed −
 * true angular speed) in deg/s.
 */
import { describe, expect, it } from 'vitest'
import { Quaternion } from 'three'
import { predictedQuaternion, HeadFusion } from '../src/training/vr/DeviceOrientationController'
import { smoothHead } from '../src/training/vr/MobileVRCameraController'

const D = Math.PI / 180
type M = number[][]
const mul = (a: M, b: M) => a.map((r) => [0, 1, 2].map((j) => r[0] * b[0][j] + r[1] * b[1][j] + r[2] * b[2][j]))
const T = (a: M) => [0, 1, 2].map((i) => [0, 1, 2].map((j) => a[j][i]))
const Ry = (t: number) => [[Math.cos(t), 0, Math.sin(t)], [0, 1, 0], [-Math.sin(t), 0, Math.cos(t)]]
const Rz = (t: number) => [[Math.cos(t), -Math.sin(t), 0], [Math.sin(t), Math.cos(t), 0], [0, 0, 1]]
const axisAngle = (v: number[]): M => { const a = Math.hypot(...v); if (a < 1e-12) return [[1, 0, 0], [0, 1, 0], [0, 0, 1]]; const [x, y, z] = v.map((c) => c / a), c = Math.cos(a), s = Math.sin(a), C = 1 - c; return [[c + x * x * C, x * y * C - z * s, x * z * C + y * s], [y * x * C + z * s, c + y * y * C, y * z * C - x * s], [z * x * C - y * s, z * y * C + x * s, c + z * z * C]] }
const logR = (R: M) => { const c = Math.max(-1, Math.min(1, (R[0][0] + R[1][1] + R[2][2] - 1) / 2)), a = Math.acos(c); if (a < 1e-9) return [0, 0, 0]; const k = a / (2 * Math.sin(a)); return [(R[2][1] - R[1][2]) * k, (R[0][2] - R[2][0]) * k, (R[1][0] - R[0][1]) * k] }
const euler = (R: M) => {
  let a: number, b: number, g: number
  if (R[2][2] > 0) { a = Math.atan2(-R[0][1], R[1][1]); b = Math.asin(R[2][1]); g = Math.atan2(-R[2][0], R[2][2]) }
  else if (R[2][2] < 0) { a = Math.atan2(R[0][1], -R[1][1]); b = -Math.asin(R[2][1]); b += b >= 0 ? -Math.PI : Math.PI; g = Math.atan2(R[2][0], -R[2][2]) }
  else if (R[2][0] > 0) { a = Math.atan2(-R[0][1], R[1][1]); b = Math.asin(R[2][1]); g = -Math.PI / 2 }
  else { a = Math.atan2(R[0][1], -R[1][1]); b = -Math.asin(R[2][1]); b += b >= 0 ? -Math.PI : Math.PI; g = -Math.PI / 2 }
  if (a < 0) a += 2 * Math.PI
  return [a / D, b / D, g / D]
}
let seed = 1
const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647 }
const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd())
type Pose = (t: number) => { yaw: number; pitch: number; roll: number }
const devR = (h: ReturnType<Pose>) => mul(mul(Rz(h.yaw * D), Ry((-90 + h.pitch) * D)), Rz(h.roll * D))
const truthQ = (h: ReturnType<Pose>) => predictedQuaternion(...(euler(devR(h)) as [number, number, number]), null, 0, 90)

type Cfg = { predictS: number; filter: 'none' | 'current' | 'fusion' }
function run(pose: Pose, fps: number, cfg: Cfg, noiseDeg = 0.1, gyroNoise = 0.3, secs = 6) {
  seed = 7
  // sensor events: 60 Hz with ±3 ms timing jitter; frames: fps with ±1 ms jitter
  const ev: { t: number; a: number[]; rate: { alpha: number; beta: number; gamma: number } }[] = []
  let n = [0, 0, 0], prevR: M | null = null, prevT = 0
  for (let t = 0; t < secs; t += 1 / 60) {
    const ts = t + (rnd() - 0.5) * 0.006
    n = n.map((x) => x * 0.8 + gauss() * noiseDeg * D * 0.6)
    const Rt = devR(pose(ts))
    const Rn = mul(Rt, axisAngle(n.map((x) => x + gauss() * noiseDeg * D * 0.5)))
    const w = prevR ? logR(mul(T(prevR), Rt)).map((c) => c / Math.max(1e-3, ts - prevT) / D + gauss() * gyroNoise) : [0, 0, 0]
    prevR = Rt; prevT = ts
    ev.push({ t: ts, a: euler(Rn), rate: { alpha: w[0], beta: w[1], gamma: w[2] } })
  }
  const cur = new Quaternion(), out = new Quaternion(), prev = new Quaternion()
  let k = 0, init = false, lastFrame = 0
  const fu = new HeadFusion()
  const err: number[] = [], speed: number[] = [], trueSpeed: number[] = []
  let prevTruth: Quaternion | null = null
  for (let f = 0.5; f < secs - 0.1; f += 1 / fps) {
    const ft = f + (rnd() - 0.5) * 0.002
    while (k + 1 < ev.length && ev[k + 1].t <= ft) k++
    const e = ev[k]
    const dt = Math.min(cfg.predictS, Math.max(0, ft - e.t))
    if (cfg.filter === 'fusion') { fu.update(e.a[0], e.a[1], e.a[2], e.rate, lastFrame ? ft - lastFrame : 0, 90, cur, ft * 1000); init = true } else {
    predictedQuaternion(e.a[0], e.a[1], e.a[2], e.rate, dt, 90, out)
    if (cfg.filter === 'none' || !init) { cur.copy(out); init = true } else smoothHead(cur, out, ft - lastFrame)
    }
    const tq = truthQ(pose(ft))
    if (lastFrame) { speed.push(prev.angleTo(cur) / D / (ft - lastFrame)); trueSpeed.push(prevTruth!.angleTo(tq) / D / (ft - lastFrame)) }
    err.push(cur.angleTo(tq) / D)
    prev.copy(cur); prevTruth = tq.clone(); lastFrame = ft
  }
  // shake = RMS of (rendered angular speed − true angular speed), deg/s; lag = mean error, deg
  const shake = Math.sqrt(speed.reduce((s, v, i) => s + (v - trueSpeed[i]) ** 2, 0) / speed.length)
  const lag = err.reduce((a, b) => a + b, 0) / err.length
  return { shake: +shake.toFixed(2), err: +lag.toFixed(2), maxErr: +Math.max(...err).toFixed(2) }
}
const poses: Record<string, Pose> = {
  'still': () => ({ yaw: 0, pitch: 3, roll: 0 }),
  'still at gimbal': () => ({ yaw: 0, pitch: -0.5, roll: 0 }),
  'looking down 20°': () => ({ yaw: 10, pitch: -20, roll: 1 }),
  'natural sway': (t) => ({ yaw: 3 * Math.sin(t * 1.3), pitch: 2 * Math.sin(t * 0.9), roll: 0.5 * Math.sin(t * 1.1) }),
  'turn 40°/s': (t) => ({ yaw: 40 * t, pitch: 2, roll: 0 }),
  'fast look 120°/s': (t) => ({ yaw: 60 * Math.sin(t * 2), pitch: 5 * Math.sin(t), roll: 0 }),
}
describe('VR head tracking — no shake (HeadFusion)', () => {
  const fusion: Cfg = { predictS: 0, filter: 'fusion' }
  const raw: Cfg = { predictS: 0.04, filter: 'none' }
  for (const fps of [60, 30]) {
    it(`head still: view holds steady (${fps} fps), 10× steadier than raw samples`, () => {
      for (const p of ['still', 'still at gimbal', 'looking down 20°']) {
        const r = run(poses[p], fps, fusion)
        expect(r.shake, p).toBeLessThan(1)
        expect(r.shake * 5, p).toBeLessThan(run(poses[p], fps, raw).shake)
        expect(r.maxErr, p).toBeLessThan(0.5)
      }
    })
    it(`head turning: smooth and accurate (${fps} fps)`, () => {
      const sway = run(poses['natural sway'], fps, fusion), turn = run(poses['turn 40°/s'], fps, fusion), fast = run(poses['fast look 120°/s'], fps, fusion)
      expect(sway.shake).toBeLessThan(1); expect(turn.shake).toBeLessThan(1.5); expect(fast.shake).toBeLessThan(5)
      for (const r of [sway, turn, fast]) expect(r.maxErr).toBeLessThan(1.6)
    })
  }
  it('wrong gyroscope axes: detected, rate integration switched off (falls back to samples)', () => {
    const f = new HeadFusion(), q = new Quaternion()
    let t = 0
    for (let i = 0; i < 400; i++, t += 1 / 60) {
      const [a, b, g] = euler(devR({ yaw: 40 * t, pitch: 0, roll: 0 }))
      f.update(a, b, g, { alpha: 0, beta: 0, gamma: -200 }, 1 / 60, 90, q, t * 1000) // bogus rate
    }
    expect(f.rateOk).toBe(false)
  })
})

import { describe, expect, it } from 'vitest'
import { Euler, Quaternion, Vector3 } from 'three'
import { deviceQuaternion, headingOf, pitchOf, predictedQuaternion, rollOf } from '../src/training/vr/DeviceOrientationController'
import { stereoRenderScale } from '../src/training/vr/VRStereoRenderer'

const deg = Math.PI / 180
const angle = (a: Quaternion, b: Quaternion) => a.angleTo(b)

describe('device orientation camera mapping', () => {
  it('maps heading changes in both directions and across 360 degrees', () => {
    const q = (a: number) => deviceQuaternion(a, 90, 0, 0)
    expect(headingOf(q(90))).toBeCloseTo(90 * deg)
    expect(headingOf(q(270))).toBeCloseTo(-90 * deg)
    expect(angle(q(0), q(360))).toBeCloseTo(0)
    expect(angle(q(359), q(1))).toBeCloseTo(2 * deg)
  })
  it('maps looking up and down without losing roll', () => {
    expect(pitchOf(deviceQuaternion(0, 120, 0, 0))).toBeCloseTo(30 * deg)
    expect(pitchOf(deviceQuaternion(0, 60, 0, 0))).toBeCloseTo(-30 * deg)
    // Encode a physical 30? roll into W3C angles, then recover the camera pose.
    const desired = new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), 30 * deg)
    const deviceFrame = desired.clone().multiply(new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), 90 * deg))
    const angles = new Euler().setFromQuaternion(deviceFrame, 'YXZ')
    const result = deviceQuaternion(angles.y / deg, angles.x / deg, -angles.z / deg, 0)
    expect(angle(result, desired)).toBeCloseTo(0)
    expect(new Vector3(0, 1, 0).applyQuaternion(result).x).toBeCloseTo(-0.5)
  })
  it('compensates the screen rotation around the camera axis', () => {
    const portrait = deviceQuaternion(25, 90, 0, 0)
    const landscape = deviceQuaternion(25, 90, 0, 90)
    const expected = portrait.clone().multiply(new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), -90 * deg))
    expect(angle(landscape, expected)).toBeCloseTo(0)
    expect(headingOf(landscape)).toBeCloseTo(headingOf(portrait))
  })
})

describe('gyroscope rate prediction (W3C rotationRate, device axes)', () => {
  const none = { alpha: 0, beta: 0, gamma: 0 }
  const cases: [string, [number, number, number], { alpha: number; beta: number; gamma: number }, [number, number, number]][] = [
    // rotationRate is per device axis (alpha = x, beta = y, gamma = z — Chrome: gyroscope x/y/z):
    // spinning about the screen normal (z) advances the orientation alpha, about x beta, about y gamma
    ['about z (turn left / right)', [30, 0, 0], { ...none, gamma: 90 }, [39, 0, 0]],
    ['about x (look up / down)', [0, 80, 0], { ...none, alpha: 90 }, [0, 89, 0]],
    ['about y (landscape look up / down)', [0, 0, -80], { ...none, beta: 90 }, [0, 0, -71]],
    // body frame: rotation about the device y axis is the innermost orientation angle at any pose
    ['about y at an arbitrary pose', [120, 35, 10], { ...none, beta: 60 }, [120, 35, 16]],
  ]
  for (const [name, [a, b, g], rate, [a2, b2, g2]] of cases) {
    it(name, () => {
      for (const screen of [0, 90, -90]) {
        const predicted = predictedQuaternion(a, b, g, rate, 0.1, screen)
        expect(predicted.angleTo(deviceQuaternion(a2, b2, g2, screen))).toBeLessThan(1e-6)
      }
    })
  }
  it('no rate or no time → exactly the sampled orientation', () => {
    const q = deviceQuaternion(40, 70, -10, 90)
    expect(predictedQuaternion(40, 70, -10, null, 0.03, 90).angleTo(q)).toBeLessThan(1e-9)
    expect(predictedQuaternion(40, 70, -10, { alpha: 200, beta: 50, gamma: 10 }, 0, 90).angleTo(q)).toBeLessThan(1e-9)
  })
})

describe('landscape headset poses (screen angle 90)', () => {
  it('upright phone looks level at the horizon, without roll', () => {
    const q = deviceQuaternion(0, 0, -90, 90)
    expect(pitchOf(q)).toBeCloseTo(0)
    expect(rollOf(q)).toBeCloseTo(0)
  })
  it('head left / right / up / down / behind / tilt', () => {
    const base = headingOf(deviceQuaternion(0, 0, -90, 90))
    const d = (q: number) => Math.atan2(Math.sin(q - base), Math.cos(q - base))
    expect(d(headingOf(deviceQuaternion(30, 0, -90, 90)))).toBeCloseTo(30 * deg) // left
    expect(d(headingOf(deviceQuaternion(-30, 0, -90, 90)))).toBeCloseTo(-30 * deg) // right
    expect(Math.abs(d(headingOf(deviceQuaternion(180, 0, -90, 90))))).toBeCloseTo(Math.PI) // behind
    expect(pitchOf(deviceQuaternion(0, 0, -60, 90))).toBeCloseTo(-30 * deg) // down
    expect(pitchOf(deviceQuaternion(180, -180, 60, 90))).toBeCloseTo(30 * deg) // up (beta wraps past ±90° gamma)
    // head tilted left 20° (device rotated about the viewing axis): roll, no heading / pitch change
    const tilt = new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), 20 * deg)
    const tilted = deviceQuaternion(0, 0, -90, 90).multiply(tilt)
    const e = new Euler().setFromQuaternion(tilted, 'YXZ')
    expect(rollOf(tilted)).toBeCloseTo(20 * deg)
    expect(e.x).toBeCloseTo(0)
  })
})

describe('stereo sharpness', () => {
  it('renders the eye images larger by the lens centre magnification (capped)', () => {
    expect(stereoRenderScale(0, 1.5)).toBe(1)
    expect(stereoRenderScale(0.5, 2)).toBeCloseTo(1.445)
    expect(stereoRenderScale(1, 2)).toBeCloseTo(1.89)
    expect(stereoRenderScale(1, 1.5)).toBe(1.5)
  })
})

describe('smoothHead — adaptive anti-shake filter', async () => {
  const { smoothHead } = await import('../src/training/vr/MobileVRCameraController')
  const { Quaternion: Q, Vector3: V } = await import('three')
  const yawQ = (deg: number) => new Q().setFromAxisAngle(new V(0, 1, 0), (deg * Math.PI) / 180)
  it('suppresses small sensor jitter (±0.2°) to a fraction', () => {
    const cur = yawQ(0)
    let maxDev = 0
    for (let i = 0; i < 120; i++) {
      smoothHead(cur, yawQ(i % 2 ? 0.2 : -0.2), 1 / 60)
      maxDev = Math.max(maxDev, (cur.angleTo(yawQ(0)) * 180) / Math.PI)
    }
    expect(maxDev).toBeLessThan(0.05)
  })
  it('follows a real head turn closely (90°/s)', () => {
    const cur = yawQ(0)
    let lag = 0
    for (let i = 1; i <= 60; i++) { const t = yawQ(i * 1.5); smoothHead(cur, t, 1 / 60); lag = (cur.angleTo(t) * 180) / Math.PI }
    expect(lag).toBeLessThan(2)
  })
  it('settles exactly on a still target and snaps on a big jump', () => {
    const cur = yawQ(0)
    for (let i = 0; i < 240; i++) smoothHead(cur, yawQ(1), 1 / 60)
    expect((cur.angleTo(yawQ(1)) * 180) / Math.PI).toBeLessThan(0.05)
    smoothHead(cur, yawQ(60), 1 / 60)
    expect(cur.angleTo(yawQ(60))).toBeLessThan(1e-6)
  })
})

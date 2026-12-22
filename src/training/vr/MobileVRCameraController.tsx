/**
 * Phone camera (inside the phone's Canvas).
 *
 *  - Position: the laptop's shared viewpoint (eased), camera parented to a rig group (WebXR places
 *    its head pose relative to the camera's parent).
 *  - Head orientation = sensor fusion (HeadFusion: gyroscope rate integrated every frame, drift-corrected
 *    towards the orientation samples; smoothHead as the fallback without a gyroscope), turned about the
 *    vertical by one calibration offset, so "straight ahead" for the wearer is the reference heading
 *    (the laptop's view when VR started). Calibration happens on the first sensor sample, when the
 *    laptop sends a new reference, and on every Recenter (`calib.seq`). WebXR owns its pose.
 *  - No touch or mouse direction input; phone orientation is sent to the laptop at up to 60 Hz.
 */
import { useEffect, useMemo, useRef } from 'react'
import { useFrame, useThree } from '@react-three/fiber'
import { Group, Quaternion, Vector3, type PerspectiveCamera } from 'three'
import type { DeviceOrientationController } from './DeviceOrientationController'
import { headingOf, pitchOf } from './DeviceOrientationController'
import type { MobileConnectionManager } from './MobileConnectionManager'
import type { MobileViewMode } from './protocol'

const UP = new Vector3(0, 1, 0)

/**
 * Adaptive (speed-dependent) low-pass on the head orientation, like a 1€ filter:
 *  - tiny differences (sensor noise, hand tremor, < ~0.3°) are filtered heavily → the view holds still;
 *  - real head movement (fast or large difference) raises the cut-off → follows with ~10–20 ms lag.
 * Frame-rate independent (exponential smoothing on dt).
 */
export function smoothHead(cur: Quaternion, target: Quaternion, dt: number) {
  const err = cur.angleTo(target) // rad
  if (err > 0.35) { cur.copy(target); return } // > 20°: (re)acquire at once
  const deg = (err * 180) / Math.PI
  // cut-off rate (1/s): 4 at rest → 60 for differences ≥ 3°
  const k = 4 + 56 * Math.min(1, (deg / 3) ** 2)
  cur.slerp(target, 1 - Math.exp(-k * dt))
}

/** Recenter requests (seq) and the resulting calibration state, shared with the page UI. */
export interface Calibration { seq: number; done: boolean; onChange: ((done: boolean) => void) | null }
export const createCalibration = (): Calibration => ({ seq: 0, done: false, onChange: null })

export function MobileVRCameraController({ link, gyro, mode, calib }: {
  link: MobileConnectionManager; gyro: DeviceOrientationController; mode: MobileViewMode | null; calib: Calibration
}) {
  const camera = useThree((s) => s.camera) as PerspectiveCamera
  const gl = useThree((s) => s.gl)
  const rig = useRef<Group>(null)
  const st = useMemo(() => ({
    dev: new Quaternion(), target: new Quaternion(), head: new Quaternion(), headInit: false, yawQ: new Quaternion(), tmp: new Vector3(), wq: new Quaternion(),
    yawOffset: 0, calSeq: -1, recSeq: -1, gyroCal: false, snapped: false, xrCalSeq: -1,
  }), [])

  // the camera lives in the rig (removed again on unmount)
  useEffect(() => {
    const r = rig.current
    if (!r) return
    r.add(camera)
    camera.position.set(0, 0, 0)
    return () => { r.remove(camera) }
  }, [camera])

  // field of view per mode (wider in the headset: the lenses magnify)
  useEffect(() => {
    camera.fov = mode === 'cardboard' ? 85 : 70
    camera.near = 0.05
    camera.updateProjectionMatrix()
  }, [camera, mode])

  useFrame((_, dtRaw) => {
    const r = rig.current
    if (!r) return
    // debug handle (browser verification): the head camera, like window.__vrMobile.gyro
    const dbg = (window as unknown as { __vrMobile?: { cam?: unknown } }).__vrMobile
    if (dbg && dbg.cam !== camera) dbg.cam = camera
    const dt = Math.min(dtRaw, 0.1)
    const vp = link.viewpoint
    if (!st.snapped && vp.received) { r.position.copy(vp.p); st.snapped = true }
    else r.position.lerp(vp.p, 1 - Math.exp(-dt * 10))

    if (gl.xr.isPresenting) {
      // WebXR: head pose from the headset; turn the rig once so the start heading matches the laptop
      const xrCam = gl.xr.getCamera()
      if (st.xrCalSeq !== vp.calSeq && vp.calibrateYaw !== null) {
        xrCam.getWorldQuaternion(st.wq)
        r.rotateOnWorldAxis(UP, vp.calibrateYaw - headingOf(st.wq, st.tmp))
        st.xrCalSeq = vp.calSeq
      }
      xrCam.getWorldQuaternion(st.wq)
      if (mode) link.sendCam(st.wq, headingOf(st.wq, st.tmp), pitchOf(st.wq, st.tmp), 'webxr')
      return
    }
    r.quaternion.identity()

    if (gyro.active) {
      gyro.getFused(st.dev, dt)
      if (!st.gyroCal || st.calSeq !== vp.calSeq || st.recSeq !== calib.seq) {
        // the wearer's current physical heading becomes the reference heading (laptop's view)
        const want = vp.calibrateYaw ?? headingOf(camera.quaternion, st.tmp)
        st.yawOffset = want - headingOf(st.dev, st.tmp)
        const recentered = st.recSeq !== calib.seq && calib.seq > 0 // an explicit Recenter / calibration
        st.gyroCal = true
        st.calSeq = vp.calSeq
        st.recSeq = calib.seq
        if (recentered && !calib.done) { calib.done = true; calib.onChange?.(true) }
        st.headInit = false // a recenter jumps straight to the new heading
      }
      st.yawQ.setFromAxisAngle(UP, st.yawOffset)
      st.target.copy(st.yawQ).multiply(st.dev)
    } else {
      if (st.gyroCal && calib.done) { calib.done = false; calib.onChange?.(false) }
      st.gyroCal = false
      return // keep the last sensor pose; never substitute touch or mouse look
    }
    // HeadFusion already smooths (gyro-integrated); smoothHead only as the fallback without a rate
    if (!st.headInit || gyro.fusionUsesRate) { st.head.copy(st.target); st.headInit = true }
    else smoothHead(st.head, st.target, dt)
    camera.quaternion.copy(st.head)
    if (mode) link.sendCam(camera.quaternion, headingOf(camera.quaternion, st.tmp), pitchOf(camera.quaternion, st.tmp), mode)
  }, -1)

  return <group ref={rig} name="vr camera rig" />
}

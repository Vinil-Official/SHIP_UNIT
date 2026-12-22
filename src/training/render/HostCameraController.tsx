/**
 * Laptop camera during a mobile VR session.
 *
 * While the phone is in a view mode (trainingStore.vrCamera):
 *  - the camera's DIRECTION follows the phone's head orientation (quaternion), smoothed to hide network
 *    jitter; the laptop never sends orientation back (the phone owns it — no feedback loop);
 *  - the camera's POSITION / HEIGHT is the shared viewpoint, owned by the laptop: it starts at the FPP
 *    camera (if FPP was on) or else at the engineer's eye, facing the laptop's view, and can be moved with ↑ / ↓ (along the phone's heading) and H / L, with the same
 *    collision as the first-person camera; it is streamed to the phone;
 *  - OrbitControls, the follow camera and FPP stand down (CameraRig / FppCamera check vrCamera).
 * On release the exact previous camera (position, rotation, orbit target untouched) is restored; an
 * active FPP view resumes from its own saved pose.
 * While a phone is connected but not in a view mode, the laptop camera position is streamed so the
 * phone starts from the simulator's current view.
 */
import { useEffect, useMemo, useRef } from 'react'
import { useFrame, useThree } from '@react-three/fiber'
import { Quaternion, Vector3, type PerspectiveCamera } from 'three'
import type { TrainingSequenceManager } from '../procedure/TrainingSequenceManager'
import { CameraCollisionWorld, FreeFlyCamera } from '../camera/FreeFlyCamera'
import { SIM } from '../config/simConfig'
import { useTraining } from '../ui/TrainingUIController'
import { mobileCam } from '../vr/vrStore'
import { provideViewpoint, vrSession } from '../vr/VRSessionManager'
import { engineerEye, fppKeyOf, isTypingTarget } from './FppCamera'
import { trainingStore } from '../state/trainingStore'

const VR_FLY = { ...SIM.fpp, maxHeightM: 120 }

/**
 * Heading from `eye` toward what a camera at `p` looking along `f` was showing: the point its view ray
 * meets the deck (y = 0), else the plant centre. Null when that point is right at the eye.
 */
export function lookYaw(p: Vector3, f: Vector3, eye: { x: number; z: number }, b: { minX: number; maxX: number; minZ: number; maxZ: number }) {
  let tx = (b.minX + b.maxX) / 2, tz = (b.minZ + b.maxZ) / 2
  if (f.y < -0.05) { const t = -p.y / f.y; tx = p.x + f.x * t; tz = p.z + f.z * t }
  const dx = tx - eye.x, dz = tz - eye.z
  return Math.hypot(dx, dz) > 1 ? FreeFlyCamera.yawFacing(dx, dz) : null
}

export function HostCameraController({ manager }: { manager: TrainingSequenceManager }) {
  const owned = useTraining((s) => s.vrCamera)
  const camera = useThree((s) => s.camera) as PerspectiveCamera
  const world = useMemo(() => new CameraCollisionWorld(manager.layout, 80), [manager])
  const fly = useMemo(() => new FreeFlyCamera(world, VR_FLY), [world])
  const held = useRef(new Set<string>())
  const target = useMemo(() => new Quaternion(), [])
  // `last` starts far away (not NaN: a NaN distance never compares true) so the first pose always goes out
  const tmp = useMemo(() => ({ v: new Vector3(), last: new Vector3(1e9, 1e9, 1e9), lastAt: 0 }), [])
  const ownedRef = useRef(false)

  // the phone's start viewpoint = this camera
  useEffect(() => {
    provideViewpoint(() => {
      const p = ownedRef.current ? fly.pos : camera.position
      const f = camera.getWorldDirection(new Vector3())
      return { p: [p.x, p.y, p.z], yaw: FreeFlyCamera.yawFacing(f.x, f.z) }
    })
  }, [camera, fly])

  useEffect(() => {
    if (!owned) return
    ownedRef.current = true
    const saved = { pos: camera.position.clone(), quat: camera.quaternion.clone(), order: camera.rotation.order }
    const f = camera.getWorldDirection(new Vector3())
    const yaw = FreeFlyCamera.yawFacing(f.x, f.z)
    if (trainingStore.getState().fpp) {
      // first-person view: the headset continues from the FPP camera
      fly.reset(camera.position.x, camera.position.y, camera.position.z, yaw)
    } else {
      // overview / follow camera: a head-tracked view only takes the heading (the phone owns the tilt),
      // so start at standing eye level — the engineer's eye — facing what the laptop camera was looking at
      const eye = engineerEye(manager)
      fly.reset(eye.x, eye.y, eye.z, lookYaw(camera.position, f, eye, manager.layout.bounds) ?? yaw)
    }
    camera.position.copy(fly.pos)
    camera.rotation.order = 'YXZ'
    camera.rotation.set(0, fly.yaw, 0)
    target.copy(camera.quaternion)
    // align the phone's current heading with this view, once
    vrSession.sendPose(true)
    const keys = held.current
    const down = (e: KeyboardEvent) => {
      if (isTypingTarget(e) || e.ctrlKey || e.metaKey || e.altKey) return
      const k = fppKeyOf(e)
      if (k === 'fwd' || k === 'back' || k === 'up' || k === 'down') { e.preventDefault(); keys.add(k) }
    }
    const up = (e: KeyboardEvent) => { const k = fppKeyOf(e); if (k) keys.delete(k) }
    const clear = () => keys.clear()
    window.addEventListener('keydown', down)
    window.addEventListener('keyup', up)
    window.addEventListener('blur', clear)
    return () => {
      ownedRef.current = false
      window.removeEventListener('keydown', down)
      window.removeEventListener('keyup', up)
      window.removeEventListener('blur', clear)
      keys.clear()
      camera.rotation.order = saved.order
      camera.position.copy(saved.pos)
      camera.quaternion.copy(saved.quat)
    }
  }, [owned, camera, fly, target, manager])

  const input = useMemo(() => ({ forward: 0, strafe: 0, lift: 0, turn: 0 }), [])
  const applied = useRef(-1)
  useFrame((_, dt) => {
    const now = performance.now()
    if (!owned) {
      // phone connected, not viewing: keep its start viewpoint in step with this camera (≤ 10 Hz)
      if (vrSession.mobileConnected && now - tmp.lastAt > 100 && camera.position.distanceTo(tmp.last) > 0.02) {
        tmp.last.copy(camera.position); tmp.lastAt = now
        vrSession.sendPose(false)
      }
      return
    }
    if (mobileCam.seq !== applied.current && mobileCam.seq >= 0) { applied.current = mobileCam.seq; target.copy(mobileCam.q) }
    // move along the phone's heading
    const fwd = tmp.v.set(0, 0, -1).applyQuaternion(target)
    if (fwd.x * fwd.x + fwd.z * fwd.z > 1e-6) fly.setHeading(FreeFlyCamera.yawFacing(fwd.x, fwd.z))
    const k = held.current
    input.forward = (k.has('fwd') ? 1 : 0) - (k.has('back') ? 1 : 0)
    input.lift = (k.has('up') ? 1 : 0) - (k.has('down') ? 1 : 0)
    fly.update(Math.min(dt, 0.05), input)
    camera.position.copy(fly.pos)
    camera.quaternion.copy(target)
    if (now - tmp.lastAt > 66 && fly.pos.distanceTo(tmp.last) > 0.005) {
      tmp.last.copy(fly.pos); tmp.lastAt = now
      vrSession.sendPose(false)
    }
  })
  return null
}

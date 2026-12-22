/**
 * FPP adapter (inside the Canvas): camera only.
 *
 * On entry the scene camera is placed once at the engineer's eye (his current position, heading and
 * rig height) and from then on is driven only by FreeFlyCamera — it is not attached to the skeleton and
 * does not follow him. The orbit camera's pose is saved on entry and restored on exit; OrbitControls is
 * disabled meanwhile (CameraRig). Everything runs in useFrame on refs: no React state changes per frame.
 *
 * Keys (held = continuous): ↑ ↓ forward / back, ← → turn left / right, H / L up / down, Esc exits.
 * Mouse: drag on the 3D view to look around.
 */
import { useEffect, useMemo, useRef } from 'react'
import { useFrame, useThree } from '@react-three/fiber'
import type { PerspectiveCamera } from 'three'
import type { TrainingSequenceManager } from '../procedure/TrainingSequenceManager'
import { CameraCollisionWorld, FreeFlyCamera } from '../camera/FreeFlyCamera'
import { fppPose, publishFppPose } from '../camera/fppPose'
import { Locomotion } from '../engineer/Locomotion'
import { SIM } from '../config/simConfig'
import { log, trainingStore } from '../state/trainingStore'
import { useTraining, commands } from '../ui/TrainingUIController'

type Key = 'fwd' | 'back' | 'left' | 'right' | 'up' | 'down'
function keyOf(e: KeyboardEvent): Key | null {
  switch (e.code) {
    case 'ArrowUp': return 'fwd'
    case 'ArrowDown': return 'back'
    case 'ArrowLeft': return 'left'
    case 'ArrowRight': return 'right'
    case 'KeyH': return 'up'
    case 'KeyL': return 'down'
  }
  const k = e.key?.toLowerCase()
  return k === 'h' ? 'up' : k === 'l' ? 'down' : null
}
/** Keys typed into a form field are not camera input. */
function typing(e: Event) {
  const t = e.target as HTMLElement | null
  return !!t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))
}

export { keyOf as fppKeyOf, typing as isTypingTarget }

/** The engineer's eye: his current floor position, eye height from the measured rig, his heading. */
export function engineerEye(manager: TrainingSequenceManager) {
  const L = manager.loco
  // the bound rig is the HumanAnimationController (RigProbe + measured height, HeadTop_End above the feet)
  const rigH = (manager.rig as { heightM?: number } | null)?.heightM
  const f = Locomotion.facing(L.yaw)
  return { x: L.pos.x, y: rigH ? rigH - SIM.fpp.eyeBelowHeadTopM : SIM.fpp.defaultEyeM, z: L.pos.z, yaw: FreeFlyCamera.yawFacing(f.x, f.z) }
}

export function FppCamera({ manager }: { manager: TrainingSequenceManager }) {
  const active = useTraining((s) => s.fpp)
  const camera = useThree((s) => s.camera) as PerspectiveCamera
  const gl = useThree((s) => s.gl)
  const world = useMemo(() => new CameraCollisionWorld(manager.layout, SIM.fpp.boundsMarginM), [manager])
  const fly = useMemo(() => new FreeFlyCamera(world), [world])
  const held = useRef(new Set<Key>())
  const last = useRef({ x: NaN, y: NaN, z: NaN, yaw: NaN, pitch: NaN, hfov: NaN })

  useEffect(() => {
    const w = window as unknown as { __training?: Record<string, unknown> }
    if (w.__training) w.__training.fpp = fly
  }, [fly])

  // ---- map teleport: stand at the component's operating position, eye height, looking at it ---------
  const tp = useTraining((s) => s.fppTeleport)
  const tpSeen = useRef(tp.seq)
  useEffect(() => {
    if (tp.seq === tpSeen.current) return
    tpSeen.current = tp.seq
    if (!active) return
    const eye = engineerEye(manager).y
    // step back from the operating position so the whole component is in view (≈4.5 m), on free deck
    let x = tp.x, z = tp.z
    {
      let ux = tp.x - tp.focus[0], uz = tp.z - tp.focus[2]
      const n = Math.hypot(ux, uz) || 1
      ux /= n; uz /= n
      for (let d = 4.5; d > n; d -= 0.2) {
        const cx = tp.focus[0] + ux * d, cz = tp.focus[2] + uz * d
        if (manager.nav.isFree(cx, cz)) { x = cx; z = cz; break }
      }
    }
    const dx = tp.focus[0] - x, dz = tp.focus[2] - z
    const horiz = Math.hypot(dx, dz)
    const yaw = horiz > 0.05 ? FreeFlyCamera.yawFacing(dx, dz) : fly.yaw
    const pitch = Math.max(-SIM.fpp.maxPitchRad, Math.min(SIM.fpp.maxPitchRad, Math.atan2(tp.focus[1] - eye, Math.max(0.3, horiz))))
    fly.reset(x, eye, z, yaw, pitch)
    camera.rotation.order = 'YXZ'
    camera.position.copy(fly.pos)
    camera.rotation.set(fly.pitch, fly.yaw, 0)
    last.current.x = NaN // republish the pose (mini-map)
  }, [tp, active, manager, fly, camera])

  useEffect(() => {
    if (!active) return
    // ---- enter: remember the orbit view, start at the engineer's eye -----------------------------
    const saved = { pos: camera.position.clone(), quat: camera.quaternion.clone(), order: camera.rotation.order }
    const eye = engineerEye(manager)
    fly.reset(eye.x, eye.y, eye.z, eye.yaw, 0)
    camera.rotation.order = 'YXZ'
    camera.position.copy(fly.pos)
    camera.rotation.set(fly.pitch, fly.yaw, 0)
    last.current.x = NaN
    log('info', `First-person camera: entered at the engineer's eye (${fly.pos.x.toFixed(2)}, ${fly.pos.y.toFixed(2)}, ${fly.pos.z.toFixed(2)}) m. The engineer stays where he is. Collision: ${world.componentCount} components, ${world.pipeSegmentCount} pipe segments.`)

    // ---- input --------------------------------------------------------------------------------
    const keys = held.current
    const down = (e: KeyboardEvent) => {
      if (typing(e) || trainingStore.getState().vrCamera) return // mobile VR owns the camera
      if (e.key === 'Escape') { e.preventDefault(); commands.setFpp(false); return }
      if (e.ctrlKey || e.metaKey || e.altKey) return
      const k = keyOf(e)
      if (!k) return
      e.preventDefault() // arrows must not scroll the page
      keys.add(k)
    }
    const up = (e: KeyboardEvent) => { const k = keyOf(e); if (k) keys.delete(k) }
    const clear = () => keys.clear()
    const el = gl.domElement
    let drag: { id: number; x: number; y: number } | null = null
    const pDown = (e: PointerEvent) => {
      if (e.button !== 0) return
      drag = { id: e.pointerId, x: e.clientX, y: e.clientY }
      el.setPointerCapture?.(e.pointerId)
      el.style.cursor = 'grabbing'
    }
    const pMove = (e: PointerEvent) => {
      if (!drag || e.pointerId !== drag.id) return
      fly.look(e.clientX - drag.x, e.clientY - drag.y)
      drag.x = e.clientX; drag.y = e.clientY
    }
    const pUp = (e: PointerEvent) => {
      if (!drag || e.pointerId !== drag.id) return
      drag = null
      el.releasePointerCapture?.(e.pointerId)
      el.style.cursor = 'grab'
    }
    const vis = () => { if (document.hidden) clear() }
    el.style.cursor = 'grab'
    window.addEventListener('keydown', down)
    window.addEventListener('keyup', up)
    window.addEventListener('blur', clear)
    document.addEventListener('visibilitychange', vis)
    el.addEventListener('pointerdown', pDown)
    el.addEventListener('pointermove', pMove)
    el.addEventListener('pointerup', pUp)
    el.addEventListener('pointercancel', pUp)

    // ---- exit: restore the orbit view ----------------------------------------------------------
    return () => {
      window.removeEventListener('keydown', down)
      window.removeEventListener('keyup', up)
      window.removeEventListener('blur', clear)
      document.removeEventListener('visibilitychange', vis)
      el.removeEventListener('pointerdown', pDown)
      el.removeEventListener('pointermove', pMove)
      el.removeEventListener('pointerup', pUp)
      el.removeEventListener('pointercancel', pUp)
      el.style.cursor = ''
      keys.clear()
      camera.rotation.order = saved.order
      camera.position.copy(saved.pos)
      camera.quaternion.copy(saved.quat)
      log('info', 'First-person camera: exited, previous view restored.')
    }
  }, [active, camera, gl, manager, fly, world])

  const input = useMemo(() => ({ forward: 0, strafe: 0, lift: 0, turn: 0 }), [])
  useFrame((_, dt) => {
    // while a phone owns the camera (mobile VR) FPP holds its pose and resumes it afterwards
    if (!active || trainingStore.getState().vrCamera) return
    const k = held.current
    input.forward = (k.has('fwd') ? 1 : 0) - (k.has('back') ? 1 : 0)
    input.turn = (k.has('left') ? 1 : 0) - (k.has('right') ? 1 : 0)
    input.lift = (k.has('up') ? 1 : 0) - (k.has('down') ? 1 : 0)
    fly.update(Math.min(dt, 0.05), input)
    camera.position.copy(fly.pos)
    camera.rotation.set(fly.pitch, fly.yaw, 0, 'YXZ')
    // mini-map: publish only when the pose actually changed
    const hfov = 2 * Math.atan(Math.tan(((camera.fov ?? 38) * Math.PI) / 360) * (camera.aspect || 1))
    const l = last.current
    if (Math.abs(l.x - fly.pos.x) > 1e-3 || Math.abs(l.y - fly.pos.y) > 1e-3 || Math.abs(l.z - fly.pos.z) > 1e-3
      || Math.abs(l.yaw - fly.yaw) > 1e-3 || Math.abs(l.hfov - hfov) > 1e-3 || Number.isNaN(l.x)) {
      l.x = fly.pos.x; l.y = fly.pos.y; l.z = fly.pos.z; l.yaw = fly.yaw; l.pitch = fly.pitch; l.hfov = hfov
      Object.assign(fppPose, { x: fly.pos.x, y: fly.pos.y, z: fly.pos.z, yaw: fly.yaw, pitch: fly.pitch, hfov })
      publishFppPose()
    }
  })
  return null
}

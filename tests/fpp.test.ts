/**
 * First-person free-fly camera (camera only): kinematics, height limits, collision against the real
 * plant layout, and that entering FPP keeps the engineer still while a procedure is running.
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Vector3 } from 'three'
import { loadRealDiagram, ROOT } from './helpers'
import { buildTopology } from '../src/training/engineering/topology'
import { mapComponents } from '../src/training/engineering/EngineeringComponentMapper'
import { buildLayout } from '../src/training/engineering/layout'
import { CameraCollisionWorld, FreeFlyCamera, type FlyInput } from '../src/training/camera/FreeFlyCamera'
import { SIM } from '../src/training/config/simConfig'
import { TrainingSequenceManager, type VoiceChannel } from '../src/training/procedure/TrainingSequenceManager'
import { trainingStore } from '../src/training/state/trainingStore'
import { commands, setFppMode } from '../src/training/ui/TrainingUIController'
import type { VoiceState } from '../src/training/voice/VoiceAutomationManager'

const topo = buildTopology(loadRealDiagram())
const comps = mapComponents(topo, { glbUrl: () => 'x', voiceUrl: () => null })
const layout = buildLayout(topo, comps)
const world = new CameraCollisionWorld(layout, SIM.fpp.boundsMarginM)
const R = SIM.fpp.collisionRadiusM
const DT = 1 / 60
const NONE: FlyInput = { forward: 0, strafe: 0, lift: 0 }

function hold(cam: FreeFlyCamera, input: FlyInput, seconds: number, each?: () => void) {
  for (let t = 0; t < seconds; t += DT) { cam.update(DT, input); each?.() }
}
/** A point high above all equipment (tanks ~4 m): pure kinematics, nothing to hit. */
const b = layout.bounds
const sky = { x: (b.minX + b.maxX) / 2, y: 10, z: (b.minZ + b.maxZ) / 2 }

describe('FreeFlyCamera — kinematics', () => {
  it('collision world reuses every component OBB and pipe run of the layout', () => {
    expect(world.componentCount).toBe([...layout.components.values()].filter((c) => c.obb).length)
    expect(world.pipeSegmentCount).toBeGreaterThanOrEqual(layout.pipes.length)
  })

  it('stays put with no input', () => {
    const cam = new FreeFlyCamera(world)
    cam.reset(sky.x, sky.y, sky.z, 0.7)
    hold(cam, NONE, 2)
    expect(cam.pos.distanceTo(new Vector3(sky.x, sky.y, sky.z))).toBeLessThan(1e-9)
  })

  it('↑ moves forward along the heading (level), ↓ back, ← → strafe, smoothly', () => {
    for (const yaw of [0, Math.PI / 2, 2.3]) {
      const cam = new FreeFlyCamera(world)
      cam.reset(sky.x, sky.y, sky.z, yaw)
      const fwd = cam.forward(), right = cam.right()
      const p0 = cam.pos.clone()
      // smooth start: the first frame moves far less than full speed
      cam.update(DT, { forward: 1, strafe: 0, lift: 0 })
      expect(cam.pos.distanceTo(p0)).toBeLessThan(SIM.fpp.moveSpeedMps * DT * 0.5)
      hold(cam, { forward: 1, strafe: 0, lift: 0 }, 1)
      const d = cam.pos.clone().sub(p0)
      expect(d.dot(fwd)).toBeGreaterThan(1.5)
      expect(Math.abs(d.dot(right))).toBeLessThan(1e-6)
      expect(Math.abs(d.y)).toBeLessThan(1e-9)
      const p1 = cam.pos.clone()
      hold(cam, { forward: 0, strafe: 1, lift: 0 }, 1)
      expect(cam.pos.clone().sub(p1).dot(right)).toBeGreaterThan(1)
      const p2 = cam.pos.clone()
      hold(cam, { forward: -1, strafe: -1, lift: 0 }, 1)
      const d2 = cam.pos.clone().sub(p2)
      expect(d2.dot(fwd)).toBeLessThan(-0.5)
      expect(d2.dot(right)).toBeLessThan(-0.5)
      // diagonal is not faster than straight
      hold(cam, NONE, 2)
      const p3 = cam.pos.clone()
      hold(cam, { forward: 1, strafe: 1, lift: 0 }, 2)
      expect(cam.pos.distanceTo(p3) / 2).toBeLessThanOrEqual(SIM.fpp.moveSpeedMps + 1e-9)
    }
  })

  it('H raises and L lowers the camera smoothly, within the configured limits', () => {
    const cam = new FreeFlyCamera(world)
    cam.reset(sky.x, 6, sky.z, 0)
    cam.update(DT, { forward: 0, strafe: 0, lift: 1 })
    const firstStep = cam.pos.y - 6
    expect(firstStep).toBeGreaterThan(0)
    expect(firstStep).toBeLessThan(SIM.fpp.liftSpeedMps * DT)
    hold(cam, { forward: 0, strafe: 0, lift: 1 }, 1)
    expect(cam.pos.y).toBeGreaterThan(7)
    hold(cam, { forward: 0, strafe: 0, lift: 1 }, 30)
    expect(cam.pos.y).toBeCloseTo(SIM.fpp.maxHeightM, 6)
    expect(cam.pos.x).toBe(sky.x) // vertical only
    hold(cam, { forward: 0, strafe: 0, lift: -1 }, 2)
    expect(cam.pos.y).toBeLessThan(SIM.fpp.maxHeightM - 2)
  })

  it('← turns left, → turns right (heading only, no movement)', () => {
    const cam = new FreeFlyCamera(world)
    cam.reset(sky.x, sky.y, sky.z, 0)
    const p0 = cam.pos.clone()
    hold(cam, { forward: 0, strafe: 0, lift: 0, turn: 1 }, 1)
    hold(cam, NONE, 1)
    // left: the view swings from −Z toward −X (yaw grows); about 90° minus the ease-in
    expect(cam.yaw).toBeGreaterThan(1.2)
    expect(cam.yaw).toBeLessThan(Math.PI / 2 + 0.3)
    expect(cam.forward().x).toBeLessThan(-0.9)
    expect(cam.pos.distanceTo(p0)).toBe(0)
    hold(cam, { forward: 0, strafe: 0, lift: 0, turn: -1 }, 1)
    hold(cam, NONE, 1)
    expect(Math.abs(cam.yaw)).toBeLessThan(0.05) // right turn brings it back
  })

  it('mouse drag turns the view; pitch is limited', () => {
    const cam = new FreeFlyCamera(world)
    cam.reset(sky.x, sky.y, sky.z, 0)
    cam.look(100, 0)
    hold(cam, NONE, 1)
    expect(cam.yaw).toBeCloseTo(-100 * SIM.fpp.lookRadPerPx, 4) // drag right → turn right
    cam.look(0, -100000)
    hold(cam, NONE, 1)
    expect(cam.pitch).toBeCloseTo(SIM.fpp.maxPitchRad, 4)
  })

  it('stays inside the plant boundary', () => {
    const cam = new FreeFlyCamera(world)
    cam.reset(sky.x, sky.y, sky.z, Math.PI / 2) // facing −X
    hold(cam, { forward: 1, strafe: 0, lift: 0 }, 120)
    expect(cam.pos.x).toBeCloseTo(world.bounds.minX, 6)
  })
})

describe('FreeFlyCamera — ship collision (real layout)', () => {
  it('cannot fly into a valve, a tank, or any other component', () => {
    let tested = 0
    for (const pc of layout.components.values()) {
      if (!pc.obb) continue
      const c = new Vector3(...pc.obb.c)
      // approach from 3 m away on four sides at the body's centre height, heading straight at it
      for (const a of [0, Math.PI / 2, Math.PI, -Math.PI / 2]) {
        const start = c.clone().add(new Vector3(Math.sin(a), 0, Math.cos(a)).multiplyScalar(3 + Math.max(...pc.obb.h)))
        start.y = Math.max(SIM.fpp.minHeightM, c.y)
        if (world.clearance(start.x, start.y, start.z, R) < 0) continue // start blocked by something else
        const cam = new FreeFlyCamera(world)
        cam.reset(start.x, start.y, start.z, FreeFlyCamera.yawFacing(c.x - start.x, c.z - start.z))
        let worst = Infinity
        hold(cam, { forward: 1, strafe: 0, lift: 0 }, 4, () => { worst = Math.min(worst, world.clearance(cam.pos.x, cam.pos.y, cam.pos.z, R)) })
        expect(worst, `${pc.id} (${pc.rec.glbId}) from ${a.toFixed(2)}`).toBeGreaterThanOrEqual(-1e-9)
        tested++
      }
    }
    expect(tested).toBeGreaterThan(40)
  })

  it('cannot pass through a pipe: lowering onto a pipe stops above it', () => {
    // the longest horizontal straight of the layout
    let best: { a: Vector3; b: Vector3; r: number } | null = null
    for (const p of layout.pipes) for (let i = 1; i < p.points.length; i++) {
      const a = p.points[i - 1], c = p.points[i]
      if (Math.abs(a.y - c.y) > 1e-6) continue
      if (!best || a.distanceTo(c) > best.a.distanceTo(best.b)) best = { a, b: c, r: p.radius }
    }
    const mid = best!.a.clone().lerp(best!.b, 0.5)
    const cam = new FreeFlyCamera(world)
    cam.reset(mid.x, mid.y + 1.5, mid.z, 0)
    hold(cam, { forward: 0, strafe: 0, lift: -1 }, 5)
    expect(cam.pos.y).toBeGreaterThan(mid.y + best!.r + R - 1e-6)
    expect(cam.pos.y).toBeLessThan(mid.y + best!.r + R + 0.05) // it slid down until touching, not stopped early
    // and it can still fly away along the pipe (sliding, not stuck)
    const p0 = cam.pos.clone()
    const along = best!.b.clone().sub(best!.a).normalize()
    cam.reset(cam.pos.x, cam.pos.y, cam.pos.z, FreeFlyCamera.yawFacing(along.x, along.z))
    hold(cam, { forward: 1, strafe: 0, lift: 0 }, 1)
    expect(cam.pos.distanceTo(p0)).toBeGreaterThan(1)
  })

  it('a long random flight at deck level never ends inside an obstacle', () => {
    let seed = 12345
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648)
    const cam = new FreeFlyCamera(world)
    // start on a free spot at eye height
    let x = sky.x, z = sky.z
    for (let i = 0; i < 400 && world.clearance(x, 1.6, z, R) < 0.2; i++) { x = b.minX + rnd() * (b.maxX - b.minX); z = b.minZ + rnd() * (b.maxZ - b.minZ) }
    cam.reset(x, 1.6, z, 0)
    let worst = Infinity
    for (let k = 0; k < 120; k++) {
      const input = { forward: Math.round(rnd() * 2 - 1), strafe: Math.round(rnd() * 2 - 1), lift: Math.round(rnd() * 2 - 1) }
      cam.look((rnd() - 0.5) * 400, 0)
      hold(cam, input, 0.5, () => { worst = Math.min(worst, world.clearance(cam.pos.x, cam.pos.y, cam.pos.z, R)) })
    }
    expect(worst).toBeGreaterThanOrEqual(-1e-9)
  })
})

// ------------------------------------------------------------------------------ engineer stays still
const assets = {
  glbUrl: (id: string) => (existsSync(join(ROOT, 'src/assets/GLB', `${id}.glb`)) ? `/glb/${id}.glb` : null),
  voiceUrl: (id: string) => (existsSync(join(ROOT, 'src/assets/Voices', `${id}.mp3`)) ? `/voices/${id}.mp3` : null),
}
class SilentVoice implements VoiceChannel {
  state: VoiceState = { status: 'idle', voiceId: null, componentId: null, url: null, transcript: null, message: null, position: 0, duration: 0 }
  play() { return Promise.resolve('missing' as const) }
  pause() {}
  resume() {}
  replay() { return null }
  stop() {}
  dispose() {}
}

describe('FPP mode — the engineer stays where he is', () => {
  it('entering FPP pauses a running procedure (engineer frozen), exiting resumes it', () => {
    trainingStore.setState({ fpp: false, troubleshoot: false, timeScale: 4, selection: { fuel: 'MGO', manifoldId: 'DO-LOWER', tankId: 'symbol-mleex4' } })
    const m = new TrainingSequenceManager(loadRealDiagram(), assets, new SilentVoice())
    m.start()
    // run until the engineer is walking
    for (let i = 0; i < 20000 && trainingStore.getState().engineer.stage !== 'WALKING'; i++) {
      const s = trainingStore.getState()
      if (s.confirmation) m.answer('confirm'); else m.update(1 / 30)
    }
    for (let i = 0; i < 30; i++) m.update(1 / 30)
    expect(trainingStore.getState().engineer.stage).toBe('WALKING')
    setFppMode(m, true)
    expect(trainingStore.getState().fpp).toBe(true)
    expect(trainingStore.getState().status).toBe('PAUSED')
    const pos = m.loco.pos.clone(), yaw = m.loco.yaw
    for (let i = 0; i < 600; i++) m.update(1 / 30) // 20 s of frames while flying the camera
    expect(m.loco.pos.distanceTo(pos)).toBe(0)
    expect(m.loco.yaw).toBe(yaw)
    // commands that would move him are refused in FPP
    commands.reset()
    commands.start()
    expect(trainingStore.getState().status).toBe('PAUSED')
    expect(trainingStore.getState().log.slice(-1)[0].msg).toMatch(/first-person/)
    setFppMode(m, false)
    expect(trainingStore.getState().fpp).toBe(false)
    expect(trainingStore.getState().status).toBe('RUNNING')
    for (let i = 0; i < 30; i++) m.update(1 / 30)
    expect(m.loco.pos.distanceTo(pos)).toBeGreaterThan(0) // walking again after exit
    m.stop()
  })

  it('entering FPP when idle does not pause or resume anything', () => {
    trainingStore.setState({ fpp: false })
    const m = new TrainingSequenceManager(loadRealDiagram(), assets, new SilentVoice())
    expect(trainingStore.getState().status).toBe('READY')
    setFppMode(m, true)
    expect(trainingStore.getState().status).toBe('READY')
    setFppMode(m, false)
    expect(trainingStore.getState().status).toBe('READY')
  })
})

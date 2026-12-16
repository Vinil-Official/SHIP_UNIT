/**
 * EngineerInteractionController — where to stand, where the hands go, and how the hands move.
 *
 *  - Operating geometry comes from the asset manifest (measured GLB node positions) transformed by
 *    the component's placed matrix: handwheel centre/axis/radius, lever pivot/grip, gauge dial,
 *    inspection point. It follows the live mechanism (rising stem moves the wheel up).
 *  - Stand point: candidates around the operating element; each must be a walkable nav cell and pass
 *    EngineeringCollisionValidator.bodyClearance. The first reachable one wins.
 *  - Scripts: reach → (hand-over-hand wheel | lever sweep | closed-check | inspect) → release.
 *    Valve opening is advanced only while the hands are on the element (ValveOperationController).
 */
import { Quaternion, Vector3 } from 'three'
import { SIM } from '../config/simConfig'
import { placementManifest, type PlacedComponent } from '../engineering/layout'
import type { HandTarget } from './HumanAnimationController'
import type { EngineerNavigationController } from './EngineerNavigationController'
import type { EngineeringCollisionValidator } from '../engineering/collision/EngineeringCollisionValidator'
import type { Vec3 } from '../config/assetCatalog'

const v3 = (a: Vec3) => new Vector3(a[0], a[1], a[2])
const UP = new Vector3(0, 1, 0)
/** Shoulder → wrist reach of the engineer rig (measured on mechanical_engineer.glb ≈ 0.54 m). */
const REACH_M = 0.54
const smooth = (t: number) => { t = Math.max(0, Math.min(1, t)); return t * t * (3 - 2 * t) }

export type OperatingGeometry =
  | { kind: 'WHEEL'; centre: Vector3; axis: Vector3; radius: number; turns: number }
  | { kind: 'LEVER'; pivot: Vector3; axis: Vector3; gripAt: (opening: number) => Vector3; closedAngle: number }
  | { kind: 'POINT'; point: Vector3; face: Vector3 | null }

export function operatingGeometry(c: PlacedComponent, opening: number): OperatingGeometry {
  const m = placementManifest(c.rec)
  const toW = (p: Vec3) => v3(p).applyMatrix4(c.matrix)
  const dirW = (d: Vec3) => v3(d).applyQuaternion(c.quaternion).normalize()
  if (!m) return { kind: 'POINT', point: c.position.clone().setY(SIM.layout.pipeCentreHeightM), face: null }
  const mech = m.mechanism
  switch (mech.kind) {
    case 'HANDWHEEL_RISING_STEM': {
      const axis = dirW(mech.wheelAxis)
      return { kind: 'WHEEL', centre: toW(mech.wheelCentre).addScaledVector(axis, mech.stemTravelM * c.scale * opening), axis, radius: mech.gripRadius * c.scale, turns: mech.turnsPerStroke }
    }
    case 'GEARBOX_BUTTERFLY':
      return { kind: 'WHEEL', centre: toW(mech.wheelCentre), axis: dirW(mech.wheelAxis), radius: mech.gripRadius * c.scale, turns: mech.turnsPerStroke }
    case 'QUARTER_TURN_LEVER': {
      const pivot = toW(mech.pivot), axis = dirW(mech.axis)
      const gripN = v3(mech.grip).sub(v3(mech.pivot))
      return {
        kind: 'LEVER', pivot, axis, closedAngle: mech.closedAngleRad,
        gripAt: (o: number) => {
          const q = new Quaternion().setFromAxisAngle(v3(mech.axis), mech.closedAngleRad * (1 - o))
          return v3(mech.pivot).add(gripN.clone().applyQuaternion(q)).applyMatrix4(c.matrix)
        },
      }
    }
    case 'GAUGE':
      return { kind: 'POINT', point: toW(mech.dialCentre), face: dirW(mech.dialNormal) }
    case 'STATIC':
      return { kind: 'POINT', point: toW(mech.inspectPoint), face: null }
    case 'TANK':
      // tank stands on deck: inspect the shell side (level / sight check) from in front of it
      return { kind: 'POINT', point: toW(mech.inspectPoint), face: dirW(mech.inspectFace) }
  }
}

export function workHeight(g: OperatingGeometry, opening: number) {
  if (g.kind === 'WHEEL') return g.centre.y
  if (g.kind === 'LEVER') return g.gripAt(opening).y
  return g.point.y
}

export function postureFor(h: number) {
  const lean = Math.max(0, Math.min(0.85, (1.12 - h) * 1.05))
  // low work (≈0.5–0.8 m): squat — pelvis drop grows as the work height falls
  const crouch = Math.max(0, Math.min(0.45, (1.0 - h) * 0.75))
  return { lean, crouch }
}

export interface StandPoint { x: number; z: number; yaw: number; candidatesTried: number; note: string }

export function chooseStandPoint(c: PlacedComponent, opening: number, from: { x: number; z: number }, nav: EngineerNavigationController, validator: EngineeringCollisionValidator):
  { ok: true; stand: StandPoint } | { ok: false; reason: string } {
  const g = operatingGeometry(c, opening)
  const h = workHeight(g, opening)
  const { lean } = postureFor(h)
  const bendReach = Math.sin(lean) * 0.42
  const E = SIM.engineer
  const focus = g.kind === 'WHEEL' ? g.centre : g.kind === 'LEVER' ? g.pivot : g.point
  const run = c.runDir.clone().setY(0).normalize()
  const perp = new Vector3(-run.z, 0, run.x)
  const dirs: Vector3[] = []
  let dist: number = E.standOffInspectM
  if (g.kind === 'WHEEL' && Math.abs(g.axis.y) < 0.5) {
    // side-mounted wheel: stand in front of the wheel face
    const out = g.axis.clone().setY(0).normalize()
    dist = E.standOffSideWheelM + bendReach * 0.5
    for (const a of [0, 0.25, -0.25, 0.5, -0.5]) dirs.push(out.clone().applyAxisAngle(UP, a))
  } else if (g.kind === 'WHEEL') {
    dist = E.standOffTopWheelM + bendReach
    for (const s of [1, -1]) for (const a of [0, 0.3, -0.3]) dirs.push(perp.clone().multiplyScalar(s).applyAxisAngle(UP, a))
  } else if (g.kind === 'LEVER') {
    const closedDir = g.gripAt(0).sub(g.pivot).setY(0).normalize()
    dist = E.standOffLeverM + bendReach * 0.6
    for (const d of [closedDir, closedDir.clone().negate()]) for (const a of [0, 0.35, -0.35]) dirs.push(d.clone().applyAxisAngle(UP, a))
  } else if (g.face) {
    const out = g.face.clone().setY(0).normalize()
    for (const a of [0, 0.3, -0.3, 0.6, -0.6]) dirs.push(out.clone().applyAxisAngle(UP, a))
  } else {
    for (const s of [1, -1]) for (const a of [0, 0.4, -0.4, 0.8, -0.8]) dirs.push(perp.clone().multiplyScalar(s).applyAxisAngle(UP, a))
    if (c.rec.cls === 'tank') dist = 1.1
    else if (c.rec.cls === 'vent') dist = 1.05
  }
  // hand targets over the whole stroke (what the hands must reach from this position)
  const targets: Vector3[] = []
  if (g.kind === 'LEVER') for (const o of [0, 0.5, 1]) targets.push(g.gripAt(o))
  else if (g.kind === 'WHEEL') targets.push(g.centre.clone()) // rim points depend on facing: added per candidate
  const { crouch } = postureFor(h)
  /** Worst reach shortfall (m) from a stand point, with the planned posture (+ adaptive margin). */
  const reachShortfall = (x: number, z: number, yaw: number) => {
    if (g.kind === 'POINT') return 0
    const fwd = new Vector3(Math.sin(yaw), 0, Math.cos(yaw)), left = new Vector3(Math.cos(yaw), 0, -Math.sin(yaw))
    const leanA = Math.min(1.1, lean + 0.25), crouchA = Math.min(0.55, crouch + 0.12)
    const pts = [...targets]
    if (g.kind === 'WHEEL') {
      const e1 = left.clone().addScaledVector(g.axis, -left.dot(g.axis))
      if (e1.lengthSq() > 1e-6) { e1.normalize(); pts.push(g.centre.clone().addScaledVector(e1, g.radius), g.centre.clone().addScaledVector(e1, -g.radius)) }
    }
    let worst = -Infinity
    for (const sideSign of [1, -1]) {
      const sh = new Vector3(x, 1.42 - crouchA - (1 - Math.cos(leanA)) * 0.5, z).addScaledVector(fwd, Math.sin(leanA) * 0.5).addScaledVector(left, 0.19 * sideSign)
      // each hand reaches its own side's nearest target
      const d = Math.min(...pts.map((p) => p.distanceTo(sh)))
      worst = Math.max(worst, d - REACH_M * 0.93)
    }
    if (g.kind === 'LEVER') {
      const shR = new Vector3(x, 1.42 - crouchA - (1 - Math.cos(leanA)) * 0.5, z).addScaledVector(fwd, Math.sin(leanA) * 0.5)
      worst = Math.max(...targets.map((p) => p.distanceTo(shR) - REACH_M * 0.93))
    }
    return worst
  }
  type Cand = { x: number; z: number; d: number; note: string; short: number; yaw: number }
  const cands: Cand[] = []
  let tried = 0
  const nominal = dist
  for (const d of dirs) for (const extra of [-0.2, -0.12, -0.05, 0, 0.08, 0.16, 0.25]) {
    tried++
    const p = focus.clone().addScaledVector(d, nominal + extra)
    if (!nav.isFree(p.x, p.z)) continue
    if (validator.bodyClearance(p.x, p.z, c.id)) continue
    const yaw = Math.atan2(focus.x - p.x, focus.z - p.z)
    const short = reachShortfall(p.x, p.z, yaw)
    cands.push({ x: p.x, z: p.z, yaw, short, d: Math.hypot(p.x - from.x, p.z - from.z), note: `standoff ${(nominal + extra).toFixed(2)} m` })
  }
  if (!cands.length) return { ok: false, reason: `No collision-free operating position around ${c.id} (${tried} candidates rejected by navigation grid / body clearance).` }
  // prefer positions that reach the whole stroke; among them, the most comfortable (largest margin capped) and nearest
  const reachable = cands.filter((k) => k.short <= 0)
  let best: Cand
  if (reachable.length) {
    reachable.sort((a, b) => (Math.max(a.short, -0.08) - Math.max(b.short, -0.08)) || a.d - b.d)
    best = reachable[0]
  } else {
    cands.sort((a, b) => a.short - b.short)
    best = cands[0]
    best.note += ` — reach marginal (${(best.short * 1000).toFixed(0)} mm short)`
  }
  return { ok: true, stand: { x: best.x, z: best.z, yaw: best.yaw, candidatesTried: tried, note: best.note } }
}

// ------------------------------------------------------------------------------- scripts
export interface ScriptFrame {
  hands: { L: HandTarget | null; R: HandTarget | null }
  lookAt: Vector3 | null
  crouch: number
  lean: number
  /** Desired valve opening this frame (only meaningful while hands are on the element). */
  opening: number | null
  handsOnElement: boolean
  label: string
  done: boolean
}

interface Ctx {
  comp: PlacedComponent
  getOpening: () => number
  /** Engineer facing (horizontal). */
  yaw: number
  shoulder: (s: 'L' | 'R') => Vector3
  /** Arm reach (shoulder → wrist, m) of the rig. */
  reach: (s: 'L' | 'R') => number
}

function wheelBasis(axis: Vector3, yaw: number) {
  const left = new Vector3(Math.cos(yaw), 0, -Math.sin(yaw))
  const e1 = left.clone().addScaledVector(axis, -left.dot(axis)).normalize()
  const e2 = new Vector3().crossVectors(axis, e1).normalize()
  return { e1, e2 }
}

function rimTarget(g: Extract<OperatingGeometry, { kind: 'WHEEL' }>, yaw: number, theta: number, lift: number, curl: number, weight: number): HandTarget {
  const { e1, e2 } = wheelBasis(g.axis, yaw)
  const radial = e1.clone().multiplyScalar(Math.cos(theta)).addScaledVector(e2, Math.sin(theta))
  const grip = g.centre.clone().addScaledVector(radial, g.radius).addScaledVector(g.axis, lift)
  return { grip, fingerDir: radial.clone().addScaledVector(g.axis, -0.35).normalize(), palmNormal: g.axis.clone().negate(), curl, weight }
}

/** Scripted interaction. `mode`: OPERATE to a target, CHECK closed, INSPECT, EXPLAIN gesture. */
export class InteractionScript {
  t = 0
  private segStartOpening = 0
  private segIndex = 0
  private phase: 'REACH' | 'TURN' | 'REGRIP' | 'SWEEP' | 'CHECK' | 'INSPECT' | 'EXPLAIN' | 'RELEASE' | 'DONE' = 'REACH'
  private phaseT = 0
  private readonly g: OperatingGeometry
  private readonly posture: { lean: number; crouch: number }
  private readonly thetaL: number
  private readonly thetaR: number
  readonly segDeg = 70
  /** Closed-loop posture correction: extra crouch / lean while a hand target is beyond reach. */
  private adapt = { crouch: 0, lean: 0 }

  constructor(private ctx: Ctx, readonly mode: 'OPERATE' | 'CHECK' | 'INSPECT' | 'EXPLAIN', private targetOpening = 0) {
    const o = ctx.getOpening()
    this.g = operatingGeometry(ctx.comp, o)
    this.posture = mode === 'EXPLAIN' ? { lean: 0.05, crouch: 0 } : postureFor(workHeight(this.g, o))
    const side = this.g.kind === 'WHEEL' && Math.abs(this.g.axis.y) < 0.5
    this.thetaL = side ? -0.55 : 0.35
    this.thetaR = side ? Math.PI + 0.55 : Math.PI - 0.35
    this.segStartOpening = o
    if (mode === 'INSPECT') this.phase = 'INSPECT'
    if (mode === 'EXPLAIN') this.phase = 'EXPLAIN'
  }

  get geometry() { return this.g }

  private adaptPosture(f: ScriptFrame, dt: number, ramp: number) {
    let over = 0
    for (const side of ['L', 'R'] as const) {
      const h = f.hands[side]
      if (!h || h.weight < 0.3) continue
      over = Math.max(over, this.ctx.shoulder(side).distanceTo(h.grip) - 0.93 * this.ctx.reach(side))
    }
    if (over > 0 && this.phase !== 'RELEASE') {
      this.adapt.crouch = Math.min(0.3, this.adapt.crouch + over * dt * 6)
      this.adapt.lean = Math.min(0.5, this.adapt.lean + over * dt * 4)
    }
    f.crouch = Math.min(0.55, f.crouch + this.adapt.crouch * ramp)
    f.lean = Math.min(1.1, f.lean + this.adapt.lean * ramp)
  }
  /** Phases where the hands hold the operating element. */
  get handsOn() { return this.phase === 'TURN' || this.phase === 'SWEEP' || this.phase === 'CHECK' || this.phase === 'REGRIP' }

  /** Request a clean finish of an EXPLAIN gesture (voice ended / skipped). */
  finishExplain() { if (this.phase === 'EXPLAIN') { this.phase = 'RELEASE'; this.phaseT = 0 } }

  update(dt: number): ScriptFrame {
    this.t += dt
    this.phaseT += dt
    const o = this.ctx.getOpening()
    const g = operatingGeometry(this.ctx.comp, o)
    const yaw = this.ctx.yaw
    const look = g.kind === 'WHEEL' ? g.centre : g.kind === 'LEVER' ? g.gripAt(o) : g.point
    const f: ScriptFrame = { hands: { L: null, R: null }, lookAt: look.clone(), crouch: this.posture.crouch, lean: this.posture.lean, opening: null, handsOnElement: false, label: this.phase, done: false }
    const reachW = (t: number) => smooth(t / 0.75)

    switch (this.phase) {
      case 'EXPLAIN': {
        // explaining gesture: right hand indicates the component, then rests
        const sh = this.ctx.shoulder('R')
        const toward = look.clone().sub(sh).normalize()
        const w = 0.75 * smooth(this.phaseT / 0.8) * (0.85 + 0.15 * Math.sin(this.phaseT * 1.3))
        f.hands.R = { grip: sh.clone().addScaledVector(toward, 0.48).addScaledVector(UP, -0.12), fingerDir: toward, palmNormal: new Vector3(0, -0.6, 0).add(toward.clone().multiplyScalar(-0.2)).normalize(), curl: 0.25, weight: w }
        return f
      }
      case 'INSPECT': {
        const dur = 2.6
        const w = smooth(this.phaseT / 0.7) * (1 - smooth((this.phaseT - dur + 0.6) / 0.6))
        const sh = this.ctx.shoulder('R')
        const toward = look.clone().sub(sh)
        const reach = Math.min(toward.length() - 0.12, 0.55)
        toward.normalize()
        f.hands.R = { grip: sh.clone().addScaledVector(toward, reach), fingerDir: toward, palmNormal: new Vector3(0, -1, 0), curl: 0.35, weight: w * 0.9 }
        f.lean *= smooth(this.phaseT / 0.6)
        f.crouch *= smooth(this.phaseT / 0.6)
        if (this.phaseT >= dur) { f.done = true; this.phase = 'DONE' }
        return f
      }
      case 'DONE':
        f.done = true
        return f
    }

    // ---- element-holding modes -----------------------------------------------------------
    const ramp = this.phase === 'REACH' ? reachW(this.phaseT) : this.phase === 'RELEASE' ? 1 - smooth(this.phaseT / 0.6) : 1
    f.lean *= this.phase === 'REACH' ? smooth(this.phaseT / 0.6) : this.phase === 'RELEASE' ? 1 - smooth(this.phaseT / 0.7) : 1
    f.crouch *= this.phase === 'REACH' ? smooth(this.phaseT / 0.6) : this.phase === 'RELEASE' ? 1 - smooth(this.phaseT / 0.7) : 1

    if (g.kind === 'WHEEL') {
      const totalRad = g.turns * Math.PI * 2
      const phi = (op: number) => op * totalRad
      const dirSign = this.targetOpening >= this.segStartOpening ? 1 : -1
      let rot = 0
      let lift = 0
      if (this.phase === 'TURN') rot = phi(o) - phi(this.segStartOpening)
      if (this.phase === 'REGRIP') { const u = this.phaseT / 0.38; lift = 0.045 * Math.sin(Math.PI * Math.min(1, u)); rot = (1 - smooth(u)) * (dirSign * this.segDeg * Math.PI) / 180 }
      if (this.phase === 'CHECK') rot = -0.06 * Math.sin(Math.PI * Math.min(1, this.phaseT / 0.9))
      const curl = this.phase === 'REGRIP' ? 0.35 : 0.95
      f.hands.L = rimTarget(g, yaw, this.thetaL + rot, lift, curl, ramp)
      f.hands.R = rimTarget(g, yaw, this.thetaR + rot, lift, curl, ramp)
      f.lookAt = g.centre.clone()
    } else if (g.kind === 'LEVER') {
      const grip = g.gripAt(o)
      const leverDir = grip.clone().sub(g.pivot).setY(0).normalize()
      const fwd = new Vector3(Math.sin(yaw), 0, Math.cos(yaw))
      let fingers = new Vector3(-leverDir.z, 0, leverDir.x)
      if (fingers.dot(fwd) < 0) fingers.negate()
      fingers = fingers.addScaledVector(UP, -0.4).normalize()
      f.hands.R = { grip: grip.clone().addScaledVector(UP, 0.012), fingerDir: fingers, palmNormal: new Vector3(0, -1, 0), curl: 0.9, weight: ramp }
      f.lookAt = grip
    } else {
      this.phase = 'DONE'
      f.done = true
      return f
    }

    this.adaptPosture(f, dt, ramp)
    f.handsOnElement = this.handsOn
    switch (this.phase) {
      case 'REACH':
        if (this.phaseT >= 0.8) {
          this.phaseT = 0
          this.phase = this.mode === 'CHECK' ? 'CHECK' : g.kind === 'LEVER' ? 'SWEEP' : 'TURN'
          this.segStartOpening = o
          f.handsOnElement = true
        }
        break
      case 'TURN': {
        const g2 = g as Extract<OperatingGeometry, { kind: 'WHEEL' }>
        const segOpen = ((this.segDeg * Math.PI) / 180) / (g2.turns * Math.PI * 2)
        const dirSign = this.targetOpening >= this.segStartOpening ? 1 : -1
        const segTarget = dirSign > 0 ? Math.min(this.targetOpening, this.segStartOpening + segOpen) : Math.max(this.targetOpening, this.segStartOpening - segOpen)
        const u = smooth(this.phaseT / 0.85)
        f.opening = this.segStartOpening + (segTarget - this.segStartOpening) * u
        f.lean += 0.04 * Math.sin(Math.PI * u)
        if (this.phaseT >= 0.85) {
          f.opening = segTarget
          this.segIndex++
          this.phaseT = 0
          this.phase = Math.abs(segTarget - this.targetOpening) < 1e-6 ? 'RELEASE' : 'REGRIP'
        }
        break
      }
      case 'REGRIP':
        if (this.phaseT >= 0.38) { this.phaseT = 0; this.phase = 'TURN'; this.segStartOpening = o }
        break
      case 'SWEEP': {
        const u = smooth(this.phaseT / 1.6)
        f.opening = this.segStartOpening + (this.targetOpening - this.segStartOpening) * u
        if (this.phaseT >= 1.6) { f.opening = this.targetOpening; this.phaseT = 0; this.phase = 'RELEASE' }
        break
      }
      case 'CHECK':
        if (this.phaseT >= 1.0) { this.phaseT = 0; this.phase = 'RELEASE' }
        break
      case 'RELEASE':
        if (this.phaseT >= 0.7) { this.phase = 'DONE'; f.done = true }
        break
    }
    f.label = this.phase
    return f
  }
}

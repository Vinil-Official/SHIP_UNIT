/**
 * First-person free-fly inspection camera — camera only.
 *
 * Pure logic (no three.js camera, no React, no engineer): the R3F adapter (render/FppCamera.tsx)
 * feeds it held keys and mouse drags and copies `pos` / `yaw` / `pitch` onto the scene camera.
 * Nothing here reads or writes the engineer, the procedure or the store.
 *
 * Collision reuses the plant's existing collision geometry (engineering/layout.ts):
 *  - every placed component's OBB (valves, relief valve, gauges, couplings, vents, tanks, placeholders),
 *    measured with the vendored kernel's pointObbDistance;
 *  - every pipe run's centre-line polyline with its outside radius (incl. tank branches and risers into
 *    angle valves);
 *  - the deck (minimum height) and the plant boundary (layout bounds + margin) as hard limits.
 * The camera is a sphere of radius SIM.fpp.collisionRadiusM. A blocked move slides along the obstacle
 * (each axis tried on its own); a move never increases penetration, so the camera cannot get stuck.
 */
import { Vector3 } from 'three'
import type { PlantLayout } from '../engineering/layout'
import type { OBB } from '../engineering/layout'
import { pointObbDistance } from '../engineering/collision/kernel/geometry-utils.js'
import { SIM } from '../config/simConfig'

export interface FppSettings {
  moveSpeedMps: number; moveResponse: number
  liftSpeedMps: number; liftResponse: number
  minHeightM: number; maxHeightM: number
  lookRadPerPx: number; lookResponse: number; maxPitchRad: number
  turnRateRadPs: number; turnResponse: number
  collisionRadiusM: number; boundsMarginM: number
}

export interface ObstacleHit { kind: 'component' | 'pipe'; id: string; clearanceM: number }

/** Static collision world built once from the layout (no per-frame allocation). */
export class CameraCollisionWorld {
  /** Components: OBB + bounding radius for a cheap reject. */
  private readonly boxes: { id: string; obb: OBB; c: [number, number, number]; r: number }[] = []
  /** Pipe segments: ax ay az bx by bz radius (7 numbers each). */
  private readonly segs: Float64Array
  private readonly segIds: string[] = []
  readonly bounds: { minX: number; maxX: number; minZ: number; maxZ: number }
  private readonly p3 = [0, 0, 0]

  constructor(layout: PlantLayout, marginM: number) {
    for (const pc of layout.components.values()) {
      if (!pc.obb) continue
      this.boxes.push({ id: pc.id, obb: pc.obb, c: [pc.obb.c[0], pc.obb.c[1], pc.obb.c[2]], r: Math.hypot(pc.obb.h[0], pc.obb.h[1], pc.obb.h[2]) })
    }
    const s: number[] = []
    for (const p of layout.pipes) {
      for (let i = 1; i < p.points.length; i++) {
        const a = p.points[i - 1], b = p.points[i]
        if (a.distanceToSquared(b) < 1e-10) continue
        s.push(a.x, a.y, a.z, b.x, b.y, b.z, p.radius)
        this.segIds.push(p.edgeId)
      }
    }
    this.segs = new Float64Array(s)
    const b = layout.bounds
    this.bounds = { minX: b.minX - marginM, maxX: b.maxX + marginM, minZ: b.minZ - marginM, maxZ: b.maxZ + marginM }
  }

  get componentCount() { return this.boxes.length }
  get pipeSegmentCount() { return this.segIds.length }

  /**
   * Signed clearance of a sphere (centre x,y,z, radius r) to the nearest obstacle: < 0 = penetrating.
   * Pass `hit` to learn which obstacle is nearest.
   */
  clearance(x: number, y: number, z: number, r: number, hit?: { v: ObstacleHit | null }): number {
    let best = Infinity
    let bestHit: ObstacleHit | null = null
    const p = this.p3
    p[0] = x; p[1] = y; p[2] = z
    for (const b of this.boxes) {
      const dc = Math.hypot(x - b.c[0], y - b.c[1], z - b.c[2]) - b.r - r
      if (dc >= best) continue
      const d = pointObbDistance(p, b.obb) - r
      if (d < best) { best = d; if (hit) bestHit = { kind: 'component', id: b.id, clearanceM: d } }
    }
    const S = this.segs
    for (let i = 0, k = 0; i < S.length; i += 7, k++) {
      const ax = S[i], ay = S[i + 1], az = S[i + 2]
      const abx = S[i + 3] - ax, aby = S[i + 4] - ay, abz = S[i + 5] - az
      const L2 = abx * abx + aby * aby + abz * abz
      let t = ((x - ax) * abx + (y - ay) * aby + (z - az) * abz) / L2
      t = t < 0 ? 0 : t > 1 ? 1 : t
      const dx = x - (ax + abx * t), dy = y - (ay + aby * t), dz = z - (az + abz * t)
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz) - S[i + 6] - r
      if (d < best) { best = d; if (hit) bestHit = { kind: 'pipe', id: this.segIds[k], clearanceM: d } }
    }
    if (hit) hit.v = bestHit
    return best
  }

  /**
   * Move a sphere from `p` by `d`, sliding along obstacles. Returns which axes were blocked.
   * A step is accepted when it ends clear, or (when already penetrating, e.g. the entry pose) when it
   * does not go deeper — so the camera can always back out.
   */
  move(p: Vector3, d: Vector3, r: number): { x: boolean; y: boolean; z: boolean } {
    const blocked = { x: false, y: false, z: false }
    const c0 = this.clearance(p.x, p.y, p.z, r)
    const ok = (x: number, y: number, z: number) => { const c = this.clearance(x, y, z, r); return c >= 0 || c >= c0 - 1e-9 }
    if (d.lengthSq() === 0) return blocked
    if (ok(p.x + d.x, p.y + d.y, p.z + d.z)) { p.add(d); return blocked }
    // slide: each axis on its own, horizontal first so walking along a pipe keeps going
    for (const ax of ['x', 'z', 'y'] as const) {
      if (d[ax] === 0) continue
      const q = { x: p.x, y: p.y, z: p.z }
      q[ax] += d[ax]
      if (ok(q.x, q.y, q.z)) p[ax] = q[ax]
      else blocked[ax] = true
    }
    return blocked
  }
}

/** Held-key input, each in −1..1. turn: +1 = turn left, −1 = turn right (← / →). */
export interface FlyInput { forward: number; strafe: number; lift: number; turn?: number }

export class FreeFlyCamera {
  readonly pos = new Vector3()
  /** Heading: the camera looks along (−sin yaw, 0, −cos yaw) (three.js rotation.y, order YXZ). */
  yaw = 0
  pitch = 0
  /** Smoothed horizontal velocity (m/s) and the height the camera is gliding toward. */
  readonly vel = new Vector3()
  targetY = 0
  private targetYaw = 0
  /** Current turn rate from ← / → (rad/s), eased. */
  private turnVel = 0
  private targetPitch = 0
  private readonly step = new Vector3()
  /** Last frame: whether a collision stopped part of the move (for the HUD / tests). */
  lastBlocked = { x: false, y: false, z: false }

  constructor(readonly world: CameraCollisionWorld, readonly cfg: FppSettings = SIM.fpp) {}

  /** Heading that looks along a horizontal direction (dx, dz). */
  static yawFacing(dx: number, dz: number) { return Math.atan2(-dx, -dz) }

  /** Place the camera (entry pose); height is clamped to the limits. */
  reset(x: number, y: number, z: number, yaw: number, pitch = 0) {
    const yc = Math.min(this.cfg.maxHeightM, Math.max(this.cfg.minHeightM, y))
    this.pos.set(x, yc, z)
    this.targetY = yc
    this.yaw = this.targetYaw = yaw
    this.pitch = this.targetPitch = pitch
    this.vel.set(0, 0, 0)
    this.turnVel = 0
    this.lastBlocked = { x: false, y: false, z: false }
  }

  /** Mouse drag in pixels (right / down positive). */
  look(dxPx: number, dyPx: number) {
    this.targetYaw -= dxPx * this.cfg.lookRadPerPx
    this.targetPitch = Math.max(-this.cfg.maxPitchRad, Math.min(this.cfg.maxPitchRad, this.targetPitch - dyPx * this.cfg.lookRadPerPx))
  }

  /** Set the heading directly (no easing) — used when another device owns the view direction. */
  setHeading(yaw: number) { this.yaw = this.targetYaw = yaw; this.turnVel = 0 }

  forward(out = new Vector3()) { return out.set(-Math.sin(this.yaw), 0, -Math.cos(this.yaw)) }
  right(out = new Vector3()) { return out.set(Math.cos(this.yaw), 0, -Math.sin(this.yaw)) }

  /** Advance by dt seconds (caller clamps dt) with the held-key input. */
  update(dt: number, input: FlyInput) {
    const c = this.cfg
    // ← / → turn the heading (eased in and out), on top of mouse-drag look
    this.turnVel += ((input.turn ?? 0) * c.turnRateRadPs - this.turnVel) * (1 - Math.exp(-dt * c.turnResponse))
    if (!input.turn && Math.abs(this.turnVel) < 1e-4) this.turnVel = 0
    this.targetYaw += this.turnVel * dt
    // view: exponential smoothing toward the dragged angles
    const kl = 1 - Math.exp(-dt * c.lookResponse)
    this.yaw += (this.targetYaw - this.yaw) * kl
    this.pitch += (this.targetPitch - this.pitch) * kl
    // horizontal: velocity eases toward the held direction (heading-relative, level — H/L alone change height)
    const fx = -Math.sin(this.yaw), fz = -Math.cos(this.yaw), rx = Math.cos(this.yaw), rz = -Math.sin(this.yaw)
    let wx = fx * input.forward + rx * input.strafe, wz = fz * input.forward + rz * input.strafe
    const wl = Math.hypot(wx, wz)
    if (wl > 1) { wx /= wl; wz /= wl }
    const km = 1 - Math.exp(-dt * c.moveResponse)
    this.vel.x += (wx * c.moveSpeedMps - this.vel.x) * km
    this.vel.z += (wz * c.moveSpeedMps - this.vel.z) * km
    if (Math.abs(this.vel.x) < 1e-4 && !input.forward && !input.strafe) this.vel.x = 0
    if (Math.abs(this.vel.z) < 1e-4 && !input.forward && !input.strafe) this.vel.z = 0
    // vertical: H / L move the target height; the camera glides to it
    this.targetY = Math.min(c.maxHeightM, Math.max(c.minHeightM, this.targetY + input.lift * c.liftSpeedMps * dt))
    const dy = (this.targetY - this.pos.y) * (1 - Math.exp(-dt * c.liftResponse))
    this.step.set(this.vel.x * dt, Math.abs(dy) < 1e-5 ? this.targetY - this.pos.y : dy, this.vel.z * dt)
    const blocked = this.world.move(this.pos, this.step, c.collisionRadiusM)
    // a blocked axis stops: no velocity / target height builds up against an obstacle
    if (blocked.x) this.vel.x = 0
    if (blocked.z) this.vel.z = 0
    if (blocked.y) this.targetY = this.pos.y
    // hard limits: deck / ceiling height and the plant boundary
    const b = this.world.bounds
    this.pos.x = Math.min(b.maxX, Math.max(b.minX, this.pos.x))
    this.pos.z = Math.min(b.maxZ, Math.max(b.minZ, this.pos.z))
    this.pos.y = Math.min(c.maxHeightM, Math.max(c.minHeightM, this.pos.y))
    this.lastBlocked = blocked
  }
}

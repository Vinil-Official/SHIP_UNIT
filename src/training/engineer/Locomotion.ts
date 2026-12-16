/**
 * Root motion + footstep planning (part of the EngineerNavigationController role: it executes
 * a validated NavPath). Gait is distance-driven, not time-driven:
 *
 *  - Footfalls are planned along the path (stride ≤ SIM.engineer.stepLengthM; stile treads are
 *    mandatory footholds). A planted foot never moves → no foot sliding by construction.
 *  - The swing of footfall i happens while the root's arc-length s moves through a window between
 *    the neighbouring footfalls, so cadence follows speed automatically (no playback-rate hacks).
 *  - Turning on the spot is done with discrete turn steps; the root never rotates over a planted
 *    foot by more than one step.
 */
import { Vector3 } from 'three'
import { SIM } from '../config/simConfig'
import type { NavPath } from './EngineerNavigationController'

export type FootId = 'L' | 'R'
export interface FootState { pos: Vector3; yaw: number; pitch: number; swinging: boolean; u: number }
export type LocoMode = 'IDLE' | 'WALK' | 'TURN'

interface Footfall { foot: FootId; s: number; pos: Vector3; yaw: number }

const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a))
const smooth = (t: number) => t * t * (3 - 2 * t)

export class Locomotion {
  mode: LocoMode = 'IDLE'
  pos = new Vector3()
  yaw = 0
  speed = 0
  feet: Record<FootId, FootState>
  /** Distance walked since start (audit). */
  odometer = 0
  /** Max foot displacement while planted (audit; must stay 0). */
  plantedDrift = 0

  // walk state
  private pts: Vector3[] = []
  private cum: number[] = []
  private stileSeg: boolean[] = []
  private s = 0
  private total = 0
  private falls: Footfall[] = []
  private nextFall = 0
  private start: Record<FootId, { pos: Vector3; yaw: number }> = { L: { pos: new Vector3(), yaw: 0 }, R: { pos: new Vector3(), yaw: 0 } }
  // turn state
  private turnSteps: { foot: FootId; from: { pos: Vector3; yaw: number }; to: { pos: Vector3; yaw: number } }[] = []
  private turnT = 0
  private turnYaw0 = 0
  private turnYaw1 = 0
  private onDone: (() => void) | null = null

  constructor(private heightAt: (x: number, z: number) => number) {
    this.feet = { L: this.mkFoot(), R: this.mkFoot() }
    this.place(0, 0, 0)
  }

  private mkFoot(): FootState { return { pos: new Vector3(), yaw: 0, pitch: 0, swinging: false, u: 0 } }

  static facing(yaw: number) { return new Vector3(Math.sin(yaw), 0, Math.cos(yaw)) }
  static leftOf(yaw: number) { return new Vector3(Math.cos(yaw), 0, -Math.sin(yaw)) }

  /** Stand still at (x,z) facing yaw with feet side by side. */
  place(x: number, z: number, yaw: number) {
    this.pos.set(x, 0, z)
    this.yaw = yaw
    this.mode = 'IDLE'
    this.speed = 0
    for (const f of ['L', 'R'] as FootId[]) {
      const p = this.footAt(x, z, yaw, f)
      Object.assign(this.feet[f], { pos: p, yaw, pitch: 0, swinging: false, u: 0 })
    }
  }

  private footAt(x: number, z: number, yaw: number, f: FootId) {
    const side = Locomotion.leftOf(yaw).multiplyScalar(f === 'L' ? SIM.engineer.footHalfWidthM : -SIM.engineer.footHalfWidthM)
    const p = new Vector3(x + side.x, 0, z + side.z)
    p.y = this.heightAt(p.x, p.z)
    return p
  }

  // ---------------------------------------------------------------------------- walking
  walk(path: NavPath, onDone: () => void) {
    const raw = path.waypoints
    // corner rounding on free corners (stile legs stay straight)
    const pts: Vector3[] = [raw[0].p.clone().setY(0)]
    const stile: boolean[] = []
    for (let i = 1; i < raw.length; i++) {
      const a = raw[i - 1].p, b = raw[i].p, isStile = raw[i].stileId !== null
      const nextStile = i + 1 < raw.length && raw[i + 1].stileId !== null
      if (i < raw.length - 1 && !isStile && !nextStile) {
        const c = raw[i + 1].p
        const d1 = b.clone().sub(a).setY(0), d2 = c.clone().sub(b).setY(0)
        const r = Math.min(0.55, d1.length() * 0.45, d2.length() * 0.45)
        d1.normalize(); d2.normalize()
        const p0 = b.clone().addScaledVector(d1, -r), p2 = b.clone().addScaledVector(d2, r)
        pts.push(p0.setY(0)); stile.push(false)
        for (let k = 1; k <= 6; k++) {
          const t = k / 7
          const q = p0.clone().multiplyScalar((1 - t) * (1 - t)).addScaledVector(b, 2 * t * (1 - t)).addScaledVector(p2, t * t)
          pts.push(q.setY(0)); stile.push(false)
        }
        pts.push(p2.setY(0)); stile.push(false)
      } else {
        pts.push(b.clone().setY(0)); stile.push(isStile)
      }
    }
    // dedupe
    this.pts = [pts[0]]; this.stileSeg = []
    for (let i = 1; i < pts.length; i++) if (pts[i].distanceTo(this.pts[this.pts.length - 1]) > 1e-3) { this.pts.push(pts[i]); this.stileSeg.push(stile[i - 1]) }
    this.cum = [0]
    for (let i = 1; i < this.pts.length; i++) this.cum.push(this.cum[i - 1] + this.pts[i].distanceTo(this.pts[i - 1]))
    this.total = this.cum[this.cum.length - 1]
    if (this.total < 0.05) { onDone(); return }
    this.s = 0
    this.start = { L: { pos: this.feet.L.pos.clone(), yaw: this.feet.L.yaw }, R: { pos: this.feet.R.pos.clone(), yaw: this.feet.R.yaw } }
    this.planFootfalls()
    this.nextFall = 0
    this.mode = 'WALK'
    this.onDone = onDone
  }

  private sample(s: number) {
    s = Math.max(0, Math.min(this.total, s))
    let i = 1
    while (i < this.cum.length - 1 && this.cum[i] < s) i++
    const a = this.pts[i - 1], b = this.pts[i]
    const L = this.cum[i] - this.cum[i - 1]
    const t = L > 0 ? (s - this.cum[i - 1]) / L : 0
    const dir = b.clone().sub(a).normalize()
    return { p: a.clone().lerp(b, t), yaw: Math.atan2(dir.x, dir.z), seg: i - 1 }
  }

  private planFootfalls() {
    const S = SIM.stile
    const fixed: number[] = []
    // stile treads: segment flagged stile runs from entry (-halfLength-0.3) to exit (+halfLength+0.3)
    for (let i = 0; i < this.stileSeg.length; i++) {
      if (!this.stileSeg[i]) continue
      const s0 = this.cum[i]
      const off = S.halfLengthM + 0.3
      for (const u of [-off + 0.05, ...S.treadOffsetsM, off - 0.05]) fixed.push(s0 + off + u)
    }
    fixed.push(this.total)
    const L = SIM.engineer.stepLengthM
    const sList: number[] = []
    let prev = 0
    for (const f of fixed) {
      const d = f - prev
      if (d < 0.08) { sList.push(f); prev = f; continue }
      const n = Math.max(1, Math.ceil(d / L))
      for (let k = 1; k <= n; k++) sList.push(prev + (d * k) / n)
      prev = f
    }
    // first moving foot: the one behind relative to the direction of travel (else right)
    const dir0 = this.sample(0.3)
    const fwd = Locomotion.facing(dir0.yaw)
    const lAhead = this.start.L.pos.clone().sub(this.start.R.pos).dot(fwd)
    let foot: FootId = lAhead > 0.05 ? 'R' : 'L'
    this.falls = []
    for (const s of sList) {
      const smp = this.sample(s)
      const p = this.footAt(smp.p.x, smp.p.z, smp.yaw, foot)
      this.falls.push({ foot, s, pos: p, yaw: smp.yaw })
      foot = foot === 'L' ? 'R' : 'L'
    }
    // closing step: other foot alongside at the end
    const end = this.sample(this.total)
    this.falls.push({ foot, s: this.total, pos: this.footAt(end.p.x, end.p.z, end.yaw, foot), yaw: end.yaw })
  }

  private window(i: number): [number, number] {
    const sOf = (k: number) => (k < 0 ? 0 : this.falls[k].s)
    const lo = (sOf(i - 2) + sOf(i - 1)) / 2
    const hi = (sOf(i - 1) + sOf(i)) / 2
    return [lo, Math.max(hi, lo + 1e-4)]
  }

  private prevOf(i: number, foot: FootId) {
    for (let k = i - 1; k >= 0; k--) if (this.falls[k].foot === foot) return { pos: this.falls[k].pos, yaw: this.falls[k].yaw }
    return this.start[foot]
  }

  // ---------------------------------------------------------------------------- turning
  turnTo(targetYaw: number, onDone: () => void) {
    const d = wrap(targetYaw - this.yaw)
    if (Math.abs(d) < 0.05) { this.yaw = this.yaw + d; onDone(); return }
    const n = Math.max(1, Math.ceil(Math.abs(d) / SIM.engineer.turnStepRad))
    const firstFoot: FootId = d > 0 ? 'L' : 'R' // yaw+ = turning to the left (towards +X when facing +Z)
    this.turnSteps = []
    const cur: Record<FootId, { pos: Vector3; yaw: number }> = { L: { pos: this.feet.L.pos.clone(), yaw: this.feet.L.yaw }, R: { pos: this.feet.R.pos.clone(), yaw: this.feet.R.yaw } }
    let foot = firstFoot
    for (let k = 1; k <= n; k++) {
      const yk = this.yaw + (d * k) / n
      const to = { pos: this.footAt(this.pos.x, this.pos.z, yk, foot), yaw: yk }
      this.turnSteps.push({ foot, from: cur[foot], to })
      cur[foot] = to
      foot = foot === 'L' ? 'R' : 'L'
    }
    // align the trailing foot
    const yEnd = this.yaw + d
    if (Math.abs(wrap(cur[foot].yaw - yEnd)) > 1e-3) this.turnSteps.push({ foot, from: cur[foot], to: { pos: this.footAt(this.pos.x, this.pos.z, yEnd, foot), yaw: yEnd } })
    this.turnT = 0
    this.turnYaw0 = this.yaw
    this.turnYaw1 = this.yaw + d
    this.mode = 'TURN'
    this.onDone = onDone
  }

  stop() {
    // stop immediately at a safe stance: plant both feet where they are, root between them
    this.mode = 'IDLE'
    this.speed = 0
    for (const f of ['L', 'R'] as FootId[]) {
      this.feet[f].swinging = false
      this.feet[f].pos.y = this.heightAt(this.feet[f].pos.x, this.feet[f].pos.z)
      this.feet[f].pitch = 0
    }
    this.onDone = null
  }

  // ---------------------------------------------------------------------------- update
  update(dt: number) {
    if (this.mode === 'WALK') this.updateWalk(dt)
    else if (this.mode === 'TURN') this.updateTurn(dt)
    else this.speed = 0
  }

  private updateWalk(dt: number) {
    const remaining = this.total - this.s
    const smp = this.sample(this.s)
    const onStile = this.stileSeg[smp.seg]
    // look ahead for curvature
    const ahead = this.sample(this.s + 0.6)
    const curv = Math.abs(wrap(ahead.yaw - smp.yaw))
    let vmax = onStile ? SIM.engineer.stileSpeedMps : SIM.engineer.walkSpeedMps * (1 - Math.min(0.45, curv * 0.5))
    const nearStile = this.stileSeg.some((st, i) => st && this.cum[i] - this.s < 0.9 && this.cum[i] - this.s > -0.05)
    if (nearStile) vmax = Math.min(vmax, SIM.engineer.stileSpeedMps + 0.2)
    vmax = Math.min(vmax, Math.sqrt(2 * SIM.engineer.accelMps2 * Math.max(0, remaining)) + 0.05)
    const a = SIM.engineer.accelMps2
    this.speed = this.speed < vmax ? Math.min(vmax, this.speed + a * dt) : Math.max(vmax, this.speed - a * 1.6 * dt)
    const ds = Math.min(remaining, this.speed * dt)
    this.s += ds
    this.odometer += ds
    const cur = this.sample(this.s)
    this.pos.set(cur.p.x, 0, cur.p.z)
    // heading follows the path tangent smoothed over a short look-ahead
    const look = this.sample(this.s + 0.35)
    const targetYaw = Math.atan2(look.p.x - cur.p.x, look.p.z - cur.p.z)
    if (look.p.distanceTo(cur.p) > 0.05) {
      const dy = wrap(targetYaw - this.yaw)
      const maxTurn = 3.0 * dt
      this.yaw += Math.max(-maxTurn, Math.min(maxTurn, dy))
    }

    // feet: completed footfalls are planted; the active one swings
    while (this.nextFall < this.falls.length && this.s >= this.window(this.nextFall)[1] - 1e-6) {
      const f = this.falls[this.nextFall]
      Object.assign(this.feet[f.foot], { pos: f.pos.clone(), yaw: f.yaw, pitch: 0, swinging: false, u: 0 })
      this.nextFall++
    }
    for (const id of ['L', 'R'] as FootId[]) if (!this.feet[id].swinging) this.feet[id].pitch = 0
    if (this.nextFall < this.falls.length) {
      const i = this.nextFall
      const [lo, hi] = this.window(i)
      const w = hi - lo
      const lo2 = lo + 0.12 * w, hi2 = hi - 0.04 * w
      const f = this.falls[i]
      const foot = this.feet[f.foot]
      if (this.s > lo2) {
        const u = smooth(Math.min(1, (this.s - lo2) / Math.max(1e-4, hi2 - lo2)))
        const from = this.prevOf(i, f.foot)
        const base = from.pos.clone().lerp(f.pos, u)
        // clearance: highest walking surface under the swing line
        let top = Math.max(from.pos.y, f.pos.y)
        for (let k = 1; k < 5; k++) { const q = from.pos.clone().lerp(f.pos, k / 5); top = Math.max(top, this.heightAt(q.x, q.z)) }
        const lift = 0.065 + (top - Math.max(from.pos.y, f.pos.y)) + Math.abs(f.pos.y - from.pos.y) * 0.35
        base.y += Math.sin(Math.PI * u) * lift
        foot.pos.copy(base)
        foot.yaw = from.yaw + wrap(f.yaw - from.yaw) * u
        foot.pitch = u < 0.5 ? -0.45 * Math.sin(Math.PI * 2 * u) : 0.25 * Math.sin(Math.PI * 2 * (u - 0.5))
        foot.swinging = true
        foot.u = u
      }
    }
    if (this.s >= this.total - 1e-6 && this.nextFall >= this.falls.length) {
      this.mode = 'IDLE'
      this.speed = 0
      const cb = this.onDone; this.onDone = null
      cb?.()
    }
  }

  private updateTurn(dt: number) {
    const T = SIM.engineer.turnStepSeconds
    this.turnT += dt
    const k = Math.min(this.turnSteps.length - 1, Math.floor(this.turnT / T))
    // plant all finished steps
    for (let j = 0; j < k; j++) {
      const st = this.turnSteps[j]
      Object.assign(this.feet[st.foot], { pos: st.to.pos.clone(), yaw: st.to.yaw, pitch: 0, swinging: false, u: 0 })
    }
    const st = this.turnSteps[k]
    const u = smooth(Math.min(1, (this.turnT - k * T) / T))
    const foot = this.feet[st.foot]
    foot.pos.copy(st.from.pos.clone().lerp(st.to.pos, u))
    foot.pos.y += Math.sin(Math.PI * u) * 0.05
    foot.yaw = st.from.yaw + wrap(st.to.yaw - st.from.yaw) * u
    foot.swinging = u > 0 && u < 1
    foot.u = u
    foot.pitch = 0
    const total = this.turnSteps.length * T
    this.yaw = this.turnYaw0 + (this.turnYaw1 - this.turnYaw0) * smooth(Math.min(1, this.turnT / total))
    this.speed = 0
    if (this.turnT >= total) {
      const last = this.turnSteps[this.turnSteps.length - 1]
      Object.assign(this.feet[last.foot], { pos: last.to.pos.clone(), yaw: last.to.yaw, pitch: 0, swinging: false, u: 0 })
      this.yaw = this.turnYaw1
      this.mode = 'IDLE'
      const cb = this.onDone; this.onDone = null
      cb?.()
    }
  }

  get remaining() { return this.mode === 'WALK' ? this.total - this.s : 0 }
}

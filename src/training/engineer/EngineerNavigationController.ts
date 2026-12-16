/**
 * EngineerNavigationController — deck navigation for the engineer.
 *
 *  - Occupancy grid (SIM.nav.cellM) built from EngineeringCollisionValidator obstacles, inflated by
 *    the body radius. Pipes are crossed only at crossover stiles (deck piping cannot be walked through).
 *  - Stiles are generated along long straight pipe runs away from components (ASSUMPTION: walkway
 *    crossings are not drawn). Each stile is a step-over with treads (SIM.stile).
 *  - A* (8-connected) with a clearance cost, then line-of-sight smoothing that never cuts through
 *    a stile diagonally: a stile is always traversed along its axis.
 */
import { Vector3 } from 'three'
import { SIM } from '../config/simConfig'
import type { PlantLayout } from '../engineering/layout'
import type { EngineeringCollisionValidator } from '../engineering/collision/EngineeringCollisionValidator'

export interface Stile {
  id: number
  centre: Vector3
  /** Horizontal unit vector across the pipe (walking direction). */
  axis: Vector3
  /** Horizontal unit vector along the pipe. */
  along: Vector3
  pipeEdgeId: string
}

export interface NavWaypoint { p: Vector3; stileId: number | null }
export interface NavPath {
  ok: true
  waypoints: NavWaypoint[]
  length: number
  minClearance: number
  minClearanceAt: string
  stilesUsed: number[]
}
export interface NavFailure { ok: false; reason: string }

const FREE = 0, BLOCKED = 1

export class EngineerNavigationController {
  readonly cell = SIM.nav.cellM
  readonly minX: number
  readonly minZ: number
  readonly nx: number
  readonly nz: number
  readonly grid: Uint8Array
  readonly stileOf: Int16Array
  /** Distance (m) from each cell centre to the nearest obstacle surface (before inflation). */
  readonly clearance: Float32Array
  readonly stiles: Stile[] = []

  constructor(private layout: PlantLayout, private validator: EngineeringCollisionValidator) {
    const m = SIM.nav.marginM
    this.minX = layout.bounds.minX - m
    this.minZ = layout.bounds.minZ - m
    this.nx = Math.ceil((layout.bounds.maxX + m - this.minX) / this.cell)
    this.nz = Math.ceil((layout.bounds.maxZ + m - this.minZ) / this.cell)
    const N = this.nx * this.nz
    this.grid = new Uint8Array(N)
    this.stileOf = new Int16Array(N).fill(-1)
    this.clearance = new Float32Array(N).fill(99)
    this.rasterize()
    this.generateStiles()
    this.connectEnclosedAreas()
  }

  /** Deck regions that could not be connected to the main walkable area (reported, not hidden). */
  readonly unreachableRegions: { cells: number; x: number; z: number }[] = []

  private labelRegions() {
    const lab = new Int32Array(this.nx * this.nz).fill(-1)
    const sizes: number[] = []
    const centres: { x: number; z: number }[] = []
    const stack: number[] = []
    for (let id0 = 0; id0 < lab.length; id0++) {
      if (lab[id0] >= 0 || this.grid[id0] !== FREE) continue
      const L = sizes.length
      let n = 0, sx = 0, sz = 0
      lab[id0] = L
      stack.push(id0)
      while (stack.length) {
        const id = stack.pop()!
        n++
        const i = id % this.nx, k = (id - i) / this.nx
        const c = this.centreOf(i, k)
        sx += c.x; sz += c.z
        for (const [di, dk] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const i2 = i + di, k2 = k + dk
          if (!this.inside(i2, k2)) continue
          const id2 = this.idx(i2, k2)
          if (lab[id2] < 0 && this.grid[id2] === FREE) { lab[id2] = L; stack.push(id2) }
        }
      }
      sizes.push(n)
      centres.push({ x: sx / n, z: sz / n })
    }
    return { lab, sizes, centres }
  }

  /**
   * Piping can enclose deck areas (e.g. a loop of headers). For every enclosed area large enough
   * to stand in, add a crossover stile on a bounding pipe so the area is reachable — same footprint
   * and clearance checks as the regular stiles (never bypassed).
   */
  private connectEnclosedAreas() {
    const minCells = Math.ceil((0.6 * 0.6) / (this.cell * this.cell))
    for (let guard = 0; guard < 40; guard++) {
      const { lab, sizes, centres } = this.labelRegions()
      if (sizes.length <= 1) return
      const main = sizes.indexOf(Math.max(...sizes))
      const pending = sizes.map((n, L) => ({ n, L })).filter((r) => r.L !== main && r.n >= minCells)
      if (!pending.length) return
      let added = false
      for (const r of pending) {
        if (this.addStileBetween(lab, r.L, main) || this.addStileBetween(lab, r.L, -1)) { added = true; break }
      }
      if (!added) {
        for (const r of pending) this.unreachableRegions.push({ cells: r.n, x: centres[r.L].x, z: centres[r.L].z })
        return
      }
    }
  }

  private addStileBetween(lab: Int32Array, region: number, other: number) {
    const S = SIM.stile
    const labelAt = (x: number, z: number) => { const [i, k] = this.cellOf(x, z); return this.inside(i, k) ? lab[this.idx(i, k)] : -1 }
    let best: { c: Vector3; axis: Vector3; along: Vector3; edgeId: string; score: number } | null = null
    for (const p of this.layout.pipes) {
      for (let s = 1; s < p.points.length; s++) {
        const a = p.points[s - 1], b = p.points[s]
        if (Math.abs(a.y - b.y) > 1e-3 || Math.abs(a.y - this.layout.pipeY) > 1e-3) continue
        const along = b.clone().sub(a).setY(0)
        const L = along.length()
        if (L < 1.4) continue
        along.normalize()
        const axis = new Vector3(-along.z, 0, along.x)
        for (let t = 0.6; t <= L - 0.6; t += 0.2) {
          const c = a.clone().addScaledVector(along, t).setY(0)
          const off = S.halfLengthM + 0.3
          const l1 = labelAt(c.x + axis.x * off, c.z + axis.z * off), l2 = labelAt(c.x - axis.x * off, c.z - axis.z * off)
          if (l1 < 0 || l2 < 0 || l1 === l2) continue
          if (l1 !== region && l2 !== region) continue
          const o = l1 === region ? l2 : l1
          if (other >= 0 && o !== other) continue
          if (!this.stileFootprintClear(c, axis, along, p.edgeId)) continue
          // prefer positions far from components (operating space) and mid-segment
          let dComp = 9
          for (const comp of this.layout.components.values()) {
            if (!comp.obb || comp.obb.c[1] < 0) continue
            dComp = Math.min(dComp, Math.hypot(comp.obb.c[0] - c.x, comp.obb.c[2] - c.z))
          }
          const score = dComp - Math.abs(t - L / 2) * 0.05
          if (!best || score > best.score) best = { c, axis, along, edgeId: p.edgeId, score }
        }
      }
    }
    if (!best) return false
    const st: Stile = { id: this.stiles.length, centre: best.c, axis: best.axis, along: best.along, pipeEdgeId: best.edgeId }
    this.stiles.push(st)
    this.carve(st)
    return true
  }

  // ---------------------------------------------------------------------------------- grid
  idx(i: number, k: number) { return k * this.nx + i }
  cellOf(x: number, z: number): [number, number] { return [Math.floor((x - this.minX) / this.cell), Math.floor((z - this.minZ) / this.cell)] }
  centreOf(i: number, k: number) { return { x: this.minX + (i + 0.5) * this.cell, z: this.minZ + (k + 0.5) * this.cell } }
  inside(i: number, k: number) { return i >= 0 && k >= 0 && i < this.nx && k < this.nz }

  private rasterize() {
    const R = SIM.engineer.bodyRadiusM
    const reach = R + 0.6
    for (const o of this.validator.obstacles) {
      let x0: number, x1: number, z0: number, z1: number
      if (o.kind === 'capsule') {
        if (o.topY > 2.1) continue
        x0 = Math.min(o.a[0], o.b[0]) - o.r - reach; x1 = Math.max(o.a[0], o.b[0]) + o.r + reach
        z0 = Math.min(o.a[1], o.b[1]) - o.r - reach; z1 = Math.max(o.a[1], o.b[1]) + o.r + reach
      } else {
        const ext = [0, 2].map((k) => Math.abs(o.obb.u[0][k]) * o.obb.h[0] + Math.abs(o.obb.u[1][k]) * o.obb.h[1] + Math.abs(o.obb.u[2][k]) * o.obb.h[2])
        x0 = o.obb.c[0] - ext[0] - reach; x1 = o.obb.c[0] + ext[0] + reach
        z0 = o.obb.c[2] - ext[1] - reach; z1 = o.obb.c[2] + ext[1] + reach
      }
      const [i0, k0] = this.cellOf(x0, z0), [i1, k1] = this.cellOf(x1, z1)
      for (let k = Math.max(0, k0); k <= Math.min(this.nz - 1, k1); k++) for (let i = Math.max(0, i0); i <= Math.min(this.nx - 1, i1); i++) {
        const c = this.centreOf(i, k)
        const d = this.distanceTo(o, c.x, c.z)
        const id = this.idx(i, k)
        if (d < this.clearance[id]) this.clearance[id] = d
        if (d < R) this.grid[id] = BLOCKED
      }
    }
  }

  private distanceTo(o: EngineeringCollisionValidator['obstacles'][number], x: number, z: number) {
    if (o.kind === 'capsule') {
      const [ax, az] = o.a, [bx, bz] = o.b
      const dx = bx - ax, dz = bz - az
      const L2 = dx * dx + dz * dz
      const t = L2 > 0 ? Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / L2)) : 0
      return Math.hypot(x - (ax + t * dx), z - (az + t * dz)) - o.r
    }
    // horizontal distance to the OBB footprint
    const ux = [o.obb.u[0][0], o.obb.u[0][2]], uz = [o.obb.u[2][0], o.obb.u[2][2]], uy = [o.obb.u[1][0], o.obb.u[1][2]]
    const dx = x - o.obb.c[0], dz = z - o.obb.c[2]
    let s = 0
    for (const [u, h] of [[ux, o.obb.h[0]], [uy, o.obb.h[1]], [uz, o.obb.h[2]]] as [number[], number][]) {
      const L = Math.hypot(u[0], u[1])
      if (L < 1e-6) continue
      const q = (dx * u[0] + dz * u[1]) / L
      const e = Math.max(0, Math.abs(q) - h * L)
      s += e * e
    }
    return Math.sqrt(s)
  }

  // -------------------------------------------------------------------------------- stiles
  private generateStiles() {
    const clearComp = SIM.nav.stileClearFromComponentsM
    for (const p of this.layout.pipes) {
      for (let s = 1; s < p.points.length; s++) {
        const a = p.points[s - 1], b = p.points[s]
        if (Math.abs(a.y - b.y) > 1e-3 || Math.abs(a.y - this.layout.pipeY) > 1e-3) continue
        const along = b.clone().sub(a).setY(0)
        const L = along.length()
        if (L < 2.6) continue
        along.normalize()
        const axis = new Vector3(-along.z, 0, along.x)
        const n = Math.max(1, Math.floor(L / SIM.nav.stileSpacingM))
        for (let k = 0; k < n; k++) {
          const t = (k + 0.5) / n
          const c = a.clone().lerp(b, t).setY(0)
          if (c.distanceTo(a.clone().setY(0)) < 1.2 || c.distanceTo(b.clone().setY(0)) < 1.2) continue
          // away from components
          let nearComp = false
          for (const comp of this.layout.components.values()) {
            if (!comp.obb || comp.obb.c[1] < 0) continue
            if (Math.hypot(comp.obb.c[0] - c.x, comp.obb.c[2] - c.z) < clearComp) { nearComp = true; break }
          }
          if (nearComp) continue
          // the footprint may only touch this pipe; approach points must be free
          const ok = this.stileFootprintClear(c, axis, along, p.edgeId)
          if (!ok) continue
          const st: Stile = { id: this.stiles.length, centre: c, axis, along, pipeEdgeId: p.edgeId }
          this.stiles.push(st)
          this.carve(st)
        }
      }
    }
  }

  private stileFootprintClear(c: Vector3, axis: Vector3, along: Vector3, pipeEdgeId: string) {
    const S = SIM.stile
    for (let u = -S.halfLengthM - 0.45; u <= S.halfLengthM + 0.45; u += 0.05) for (let v = -S.widthM / 2; v <= S.widthM / 2; v += 0.05) {
      const x = c.x + axis.x * u + along.x * v, z = c.z + axis.z * u + along.z * v
      const near = this.validator.clearanceAt(x, z, new Set([pipeEdgeId]))
      // stepping on / off: the body (radius bodyRadiusM) moves along the stile centre-line; the rest of the
      // tread width only needs to be free of obstacles
      const need = Math.abs(u) > S.halfLengthM && Math.abs(v) <= 0.12 ? SIM.engineer.bodyRadiusM : 0.05
      if (near.d < need) return false
    }
    return true
  }

  private carve(st: Stile) {
    const S = SIM.stile
    const hl = S.halfLengthM + 0.05, hw = S.widthM / 2
    const r = Math.hypot(hl, hw) + this.cell
    const [i0, k0] = this.cellOf(st.centre.x - r, st.centre.z - r), [i1, k1] = this.cellOf(st.centre.x + r, st.centre.z + r)
    for (let k = k0; k <= k1; k++) for (let i = i0; i <= i1; i++) {
      if (!this.inside(i, k)) continue
      const c = this.centreOf(i, k)
      const dx = c.x - st.centre.x, dz = c.z - st.centre.z
      const u = dx * st.axis.x + dz * st.axis.z, v = dx * st.along.x + dz * st.along.z
      if (Math.abs(u) <= hl && Math.abs(v) <= hw * 0.5) { const id = this.idx(i, k); this.stileOf[id] = st.id; this.grid[id] = FREE }
    }
  }

  /** Ground (walking surface) height at a deck point: stile tread height or 0. */
  heightAt(x: number, z: number): number {
    const [i, k] = this.cellOf(x, z)
    if (!this.inside(i, k)) return 0
    const sid = this.stileAround(x, z)
    if (sid < 0) return 0
    const st = this.stiles[sid]
    const u = (x - st.centre.x) * st.axis.x + (z - st.centre.z) * st.axis.z
    const v = (x - st.centre.x) * st.along.x + (z - st.centre.z) * st.along.z
    const S = SIM.stile
    if (Math.abs(v) > S.widthM / 2 || Math.abs(u) > S.halfLengthM) return 0
    let best = 0
    S.treadOffsetsM.forEach((off, n) => { if (Math.abs(u - off) <= S.treadDepthM / 2 + 1e-6) best = Math.max(best, S.treadHeightsM[n]) })
    return best
  }

  private stileAround(x: number, z: number) {
    for (const st of this.stiles) if (Math.hypot(x - st.centre.x, z - st.centre.z) < SIM.stile.halfLengthM + 0.5) return st.id
    return -1
  }

  // ------------------------------------------------------------------------------ planning
  private walkable(id: number) { return this.grid[id] === FREE }

  /** Nearest walkable cell to a point (within maxR), or null. */
  nearestFree(x: number, z: number, maxR = 0.5): { x: number; z: number } | null {
    const [ci, ck] = this.cellOf(x, z)
    const rr = Math.ceil(maxR / this.cell)
    let best: { x: number; z: number; d: number } | null = null
    for (let k = ck - rr; k <= ck + rr; k++) for (let i = ci - rr; i <= ci + rr; i++) {
      if (!this.inside(i, k)) continue
      const id = this.idx(i, k)
      if (!this.walkable(id) || this.stileOf[id] >= 0) continue
      const c = this.centreOf(i, k)
      const d = Math.hypot(c.x - x, c.z - z)
      if (d <= maxR && (!best || d < best.d)) best = { ...c, d }
    }
    return best
  }

  isFree(x: number, z: number) {
    const [i, k] = this.cellOf(x, z)
    if (!this.inside(i, k)) return false
    const id = this.idx(i, k)
    return this.walkable(id) && this.stileOf[id] < 0
  }

  findPath(from: { x: number; z: number }, to: { x: number; z: number }): NavPath | NavFailure {
    const start = this.isFree(from.x, from.z) ? from : this.nearestFree(from.x, from.z, 0.6)
    if (!start) return { ok: false, reason: `Start (${from.x.toFixed(2)}, ${from.z.toFixed(2)}) is not on a walkable deck cell.` }
    if (!this.isFree(to.x, to.z)) return { ok: false, reason: `Target (${to.x.toFixed(2)}, ${to.z.toFixed(2)}) is inside an obstacle clearance zone.` }
    const [si, sk] = this.cellOf(start.x, start.z), [gi, gk] = this.cellOf(to.x, to.z)
    const N = this.nx * this.nz
    const g = new Float32Array(N).fill(Infinity)
    const came = new Int32Array(N).fill(-1)
    const closed = new Uint8Array(N)
    const heap = new MinHeap()
    const sId = this.idx(si, sk), gId = this.idx(gi, gk)
    g[sId] = 0
    heap.push(sId, 0)
    const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]
    const h = (i: number, k: number) => Math.hypot(i - gi, k - gk) * this.cell
    while (heap.size) {
      const cur = heap.pop()!
      if (cur === gId) break
      if (closed[cur]) continue
      closed[cur] = 1
      const ci = cur % this.nx, ck = (cur - ci) / this.nx
      const curStile = this.stileOf[cur]
      for (const [di, dk] of dirs) {
        const ni = ci + di, nk = ck + dk
        if (!this.inside(ni, nk)) continue
        const nid = this.idx(ni, nk)
        if (!this.walkable(nid) || closed[nid]) continue
        if (di && dk && (!this.walkable(this.idx(ci + di, ck)) || !this.walkable(this.idx(ci, ck + dk)))) continue
        const nStile = this.stileOf[nid]
        if (nStile >= 0 || curStile >= 0) {
          const st = this.stiles[nStile >= 0 ? nStile : curStile]
          const len = Math.hypot(di, dk)
          if (Math.abs((di * st.axis.x + dk * st.axis.z) / len) < 0.92) continue
        }
        const step = Math.hypot(di, dk) * this.cell
        const clr = this.clearance[nid]
        const clrCost = clr < 0.6 ? (0.6 - clr) * 0.8 : 0
        const cost = g[cur] + step * (nStile >= 0 ? SIM.nav.stileCost : 1) + step * clrCost
        if (cost < g[nid]) { g[nid] = cost; came[nid] = cur; heap.push(nid, cost + h(ni, nk)) }
      }
    }
    if (came[gId] < 0 && gId !== sId) return { ok: false, reason: `No collision-free route to (${to.x.toFixed(2)}, ${to.z.toFixed(2)}): area enclosed by piping without a crossover.` }

    // raw cell chain
    const chain: number[] = []
    for (let c = gId; c >= 0; c = came[c]) { chain.unshift(c); if (c === sId) break }
    // split the chain into free runs and stile runs
    type Run = { stile: number; cells: { x: number; z: number }[] }
    const runs: Run[] = []
    for (const id of chain) {
      const sid = this.stileOf[id]
      const c = this.centreOf(id % this.nx, Math.floor(id / this.nx))
      if (runs.length && runs[runs.length - 1].stile === sid) runs[runs.length - 1].cells.push(c)
      else runs.push({ stile: sid, cells: [c] })
    }
    const off = SIM.stile.halfLengthM + 0.3
    const anchorsOf = (r: Run, prevPt: { x: number; z: number }) => {
      const st = this.stiles[r.stile]
      const sgn = (prevPt.x - st.centre.x) * st.axis.x + (prevPt.z - st.centre.z) * st.axis.z < 0 ? 1 : -1
      return { entry: st.centre.clone().addScaledVector(st.axis, -sgn * off), exit: st.centre.clone().addScaledVector(st.axis, sgn * off) }
    }
    const way: NavWaypoint[] = [{ p: new Vector3(start.x, 0, start.z), stileId: null }]
    const used: number[] = []
    for (let r = 0; r < runs.length; r++) {
      const run = runs[r]
      if (run.stile >= 0) {
        const { exit } = anchorsOf(run, way[way.length - 1].p)
        way.push({ p: exit, stileId: run.stile })
        used.push(run.stile)
        continue
      }
      const next = runs[r + 1]
      const target = next ? anchorsOf(next, run.cells[run.cells.length - 1]).entry : new Vector3(to.x, 0, to.z)
      let cur = way[way.length - 1].p
      let i = 0
      let guard = 0
      while (!this.lineFree(cur.x, cur.z, target.x, target.z) && i < run.cells.length && guard++ < 10000) {
        let far = -1
        for (let j = run.cells.length - 1; j >= i; j--) if (this.lineFree(cur.x, cur.z, run.cells[j].x, run.cells[j].z)) { far = j; break }
        const pick = far >= 0 ? far : i
        cur = new Vector3(run.cells[pick].x, 0, run.cells[pick].z)
        way.push({ p: cur, stileId: null })
        i = pick + 1
      }
      way.push({ p: target, stileId: null })
    }
    // length + clearance (stile crossings excluded: the body passes above the pipe)
    let length = 0
    for (let i = 1; i < way.length; i++) length += way[i].p.distanceTo(way[i - 1].p)
    const freeSegs: { x: number; z: number }[][] = []
    for (let i = 1; i < way.length; i++) if (way[i].stileId === null) freeSegs.push([way[i - 1].p, way[i].p].map((v) => ({ x: v.x, z: v.z })))
    let minClearance = Infinity, minAt = ''
    for (const s of freeSegs) {
      const c = this.validator.routeClearance(s, 0.1)
      if (c.d < minClearance) { minClearance = c.d; minAt = c.id }
    }
    return { ok: true, waypoints: way, length, minClearance, minClearanceAt: minAt, stilesUsed: used }
  }

  /** Line of sight across free, non-stile cells (sampled at quarter cells). */
  lineFree(x0: number, z0: number, x1: number, z1: number) {
    const L = Math.hypot(x1 - x0, z1 - z0)
    const n = Math.max(1, Math.ceil(L / (this.cell * 0.25)))
    for (let k = 0; k <= n; k++) {
      const x = x0 + ((x1 - x0) * k) / n, z = z0 + ((z1 - z0) * k) / n
      const [i, kk] = this.cellOf(x, z)
      if (!this.inside(i, kk)) return false
      const id = this.idx(i, kk)
      if (!this.walkable(id) || this.stileOf[id] >= 0) return false
    }
    return true
  }
}

class MinHeap {
  private ids: number[] = []
  private keys: number[] = []
  get size() { return this.ids.length }
  push(id: number, key: number) {
    this.ids.push(id); this.keys.push(key)
    let i = this.ids.length - 1
    while (i > 0) {
      const p = (i - 1) >> 1
      if (this.keys[p] <= this.keys[i]) break
      this.swap(i, p); i = p
    }
  }
  pop() {
    if (!this.ids.length) return undefined
    const top = this.ids[0]
    const lastId = this.ids.pop()!, lastKey = this.keys.pop()!
    if (this.ids.length) {
      this.ids[0] = lastId; this.keys[0] = lastKey
      let i = 0
      for (;;) {
        const l = 2 * i + 1, r = l + 1
        let m = i
        if (l < this.ids.length && this.keys[l] < this.keys[m]) m = l
        if (r < this.ids.length && this.keys[r] < this.keys[m]) m = r
        if (m === i) break
        this.swap(i, m); i = m
      }
    }
    return top
  }
  private swap(a: number, b: number) {
    [this.ids[a], this.ids[b]] = [this.ids[b], this.ids[a]];
    [this.keys[a], this.keys[b]] = [this.keys[b], this.keys[a]]
  }
}

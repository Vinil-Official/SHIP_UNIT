/**
 * EngineeringCollisionValidator — adapter between the plant layout and the vendored
 * universal-3d-engineering-collision kernel (OBB / SAT / exact segment distances).
 *
 *  - Static scene check: component↔component, pipe↔component, pipe↔pipe, lever sweep.
 *  - Runtime checks for the engineer: obstacle list for navigation, body-capsule clearance at a
 *    stand point, clearance along a route.
 *
 * Intentional contact (a pipe attached to its component; components joined by a single short
 * pipe) is exempt; nothing else is. Box checks are screening, not proof of installability.
 * Engineering coordinates are never changed to make a check pass.
 */
import { Vector3 } from 'three'
import { obbDistance, obbRotateAbout, obbSAT, pointObbDistance, segmentObbDistance, segmentSegmentDistance } from './kernel/geometry-utils.js'
import type { OBB, PlacedComponent, PlantLayout } from '../layout'
import type { Topology } from '../topology'
import { SIM } from '../../config/simConfig'

export interface CollisionFinding {
  severity: 'error' | 'warning' | 'info'
  type: 'COMPONENT_OVERLAP' | 'PIPE_THROUGH_COMPONENT' | 'PIPE_PIPE' | 'CLEARANCE' | 'HANDLE_SWEEP' | 'BODY_CLEARANCE' | 'ROUTE_CLEARANCE'
  a: string
  b: string
  value: number
  detail: string
}

export interface CollisionReport {
  checkedPairs: number
  findings: CollisionFinding[]
  disclaimer: string
}

/** 2D obstacle for navigation (deck plane). */
export type NavObstacle =
  | { kind: 'capsule'; id: string; a: [number, number]; b: [number, number]; r: number; topY: number }
  | { kind: 'obb'; id: string; obb: OBB }

const DISCLAIMER = 'Bounding-box screening (OBB/SAT, segment distances). A clean result is not proof of installability or compliance.'
const toArr = (v: Vector3) => [v.x, v.y, v.z]

export class EngineeringCollisionValidator {
  readonly obstacles: NavObstacle[] = []
  private deckComponents: PlacedComponent[] = []

  constructor(private layout: PlantLayout, private topo: Topology) {
    for (const p of layout.pipes) for (let i = 1; i < p.points.length; i++) {
      const a = p.points[i - 1], b = p.points[i]
      this.obstacles.push({ kind: 'capsule', id: p.edgeId, a: [a.x, a.z], b: [b.x, b.z], r: p.radius, topY: Math.max(a.y, b.y) + p.radius })
    }
    for (const c of layout.components.values()) {
      if (!c.obb) continue
      const top = c.obb.c[1] + Math.abs(c.obb.u[0][1]) * c.obb.h[0] + Math.abs(c.obb.u[1][1]) * c.obb.h[1] + Math.abs(c.obb.u[2][1]) * c.obb.h[2]
      if (top <= 0.02) continue // under deck (tanks)
      this.deckComponents.push(c)
      this.obstacles.push({ kind: 'obb', id: c.id, obb: c.obb })
    }
  }

  /** Static scene validation. */
  validateScene(): CollisionReport {
    const findings: CollisionFinding[] = []
    let pairs = 0
    const comps = [...this.layout.components.values()].filter((c) => c.obb)
    const pipeById = new Map(this.layout.pipes.map((p) => [p.edgeId, p]))
    const attached = (compId: string, edgeId: string) => {
      if (pipeById.get(edgeId)?.ownerComponentId === compId) return true // tank branch → its tank
      const e = this.topo.edges.get(edgeId)
      return !!e && (e.a === compId || e.b === compId)
    }
    const joinedByShortPipe = (a: string, b: string) => (this.topo.adjacency.get(a) ?? []).some(({ edge, other }) => other === b && edge.length * this.layout.scale < 0.6)

    // component ↔ component
    for (let i = 0; i < comps.length; i++) for (let j = i + 1; j < comps.length; j++) {
      const A = comps[i], B = comps[j]
      if (A.obb!.c[0] - B.obb!.c[0] > 8 || B.obb!.c[0] - A.obb!.c[0] > 8) continue
      pairs++
      const sat = obbSAT(A.obb!, B.obb!)
      if (sat.penetration > 1e-4) {
        const exempt = joinedByShortPipe(A.id, B.id)
        findings.push({ severity: exempt ? 'info' : 'error', type: 'COMPONENT_OVERLAP', a: A.id, b: B.id, value: sat.penetration,
          detail: `${A.id} (${A.rec.glbId}) and ${B.id} (${B.rec.glbId}) bounding boxes overlap by ${(sat.penetration * 1000).toFixed(0)} mm${exempt ? ' — joined by a short spool (intentional contact)' : ''}.` })
      } else {
        const d = obbDistance(A.obb!, B.obb!).d
        if (d < 0.05 && !joinedByShortPipe(A.id, B.id)) findings.push({ severity: 'warning', type: 'CLEARANCE', a: A.id, b: B.id, value: d, detail: `${A.id} ↔ ${B.id} clearance ${(d * 1000).toFixed(0)} mm (< 50 mm).` })
      }
    }
    // pipe ↔ component
    for (const p of this.layout.pipes) for (const c of comps) {
      if (attached(c.id, p.edgeId)) continue
      for (let i = 1; i < p.points.length; i++) {
        const a = p.points[i - 1], b = p.points[i]
        if (Math.min(a.x, b.x) - c.obb!.c[0] > 4 || c.obb!.c[0] - Math.max(a.x, b.x) > 4 || Math.min(a.z, b.z) - c.obb!.c[2] > 4 || c.obb!.c[2] - Math.max(a.z, b.z) > 4) continue
        pairs++
        const d = segmentObbDistance(toArr(a), toArr(b), c.obb!)
        if (d < p.radius - 1e-4) {
          findings.push({ severity: 'error', type: 'PIPE_THROUGH_COMPONENT', a: p.edgeId, b: c.id, value: p.radius - d, detail: `Pipe ${p.edgeId} (${p.lineNo}) passes through ${c.id} (${c.rec.glbId}) bounding box.` })
          break
        }
      }
    }
    // pipe ↔ pipe (non-adjacent)
    const shareNode = (e1: string, e2: string) => {
      const P1 = pipeById.get(e1), P2 = pipeById.get(e2)
      if (P1?.joins?.includes(e2) || P2?.joins?.includes(e1)) return true // tee: branch ↔ the line it leaves
      const A = this.topo.edges.get(e1), B = this.topo.edges.get(e2)
      return !!A && !!B && (A.a === B.a || A.a === B.b || A.b === B.a || A.b === B.b || A.pipeId === B.pipeId)
    }
    const P = this.layout.pipes
    for (let i = 0; i < P.length; i++) for (let j = i + 1; j < P.length; j++) {
      if (shareNode(P[i].edgeId, P[j].edgeId)) continue
      for (let a = 1; a < P[i].points.length; a++) for (let b = 1; b < P[j].points.length; b++) {
        pairs++
        const d = segmentSegmentDistance(toArr(P[i].points[a - 1]), toArr(P[i].points[a]), toArr(P[j].points[b - 1]), toArr(P[j].points[b]))
        if (d < P[i].radius + P[j].radius - 1e-4) {
          findings.push({ severity: 'error', type: 'PIPE_PIPE', a: P[i].edgeId, b: P[j].edgeId, value: d, detail: `Pipes ${P[i].edgeId} and ${P[j].edgeId} intersect (centre-line distance ${(d * 1000).toFixed(0)} mm).` })
        }
      }
    }
    // lever sweep (V004): lever box swept from open (0) to closed (+90°)
    for (const c of comps) {
      const mech = c.rec.manifest?.mechanism
      if (mech?.kind !== 'QUARTER_TURN_LEVER') continue
      const box = { min: [-0.0165, 0.083, -0.0165], max: [0.278, 0.146, 0.0165] } // BV-11 + BV-12 measured bounds
      const lever: OBB = this.nativeBoxToObb(c, box)
      const pivot = new Vector3(...mech.pivot).applyMatrix4(c.matrix)
      const axis = new Vector3(...mech.axis).applyQuaternion(c.quaternion)
      for (let k = 0; k <= 6; k++) {
        const swept = obbRotateAbout(lever, toArr(pivot), toArr(axis), (k / 6) * mech.closedAngleRad) as OBB
        for (const p of this.layout.pipes) {
          if (attached(c.id, p.edgeId)) continue
          for (let i = 1; i < p.points.length; i++) {
            pairs++
            if (segmentObbDistance(toArr(p.points[i - 1]), toArr(p.points[i]), swept) < p.radius) {
              findings.push({ severity: 'error', type: 'HANDLE_SWEEP', a: c.id, b: p.edgeId, value: k * 15, detail: `${c.id} lever sweep hits pipe ${p.edgeId} at ${k * 15}°.` })
              k = 99; break
            }
          }
          if (k === 99) break
        }
      }
    }
    return { checkedPairs: pairs, findings, disclaimer: DISCLAIMER }
  }

  private nativeBoxToObb(c: PlacedComponent, box: { min: number[]; max: number[] }): OBB {
    const cN = new Vector3((box.min[0] + box.max[0]) / 2, (box.min[1] + box.max[1]) / 2, (box.min[2] + box.max[2]) / 2)
    const ex = new Vector3(), ey = new Vector3(), ez = new Vector3()
    c.matrix.extractBasis(ex, ey, ez)
    return { c: toArr(cN.applyMatrix4(c.matrix)) as OBB['c'], h: [((box.max[0] - box.min[0]) / 2) * ex.length(), ((box.max[1] - box.min[1]) / 2) * ey.length(), ((box.max[2] - box.min[2]) / 2) * ez.length()], u: [toArr(ex.normalize()), toArr(ey.normalize()), toArr(ez.normalize())] as OBB['u'] }
  }

  /** Minimum horizontal distance from a deck point to any obstacle surface (ignoring `except`). */
  clearanceAt(x: number, z: number, except: ReadonlySet<string> = new Set()): { d: number; id: string } {
    let best = { d: Infinity, id: '' }
    for (const o of this.obstacles) {
      if (except.has(o.id)) continue
      let d: number
      if (o.kind === 'capsule') {
        const [ax, az] = o.a, [bx, bz] = o.b
        const dx = bx - ax, dz = bz - az
        const L2 = dx * dx + dz * dz
        const t = L2 > 0 ? Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / L2)) : 0
        d = Math.hypot(x - (ax + t * dx), z - (az + t * dz)) - o.r
      } else {
        d = pointObbDistance([x, o.obb.c[1], z], o.obb)
      }
      if (d < best.d) best = { d, id: o.id }
    }
    return best
  }

  /**
   * Body clearance of the engineer standing at (x,z): vertical capsule 0.05–1.75 m, radius r.
   * The target component is allowed within reach (hands enter it) but not the torso.
   */
  bodyClearance(x: number, z: number, targetId: string): CollisionFinding | null {
    const r = SIM.engineer.bodyRadiusM - 0.06
    const a = [x, 0.05, z], b = [x, 1.75, z]
    for (const o of this.obstacles) {
      let d: number
      if (o.kind === 'capsule') {
        const p0 = [o.a[0], o.topY - 0.06, o.a[1]], p1 = [o.b[0], o.topY - 0.06, o.b[1]]
        d = segmentSegmentDistance(a, b, p0, p1) - o.r
      } else d = segmentObbDistance(a, b, o.obb)
      const allowed = o.id === targetId ? 0.12 : r
      if (d < allowed) return { severity: 'error', type: 'BODY_CLEARANCE', a: 'engineer', b: o.id, value: d, detail: `Engineer body at (${x.toFixed(2)}, ${z.toFixed(2)}) is ${(d * 1000).toFixed(0)} mm from ${o.id} (min ${(allowed * 1000).toFixed(0)} mm).` }
    }
    return null
  }

  /** Clearance along a route sampled every `step` metres; returns the tightest point. */
  routeClearance(points: { x: number; z: number }[], step = 0.1, except: ReadonlySet<string> = new Set()) {
    let min = { d: Infinity, id: '', x: 0, z: 0 }
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1], b = points[i]
      const L = Math.hypot(b.x - a.x, b.z - a.z)
      const n = Math.max(1, Math.ceil(L / step))
      for (let k = 0; k <= n; k++) {
        const x = a.x + ((b.x - a.x) * k) / n, z = a.z + ((b.z - a.z) * k) / n
        const c = this.clearanceAt(x, z, except)
        if (c.d < min.d) min = { ...c, x, z }
      }
    }
    return min
  }
}

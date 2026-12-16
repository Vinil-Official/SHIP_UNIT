/**
 * Diagram → world layout.
 *
 * World frame: metres, +Y up, deck at y = 0. Drawing x → world x, drawing y (down) → world z,
 * origin at the centre of the piping extents. Plan coordinates are only scaled (SIM.layout.
 * metresPerUnit), never moved.
 *
 * Every component is placed from its MEASURED ports (asset catalog), and every pipe end attached
 * to a component is routed to the exact world position of the port it connects to:
 *  - INLINE bodies: pipe ends meet the two end faces (centre ± flowAxis·halfLength).
 *  - ANGLE bodies (V001/V002/V003, inlet −y / outlet +x): the body stands on a riser above the line;
 *    the upstream pipe rises vertically into the inlet face, the downstream pipe leaves the outlet
 *    face horizontally and drops back to the line.
 *    Which side is upstream comes from the flow direction out of the bunker manifolds (graph
 *    distance in the Diagram_json topology) — not from proximity.
 *  - ON_PIPE_END items (gauge, vent head): a vertical stub rises from the pipe end into the
 *    item's bottom port.
 *  - Tanks stand on deck; the fill pipe rises into bottom nozzle A, a second pipe into nozzle B.
 * Line size: SIM.layout.line. GLBs in the line are scaled uniformly so the measured bore of
 * their sizing port equals the line bore (`PlacedComponent.scale`). At every port the joint is
 * built from the measured end type: mating weld-neck flange + studs (FLANGED / WAFER / LUG), plain
 * pipe end inserted to the pipe-stop (SLEEVE), cap + ½" nipple (SOCKET), plus a concentric reducer
 * where the port bore differs from the line bore (`fittings`, glass trimmed by `trimStart/trimEnd`).
 * Rendering-only geometry (risers, stubs, tank offsets, crossover hops) is recorded in
 * `adjustments`. `connections` holds the port-by-port check (gap, angle, bore, inlet/outlet role).
 */
import { Matrix4, Quaternion, Vector3 } from 'three'
import { SIM } from '../config/simConfig'
import { sizingSpec, type AssetManifest } from '../config/assetCatalog'
import type { EndSpec, Port, Vec3 } from '../config/assetCatalog'
import { MANIFOLDS } from '../config/plantConfig'
import type { ComponentRecord } from './EngineeringComponentMapper'
import type { DPoint } from './diagram'
import type { Topology, TEdge } from './topology'
import { obbDistance, obbSAT, segmentObbDistance, segmentSegmentDistance } from './collision/kernel/geometry-utils.js'

export interface OBB { c: Vec3; h: Vec3; u: [Vec3, Vec3, Vec3] }

export type PortRole = 'inlet' | 'outlet' | 'end-a' | 'end-b' | 'port' | 'nozzle-A' | 'nozzle-B' | 'tee' | 'pass-through'

export interface PortLink {
  role: PortRole
  edgeId: string
  otherNodeId: string
  /** Port face centre and outward normal, world. null = no measured port (unidentified item). */
  world: Vector3 | null
  normal: Vector3 | null
  /** Measured end of this port, already multiplied by the component scale (world metres). */
  spec?: EndSpec | null
}

/** Joint hardware at a port (world). `normal` points out of the component into the pipe. */
export type Fitting =
  | {
      kind: 'FLANGE'; componentId: string; edgeId: string; at: Vector3; normal: Vector3; up: Vector3
      outerR: number; thickness: number; pipeR: number; hubR: number; hubLen: number
      boltCircleR: number; bolts: number; boltR: number
      /** stud length beyond the nut (back) and towards / into the body (front), from the flange face */
      studBack: number; studFront: number; nutBothEnds: boolean
    }
  | { kind: 'REDUCER'; componentId: string; edgeId: string; a: Vector3; b: Vector3; rA: number; rB: number }
  | { kind: 'STUB'; componentId: string; edgeId: string; a: Vector3; b: Vector3; r: number }
  | { kind: 'CAP'; componentId: string; edgeId: string; at: Vector3; normal: Vector3; r: number; thickness: number }

export interface PlacedComponent {
  id: string
  rec: ComponentRecord
  matrix: Matrix4
  position: Vector3
  quaternion: Quaternion
  /** Uniform scale applied to the GLB (line bore / measured port bore; 1 = true size). */
  scale: number
  /** Horizontal direction of the run through the component (flow direction where known), world. */
  runDir: Vector3
  obb: OBB | null
  ports: PortLink[]
  /** GLB nodes not shown for this instance (blind flanges of connected tank nozzles). */
  hiddenNodes: string[]
  /** How inlet/outlet were decided. */
  flowBasis: string
}

export interface ConnectionCheck {
  componentId: string
  glbId: string
  role: PortRole
  edgeId: string
  lineNo: string
  otherNodeId: string
  gapMm: number | null
  angleDeg: number | null
  status: 'OK' | 'FAIL' | 'UNVERIFIED'
  detail: string
  /** Joint type and hardware, e.g. "FLANGED · weld-neck flange Ø268, 8 studs". */
  joint?: string
  /** Port bore and the bore of the pipe / fitting that meets it (mm); null = not measurable. */
  portBoreMm?: number | null
  pipeBoreMm?: number | null
}

export interface PipeRun {
  edgeId: string; pipeId: string; lineNo: string; points: Vector3[]; radius: number
  /** Rendering-only connection pipe (tank branch): owned by a component, joined to these drawn edges. */
  ownerComponentId?: string
  joins?: string[]
  /** Length at each end (m, along the polyline) taken by joint hardware — the glass stops there. */
  trimStart?: number
  trimEnd?: number
}
/** Kept for API compatibility — no under-deck risers exist any more (tanks stand on deck). */
export interface Riser { componentId: string; edgeId: string; top: Vector3; bottom: Vector3; radius: number }
export interface Adjustment { kind: string; ids: string[]; detail: string }

export interface PlantLayout {
  scale: number
  origin: DPoint
  toWorld: (p: DPoint, y?: number) => Vector3
  toDiagram: (v: { x: number; z: number }) => DPoint
  components: Map<string, PlacedComponent>
  pipes: PipeRun[]
  risers: Riser[]
  connections: ConnectionCheck[]
  bounds: { minX: number; maxX: number; minZ: number; maxZ: number }
  pipeY: number
  adjustments: Adjustment[]
  fittings: Fitting[]
  /** Line pipe: outer radius, bore radius (m). */
  line: { outerR: number; boreR: number }
}

/** Gap / angle tolerances of the connection check. */
export const CONNECTION_TOLERANCE = { gapMm: 2, angleDeg: 1.5 }

const v3 = (a: readonly number[]) => new Vector3(a[0], a[1], a[2])
const UP = new Vector3(0, 1, 0)

/** Manifest used for placement: none for unidentified items (class unknownInline / unknown). */
export function placementManifest(rec: ComponentRecord) {
  return rec.cls === 'unknownInline' || rec.cls === 'unknown' ? null : rec.manifest
}

/** Rotation mapping native axes a→A and b→B (b ⟂ a). */
function basisRotation(aN: Vector3, bN: Vector3, aW: Vector3, bW: Vector3) {
  const cN = new Vector3().crossVectors(aN, bN)
  const cW = new Vector3().crossVectors(aW, bW)
  const mN = new Matrix4().makeBasis(aN, bN, cN)
  const mW = new Matrix4().makeBasis(aW, bW, cW)
  return new Quaternion().setFromRotationMatrix(mW.multiply(mN.invert()))
}

export function obbFromNative(matrix: Matrix4, box: { min: Vec3; max: Vec3 }): OBB {
  const cN = v3(box.min).add(v3(box.max)).multiplyScalar(0.5)
  const hN = v3(box.max).sub(v3(box.min)).multiplyScalar(0.5)
  const c = cN.applyMatrix4(matrix)
  const ex = new Vector3(), ey = new Vector3(), ez = new Vector3()
  matrix.extractBasis(ex, ey, ez)
  return { c: c.toArray() as Vec3, h: [hN.x * ex.length(), hN.y * ey.length(), hN.z * ez.length()], u: [ex.normalize().toArray() as Vec3, ey.normalize().toArray() as Vec3, ez.normalize().toArray() as Vec3] }
}

/** Weighted graph distance from every bunker manifold connection (ignores valve state). */
function manifoldDistances(topo: Topology) {
  const dist = new Map<string, number>()
  const open = new Set<string>()
  for (const m of MANIFOLDS) if (topo.nodes.has(m.openEndId)) { dist.set(m.openEndId, 0); open.add(m.openEndId) }
  while (open.size) {
    let best = '', bd = Infinity
    for (const id of open) { const d = dist.get(id)!; if (d < bd) { bd = d; best = id } }
    open.delete(best)
    for (const { edge, other } of topo.adjacency.get(best) ?? []) {
      const nd = bd + edge.length
      if (nd < (dist.get(other) ?? Infinity)) { dist.set(other, nd); open.add(other) }
    }
  }
  return dist
}

/** How a pipe end is finished at a component. Points are world; the pipe's own line is kept. */
type Tail =
  | { kind: 'port'; port: Vector3; body: Vector3; reach?: number }
  | { kind: 'centre'; point: Vector3 }
  /** run at pipe height, drop to yLow, run under the port, rise into it (angle-body inlet). */
  | { kind: 'fromBelow'; port: Vector3; yLow: number; dropBefore: number; body: Vector3 }
  /** explicit route appended after the drawn end point (tank connection pipes). */
  | { kind: 'path'; points: Vector3[] }
  /** run at pipe height to below the port (with a side jog if needed), rise into it (tank nozzle). */
  | { kind: 'underThenUp'; port: Vector3 }
  /** run at pipe height to directly below the port, rise vertically into it (angle-body inlet). */
  | { kind: 'riseInto'; port: Vector3; body: Vector3 }
  /** rise from pipe height `run` before the port to the port height, run horizontally into it (angle-body outlet). */
  | { kind: 'dropToPort'; port: Vector3; run: number; body: Vector3 }
  /** end at `base`, rise vertically to `top` (stub under an instrument / vent). */
  | { kind: 'riser'; base: Vector3; top: Vector3 }

/** Where a tank connection pipe starts and which directions it may leave in. */
interface TankStart { key: string; P0: Vector3; dirs: Vector3[]; minLeave: number }

interface EndInfo { edge: TEdge; atStart: boolean; near: Vector3; dirIn: Vector3; other: string }

export function buildLayout(topo: Topology, comps: Map<string, ComponentRecord>): PlantLayout {
  const S = SIM.layout.metresPerUnit
  const pipeY = SIM.layout.pipeCentreHeightM
  const L = SIM.layout.line
  const radius = L.outerDiameterM / 2
  const lineBoreR = radius - L.wallM
  /** Riser from the line to an angle body's bottom inlet: elbow + flange hub (ASSUMPTION, no elevation data). */
  const ANGLE_RISE = 0.32
  const needsReducer = (boreR: number | null) => boreR !== null && Math.abs(boreR + L.wallM - radius) > 0.03 * radius
  const reducerRun = (boreR: number | null) => (needsReducer(boreR) ? L.reducerLengthM + 0.06 : 0)
  const scaleOf = (spec: EndSpec | null) => {
    if (!spec || spec.boreR === null) return 1
    return spec.end === 'SLEEVE' ? radius / spec.boreR : lineBoreR / spec.boreR
  }
  /** Line-bore scale, capped for flanged valves so every valve type has the same overall size. */
  const componentScale = (m: AssetManifest) => {
    const sp = sizingSpec(m.mounting)
    const k = scaleOf(sp)
    if ((m.category !== 'valve' && m.category !== 'relief-valve') || sp?.end !== 'FLANGED') return k
    const b = m.nativeBox
    const maxDim = Math.max(b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2])
    return Math.min(k, L.valveEnvelopeM / maxDim)
  }
  const scaled = (sp: EndSpec, k: number): EndSpec => ({ end: sp.end, boreR: sp.boreR === null ? null : sp.boreR * k, faceR: sp.faceR === null ? null : sp.faceR * k })
  const adjustments: Adjustment[] = []

  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity
  for (const e of topo.edges.values()) for (const p of e.points) { minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x); minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y) }
  const origin = { x: (minX + maxX) / 2, y: (minY + maxY) / 2 }
  const toWorld = (p: DPoint, y = 0) => new Vector3((p.x - origin.x) * S, y, (p.y - origin.y) * S)
  const toDiagram = (v: { x: number; z: number }) => ({ x: v.x / S + origin.x, y: v.z / S + origin.y })
  const dist = manifoldDistances(topo)

  const components = new Map<string, PlacedComponent>()
  let maxSnap = 0
  const tankRoutes: [Vector3, Vector3][] = []
  const branchPipes: PipeRun[] = []
  const rawSegs: { edgeId: string; a: number[]; b: number[] }[] = []
  for (const e of topo.edges.values()) for (let i = 1; i < e.points.length; i++) rawSegs.push({ edgeId: e.id, a: toWorld(e.points[i - 1], pipeY).toArray(), b: toWorld(e.points[i], pipeY).toArray() })
  const tails = new Map<string, Tail>() // key `${compId}|${edgeId}`
  const tailKey = (c: string, e: string) => `${c}|${e}`

  const endsOf = (symId: string): EndInfo[] => (topo.adjacency.get(symId) ?? []).map(({ edge, other }) => {
    const pts = edge.points
    const atStart = edge.a === symId
    const seq = atStart ? pts : [...pts].reverse()
    const near = toWorld(seq[0], pipeY)
    // direction of the pipe's own line: from the first vertex ≥ 150 mm away (ignores 1–9 unit drawing jogs at the symbol)
    let far = toWorld(seq[1], pipeY)
    for (let i = 1; i < seq.length; i++) { const w = toWorld(seq[i], pipeY); far = w; if (w.distanceTo(near) >= 0.15) break }
    return { edge, atStart, other, near, dirIn: near.clone().sub(far).setY(0).normalize() }
  })

  /** Order the ends inlet-first: upstream = reached first from the manifolds. */
  const orderByFlow = (symId: string, ends: EndInfo[]) => {
    if (ends.length < 2) return { ends, basis: ends.length ? 'single connection' : 'no connection' }
    const dSelf = dist.get(symId)
    const d = ends.map((e) => dist.get(e.other) ?? Infinity)
    if (dSelf !== undefined && Number.isFinite(d[0]) && Number.isFinite(d[1]) && Math.abs(d[0] - d[1]) > 1e-6) {
      const sorted = [...ends].sort((a, b) => (dist.get(a.other) ?? Infinity) - (dist.get(b.other) ?? Infinity))
      return { ends: sorted, basis: 'flow direction from the bunker manifolds (Diagram_json topology)' }
    }
    // no flow direction (not reachable from a manifold): drawing port P1 is taken as the inlet
    const sym = topo.symbols.get(symId)!
    const p1 = (sym as unknown as { ports?: { name: string; x: number; y: number }[] }).ports?.find((p) => p.name === 'P1')
    if (p1) {
      const w = toWorld(p1, pipeY)
      const sorted = [...ends].sort((a, b) => a.near.distanceTo(w) - b.near.distanceTo(w))
      return { ends: sorted, basis: 'no flow direction from a manifold — drawing port P1 taken as inlet (ASSUMPTION)' }
    }
    return { ends, basis: 'no flow direction and no port names — order as drawn (UNVERIFIED)' }
  }

  const portWorld = (matrix: Matrix4, q: Quaternion, p: Port) => ({ world: v3(p.pos).applyMatrix4(matrix), normal: v3(p.normal).applyQuaternion(q).normalize() })

  // ---- components (tanks last: their body is placed clear of everything else) ------------------
  const symbols = [...topo.symbols.values()]
  const isTank = (id: string) => placementManifest(comps.get(id)!)?.mounting.kind === 'TANK_ON_DECK'
  symbols.sort((a, b) => Number(isTank(a.id)) - Number(isTank(b.id)))

  for (const sym of symbols) {
    const rec = comps.get(sym.id)!
    const centre = toWorld(sym, pipeY)
    const r = (sym.rotationDeg * Math.PI) / 180
    const symDir = new Vector3(Math.cos(r), 0, Math.sin(r))
    const { ends, basis } = orderByFlow(sym.id, endsOf(sym.id))
    const m = placementManifest(rec)
    const q = new Quaternion()
    const pos = centre.clone()
    const ports: PortLink[] = []
    const hiddenNodes: string[] = []
    let runDir = symDir.clone()
    if (ends.length >= 2) {
      // inlet pipe points into the body, outlet pipe points into it from the other side
      runDir = ends[0].dirIn.clone().sub(ends[1].dirIn).setY(0)
      if (runDir.lengthSq() < 1e-8) runDir = ends[1].near.clone().sub(ends[0].near).setY(0)
      runDir.normalize()
    } else if (ends.length === 1) runDir = ends[0].dirIn.clone() // from the pipe into the component

    // Angle bodies turn the flow 90° anyway (vertical inlet): where the two drawn pipes meet at a
    // corner, the outlet faces along the outlet pipe and the inlet stands over the corner point.
    let corner = false
    if (m?.mounting.kind === 'ANGLE' && ends.length >= 2 && Math.abs(ends[0].dirIn.dot(ends[1].dirIn)) < 0.5) {
      corner = true
      runDir = ends[1].dirIn.clone().negate()
      const a0 = ends[0].near, d0 = ends[0].dirIn, a1 = ends[1].near, d1 = ends[1].dirIn
      const den = d0.x * d1.z - d0.z * d1.x
      const t = ((a1.x - a0.x) * d1.z - (a1.z - a0.z) * d1.x) / den
      const X = a0.clone().addScaledVector(d0, t).setY(pipeY)
      maxSnap = Math.max(maxSnap, X.distanceTo(centre))
      centre.copy(X); pos.copy(X)
    }
    // Inline / angle bodies sit on the centre-line through their two drawn pipe ends (the symbol
    // centre is a few mm off it in the drawing); the shift is recorded.
    if (!corner && m && (m.mounting.kind === 'INLINE' || m.mounting.kind === 'ANGLE') && ends.length >= 2) {
      const a = ends[0].near, d = runDir.clone()
      if (d.lengthSq() > 1e-8) {
        const onLine = a.clone().addScaledVector(d, centre.clone().sub(a).dot(d)).setY(pipeY)
        const shift = onLine.distanceTo(centre)
        if (shift > 1e-4) { centre.copy(onLine); pos.copy(onLine); maxSnap = Math.max(maxSnap, shift) }
      }
    }
    let matrix = new Matrix4()
    const k = m ? (m.sizeToLine ? componentScale(m) : m.displayScale ?? 1) : 1
    const K = new Vector3(k, k, k)
    if (!m) {
      // unidentified item (e.g. tank / vent GLB drawn inline as "Valve"): neutral placeholder, pipe passes its centre
      for (const e of ends) { tails.set(tailKey(sym.id, e.edge.id), { kind: 'centre', point: centre.clone() }); ports.push({ role: 'pass-through', edgeId: e.edge.id, otherNodeId: e.other, world: null, normal: null }) }
      matrix.compose(pos, q, new Vector3(1, 1, 1))
    } else if (m.mounting.kind === 'INLINE') {
      const mt = m.mounting
      // body orientation as before (symmetric bodies): run aligned with the drawn symbol direction
      const bodyDir = runDir.clone()
      if (bodyDir.dot(symDir) < 0) bodyDir.negate()
      q.copy(basisRotation(v3(mt.flowAxis), v3(mt.upAxis), bodyDir, UP))
      pos.sub(v3(mt.centre).multiplyScalar(k).applyQuaternion(q))
      matrix.compose(pos, q, K)
      // SLEEVE: plain pipe ends go in to the pipe-stop (centre ± gap/2); others: the end faces
      const half = mt.spec.end === 'SLEEVE' ? L.sleeveEndGapM / 2 / k : mt.halfLength
      const faces = [1, -1].map((s) => portWorld(matrix, q, { pos: v3(mt.centre).addScaledVector(v3(mt.flowAxis), s * half).toArray() as Vec3, normal: v3(mt.flowAxis).multiplyScalar(s).toArray() as Vec3, spec: mt.spec }))
      ends.forEach((e, i) => {
        // the face on the side the pipe comes from
        const f = faces.reduce((a, b) => (a.world.distanceTo(e.near) <= b.world.distanceTo(e.near) ? a : b))
        tails.set(tailKey(sym.id, e.edge.id), { kind: 'port', port: f.world.clone(), body: centre.clone(), reach: mt.halfLength * k })
        const role: PortRole = ends.length === 2 && basis.startsWith('flow') ? (i === 0 ? 'inlet' : 'outlet') : i === 0 ? 'end-a' : 'end-b'
        ports.push({ role, edgeId: e.edge.id, otherNodeId: e.other, world: f.world, normal: f.normal, spec: scaled(mt.spec, k) })
      })
      if (k !== 1) adjustments.push({ kind: 'LINE_SIZE_SCALE', ids: [sym.id], detail: `${sym.id} (${rec.glbId}) scaled ×${k.toFixed(3)} so its ${mt.spec.end === 'SLEEVE' ? 'sleeve bore fits the pipe OD' : needsReducer(mt.spec.boreR === null ? null : mt.spec.boreR * k) ? `size matches the other valves (${L.valveEnvelopeM} m envelope); bore Ø${Math.round(mt.spec.boreR! * k * 2000)} joined to the line by reducers` : 'port bore equals the line bore'} (${L.nominal}).` })
    } else if (m.mounting.kind === 'ANGLE') {
      const { inlet, outlet } = m.mounting
      // outlet faces downstream (runDir), stem up. The body stands on a riser: the inlet face is
      // ANGLE_RISE above the line centre (a DN150 elbow + flange do not fit under a body whose
      // outlet sits on the line).
      q.copy(basisRotation(v3(outlet.normal), UP, runDir, UP))
      const span = (outlet.pos[0] - inlet.pos[0]) * k
      const rise = ANGLE_RISE + reducerRun(inlet.spec.boreR === null ? null : inlet.spec.boreR * k)
      const outOff = corner ? span : span / 2 // outlet port ahead of the symbol centre along runDir
      const minRun = 0.3 + reducerRun(outlet.spec.boreR === null ? null : outlet.spec.boreR * k)
      /** Straight length of a drawn pipe from the symbol centre along `dir` (until it turns). */
      const straightFrom = (e: EndInfo, dir: Vector3) => {
        const seq = e.atStart ? e.edge.points : [...e.edge.points].reverse()
        let far = 0
        for (const dp of seq) {
          const rel = toWorld(dp, pipeY).sub(centre)
          const along = rel.dot(dir)
          if (rel.clone().addScaledVector(dir, -along).length() > 0.03) break
          far = Math.max(far, along)
        }
        return far
      }
      // The outlet needs minRun of straight pipe (flange, reducer, elbow) before it drops back to the
      // line. Where the drawn outlet pipe turns sooner, the body moves back along its own inlet line
      // by the shortfall (straight runs only; recorded).
      let outStraight = ends[1] ? straightFrom(ends[1], runDir) - outOff : Infinity
      if (!corner && ends[0] && outStraight < minRun + 0.05) {
        const shift = minRun + 0.05 - outStraight
        const inStraight = straightFrom(ends[0], runDir.clone().negate()) - span / 2
        if (inStraight >= shift + 0.35) {
          centre.addScaledVector(runDir, -shift)
          outStraight += shift
          adjustments.push({ kind: 'ANGLE_SHIFT_FOR_JOINT', ids: [sym.id], detail: `${sym.id} (${rec.glbId}) moved ${(shift * 1000).toFixed(0)} mm back along its inlet line: the drawn outlet pipe turns ${((outStraight - shift) * 1000).toFixed(0)} mm after the outlet face, ${(minRun * 1000).toFixed(0)} mm is needed for the flange${reducerRun(outlet.spec.boreR === null ? null : outlet.spec.boreR * k) ? ', reducer' : ''} and elbow.` })
        }
      }
      // straight run: body centred on the symbol; corner: inlet over the corner point
      pos.copy(centre).addScaledVector(runDir, (corner ? 0 : -span / 2) - inlet.pos[0] * k).setY(pipeY + rise - inlet.pos[1] * k)
      matrix.compose(pos, q, K)
      const pin = portWorld(matrix, q, inlet), pout = portWorld(matrix, q, outlet)
      // The raised outlet pipe drops back to the line only where the drop leg is clear of every other
      // drawn pipe (it passes over a pipe crossing close to the valve instead of dropping onto it).
      let outRun = minRun
      if (ends[1]) {
        const own = new Set(ends.map((e) => e.edge.id))
        const legClear = (t: number) => {
          const P = pout.world.clone().addScaledVector(runDir, t)
          const A = P.clone().setY(pipeY).toArray(), B = P.toArray()
          return rawSegs.every((sg) => own.has(sg.edgeId) || segmentSegmentDistance(A, B, sg.a, sg.b) >= 2 * radius + 0.05)
        }
        let t = outRun
        while (t < outStraight - 0.05 && !legClear(t)) t += 0.05
        if (t > outRun && t < outStraight - 0.05) { adjustments.push({ kind: 'ANGLE_OUTLET_OVERPASS', ids: [sym.id], detail: `${sym.id}: raised outlet pipe runs ${t.toFixed(2)} m before dropping to the line (passes over a pipe crossing near the valve).` }); outRun = t }
      }
      if (ends[0]) {
        tails.set(tailKey(sym.id, ends[0].edge.id), { kind: 'riseInto', port: pin.world.clone(), body: centre.clone() })
        ports.push({ role: 'inlet', edgeId: ends[0].edge.id, otherNodeId: ends[0].other, world: pin.world, normal: pin.normal, spec: scaled(inlet.spec, k) })
        adjustments.push({ kind: 'ANGLE_RISER', ids: [sym.id, ends[0].edge.id], detail: `${sym.id} (${rec.glbId}) angle body ×${k.toFixed(3)} on a ${rise.toFixed(2)} m riser: pipe ${ends[0].edge.pipeId} rises vertically into the bottom inlet; the outlet pipe leaves horizontally and drops back to the line. Inlet side: ${basis}.` })
      }
      if (ends[1]) {
        tails.set(tailKey(sym.id, ends[1].edge.id), { kind: 'dropToPort', port: pout.world.clone(), run: outRun, body: centre.clone() })
        ports.push({ role: 'outlet', edgeId: ends[1].edge.id, otherNodeId: ends[1].other, world: pout.world, normal: pout.normal, spec: scaled(outlet.spec, k) })
      }
      for (const e of ends.slice(2)) ports.push({ role: 'pass-through', edgeId: e.edge.id, otherNodeId: e.other, world: null, normal: null })
    } else if (m.mounting.kind === 'ON_PIPE_END') {
      const mt = m.mounting
      if (mt.faceAxis) q.copy(basisRotation(v3(mt.faceAxis), UP, runDir, UP))
      const top = centre.clone().setY(pipeY + mt.stubM)
      pos.copy(top).sub(v3(mt.port.pos).multiplyScalar(k).applyQuaternion(q))
      matrix.compose(pos, q, K)
      const p = portWorld(matrix, q, mt.port)
      ends.forEach((e, i) => {
        if (i === 0) {
          tails.set(tailKey(sym.id, e.edge.id), { kind: 'riser', base: centre.clone(), top: p.world.clone() })
          ports.push({ role: 'port', edgeId: e.edge.id, otherNodeId: e.other, world: p.world, normal: p.normal, spec: scaled(mt.port.spec, k) })
        } else {
          tails.set(tailKey(sym.id, e.edge.id), { kind: 'centre', point: centre.clone() })
          ports.push({ role: 'pass-through', edgeId: e.edge.id, otherNodeId: e.other, world: null, normal: null })
        }
      })
      adjustments.push({ kind: 'INSTRUMENT_STUB', ids: [sym.id], detail: `${sym.id} (${rec.glbId}) sits on a ${(mt.stubM * 1000).toFixed(0)} mm vertical stub from the pipe end (stub length ASSUMPTION; drawing has no elevation).` })
    } else if (m.mounting.kind === 'TANK_ON_DECK') {
      const nozzles = m.mounting.nozzles
      // One drawn pipe: it continues to nozzle A. Two drawn pipes (the line passes the tank symbol):
      // they meet at a tee on the drawn line and a branch pipe runs from the tee to nozzle A.
      let starts: TankStart[]
      let tee: Vector3 | null = null
      const branchId = `branch:${sym.id}`
      if (ends.length >= 2) {
        tee = ends[0].near.clone().add(ends[1].near).multiplyScalar(0.5).setY(pipeY)
        const line = ends[1].near.clone().sub(ends[0].near).setY(0).normalize()
        const n = new Vector3(-line.z, 0, line.x)
        starts = [{ key: branchId, P0: tee, dirs: [n, n.clone().negate()], minLeave: 0.3 }]
      } else if (ends.length === 1) {
        const n = new Vector3(-ends[0].dirIn.z, 0, ends[0].dirIn.x)
        starts = [{ key: ends[0].edge.id, P0: ends[0].near.clone().setY(pipeY), dirs: [ends[0].dirIn, n, n.clone().negate()], minLeave: 0 }]
      } else starts = []
      const placed = placeTank(sym.id, starts, ends.map((e) => e.edge.id), nozzles, m.nativeBox)
      q.copy(placed.q)
      pos.copy(placed.pos)
      matrix = placed.matrix
      const pA = portWorld(matrix, q, nozzles[0].port)
      if (tee) {
        for (const e of ends.slice(0, 2)) {
          tails.set(tailKey(sym.id, e.edge.id), { kind: 'port', port: tee.clone(), body: tee.clone() })
          ports.push({ role: 'tee', edgeId: e.edge.id, otherNodeId: e.other, world: tee.clone(), normal: null })
        }
        const route = placed.paths.get(branchId) ?? [pA.world.clone().setY(pipeY), pA.world.clone()]
        const e0 = ends[0].edge
        branchPipes.push({ edgeId: branchId, pipeId: `${sym.id} branch`, lineNo: e0.lineNo, points: [tee.clone(), ...route], radius, ownerComponentId: sym.id, joins: ends.slice(0, 2).map((e) => e.edge.id) })
        ports.push({ role: 'nozzle-A', edgeId: branchId, otherNodeId: `tee@${sym.id}`, world: pA.world, normal: pA.normal, spec: nozzles[0].port.spec })
        for (const e of ends.slice(2)) ports.push({ role: 'pass-through', edgeId: e.edge.id, otherNodeId: e.other, world: null, normal: null })
      } else if (ends[0]) {
        const route = placed.paths.get(ends[0].edge.id)
        tails.set(tailKey(sym.id, ends[0].edge.id), route ? { kind: 'path', points: route } : { kind: 'underThenUp', port: pA.world.clone() })
        ports.push({ role: 'nozzle-A', edgeId: ends[0].edge.id, otherNodeId: ends[0].other, world: pA.world, normal: pA.normal, spec: nozzles[0].port.spec })
      }
      hiddenNodes.push(...nozzles[0].blindNodes)
      adjustments.push({ kind: 'TANK_ON_DECK', ids: [sym.id], detail: placed.clear
        ? `${sym.id} stands on deck, nozzle A ${placed.offset.toFixed(1)} m from the drawn connection point (clear deck area for the 6.6 × 3 m body). ${tee ? 'The drawn line passes the tank symbol: a tee on the line feeds a branch pipe' : 'The drawn pipe continues'} orthogonally into Bottom_Outlet_A (nozzle assignment ASSUMPTION: the drawing names no nozzle).`
        : `${sym.id}: NO clear deck position within 20 m — placed at the drawn point; overlaps are reported by the collision screen.` })
    }
    const obb = m ? obbFromNative(matrix, m.nativeBox) : { c: centre.toArray() as Vec3, h: [0.12, 0.12, 0.12] as Vec3, u: [[1, 0, 0], [0, 1, 0], [0, 0, 1]] as [Vec3, Vec3, Vec3] }
    components.set(sym.id, { id: sym.id, rec, matrix, position: pos, quaternion: q, scale: k, runDir, obb, ports, hiddenNodes, flowBasis: basis })
  }

  /**
   * Tank on deck. The 6.6 × 3 m body does not fit at most drawn tank symbols (3 mm / unit), so a clear
   * deck position is searched outward from the drawn connection point. Each connection pipe leaves
   * the drawn pipe end orthogonally, reaches an entry point beside the tank and runs under the shell
   * (between the saddles, along native z) to below its bottom nozzle, then rises into it.
   * Every new segment is checked against components, other pipes and earlier tank routes.
   */
  function placeTank(id: string, starts: TankStart[], attachedEdges: string[], nozzles: { port: Port }[], box: { min: Vec3; max: Vec3 }) {
    const attached = new Set(attachedEdges)
    const others = [...components.values()].filter((c) => c.obb)
    const segs = rawSegs.filter((sg) => !attached.has(sg.edgeId))
    const st0 = starts[0]
    const d0 = st0 ? st0.dirs[0].clone() : new Vector3(0, 0, 1)
    const n0 = new Vector3(-d0.z, 0, d0.x)
    const S0 = st0 ? st0.P0.clone() : new Vector3()
    const halfZ = Math.max(Math.abs(box.min[2]), Math.abs(box.max[2]))
    /** A tank body must not close off deck space: keep a walkway (body Ø 0.48 m + margins) to pipes and items. */
    let WALKWAY = 0.9
    const reachR = Math.hypot(box.max[0] - box.min[0], box.max[2] - box.min[2]) / 2 + 0.6
    const offsets: [number, number][] = []
    for (let a = -20; a <= 20.001; a += 0.5) for (let b = -20; b <= 20.001; b += 0.5) if (Math.hypot(a, b) <= 20.001) offsets.push([a, b])
    offsets.sort((p, q2) => Math.hypot(p[0], p[1]) - Math.hypot(q2[0], q2[1]))
    const near2 = (sg: { a: number[]; b: number[] }, cx: number, cz: number, R: number) => {
      const ax = sg.a[0], az = sg.a[2], dx = sg.b[0] - ax, dz = sg.b[2] - az
      const L2 = dx * dx + dz * dz
      const t = L2 > 0 ? Math.max(0, Math.min(1, ((cx - ax) * dx + (cz - az) * dz) / L2)) : 0
      return Math.hypot(cx - ax - t * dx, cz - az - t * dz) < R
    }
    // first leg leaves the drawn pipe end (may be near other pipes); later legs keep a walkway to other
    // pipes so a connection pipe never forms unwalkable strips alongside existing lines
    // Coarse prefilter (performance only): cells closer than the required gap to a non-attached pipe.
    // The exact checks below still decide; the grid only rejects legs early.
    const G = 0.1
    const gx0 = Math.min(...segs.map((sg) => Math.min(sg.a[0], sg.b[0]))) - 30, gz0 = Math.min(...segs.map((sg) => Math.min(sg.a[2], sg.b[2]))) - 30
    const gnx = Math.ceil((Math.max(...segs.map((sg) => Math.max(sg.a[0], sg.b[0]))) + 30 - gx0) / G)
    const gnz = Math.ceil((Math.max(...segs.map((sg) => Math.max(sg.a[2], sg.b[2]))) + 30 - gz0) / G)
    const gridFor = (gap: number) => {
      const g = new Uint8Array(gnx * gnz)
      const inf = gap - G * 0.75
      for (const sg of segs) {
        const i0 = Math.max(0, Math.floor((Math.min(sg.a[0], sg.b[0]) - inf - gx0) / G)), i1 = Math.min(gnx - 1, Math.ceil((Math.max(sg.a[0], sg.b[0]) + inf - gx0) / G))
        const k0 = Math.max(0, Math.floor((Math.min(sg.a[2], sg.b[2]) - inf - gz0) / G)), k1 = Math.min(gnz - 1, Math.ceil((Math.max(sg.a[2], sg.b[2]) + inf - gz0) / G))
        for (let k = k0; k <= k1; k++) for (let i = i0; i <= i1; i++) {
          const x = gx0 + (i + 0.5) * G, z = gz0 + (k + 0.5) * G
          if (near2(sg, x, z, inf)) g[k * gnx + i] = 1
        }
      }
      return g
    }
    const gridFirst = gridFor(2 * radius + 0.1), gridLater = gridFor(2 * radius + 0.8)
    const legBlocked = (a: Vector3, b: Vector3, g: Uint8Array) => {
      const L = Math.hypot(b.x - a.x, b.z - a.z), n = Math.max(1, Math.ceil(L / (G * 0.5)))
      for (let j = 0; j <= n; j++) {
        const x = a.x + ((b.x - a.x) * j) / n, z = a.z + ((b.z - a.z) * j) / n
        const i = Math.floor((x - gx0) / G), k = Math.floor((z - gz0) / G)
        if (i >= 0 && k >= 0 && i < gnx && k < gnz && g[k * gnx + i]) return true
      }
      return false
    }
    const segClear = (a: Vector3, b: Vector3, tank: OBB, extra: [Vector3, Vector3][], first: boolean, cross: Vector3[] | null) => {
      if (!cross && legBlocked(a, b, first ? gridFirst : gridLater)) return false
      const A = a.toArray(), B = b.toArray()
      const pipeGap = first ? 2 * radius + 0.1 : 2 * radius + 0.8
      if (segmentObbDistance(A, B, tank) < radius + 0.05) return false
      const mx = (a.x + b.x) / 2, mz = (a.z + b.z) / 2, R = a.distanceTo(b) / 2 + 1.5
      for (const c of others) if (Math.hypot(c.obb!.c[0] - mx, c.obb!.c[2] - mz) < R + 4 && segmentObbDistance(A, B, c.obb!) < radius + 0.15) return false
      for (const sg of segs) {
        if (!near2(sg, mx, mz, R) || segmentSegmentDistance(A, B, sg.a, sg.b) >= pipeGap) continue
        const X = cross ? rightAngleCrossing(a, b, sg) : null
        if (!X) return false
        cross!.push(X)
      }
      for (const [p, r2] of [...tankRoutes, ...extra]) if (segmentSegmentDistance(A, B, p.toArray(), r2.toArray()) < 2 * radius + 0.1) return false
      return true
    }
    /** A crossing that can take a crossover hop: near-perpendicular, away from both segments' ends. */
    const rightAngleCrossing = (a: Vector3, b: Vector3, sg: { a: number[]; b: number[] }) => {
      const d1x = b.x - a.x, d1z = b.z - a.z, d2x = sg.b[0] - sg.a[0], d2z = sg.b[2] - sg.a[2]
      const L1 = Math.hypot(d1x, d1z), L2 = Math.hypot(d2x, d2z)
      if (L1 < 1e-6 || L2 < 1e-6 || Math.abs((d1x * d2x + d1z * d2z) / (L1 * L2)) > 0.17) return null
      const den = d1x * d2z - d1z * d2x
      const t = ((sg.a[0] - a.x) * d2z - (sg.a[2] - a.z) * d2x) / den
      const u = ((sg.a[0] - a.x) * d1z - (sg.a[2] - a.z) * d1x) / den
      if (t * L1 < 0.45 || (1 - t) * L1 < 0.45 || u * L2 < 0.45 || (1 - u) * L2 < 0.45) return null
      return new Vector3(a.x + d1x * t, pipeY, a.z + d1z * t)
    }
    /** Insert crossover hops (same geometry as the drawing's crossovers) into a leg list. */
    const withHops = (path: Vector3[], crossings: Vector3[]) => {
      const out: Vector3[] = [path[0]]
      for (let k = 1; k < path.length; k++) {
        const a = path[k - 1], b = path[k]
        const d = b.clone().sub(a).setY(0)
        const L = d.length()
        if (L > 1e-6) {
          d.normalize()
          const onLeg = crossings.filter((X) => Math.abs(a.y - pipeY) < 1e-6 && Math.abs(b.y - pipeY) < 1e-6 && X.clone().sub(a).setY(0).cross(d).length() < 1e-3)
            .map((X) => ({ X, t: X.clone().sub(a).dot(d) })).filter((c) => c.t > 0 && c.t < L).sort((p1, p2) => p1.t - p2.t)
          const lift = SIM.layout.crossoverLiftM
          for (const { X } of onLeg) out.push(X.clone().addScaledVector(d, -0.35), X.clone().addScaledVector(d, -0.15).setY(pipeY + lift), X.clone().addScaledVector(d, 0.15).setY(pipeY + lift), X.clone().addScaledVector(d, 0.35))
        }
        out.push(b)
      }
      return out
    }
    // Fast reject (performance only): summed-area table of deck cells within the walkway distance of a
    // pipe or another component. A footprint rectangle that contains a blocked cell is rejected without
    // the exact OBB tests; everything that passes is still checked exactly.
    const satCache = new Map<number, Float64Array>()
    const satFor = (w: number) => {
      const hit = satCache.get(w)
      if (hit) return hit
      const occ = new Uint8Array(gnx * gnz)
      const mark = (i0: number, i1: number, k0: number, k1: number, test: (x: number, z: number) => boolean) => {
        for (let k = Math.max(0, k0); k <= Math.min(gnz - 1, k1); k++) for (let i = Math.max(0, i0); i <= Math.min(gnx - 1, i1); i++) {
          if (occ[k * gnx + i]) continue
          if (test(gx0 + (i + 0.5) * G, gz0 + (k + 0.5) * G)) occ[k * gnx + i] = 1
        }
      }
      const inf = radius + w - G // conservative: only cells surely inside the forbidden band
      for (const sg of segs) mark(Math.floor((Math.min(sg.a[0], sg.b[0]) - inf - gx0) / G), Math.ceil((Math.max(sg.a[0], sg.b[0]) + inf - gx0) / G),
        Math.floor((Math.min(sg.a[2], sg.b[2]) - inf - gz0) / G), Math.ceil((Math.max(sg.a[2], sg.b[2]) + inf - gz0) / G), (x, z) => near2(sg, x, z, inf))
      const sat = new Float64Array((gnx + 1) * (gnz + 1))
      for (let k = 0; k < gnz; k++) {
        let row = 0
        for (let i = 0; i < gnx; i++) { row += occ[k * gnx + i]; sat[(k + 1) * (gnx + 1) + i + 1] = sat[k * (gnx + 1) + i + 1] + row }
      }
      satCache.set(w, sat)
      return sat
    }
    const footprintBlocked = (obb: OBB, w: number) => {
      // only for footprints aligned with the deck grid (tank axes follow the drawn pipes)
      const ux = obb.u[0], uz = obb.u[2]
      if (Math.max(Math.abs(ux[0]), Math.abs(ux[2])) < 0.9995) return false
      const ex = Math.abs(ux[0]) * obb.h[0] + Math.abs(uz[0]) * obb.h[2] - 0.05
      const ez = Math.abs(ux[2]) * obb.h[0] + Math.abs(uz[2]) * obb.h[2] - 0.05
      const i0 = Math.max(0, Math.floor((obb.c[0] - ex - gx0) / G)), i1 = Math.min(gnx, Math.ceil((obb.c[0] + ex - gx0) / G))
      const k0 = Math.max(0, Math.floor((obb.c[2] - ez - gz0) / G)), k1 = Math.min(gnz, Math.ceil((obb.c[2] + ez - gz0) / G))
      const sat = satFor(w), W = gnx + 1
      // cells fully inside the (shrunk) footprint
      const a0 = i0 + 1, a1 = i1 - 1, b0 = k0 + 1, b1 = k1 - 1
      if (a1 <= a0 || b1 <= b0) return false
      return sat[b1 * W + a1] - sat[b0 * W + a1] - sat[b1 * W + a0] + sat[b0 * W + a0] > 0
    }
    const passes = [{ walkway: 0.9, crossing: false, maxR: 12 }, { walkway: 0.65, crossing: false, maxR: 12 }, { walkway: 0.9, crossing: true, maxR: 20 }, { walkway: 0.65, crossing: true, maxR: 20 }]
    for (const { walkway, crossing, maxR } of passes) for (const [oa, ob] of offsets) {
      if (Math.hypot(oa, ob) > maxR) break
      WALKWAY = walkway
      for (const xAxis of [n0, n0.clone().negate(), d0, d0.clone().negate()]) {
        const q = basisRotation(new Vector3(1, 0, 0), UP, xAxis, UP)
        const zW = new Vector3(0, 0, 1).applyQuaternion(q)
        const NA = S0.clone().addScaledVector(d0, oa).addScaledVector(n0, ob).setY(0)
        const pos = NA.sub(v3(nozzles[0].port.pos).setY(0).applyQuaternion(q))
        const matrix = new Matrix4().compose(pos, q, new Vector3(1, 1, 1))
        const obb = obbFromNative(matrix, box)
        if (footprintBlocked(obb, WALKWAY)) continue
        let ok = true
        for (const c of others) {
          if (Math.hypot(c.obb!.c[0] - obb.c[0], c.obb!.c[2] - obb.c[2]) > reachR + 3) continue
          if (obbSAT(obb, c.obb!).penetration > 1e-4 || obbDistance(obb, c.obb!).d < WALKWAY) { ok = false; break }
        }
        if (ok) for (const sg of segs) if (near2(sg, obb.c[0], obb.c[2], reachR + WALKWAY) && segmentObbDistance(sg.a, sg.b, obb) < radius + WALKWAY) { ok = false; break }
        if (ok) for (const [p, r2] of tankRoutes) if (segmentObbDistance(p.toArray(), r2.toArray(), obb) < radius + WALKWAY) { ok = false; break }
        if (!ok) continue
        const paths = new Map<string, Vector3[]>()
        const extra: [Vector3, Vector3][] = []
        let nCross = 0
        for (let i = 0; i < starts.length && ok; i++) {
          const st = starts[i]
          const N = v3(nozzles[i].port.pos).applyMatrix4(matrix)
          const below = N.clone().setY(pipeY)
          let found: Vector3[] | null = null
          for (const side of [-1, 1]) {
            const E = below.clone().addScaledVector(zW, side * (halfZ + 0.4))
            const v = E.clone().sub(st.P0).setY(0)
            for (const d of st.dirs) {
              const along = v.dot(d)
              if (along < st.minLeave - 1e-3) continue
              const K = st.P0.clone().addScaledVector(d, along)
              const path = [st.P0, K, E].filter((p, k, arr) => k === 0 || p.distanceTo(arr[k - 1]) > 1e-3)
              let good = true
              const crossings: Vector3[] = []
              for (let k = 1; k < path.length && good; k++) good = segClear(path[k - 1], path[k], obb, extra, k === 1, crossing ? crossings : null)
              if (good && crossings.length <= 3) { found = [...withHops(path, crossings).slice(1), below, N]; nCross += crossings.length; break }
            }
            if (found) break
          }
          if (!found) { ok = false; break }
          paths.set(st.key, found)
          const full = [st.P0, ...found]
          for (let k = 1; k < full.length; k++) extra.push([full[k - 1], full[k]])
        }
        if (!ok) continue
        tankRoutes.push(...extra)
        if (nCross) adjustments.push({ kind: 'TANK_ROUTE_CROSSOVER', ids: [id], detail: `${id}: the connection pipe crosses ${nCross} drawn line(s) with a ${SIM.layout.crossoverLiftM} m crossover hop (no crossing-free deck position within 12 m).` })
        if (walkway < 0.9) adjustments.push({ kind: 'TANK_NARROW_WALKWAY', ids: [id], detail: `${id}: only a ${walkway} m walkway could be kept around the tank body.` })
        return { q, pos, matrix, paths, offset: Math.hypot(oa, ob), clear: true }
      }
    }
    adjustments.push({ kind: 'TANK_NO_CLEAR_POSITION', ids: [id], detail: `${id}: no clear deck position found within 20 m of the drawn connection.` })
    const q = new Quaternion(), pos = S0.clone().setY(0)
    return { q, pos, matrix: new Matrix4().compose(pos, q, new Vector3(1, 1, 1)), paths: new Map<string, Vector3[]>(), offset: 0, clear: false }
  }

  // ---- pipes ----------------------------------------------------------------------------
  const hopPipes = new Map<string, DPoint[]>()
  for (const c of topo.crossings) hopPipes.set(c.pipeB, [...(hopPipes.get(c.pipeB) ?? []), c])
  const pipes: PipeRun[] = []

  /** Apply a tail to the END of a polyline (pts[last] is the component end). */
  const applyTail = (pts: Vector3[], tail: Tail): Vector3[] => {
    if (tail.kind === 'path') {
      const out = [...pts]
      for (const p of tail.points) if (out[out.length - 1].distanceTo(p) > 1e-4) out.push(p.clone())
      return out
    }
    if ((tail.kind === 'port' || tail.kind === 'fromBelow' || tail.kind === 'riseInto' || tail.kind === 'dropToPort') && pts.length > 2) {
      // drawn points inside the body (closer to the body centre than the port face, +50 mm) are
      // drawing jogs at the symbol — they are replaced by the straight run into the port
      const hd = (p: Vector3) => Math.hypot(p.x - tail.body.x, p.z - tail.body.z)
      const keep = Math.max(hd(tail.port), tail.kind === 'port' ? tail.reach ?? 0 : 0) + (tail.kind === 'fromBelow' ? tail.dropBefore : tail.kind === 'dropToPort' ? tail.run : 0) + 0.05
      while (pts.length > 2 && hd(pts[pts.length - 2]) < keep) pts = [...pts.slice(0, pts.length - 2), pts[pts.length - 1]]
    }
    const end = pts[pts.length - 1]
    let nbIdx = pts.length - 2
    while (nbIdx > 0 && pts[nbIdx].distanceTo(end) < 1e-6) nbIdx--
    const nb = pts[nbIdx]
    const dirOut = end.clone().sub(nb).setY(0)
    if (dirOut.lengthSq() < 1e-10) dirOut.set(1, 0, 0)
    dirOut.normalize()
    const head = pts.slice(0, nbIdx + 1)
    const onLine = (p: Vector3, back = 0) => {
      const along = p.clone().sub(nb).setY(0).dot(dirOut) - back
      return nb.clone().addScaledVector(dirOut, Math.max(0, along))
    }
    const push = (arr: Vector3[], p: Vector3) => { if (arr[arr.length - 1].distanceTo(p) > 1e-4) arr.push(p) }
    switch (tail.kind) {
      case 'port': push(head, tail.port.clone()); return head
      case 'centre': push(head, onLine(tail.point)); return head
      case 'fromBelow': {
        const A = onLine(tail.port, tail.dropBefore).setY(nb.y)
        push(head, A)
        push(head, A.clone().setY(tail.yLow))
        push(head, tail.port.clone().setY(tail.yLow))
        push(head, tail.port.clone())
        return head
      }
      case 'riseInto': {
        push(head, onLine(tail.port).setY(nb.y))
        push(head, tail.port.clone())
        return head
      }
      case 'dropToPort': {
        const A = onLine(tail.port, tail.run).setY(nb.y)
        push(head, A)
        push(head, A.clone().setY(tail.port.y))
        push(head, tail.port.clone())
        return head
      }
      case 'underThenUp': {
        const P = onLine(tail.port).setY(nb.y)
        push(head, P)
        push(head, tail.port.clone().setY(nb.y))
        push(head, tail.port.clone())
        return head
      }
      case 'riser': {
        // the stub stands exactly under the item's port (component was placed on the drawn end point)
        push(head, tail.top.clone().setY(nb.y))
        push(head, tail.top.clone())
        return head
      }
    }
  }

  for (const e of topo.edges.values()) {
    let pts = e.points.map((p) => toWorld(p, pipeY))
    for (const [end, nodeId] of [[1, e.b], [0, e.a]] as const) {
      const tail = tails.get(tailKey(nodeId, e.id))
      if (!tail) continue
      if (end === 1) pts = applyTail(pts, tail)
      else pts = applyTail([...pts].reverse(), tail).reverse()
    }
    // crossover hop
    const hops = hopPipes.get(e.pipeId) ?? []
    for (const h of hops) {
      const hw = toWorld(h, pipeY)
      const out: Vector3[] = [pts[0]]
      for (let i = 1; i < pts.length; i++) {
        const a = pts[i - 1], b = pts[i]
        if (Math.abs(a.y - pipeY) < 1e-6 && Math.abs(b.y - pipeY) < 1e-6) {
          const ab = b.clone().sub(a)
          const L = ab.length()
          const t = ab.dot(hw.clone().sub(a)) / (L * L)
          const dPerp = a.clone().addScaledVector(ab, t).distanceTo(hw)
          if (t > 0 && t < 1 && dPerp < 0.05 && L * t > 0.4 && L * (1 - t) > 0.4) {
            const d = ab.normalize()
            const lift = SIM.layout.crossoverLiftM
            out.push(hw.clone().addScaledVector(d, -0.35), hw.clone().addScaledVector(d, -0.15).setY(pipeY + lift), hw.clone().addScaledVector(d, 0.15).setY(pipeY + lift), hw.clone().addScaledVector(d, 0.35))
            adjustments.push({ kind: 'CROSSOVER_HOP', ids: [e.pipeId], detail: `${e.pipeId} lifted ${lift} m over the crossing pipe at drawing (${Math.round(h.x)}, ${Math.round(h.y)}).` })
          }
        }
        out.push(b)
      }
      pts = out
    }
    pipes.push({ edgeId: e.id, pipeId: e.pipeId, lineNo: e.lineNo, points: pts, radius })
  }

  pipes.push(...branchPipes)

  // ---- joints: hardware at every measured port (flange / studs / reducer / sleeve / cap) ---------
  const fittings: Fitting[] = []
  const mm = (m: number | null) => (m === null ? null : Math.round(m * 2000 * 10) / 10) // radius → diameter mm
  const jointAt = (c: PlacedComponent, pl: PortLink, endSegLen: number) => {
    const sp = pl.spec!, n = pl.normal!, at = pl.world!
    const ref = Math.abs(n.y) > 0.9 ? c.runDir.clone() : UP.clone()
    const up = ref.sub(n.clone().multiplyScalar(ref.dot(n))).normalize()
    const base = { componentId: c.id, edgeId: pl.edgeId }
    let trim = 0
    let joint = ''
    let pipeBoreR: number | null = lineBoreR
    let sizeOk = true
    let sizeNote = ''
    const reduce = sp.boreR !== null && sp.end !== 'SLEEVE' && needsReducer(sp.boreR)
    const rp = reduce ? sp.boreR! + L.wallM : radius
    if (sp.end === 'FLANGED' || sp.end === 'WAFER' || sp.end === 'LUG') {
      const std = sp.end !== 'FLANGED'
      const outerR = std ? L.flange.outerDiameterM / 2 : sp.faceR!
      const ratio = (outerR * 2) / L.flange.outerDiameterM
      const thickness = std ? L.flange.thicknessM : Math.min(0.04, Math.max(0.016, L.flange.thicknessM * ratio))
      let boltR = std ? L.flange.boltDiameterM / 2 : Math.min(0.014, Math.max(0.006, (L.flange.boltDiameterM / 2) * ratio))
      let boltCircleR = std ? L.flange.boltCircleDiameterM / 2 : outerR * (L.flange.boltCircleDiameterM / L.flange.outerDiameterM)
      if (!std) {
        // small (scaled-down) body flanges: nuts must clear the hub around the pipe and stay on the flange
        const hubMin = rp * 1.04 + 0.003
        if (boltCircleR - boltR * 1.73 < hubMin) {
          boltR = Math.max(0.004, Math.min(boltR, (outerR - hubMin) / 2.83))
          boltCircleR = Math.max(boltCircleR, hubMin + boltR * 1.73)
        }
      }
      const bolts = std ? L.flange.bolts : outerR >= 0.1 ? 8 : 4
      // WAFER / LUG: studs from both pipe flanges meet half-way through the body
      const other = c.ports.find((o) => o !== pl && o.world)
      const studFront = std && other?.world ? other.world.distanceTo(at) / 2 : thickness
      fittings.push({ kind: 'FLANGE', ...base, at: at.clone(), normal: n.clone(), up, outerR, thickness, pipeR: rp, hubR: Math.max(rp * 1.04, Math.min(rp * 1.22, boltCircleR - boltR * 1.73 - 0.003)), hubLen: thickness * 1.6 + 0.02, boltCircleR, bolts, boltR, studBack: thickness + boltR * 1.8 + 0.004, studFront, nutBothEnds: false })
      joint = std
        ? `${sp.end} · body clamped by ${L.nominal} PN16 weld-neck flange Ø${Math.round(outerR * 2000)}, ${bolts} × M${Math.round(boltR * 2000)} ${sp.end === 'WAFER' ? 'through-studs' : 'studs into the lugs'}`
        : `FLANGED · mating weld-neck flange Ø${Math.round(outerR * 2000)} (same as the body flange), ${bolts} studs`
    } else if (sp.end === 'SLEEVE') {
      joint = `SLEEVE · plain pipe end inserted to the pipe-stop (${(L.sleeveEndGapM * 1000).toFixed(0)} mm end gap); pipe OD ${mm(radius)} in sleeve bore ${mm(sp.boreR)}`
      pipeBoreR = null
      sizeOk = sp.boreR !== null && radius <= sp.boreR + 1e-6 && sp.boreR - radius <= 0.003
      sizeNote = sizeOk ? '' : `pipe OD ${mm(radius)} mm does not fit sleeve bore ${mm(sp.boreR)} mm`
    } else if (sp.end === 'SOCKET') {
      // nipple sized with the (display-scaled) gauge so it still fits the socket
      const nipLen = 0.08 * c.scale, capT = 0.014
      const b = at.clone().addScaledVector(n, nipLen)
      fittings.push({ kind: 'STUB', ...base, a: at.clone(), b, r: (L.instrumentNippleOdM / 2) * c.scale })
      fittings.push({ kind: 'CAP', ...base, at: b.clone().addScaledVector(n, capT / 2), normal: n.clone(), r: radius, thickness: capT })
      trim = nipLen + capT
      pipeBoreR = null
      joint = `SOCKET · pipe capped, ½" nipple (OD ${(L.instrumentNippleOdM * 1000).toFixed(1)} mm) into the gauge socket`
    }
    if (reduce) {
      const s1 = at.clone().addScaledVector(n, 0.06)
      fittings.push({ kind: 'STUB', ...base, a: at.clone(), b: s1, r: rp })
      fittings.push({ kind: 'REDUCER', ...base, a: s1, b: s1.clone().addScaledVector(n, L.reducerLengthM), rA: rp, rB: radius })
      trim = 0.06 + L.reducerLengthM
      pipeBoreR = sp.boreR
      joint += ` + concentric reducer Ø${mm(rp)} → Ø${mm(radius)} (${L.reducerLengthM * 1000} mm)`
    }
    if (sp.boreR !== null && pipeBoreR !== null && Math.abs(pipeBoreR - sp.boreR) > 0.03 * sp.boreR) { sizeOk = false; sizeNote = `bore ${mm(sp.boreR)} mm vs pipe ${mm(pipeBoreR)} mm` }
    if (trim > 0 && endSegLen < trim + 0.02) { sizeOk = false; sizeNote = `${(endSegLen * 1000).toFixed(0)} mm straight pipe at the port, ${(trim * 1000).toFixed(0)} mm needed for the joint` }
    return { trim, joint, portBoreMm: mm(sp.boreR), pipeBoreMm: mm(pipeBoreR), sizeOk, sizeNote }
  }

  // ---- connection check: every component port against the pipe end that serves it -------------
  const pipeByEdge = new Map(pipes.map((p) => [p.edgeId, p]))
  const connections: ConnectionCheck[] = []
  for (const c of components.values()) {
    for (const pl of c.ports) {
      const p = pipeByEdge.get(pl.edgeId)!
      const e = topo.edges.get(pl.edgeId)
      const base = { componentId: c.id, glbId: c.rec.glbId, role: pl.role, edgeId: pl.edgeId, lineNo: p.lineNo, otherNodeId: pl.otherNodeId }
      if (pl.role === 'tee' && pl.world) {
        const atS = e?.a === c.id
        const endPt = atS ? p.points[0] : p.points[p.points.length - 1]
        const gapMm = endPt.distanceTo(pl.world) * 1000
        const ok = gapMm <= CONNECTION_TOLERANCE.gapMm
        connections.push({ ...base, gapMm, angleDeg: null, status: ok ? 'OK' : 'FAIL', detail: `${p.pipeId} joins the tee on the drawn line (gap ${gapMm.toFixed(1)} mm); branch to nozzle A.` })
        continue
      }
      if (!pl.world || !pl.normal) {
        connections.push({ ...base, gapMm: null, angleDeg: null, status: 'UNVERIFIED', detail: c.rec.cls === 'unknownInline' || c.rec.cls === 'unknown' ? 'Unidentified item — no measured ports; pipe drawn through its centre.' : 'No measured port for this extra connection.' })
        continue
      }
      // which end of the pipe serves this port: the one at the port
      const atStart = p.points[0].distanceTo(pl.world) < p.points[p.points.length - 1].distanceTo(pl.world)
      const pts = atStart ? [...p.points].reverse() : p.points
      const end = pts[pts.length - 1]
      let k = pts.length - 2
      while (k > 0 && pts[k].distanceTo(end) < 1e-6) k--
      const into = end.clone().sub(pts[k]).normalize()
      const gapMm = end.distanceTo(pl.world) * 1000
      const angleDeg = (Math.acos(Math.max(-1, Math.min(1, into.dot(pl.normal.clone().negate())))) * 180) / Math.PI
      const geomOk = gapMm <= CONNECTION_TOLERANCE.gapMm && angleDeg <= CONNECTION_TOLERANCE.angleDeg
      const j = pl.spec ? jointAt(c, pl, end.distanceTo(pts[k])) : null
      if (j && j.trim > 0) { if (atStart) p.trimStart = Math.max(p.trimStart ?? 0, j.trim); else p.trimEnd = Math.max(p.trimEnd ?? 0, j.trim) }
      const ok = geomOk && (j?.sizeOk ?? true)
      const why = !geomOk ? `gap ${gapMm.toFixed(1)} mm, angle ${angleDeg.toFixed(2)}° (tolerance ${CONNECTION_TOLERANCE.gapMm} mm / ${CONNECTION_TOLERANCE.angleDeg}°)` : j?.sizeNote ?? ''
      connections.push({ ...base, gapMm, angleDeg, status: ok ? 'OK' : 'FAIL', joint: j?.joint, portBoreMm: j?.portBoreMm ?? null, pipeBoreMm: j?.pipeBoreMm ?? null,
        detail: ok ? `${pl.role} meets ${p.pipeId} (gap ${gapMm.toFixed(1)} mm, ${angleDeg.toFixed(2)}°${j?.portBoreMm ? `, bore Ø${j.portBoreMm}` : ''}).` : `${pl.role} ↔ ${p.pipeId}: ${why}.` })
    }
  }

  let bMinX = Infinity, bMaxX = -Infinity, bMinZ = Infinity, bMaxZ = -Infinity
  for (const p of pipes) for (const v of p.points) { bMinX = Math.min(bMinX, v.x); bMaxX = Math.max(bMaxX, v.x); bMinZ = Math.min(bMinZ, v.z); bMaxZ = Math.max(bMaxZ, v.z) }
  for (const c of components.values()) {
    if (!c.obb) continue
    const r = Math.hypot(...c.obb.h)
    bMinX = Math.min(bMinX, c.obb.c[0] - r); bMaxX = Math.max(bMaxX, c.obb.c[0] + r)
    bMinZ = Math.min(bMinZ, c.obb.c[2] - r); bMaxZ = Math.max(bMaxZ, c.obb.c[2] + r)
  }
  if (maxSnap > 0) adjustments.push({ kind: 'CENTRELINE_SNAP', ids: [], detail: `Inline/angle bodies placed on the centre-line through their drawn pipe ends; largest shift from the symbol centre ${(maxSnap * 1000).toFixed(1)} mm.` })
  return { scale: S, origin, toWorld, toDiagram, components, pipes, risers: [], connections, bounds: { minX: bMinX, maxX: bMaxX, minZ: bMinZ, maxZ: bMaxZ }, pipeY, adjustments, fittings, line: { outerR: radius, boreR: lineBoreR } }
}

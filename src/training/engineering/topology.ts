/**
 * Engineering topology derived from Diagram_json geometry.
 *
 * The file stores no port references (every pipe has startPort/endPort = null), so
 * connectivity is derived: a pipe end attaches to a symbol when it lies within
 * `symbolSnapUnits` of the symbol centre or a port, otherwise to another pipe when it lies on
 * that pipe (T-junction / end-to-end), otherwise it is an open end. Interior crossings of two
 * pipes are crossovers (no connection), matching the hop drawn on the source sheet.
 */
import { SIM } from '../config/simConfig'
import { ASSET_MANIFESTS } from '../config/assetCatalog'
import type { DiagramModel, DiagramSymbol, DPoint } from './diagram'

export type TNodeKind = 'symbol' | 'junction' | 'openEnd'

export interface TNode { id: string; kind: TNodeKind; x: number; y: number; symbolId?: string }
export interface TEdge { id: string; pipeId: string; lineNo: string; a: string; b: string; points: DPoint[]; length: number }
export interface Crossing { id: string; pipeA: string; pipeB: string; x: number; y: number }
export interface Issue { severity: 'error' | 'warning' | 'info'; code: string; message: string; ids: string[] }

export interface Topology {
  nodes: Map<string, TNode>
  edges: Map<string, TEdge>
  adjacency: Map<string, { edge: TEdge; other: string }[]>
  symbols: Map<string, DiagramSymbol>
  crossings: Crossing[]
  openEnds: TNode[]
  issues: Issue[]
}

const dist = (a: DPoint, b: DPoint) => Math.hypot(a.x - b.x, a.y - b.y)

function projectOnSegment(p: DPoint, a: DPoint, b: DPoint) {
  const dx = b.x - a.x, dy = b.y - a.y
  const L2 = dx * dx + dy * dy
  let t = L2 > 0 ? ((p.x - a.x) * dx + (p.y - a.y) * dy) / L2 : 0
  t = Math.max(0, Math.min(1, t))
  const q = { x: a.x + t * dx, y: a.y + t * dy }
  return { t, q, d: dist(p, q) }
}

function polylineLength(pts: DPoint[]) {
  let L = 0
  for (let i = 1; i < pts.length; i++) L += dist(pts[i - 1], pts[i])
  return L
}

/** Arc-length position of a point that lies on segment i at parameter t. */
function arcAt(pts: DPoint[], i: number, t: number) {
  let L = 0
  for (let k = 0; k < i; k++) L += dist(pts[k], pts[k + 1])
  return L + t * dist(pts[i], pts[i + 1])
}

function slicePolyline(pts: DPoint[], s0: number, s1: number): DPoint[] {
  const out: DPoint[] = []
  let acc = 0
  const at = (s: number) => {
    let a = 0
    for (let i = 0; i < pts.length - 1; i++) {
      const L = dist(pts[i], pts[i + 1])
      if (s <= a + L || i === pts.length - 2) {
        const t = L > 0 ? Math.max(0, Math.min(1, (s - a) / L)) : 0
        return { x: pts[i].x + (pts[i + 1].x - pts[i].x) * t, y: pts[i].y + (pts[i + 1].y - pts[i].y) * t }
      }
      a += L
    }
    return pts[pts.length - 1]
  }
  out.push(at(s0))
  for (let i = 1; i < pts.length - 1; i++) {
    acc = arcAt(pts, i, 0)
    if (acc > s0 + 1e-6 && acc < s1 - 1e-6) out.push(pts[i])
  }
  out.push(at(s1))
  // drop zero-length duplicates
  return out.filter((p, i) => i === 0 || dist(p, out[i - 1]) > 1e-6)
}

function segIntersect(a: DPoint, b: DPoint, c: DPoint, d: DPoint) {
  const r = { x: b.x - a.x, y: b.y - a.y }, s = { x: d.x - c.x, y: d.y - c.y }
  const den = r.x * s.y - r.y * s.x
  if (Math.abs(den) < 1e-9) return null
  const t = ((c.x - a.x) * s.y - (c.y - a.y) * s.x) / den
  const u = ((c.x - a.x) * r.y - (c.y - a.y) * r.x) / den
  if (t <= 0 || t >= 1 || u <= 0 || u >= 1) return null
  return { x: a.x + t * r.x, y: a.y + t * r.y }
}

export function buildTopology(model: DiagramModel): Topology {
  const snapPipe = SIM.layout.pipeEndSnapUnits
  const snapSym = SIM.layout.symbolSnapUnits
  const issues: Issue[] = []
  const symbols = new Map(model.symbols.map((s) => [s.id, s]))

  // ---- 1. classify each pipe end -------------------------------------------------------
  type EndAttach = { kind: 'symbol'; symbolId: string } | { kind: 'pipe'; pipeId: string; seg: number; t: number; q: DPoint } | { kind: 'open' }
  const endAttach = new Map<string, EndAttach>() // key `${pipeId}:S|E`
  const splits = new Map<string, { s: number; p: DPoint }[]>() // pipeId → split arc positions
  for (const p of model.pipes) splits.set(p.id, [])

  for (const p of model.pipes) {
    const ends: [string, DPoint][] = [['S', p.points[0]], ['E', p.points[p.points.length - 1]]]
    for (const [tag, pt] of ends) {
      // symbol first
      let best: { id: string; d: number } | null = null
      for (const s of model.symbols) {
        const d = Math.min(dist(pt, s), ...s.ports.map((q) => dist(pt, q)))
        if (d <= snapSym && (!best || d < best.d)) best = { id: s.id, d }
      }
      if (best) { endAttach.set(`${p.id}:${tag}`, { kind: 'symbol', symbolId: best.id }); continue }
      // other pipe
      let hit: { pipeId: string; seg: number; t: number; q: DPoint; d: number } | null = null
      for (const q of model.pipes) {
        if (q === p) continue
        for (let i = 0; i < q.points.length - 1; i++) {
          const pr = projectOnSegment(pt, q.points[i], q.points[i + 1])
          if (pr.d <= snapPipe && (!hit || pr.d < hit.d)) hit = { pipeId: q.id, seg: i, t: pr.t, q: pr.q, d: pr.d }
        }
      }
      if (hit) {
        endAttach.set(`${p.id}:${tag}`, { kind: 'pipe', ...hit })
        const q = model.pipes.find((x) => x.id === hit!.pipeId)!
        splits.get(q.id)!.push({ s: arcAt(q.points, hit.seg, hit.t), p: hit.q })
      } else endAttach.set(`${p.id}:${tag}`, { kind: 'open' })
    }
  }

  // ---- 2. junction clustering --------------------------------------------------------------
  const nodes = new Map<string, TNode>()
  const clusters: TNode[] = []
  const clusterAt = (p: DPoint): TNode => {
    for (const c of clusters) if (dist(c, p) <= snapPipe) return c
    const n: TNode = { id: `junction-${clusters.length + 1}`, kind: 'junction', x: p.x, y: p.y }
    clusters.push(n)
    nodes.set(n.id, n)
    return n
  }
  for (const s of model.symbols) nodes.set(s.id, { id: s.id, kind: 'symbol', x: s.x, y: s.y, symbolId: s.id })

  // ---- 3. split pipes into edges -------------------------------------------------------------
  const edges = new Map<string, TEdge>()
  for (const p of model.pipes) {
    const L = polylineLength(p.points)
    const cuts = [0, ...splits.get(p.id)!.map((x) => x.s).filter((s) => s > snapPipe && s < L - snapPipe), L].sort((a, b) => a - b)
    const uniq = cuts.filter((s, i) => i === 0 || s - cuts[i - 1] > 1)
    for (let k = 0; k < uniq.length - 1; k++) {
      const pts = slicePolyline(p.points, uniq[k], uniq[k + 1])
      const nodeFor = (isStart: boolean): string => {
        const pipeEnd = isStart ? k === 0 : k === uniq.length - 2
        const pt = isStart ? pts[0] : pts[pts.length - 1]
        if (pipeEnd) {
          const att = endAttach.get(`${p.id}:${isStart ? 'S' : 'E'}`)!
          if (att.kind === 'symbol') return att.symbolId
          if (att.kind === 'pipe') return clusterAt(att.q).id
        }
        return clusterAt(pt).id
      }
      const a = nodeFor(true), b = nodeFor(false)
      const id = uniq.length > 2 ? `${p.id}#${k + 1}` : p.id
      edges.set(id, { id, pipeId: p.id, lineNo: p.lineNo, a, b, points: pts, length: polylineLength(pts) })
    }
  }

  // ---- 4. open ends (degree-1 clusters) get stable ids: openEnd@<pipeId>:<S|E> ----------------
  const degree = new Map<string, TEdge[]>()
  for (const e of edges.values()) for (const n of [e.a, e.b]) degree.set(n, [...(degree.get(n) ?? []), e])
  const rename = new Map<string, string>()
  const openEnds: TNode[] = []
  for (const n of clusters) {
    const inc = degree.get(n.id) ?? []
    if (inc.length !== 1) continue
    const pipe = model.pipes.find((p) => p.id === inc[0].pipeId)!
    const tag = dist(pipe.points[0], n) < dist(pipe.points[pipe.points.length - 1], n) ? 'S' : 'E'
    rename.set(n.id, `openEnd@${pipe.id}:${tag}`)
  }
  for (const [oldId, newId] of rename) {
    const n = nodes.get(oldId)!
    nodes.delete(oldId)
    n.id = newId
    n.kind = 'openEnd'
    nodes.set(newId, n)
    openEnds.push(n)
  }
  for (const e of edges.values()) { e.a = rename.get(e.a) ?? e.a; e.b = rename.get(e.b) ?? e.b }
  const adjacency = new Map<string, { edge: TEdge; other: string }[]>()
  for (const n of nodes.keys()) adjacency.set(n, [])
  for (const e of edges.values()) {
    adjacency.get(e.a)!.push({ edge: e, other: e.b })
    adjacency.get(e.b)!.push({ edge: e, other: e.a })
  }

  // ---- 5. crossings --------------------------------------------------------------------------
  const crossings: Crossing[] = []
  const pipes = model.pipes
  for (let i = 0; i < pipes.length; i++) for (let j = i + 1; j < pipes.length; j++) {
    const A = pipes[i].points, B = pipes[j].points
    for (let a = 0; a < A.length - 1; a++) for (let b = 0; b < B.length - 1; b++) {
      const x = segIntersect(A[a], A[a + 1], B[b], B[b + 1])
      if (!x) continue
      const nearNode = [...nodes.values()].some((n) => dist(n, x) < snapSym)
      if (nearNode) continue
      crossings.push({ id: `crossing-${crossings.length + 1}`, pipeA: pipes[i].id, pipeB: pipes[j].id, ...x })
    }
  }

  // ---- 6. validation issues ------------------------------------------------------------------
  for (const s of model.symbols) {
    const deg = adjacency.get(s.id)!.length
    const m = ASSET_MANIFESTS[s.glbId]
    if (!m) issues.push({ severity: 'error', code: 'UNKNOWN_GLB_ID', message: `${s.id} ("${s.name}") has glb_id "${s.glbId}" — no GLB/manifest exists for it. Rendered as a marked placeholder; cannot be operated.`, ids: [s.id] })
    if (deg === 0) issues.push({ severity: 'error', code: 'SYMBOL_NOT_CONNECTED', message: `${s.id} (${s.glbId}) is not attached to any pipe.`, ids: [s.id] })
    if (m && s.name !== s.glbId) {
      const inlineNonValve = (m.category === 'tank' || m.category === 'vent') && deg >= 2
      issues.push({
        severity: inlineNonValve ? 'warning' : 'info',
        code: inlineNonValve ? 'NAME_GLB_MISMATCH_INLINE' : 'NAME_GLB_MISMATCH',
        message: inlineNonValve
          ? `${s.id} is named "${s.name}" but glb_id ${s.glbId} (${m.displayName}) sits inline between two pipes. The drawing intent is likely a valve; it cannot isolate the branch.`
          : `${s.id} is named "${s.name}" but glb_id is ${s.glbId}; glb_id is used for mapping.`,
        ids: [s.id],
      })
    }
  }
  const lineCount = new Map<string, string[]>()
  for (const p of model.pipes) lineCount.set(p.lineNo, [...(lineCount.get(p.lineNo) ?? []), p.id])
  for (const [line, ids] of lineCount) if (ids.length > 1) issues.push({ severity: 'info', code: 'DUPLICATE_LINE_NO', message: `lineNo ${line} is used by ${ids.length} pipes (${ids.join(', ')}); pipe ids are used as keys.`, ids })
  const dns = new Set(model.pipes.map((p) => p.diameter))
  issues.push({ severity: 'info', code: 'PIPE_SIZE_SOURCE', message: `Diagram_json pipe sizes: ${[...dns].join(', ')}. PDF p.02/03 gives HFO main FA101 150A and MGO main FB101 100A; Diagram_json values are rendered.`, ids: [] })
  for (const c of crossings) issues.push({ severity: 'info', code: 'CROSSOVER', message: `${c.pipeA} crosses ${c.pipeB} without a junction → rendered as a crossover hop.`, ids: [c.pipeA, c.pipeB] })
  for (const n of openEnds) issues.push({ severity: 'info', code: 'OPEN_END', message: `${n.id} at (${Math.round(n.x)}, ${Math.round(n.y)}) ends without a connection (manifold, outlet or off-sheet).`, ids: [n.id] })

  return { nodes, edges, adjacency, symbols, crossings, openEnds, issues }
}

/** Shortest path (by drawing length) between two nodes, never passing through `blocked` nodes. */
export function shortestPath(topo: Topology, from: string, to: string, blocked: (nodeId: string) => boolean) {
  const distM = new Map<string, number>([[from, 0]])
  const prev = new Map<string, { node: string; edge: TEdge }>()
  const open = new Set([from])
  while (open.size) {
    let cur = ''
    let best = Infinity
    for (const n of open) { const d = distM.get(n)!; if (d < best) { best = d; cur = n } }
    open.delete(cur)
    if (cur === to) break
    if (cur !== from && blocked(cur)) continue
    for (const { edge, other } of topo.adjacency.get(cur) ?? []) {
      const nd = best + edge.length
      if (nd < (distM.get(other) ?? Infinity)) { distM.set(other, nd); prev.set(other, { node: cur, edge }); open.add(other) }
    }
  }
  if (!prev.has(to) && from !== to) return null
  const nodesOut: string[] = [to]
  const edgesOut: TEdge[] = []
  let c = to
  while (c !== from) { const p = prev.get(c)!; edgesOut.unshift(p.edge); nodesOut.unshift(p.node); c = p.node }
  return { nodes: nodesOut, edges: edgesOut, length: distM.get(to)! }
}

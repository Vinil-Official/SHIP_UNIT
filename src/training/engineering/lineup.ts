/**
 * Valve lineup derived from Diagram_json topology for PDF p.05 steps 03–05:
 *   03 "Prepare the selected manifold … Confirm the unused connections are secured"
 *   04 "Verify the entire approved path, sectional valve status and isolation of unintended paths"
 *   05 "Confirm … pressure gauge readiness"
 *
 * The PDF gives no valve switching order (p.06: "Do not derive a valve switching order from
 * this drawing alone"). This planner therefore produces the SET of valves on the selected
 * route (to be open) and the first valve on every branch leaving the route (to be verified
 * closed). The walking order is simply the order along the route from the manifold, and the
 * trainee must confirm the lineup as the approved lineup before the engineer operates anything.
 */
import { MANIFOLDS, type ManifoldConnection } from '../config/plantConfig'
import type { ComponentRecord } from './EngineeringComponentMapper'
import { shortestPath, type TEdge, type Topology } from './topology'

export type LineupRole =
  | 'MANIFOLD_ISOLATION' | 'MAIN_LINE_VALVE' | 'TANK_VALVE' | 'GAUGE_ROOT_VALVE' | 'GAUGE'
  | 'COUPLING' | 'BRANCH_ISOLATION' | 'OTHER_MANIFOLD_ISOLATION' | 'OUTLET_ISOLATION' | 'RELIEF_VALVE' | 'TANK'
export type LineupAction = 'OPEN' | 'VERIFY_CLOSED' | 'INSPECT'

export interface LineupItem {
  componentId: string
  role: LineupRole
  action: LineupAction
  pathPos: number
  zone: 'MANIFOLD' | 'ROUTE' | 'TANK'
  reason: string
  basis: string
}

export interface LineupIssue {
  severity: 'error' | 'warning'
  code: string
  message: string
  componentIds: string[]
  /** Component a trainer may explicitly declare closed (logged override) to proceed. */
  overridable?: string
}

export interface LineupPlan {
  manifold: ManifoldConnection
  tankId: string
  pathNodes: string[]
  pathEdges: TEdge[]
  items: LineupItem[]
  issues: LineupIssue[]
}

type Components = Map<string, ComponentRecord>

/** A fill route may not pass through these (tanks are destinations, the rest cannot carry a verified route). */
const TERMINAL_CLASSES = new Set(['tank', 'vent', 'gauge', 'relief', 'unknownInline', 'unknown'])

function routeBlocked(topo: Topology, comps: Components) {
  return (id: string) => {
    const n = topo.nodes.get(id)
    if (!n) return true
    if (n.kind === 'openEnd') return true
    if (n.kind === 'symbol') return TERMINAL_CLASSES.has(comps.get(id)!.cls)
    return false
  }
}

export function receivingTanks(topo: Topology, comps: Components, manifold: ManifoldConnection): string[] {
  const out: string[] = []
  for (const c of comps.values()) {
    if (c.cls !== 'tank') continue
    if (shortestPath(topo, manifold.openEndId, c.id, routeBlocked(topo, comps))) out.push(c.id)
  }
  return out.sort()
}

interface BranchReach { valves: string[]; gauges: string[]; reliefs: string[]; couplings: string[]; ends: { id: string; kind: string }[]; rejoins: boolean }

/** Walk a branch from the route until valves (stop), terminals or the route itself. */
function exploreBranch(topo: Topology, comps: Components, onPath: Set<string>, start: string, firstEdge: TEdge): BranchReach {
  const r: BranchReach = { valves: [], gauges: [], reliefs: [], couplings: [], ends: [], rejoins: false }
  const seen = new Set<string>()
  const usedEdges = new Set<string>([firstEdge.id])
  const stack = [start]
  while (stack.length) {
    const id = stack.pop()!
    if (seen.has(id)) continue
    seen.add(id)
    if (onPath.has(id)) { r.rejoins = true; continue }
    const n = topo.nodes.get(id)!
    if (n.kind === 'openEnd') { r.ends.push({ id, kind: 'openEnd' }); continue }
    if (n.kind === 'symbol') {
      const c = comps.get(id)!
      if (c.cls === 'valve') { r.valves.push(id); continue }
      if (c.cls === 'gauge') { r.gauges.push(id); continue }
      if (c.cls === 'coupling') r.couplings.push(id)
      if (c.cls === 'relief') { r.reliefs.push(id); continue }
      if (c.cls === 'tank' || c.cls === 'vent' || c.cls === 'unknown') { r.ends.push({ id, kind: c.cls }); continue }
      if (c.cls === 'unknownInline') { r.ends.push({ id, kind: c.cls }); continue }
    }
    for (const { edge, other } of topo.adjacency.get(id) ?? []) {
      if (usedEdges.has(edge.id)) continue
      usedEdges.add(edge.id)
      stack.push(other)
    }
  }
  return r
}

export function planLineup(topo: Topology, comps: Components, manifoldId: string, tankId: string): LineupPlan {
  const manifold = MANIFOLDS.find((m) => m.id === manifoldId)
  if (!manifold) throw new Error(`Unknown manifold "${manifoldId}".`)
  if (!topo.nodes.has(manifold.openEndId)) throw new Error(`Manifold ${manifoldId}: open end ${manifold.openEndId} not found in topology — Diagram_json changed?`)
  const tank = comps.get(tankId)
  if (!tank || tank.cls !== 'tank') throw new Error(`"${tankId}" is not a receiving tank in Diagram_json.`)

  const path = shortestPath(topo, manifold.openEndId, tankId, routeBlocked(topo, comps))
  if (!path) throw new Error(`No pipe route from ${manifold.label} to ${tankId} in Diagram_json.`)

  const pos = new Map<string, number>()
  let acc = 0
  path.nodes.forEach((n, i) => { if (i > 0) acc += path.edges[i - 1].length; pos.set(n, acc) })
  const onPath = new Set(path.nodes)
  const pathEdgeIds = new Set(path.edges.map((e) => e.id))
  const items: LineupItem[] = []
  const issues: LineupIssue[] = []
  const basisRoute = 'Derived: Diagram_json route from manifold to selected tank (PDF p.05 step 04)'

  // ---- items on the route ----------------------------------------------------------------
  const routeValves = path.nodes.filter((n) => comps.get(n)?.cls === 'valve')
  for (const n of path.nodes.slice(1, -1)) {
    const c = comps.get(n)
    if (!c) continue
    if (c.cls === 'valve') {
      const role: LineupRole = n === routeValves[0] ? 'MANIFOLD_ISOLATION' : n === routeValves[routeValves.length - 1] ? 'TANK_VALVE' : 'MAIN_LINE_VALVE'
      items.push({ componentId: n, role, action: 'OPEN', pathPos: pos.get(n)!, zone: 'ROUTE', basis: basisRoute,
        reason: role === 'MANIFOLD_ISOLATION' ? 'First valve on the route from the selected manifold.' : role === 'TANK_VALVE' ? 'Valve on the selected tank branch.' : 'Valve on the selected route.' })
    } else if (c.cls === 'coupling') {
      items.push({ componentId: n, role: 'COUPLING', action: 'INSPECT', pathPos: pos.get(n)!, zone: 'ROUTE', basis: basisRoute, reason: 'Coupling on the route: check connection for leakage.' })
    } else if (c.cls === 'unknownInline' || c.cls === 'unknown') {
      issues.push({ severity: 'error', code: 'UNIDENTIFIED_ON_ROUTE', message: `${n} on the route has glb_id ${c.glbId} ("${c.name}") — its function cannot be verified.`, componentIds: [n] })
    }
  }
  if (!routeValves.length) issues.push({ severity: 'error', code: 'NO_ROUTE_VALVE', message: 'The route contains no valve: the manifold cannot be isolated from the tank.', componentIds: [] })

  // ---- branches leaving the route --------------------------------------------------------
  // The destination tank's own outlet lines lie downstream of the tank (transfer pump side,
  // PDF p.04: "Their internal arrangements and operating sequences are not in this PDF").
  for (const n of path.nodes.slice(0, -1)) {
    for (const { edge, other } of topo.adjacency.get(n) ?? []) {
      if (pathEdgeIds.has(edge.id) || onPath.has(other)) continue
      const reach = exploreBranch(topo, comps, onPath, other, edge)
      const base = pos.get(n)!
      for (const v of reach.valves) {
        const beyondNoValve = exploreBeyond(topo, comps, onPath, v)
        const gaugesOnly = beyondNoValve.gauges.length > 0 && beyondNoValve.ends.length === 0 && beyondNoValve.valves.length === 0
        const otherManifold = MANIFOLDS.find((m) => m.id !== manifold.id && beyondNoValve.allNodes.has(m.openEndId))
        const tanks = [...beyondNoValve.allNodes].filter((x) => comps.get(x)?.cls === 'tank')
        const vComp = comps.get(v)!
        if (gaugesOnly) {
          items.push({ componentId: v, role: 'GAUGE_ROOT_VALVE', action: 'OPEN', pathPos: base + 1, zone: 'ROUTE', basis: 'Derived: PDF p.05 step 05 "pressure gauge readiness"; valve isolates only the pressure gauge', reason: `Root valve of pressure gauge ${beyondNoValve.gauges.join(', ')}.` })
          for (const g of beyondNoValve.gauges) items.push({ componentId: g, role: 'GAUGE', action: 'INSPECT', pathPos: base + 2, zone: 'ROUTE', basis: 'PDF p.05 step 03 "verify … pressure indication"', reason: 'Check pressure indication.' })
        } else if (otherManifold) {
          items.push({ componentId: v, role: 'OTHER_MANIFOLD_ISOLATION', action: 'VERIFY_CLOSED', pathPos: base + 1, zone: 'ROUTE', basis: 'PDF p.05 step 03 "Confirm the unused connections are secured"', reason: `Isolates the unused ${otherManifold.label}.` })
        } else if (tanks.length) {
          items.push({ componentId: v, role: 'BRANCH_ISOLATION', action: 'VERIFY_CLOSED', pathPos: base + 1, zone: 'ROUTE', basis: 'PDF p.05 step 04 "isolation of unintended paths"', reason: `Isolates unintended path to tank ${tanks.join(', ')}.` })
        } else {
          items.push({ componentId: v, role: 'OUTLET_ISOLATION', action: 'VERIFY_CLOSED', pathPos: base + 1, zone: 'ROUTE', basis: 'PDF p.05 step 04 "isolation of unintended paths"',
            reason: vComp.degree === 1 ? 'Terminal valve on a branch (drain / sampling / hose connection — function not identified in Diagram_json).' : describeBeyond(comps, beyondNoValve) })
        }
      }
      for (const rv of reach.reliefs) items.push({ componentId: rv, role: 'RELIEF_VALVE', action: 'INSPECT', pathPos: base + 2, zone: 'ROUTE', basis: 'PDF p.04 "FA575 / FB576 spring-loaded valve symbols; exact function and setting not supplied"', reason: 'Relief valve connected to the lineup: check it is seated (set pressure not supplied).' })
      for (const g of reach.gauges) items.push({ componentId: g, role: 'GAUGE', action: 'INSPECT', pathPos: base + 2, zone: 'ROUTE', basis: 'PDF p.05 step 03 "verify … pressure indication"', reason: 'Gauge connected without root valve: check pressure indication.' })
      for (const end of reach.ends) {
        const c = comps.get(end.id)
        const what = end.kind === 'openEnd' ? `open pipe end ${end.id}` : `${end.id} (${c?.glbId}, "${c?.name}")`
        issues.push({
          severity: end.kind === 'unknown' ? 'warning' : 'error',
          code: 'UNISOLATED_BRANCH',
          message: `Branch from the route reaches ${what} without passing an identifiable valve — isolation of this unintended path cannot be verified.`,
          componentIds: [end.id],
          overridable: end.kind === 'unknownInline' || end.kind === 'unknown' ? end.id : undefined,
        })
      }
    }
  }

  // ---- zone: manifold zone is everything before the manifold isolation valve ---------------
  const manifoldValvePos = routeValves.length ? pos.get(routeValves[0])! : Infinity
  for (const it of items) if (it.pathPos < manifoldValvePos) it.zone = 'MANIFOLD'
  items.push({ componentId: tankId, role: 'TANK', action: 'INSPECT', pathPos: acc, zone: 'TANK', basis: 'PDF p.05 step 07 "tank level responds appropriately"', reason: 'Check receiving tank level response.' })

  // de-duplicate (a component reachable from two junctions keeps its first occurrence)
  const seen = new Set<string>()
  const unique = items.filter((i) => (seen.has(i.componentId + i.role) ? false : (seen.add(i.componentId + i.role), true)))
  unique.sort((a, b) => a.pathPos - b.pathPos)
  return { manifold, tankId, pathNodes: path.nodes, pathEdges: path.edges, items: unique, issues }
}

/** Everything that lies behind valve `v` (away from the route), crossing further valves. */
function exploreBeyond(topo: Topology, comps: Components, onPath: Set<string>, v: string) {
  const allNodes = new Set<string>()
  const gauges: string[] = [], valves: string[] = [], ends: string[] = []
  const stack: string[] = []
  for (const { other } of topo.adjacency.get(v) ?? []) if (!onPath.has(other)) stack.push(other)
  // exclude the side that leads back to the route: walk from v but never enter route nodes
  const seen = new Set<string>([v])
  // The neighbour that connects back to the route is found by walking without entering the route;
  // a neighbour whose walk reaches the route is the "near" side and is skipped.
  const nearSide = new Set<string>()
  for (const start of [...stack]) {
    if (reachesRoute(topo, comps, onPath, v, start)) nearSide.add(start)
  }
  const work = stack.filter((s) => !nearSide.has(s))
  while (work.length) {
    const id = work.pop()!
    if (seen.has(id) || onPath.has(id)) continue
    seen.add(id)
    allNodes.add(id)
    const n = topo.nodes.get(id)!
    if (n.kind === 'openEnd') ends.push(id)
    const c = comps.get(id)
    if (c?.cls === 'gauge') gauges.push(id)
    else if (c?.cls === 'valve') valves.push(id)
    else if (c && c.cls !== 'coupling') ends.push(id)
    if (c?.cls === 'tank' || c?.cls === 'vent' || c?.cls === 'gauge') continue
    for (const { other } of topo.adjacency.get(id) ?? []) work.push(other)
  }
  return { allNodes, gauges, valves, ends }
}

/** True when `start` leads back to the route without passing another valve (= near side of `from`). */
function reachesRoute(topo: Topology, comps: Components, onPath: Set<string>, from: string, start: string): boolean {
  const seen = new Set<string>([from])
  const st = [start]
  while (st.length) {
    const id = st.pop()!
    if (onPath.has(id)) return true
    if (seen.has(id)) continue
    seen.add(id)
    const cls = comps.get(id)?.cls
    if (cls === 'valve' || cls === 'tank' || cls === 'vent' || cls === 'gauge') continue
    for (const { other } of topo.adjacency.get(id) ?? []) st.push(other)
  }
  return false
}

function describeBeyond(comps: Components, b: { allNodes: Set<string>; valves: string[] }): string {
  const vents = [...b.allNodes].filter((x) => comps.get(x)?.cls === 'vent')
  const opens = [...b.allNodes].filter((x) => x.startsWith('openEnd@'))
  const parts: string[] = []
  if (vents.length) parts.push(`air vent ${vents.join(', ')}`)
  if (opens.length) parts.push(`open pipe end ${opens.join(', ')} (destination not in Diagram_json)`)
  if (b.valves.length) parts.push(`further valve(s) ${b.valves.join(', ')}`)
  return parts.length ? `Isolates branch to ${parts.join('; ')}.` : 'Isolates a branch leaving the route.'
}

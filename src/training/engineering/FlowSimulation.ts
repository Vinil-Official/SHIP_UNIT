/**
 * Connectivity-based flow model (training model, not a hydraulic solver).
 *
 * PDF p.07: "Animate only enabled, connected paths with positive flow" and "Separate valve
 * position, pump command and actual flow". Flow exists only when the external supply runs and
 * a sink (tank, vent, open pipe end) is reachable from the selected manifold through open valves.
 * Reaching anything other than the selected tank is an abnormal condition (PDF p.06 fault table).
 */
import type { ComponentRecord } from './EngineeringComponentMapper'
import { shortestPath, type Topology } from './topology'

export type SinkKind = 'tank' | 'vent' | 'openEnd'
export interface FlowInputs {
  sourceNodeId: string
  supplyRunning: boolean
  valveOpening: (componentId: string) => number
  /** Components a trainer explicitly declared closed (logged override). */
  overriddenClosed: ReadonlySet<string>
  intendedTankId: string
}
export interface FlowResult {
  wettedEdges: Set<string>
  flowingEdges: Set<string>
  sinks: { id: string; kind: SinkKind }[]
  intendedReached: boolean
  unexpectedSinks: { id: string; kind: SinkKind }[]
  blocked: boolean
  wettedGauges: string[]
}

const OPEN_THRESHOLD = 0.02

export function simulateFlow(topo: Topology, comps: Map<string, ComponentRecord>, inp: FlowInputs): FlowResult {
  const res: FlowResult = { wettedEdges: new Set(), flowingEdges: new Set(), sinks: [], intendedReached: false, unexpectedSinks: [], blocked: false, wettedGauges: [] }
  if (!inp.supplyRunning) return res

  const sinkKind = (id: string): SinkKind | null => {
    const n = topo.nodes.get(id)!
    if (n.kind === 'openEnd') return id === inp.sourceNodeId ? null : 'openEnd'
    const c = comps.get(id)
    if (c?.cls === 'tank') return 'tank'
    if (c?.cls === 'vent') return 'vent'
    return null
  }
  const passable = (id: string): boolean => {
    const n = topo.nodes.get(id)!
    if (n.kind === 'junction') return true
    if (n.kind === 'openEnd') return id === inp.sourceNodeId
    const c = comps.get(id)!
    if (inp.overriddenClosed.has(id)) return false
    switch (c.cls) {
      case 'valve': return inp.valveOpening(id) > OPEN_THRESHOLD
      case 'coupling': case 'unknownInline': return true
      default: return false // relief (seated), gauge, tank, vent, unknown terminal
    }
  }

  // Reachable region from the source
  const reached = new Set<string>([inp.sourceNodeId])
  const stack = [inp.sourceNodeId]
  while (stack.length) {
    const id = stack.pop()!
    if (!passable(id)) continue
    for (const { edge, other } of topo.adjacency.get(id) ?? []) {
      res.wettedEdges.add(edge.id)
      if (!reached.has(other)) { reached.add(other); stack.push(other) }
    }
  }
  for (const id of reached) {
    const k = sinkKind(id)
    if (k) res.sinks.push({ id, kind: k })
    if (comps.get(id)?.cls === 'gauge') res.wettedGauges.push(id)
  }
  res.intendedReached = res.sinks.some((s) => s.id === inp.intendedTankId)
  res.unexpectedSinks = res.sinks.filter((s) => s.id !== inp.intendedTankId)
  res.blocked = res.sinks.length === 0

  // Flowing edges: union of routes from the source to every reached sink, through passable nodes
  const blockedFor = (sink: string) => (id: string) => id !== sink && id !== inp.sourceNodeId && (!reached.has(id) || !passable(id))
  for (const s of res.sinks) {
    const p = shortestPath(topo, inp.sourceNodeId, s.id, blockedFor(s.id))
    if (p) for (const e of p.edges) res.flowingEdges.add(e.id)
  }
  return res
}

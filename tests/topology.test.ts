import { describe, expect, it } from 'vitest'
import { buildTopology } from '../src/training/engineering/topology'
import { loadRealDiagram } from './helpers'

describe('Diagram_json topology', () => {
  const model = loadRealDiagram()
  const topo = buildTopology(model)

  it('keeps every original pipe and symbol id', () => {
    expect(model.pipes).toHaveLength(83)
    expect(model.symbols).toHaveLength(54)
    const pipeIdsInEdges = new Set([...topo.edges.values()].map((e) => e.pipeId))
    for (const p of model.pipes) expect(pipeIdsInEdges.has(p.id)).toBe(true)
  })

  it('connects every symbol to at least one pipe', () => {
    for (const s of model.symbols) expect(topo.adjacency.get(s.id)!.length, s.id).toBeGreaterThan(0)
  })

  it('finds the four manifold open ends at the top and bottom of both headers', () => {
    const ids = topo.openEnds.map((n) => n.id)
    for (const id of ['openEnd@pipe-7470g0:S', 'openEnd@pipe-vwl4oo:E', 'openEnd@pipe-kq97xq:S', 'openEnd@pipe-6jquia:E']) {
      expect(ids, id).toContain(id)
    }
  })

  it('treats the F.O cross line passing the D.O header as a crossover, not a junction', () => {
    expect(topo.crossings.some((c) => [c.pipeA, c.pipeB].includes('pipe-to0f9b'))).toBe(true)
  })

  it('reports the data inconsistencies instead of hiding them', () => {
    const codes = topo.issues.map((i) => `${i.code}:${i.ids[0] ?? ''}`)
    expect(codes).toContain('UNKNOWN_GLB_ID:symbol-vwsu3t')
    expect(codes).toContain('NAME_GLB_MISMATCH_INLINE:symbol-4fta4f')
    expect(codes).toContain('NAME_GLB_MISMATCH_INLINE:symbol-w1b80n')
  })
})

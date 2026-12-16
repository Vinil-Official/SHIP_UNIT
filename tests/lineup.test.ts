import { describe, expect, it } from 'vitest'
import { buildTopology } from '../src/training/engineering/topology'
import { mapComponents } from '../src/training/engineering/EngineeringComponentMapper'
import { planLineup, receivingTanks } from '../src/training/engineering/lineup'
import { MANIFOLDS } from '../src/training/config/plantConfig'
import { loadRealDiagram } from './helpers'

const fakeAssets = { glbUrl: (id: string) => `/glb/${id}.glb`, voiceUrl: (id: string) => (['A001', 'T001', 'CUS'].includes(id) ? null : `/voice/${id}.mp3`) }

describe('lineup planner on the real Diagram_json', () => {
  const topo = buildTopology(loadRealDiagram())
  const comps = mapComponents(topo, fakeAssets)

  it('lists receiving tanks per manifold', () => {
    for (const m of MANIFOLDS) console.log(m.id, receivingTanks(topo, comps, m).join(', '))
    expect(receivingTanks(topo, comps, MANIFOLDS[0])).toContain('symbol-gr7c9x')
    expect(receivingTanks(topo, comps, MANIFOLDS[3])).toContain('symbol-mleex4')
  })

  it('plans HFO upper manifold → symbol-gr7c9x', () => {
    const plan = planLineup(topo, comps, 'FO-UPPER', 'symbol-gr7c9x')
    for (const i of plan.items) console.log(i.zone.padEnd(8), i.action.padEnd(13), i.role.padEnd(24), i.componentId, comps.get(i.componentId)!.glbId, '|', i.reason)
    for (const i of plan.issues) console.log('ISSUE', i.severity, i.code, i.message)
    const open = plan.items.filter((i) => i.action === 'OPEN').map((i) => i.componentId)
    expect(open).toEqual(expect.arrayContaining(['symbol-jdnban', 'symbol-1cytk3', 'symbol-6ojboz']))
    const closed = plan.items.filter((i) => i.action === 'VERIFY_CLOSED').map((i) => i.componentId)
    expect(closed).toEqual(expect.arrayContaining(['symbol-j2jydh', 'symbol-poiksl', 'symbol-plrood', 'symbol-kfm9uu']))
    expect(plan.issues.some((i) => i.componentIds.includes('symbol-4fta4f'))).toBe(true)
  })

  it('plans MGO lower manifold → symbol-mleex4', () => {
    const plan = planLineup(topo, comps, 'DO-LOWER', 'symbol-mleex4')
    for (const i of plan.items) console.log(i.zone.padEnd(8), i.action.padEnd(13), i.role.padEnd(24), i.componentId, comps.get(i.componentId)!.glbId, '|', i.reason)
    for (const i of plan.issues) console.log('ISSUE', i.severity, i.code, i.message)
    expect(plan.items.find((i) => i.componentId === 'symbol-4q4med')?.action).toBe('OPEN')
    expect(plan.items.find((i) => i.componentId === 'symbol-0ihthw')?.action).toBe('OPEN')
  })
})

import { describe, expect, it } from 'vitest'
import { loadRealDiagram } from './helpers'
import { buildTopology } from '../src/training/engineering/topology'
import { mapComponents } from '../src/training/engineering/EngineeringComponentMapper'
import { buildLayout } from '../src/training/engineering/layout'
import { planLineup, receivingTanks } from '../src/training/engineering/lineup'
import { EngineeringCollisionValidator } from '../src/training/engineering/collision/EngineeringCollisionValidator'
import { EngineerNavigationController } from '../src/training/engineer/EngineerNavigationController'
import { chooseStandPoint } from '../src/training/engineer/EngineerInteractionController'
import { MANIFOLDS } from '../src/training/config/plantConfig'

const topo = buildTopology(loadRealDiagram())
const comps = mapComponents(topo, { glbUrl: () => 'x', voiceUrl: () => null })
const layout = buildLayout(topo, comps)
const validator = new EngineeringCollisionValidator(layout, topo)
const nav = new EngineerNavigationController(layout, validator)

describe('scene validation and reachability', () => {
  it('static collision screen has no errors', () => {
    const errs = validator.validateScene().findings.filter((f) => f.severity === 'error')
    expect(errs.map((e) => e.detail)).toEqual([])
  })
  it('no enclosed deck area is left unreachable', () => {
    expect(nav.unreachableRegions).toEqual([])
  })
  for (const m of MANIFOLDS) {
    it(`every lineup component is reachable for ${m.id}`, () => {
      for (const tank of receivingTanks(topo, comps, m)) {
        const plan = planLineup(topo, comps, m.id, tank)
        const start = nav.nearestFree(0, 0, 50)!
        for (const item of plan.items) {
          const pc = layout.components.get(item.componentId)!
          const sp = chooseStandPoint(pc, 0, start, nav, validator)
          expect(sp.ok, `${m.id}→${tank}: ${item.componentId} ${sp.ok ? '' : sp.reason}`).toBe(true)
          if (!sp.ok) continue
          const path = nav.findPath(start, sp.stand)
          expect(path.ok, `${m.id}→${tank}: route to ${item.componentId} ${path.ok ? '' : path.reason}`).toBe(true)
        }
      }
    }, 60000)
  }
})

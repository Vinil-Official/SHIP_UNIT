import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Vector3 } from 'three'
import { loadRealDiagram, ROOT } from './helpers'
import { buildTopology } from '../src/training/engineering/topology'
import { mapComponents } from '../src/training/engineering/EngineeringComponentMapper'
import { buildLayout, CONNECTION_TOLERANCE } from '../src/training/engineering/layout'
import { EngineeringCollisionValidator } from '../src/training/engineering/collision/EngineeringCollisionValidator'
import { TrainingSequenceManager, type VoiceChannel } from '../src/training/procedure/TrainingSequenceManager'
import { valveDisplayState } from '../src/training/procedure/ValveOperationController'
import { trainingStore } from '../src/training/state/trainingStore'
import type { VoiceState } from '../src/training/voice/VoiceAutomationManager'
import { ASSET_MANIFESTS, sizingSpec } from '../src/training/config/assetCatalog'
import { SIM } from '../src/training/config/simConfig'

const topo = buildTopology(loadRealDiagram())
const comps = mapComponents(topo, { glbUrl: () => 'x', voiceUrl: () => null })
const layout = buildLayout(topo, comps)

describe('pipe ↔ component connections (measured GLB ports)', () => {
  it('every measured port meets its pipe end within tolerance', () => {
    const fails = layout.connections.filter((c) => c.status === 'FAIL')
    expect(fails.map((f) => `${f.componentId} ${f.role}: ${f.detail}`)).toEqual([])
    expect(layout.connections.filter((c) => c.status === 'OK').length).toBeGreaterThanOrEqual(90)
  })
  it('only unidentified drawing items stay unverified', () => {
    for (const c of layout.connections.filter((k) => k.status === 'UNVERIFIED')) expect(['unknownInline', 'unknown']).toContain(comps.get(c.componentId)!.cls)
  })
  it('two-port valves have one inlet and one outlet; angle bodies are fed from below', () => {
    for (const pc of layout.components.values()) {
      if (pc.rec.cls !== 'valve' && pc.rec.cls !== 'relief') continue
      const roles = pc.ports.map((p) => p.role)
      if (pc.ports.length === 2) expect(roles.sort(), pc.id).toEqual(['inlet', 'outlet'])
      if (pc.rec.manifest?.mounting.kind === 'ANGLE') {
        const inlet = pc.ports.find((p) => p.role === 'inlet')!
        expect(inlet.normal!.y, `${pc.id} inlet faces down`).toBeLessThan(-0.99)
        // the pipe arrives vertically from below
        const pipe = layout.pipes.find((p) => p.edgeId === inlet.edgeId)!
        const e = topo.edges.get(inlet.edgeId)!
        const pts = e.a === pc.id ? [...pipe.points].reverse() : pipe.points
        const last = pts[pts.length - 1], prev = pts[pts.length - 2]
        expect(last.clone().sub(prev).normalize().dot(new Vector3(0, 1, 0)), pc.id).toBeGreaterThan(0.999)
      }
    }
  })
  it('no pipe passes through a valve body any more (attached pipes end at the ports)', () => {
    for (const pc of layout.components.values()) {
      if (pc.rec.manifest?.mounting.kind !== 'ANGLE') continue
      for (const p of pc.ports) {
        const k = layout.connections.find((c) => c.componentId === pc.id && c.edgeId === p.edgeId)!
        expect(k.gapMm!).toBeLessThanOrEqual(CONNECTION_TOLERANCE.gapMm)
      }
    }
  })
  it('static collision screen is clean', () => {
    const v = new EngineeringCollisionValidator(layout, topo)
    expect(v.validateScene().findings.filter((f) => f.severity === 'error').map((f) => f.detail)).toEqual([])
  })
  it('tanks stand on deck with the complete body above the deck', () => {
    const tanks = [...layout.components.values()].filter((c) => c.rec.cls === 'tank')
    expect(tanks.length).toBeGreaterThan(0)
    for (const t of tanks) {
      const o = t.obb!
      const bottom = o.c[1] - (Math.abs(o.u[0][1]) * o.h[0] + Math.abs(o.u[1][1]) * o.h[1] + Math.abs(o.u[2][1]) * o.h[2])
      expect(bottom, t.id).toBeGreaterThanOrEqual(-1e-6)
      expect(Math.abs(t.position.y), t.id).toBeLessThan(1e-6)
      expect(t.ports.find((p) => p.role === 'nozzle-A'), t.id).toBeTruthy()
    }
  })
})

class SilentVoice implements VoiceChannel {
  state: VoiceState = { status: 'idle', voiceId: null, componentId: null, url: null, transcript: null, message: null, position: 0, duration: 0 }
  play() { return Promise.resolve('ended' as const) }
  pause() {} resume() {} replay() { return null } stop() {} dispose() {}
}

describe('line size, component sizing and joint hardware (line size)', () => {
  const lineR = SIM.layout.line.outerDiameterM / 2, boreR = lineR - SIM.layout.line.wallM
  it('every pipe is the configured line size', () => {
    for (const p of layout.pipes) expect(p.radius).toBeCloseTo(lineR, 6)
  })
  it('each in-line GLB is scaled uniformly: port bore = line bore, or capped at the common valve size (then reduced)', () => {
    for (const pc of layout.components.values()) {
      const m = pc.rec.manifest
      if (!m || pc.rec.cls === 'unknownInline' || pc.rec.cls === 'unknown') continue
      const e = new Vector3(), f = new Vector3(), g = new Vector3()
      pc.matrix.extractBasis(e, f, g)
      expect(e.length()).toBeCloseTo(pc.scale, 6); expect(f.length()).toBeCloseTo(pc.scale, 6); expect(g.length()).toBeCloseTo(pc.scale, 6)
      if (!m.sizeToLine) { expect(pc.scale).toBe(m.displayScale ?? 1); continue }
      const sp = sizingSpec(m.mounting)!
      if (sp.end === 'SLEEVE') { expect(sp.boreR! * pc.scale).toBeCloseTo(lineR, 6); continue }
      const b = m.nativeBox, maxDim = Math.max(b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2])
      if (Math.abs(sp.boreR! * pc.scale - boreR) < 1e-6) {
        // sized to the line bore; a flanged valve must then be within the common envelope
        if (sp.end === 'FLANGED' && /valve/.test(m.category)) expect(maxDim * pc.scale).toBeLessThanOrEqual(SIM.layout.line.valveEnvelopeM + 1e-6)
      } else {
        // capped: only flanged valves, exactly at the common envelope, with a smaller bore than the line
        expect(sp.end).toBe('FLANGED'); expect(m.category).toMatch(/valve/)
        expect(maxDim * pc.scale).toBeCloseTo(SIM.layout.line.valveEnvelopeM, 6)
        expect(sp.boreR! * pc.scale).toBeLessThan(boreR)
      }
    }
  })
  it('every measured port has the joint its end type needs, and the pipe bore matches the port bore', () => {
    const checks = layout.connections.filter((c) => c.status !== 'UNVERIFIED' && c.role !== 'tee')
    expect(checks.length).toBeGreaterThanOrEqual(84) // 90 OK minus the 6 tee joints (no port hardware)
    for (const c of checks) {
      const pc = layout.components.get(c.componentId)!
      const pl = pc.ports.find((p) => p.edgeId === c.edgeId && p.role === c.role)!
      expect(c.joint, `${c.componentId} ${c.role}`).toBeTruthy()
      const here = layout.fittings.filter((f) => f.componentId === c.componentId && f.edgeId === c.edgeId)
      const flange = here.find((f) => f.kind === 'FLANGE')
      if (pl.spec!.end === 'SLEEVE' || pl.spec!.end === 'SOCKET') expect(flange).toBeUndefined()
      else {
        expect(flange, `${c.componentId} ${c.role} flange`).toBeTruthy()
        if (flange?.kind === 'FLANGE') {
          expect(flange.at.distanceTo(pl.world!)).toBeLessThan(1e-6)
          expect(flange.outerR).toBeGreaterThan(flange.boltCircleR + flange.boltR)
          expect(flange.boltCircleR - flange.boltR * 1.73).toBeGreaterThan(flange.hubR) // nuts clear the hub
          expect(flange.hubR).toBeGreaterThan(flange.pipeR)
        }
      }
      if (c.portBoreMm && c.pipeBoreMm) expect(Math.abs(c.portBoreMm - c.pipeBoreMm) / c.portBoreMm).toBeLessThanOrEqual(0.03)
      // a reducer exactly where the port bore differs from the line bore
      const reducer = here.find((f) => f.kind === 'REDUCER')
      const differs = pl.spec!.boreR !== null && pl.spec!.end !== 'SLEEVE' && Math.abs(pl.spec!.boreR + SIM.layout.line.wallM - lineR) > 0.03 * lineR
      expect(!!reducer, `${c.componentId} ${c.role} reducer`).toBe(differs)
      if (reducer?.kind === 'REDUCER') expect(reducer.rB).toBeCloseTo(lineR, 6)
    }
  })
  it('the glass stops where reducers / caps start (trim = hardware length)', () => {
    for (const f of layout.fittings.filter((x) => x.kind === 'REDUCER' || x.kind === 'CAP')) {
      const p = layout.pipes.find((q) => q.edgeId === f.edgeId)!
      expect((p.trimStart ?? 0) + (p.trimEnd ?? 0)).toBeGreaterThan(0.05)
    }
  })
})

describe('manual valve control', () => {
  const assets = {
    glbUrl: (id: string) => (existsSync(join(ROOT, 'src/assets/GLB', `${id}.glb`)) ? `/glb/${id}.glb` : null),
    voiceUrl: () => null,
  }
  const m = new TrainingSequenceManager(loadRealDiagram(), assets, new SilentVoice())
  const st = () => trainingStore.getState()
  const step = (seconds: number, mechanism = true) => {
    for (let t = 0; t < seconds; t += 1 / 60) {
      m.update(1 / 60)
      // the renderer reports the mechanism pose every frame; emulate it here
      if (mechanism) for (const v of Object.values(st().valves)) m.valves.reportMechanism(v.id, v.opening)
    }
  }
  const valveOf = (kind: string) => [...m.comps.values()].find((c) => c.cls === 'valve' && ASSET_MANIFESTS[c.glbId]?.mechanism.kind === kind)!.id

  it('opens and closes each mechanism type over its stroke, then verifies the pose', () => {
    for (const kind of ['QUARTER_TURN_LEVER', 'GEARBOX_BUTTERFLY', 'HANDWHEEL_RISING_STEM']) {
      const id = valveOf(kind)
      expect(valveDisplayState(st().valves[id])).toBe('CLOSED')
      expect(m.manualOperate(id, 'OPEN')).toBe(true)
      step(0.3)
      expect(valveDisplayState(st().valves[id])).toBe('TRANSITIONING')
      const mid = st().valves[id].opening
      expect(mid).toBeGreaterThan(0)
      expect(mid).toBeLessThan(1)
      // a second command on the same valve is refused while it moves
      expect(m.manualOperate(id, 'CLOSED')).toBe(false)
      step(m.strokeSeconds(id) + 0.5)
      expect(st().valves[id].opening).toBe(1)
      expect(st().valves[id].session).toBeNull()
      expect(st().valves[id].verified).toBe('OPEN')
      expect(st().valves[id].operatedBy).toBe('manual')
      expect(valveDisplayState(st().valves[id])).toBe('OPEN')
      expect(m.manualOperate(id, 'CLOSED')).toBe(true)
      step(m.strokeSeconds(id) + 0.5)
      expect(st().valves[id].opening).toBe(0)
      expect(st().valves[id].verified).toBe('CLOSED')
    }
  })
  it('the relief valve and the running procedure refuse manual operation', () => {
    const relief = [...m.comps.values()].find((c) => c.glbId === 'V002')!
    expect(m.manualAvailability(relief.id).ok).toBe(false)
    const v = valveOf('QUARTER_TURN_LEVER')
    m.start()
    expect(st().status).toBe('RUNNING')
    expect(m.manualAvailability(v).ok).toBe(false)
    expect(m.manualOperate(v, 'OPEN')).toBe(false)
    m.stop()
    m.reset()
    expect(m.manualAvailability(v).ok).toBe(true)
  })
  it('opening the lineup valves extends the lined-up path from the manifold; closing removes it', () => {
    m.reset()
    const plan = st().plan!
    const before = st().flow.lineupEdges.length
    const opens = plan.items.filter((i) => i.action === 'OPEN' && m.manualAvailability(i.componentId).ok).map((i) => i.componentId)
    expect(opens.length).toBeGreaterThan(0)
    for (const id of opens) { m.manualOperate(id, 'OPEN'); step(m.strokeSeconds(id) + 0.5) }
    const after = st().flow.lineupEdges.length
    expect(after).toBeGreaterThan(before)
    // no supply → nothing actually flows
    expect(st().flow.flowingEdges).toEqual([])
    m.manualOperate(opens[0], 'CLOSED'); step(m.strokeSeconds(opens[0]) + 0.5)
    expect(st().flow.lineupEdges.length).toBeLessThan(after)
  })
})

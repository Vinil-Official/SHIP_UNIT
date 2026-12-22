/**
 * Simulation + engineer synchronisation, laptop → phone. The laptop stays authoritative.
 *
 * Laptop (`HostSimSync`): watches the existing training store (zustand subscribe — no new simulation
 * logic) and sends only the keys the 3D scene reads (SIM_KEYS) when they change, coalesced to at most
 * one message per 50 ms, plus the flow result the scene needs (wetted gauges, intended tank reached).
 * The engineer's pose inputs (locomotion + interaction frame) go at ≤ 20 Hz, only when changed.
 * Phone (`MobileSimSync`): applies them to its own store / runtime copy in sequence order; its own
 * TrainingSequenceManager never ticks, so nothing is simulated twice.
 */
import { Vector3 } from 'three'
import type { TrainingSequenceManager } from '../procedure/TrainingSequenceManager'
import type { FlowResult } from '../engineering/FlowSimulation'
import type { HandTarget } from '../engineer/HumanAnimationController'
import type { ScriptFrame } from '../engineer/EngineerInteractionController'
import { trainingStore, type TrainingState } from '../state/trainingStore'
import { SIM_KEYS, round, type EngMsg, type EngineerPose, type HandPose, type SimMsg, type V3 } from './protocol'

const v3 = (v: { x: number; y: number; z: number }): V3 => [round(v.x, 1e4), round(v.y, 1e4), round(v.z, 1e4)]
const hand = (h: HandTarget | null): HandPose | null => (h ? { grip: v3(h.grip), fingerDir: v3(h.fingerDir), palmNormal: v3(h.palmNormal), curl: round(h.curl, 1e3), weight: round(h.weight, 1e3) } : null)

export function engineerPose(m: TrainingSequenceManager): EngineerPose {
  const L = m.loco, f = m.frame
  const foot = (k: 'L' | 'R') => ({ pos: v3(L.feet[k].pos), yaw: round(L.feet[k].yaw, 1e4), pitch: round(L.feet[k].pitch, 1e4), swinging: L.feet[k].swinging, u: round(L.feet[k].u, 1e3) })
  return {
    x: round(L.pos.x, 1e4), z: round(L.pos.z, 1e4), yaw: round(L.yaw, 1e4), speed: round(L.speed, 1e3),
    feet: { L: foot('L'), R: foot('R') },
    frame: f ? { hands: { L: hand(f.hands.L), R: hand(f.hands.R) }, lookAt: f.lookAt ? v3(f.lookAt) : null, crouch: round(f.crouch, 1e3), lean: round(f.lean, 1e3), handsOnElement: f.handsOnElement, label: f.label } : null,
    epoch: m.epoch,
  }
}

/** The lineup plan carries route geometry; the scene only needs the manifold end and the tank. */
const planLite = (p: TrainingState['plan']) => (p ? { manifold: p.manifold, tankId: p.tankId, pathNodes: [], pathEdges: [], items: [], issues: [] } : null)

export class HostSimSync {
  private sent = new Map<string, unknown>()
  private sentFlow: FlowResult | null | undefined = undefined
  private seq = 0
  private engSeq = 0
  private lastEng = ''
  private timer: ReturnType<typeof setTimeout> | null = null
  private engTimer: ReturnType<typeof setInterval> | null = null
  private unsub: (() => void) | null = null

  constructor(private manager: TrainingSequenceManager, private send: (m: object) => void) {}

  get running() { return !!this.unsub }

  start() {
    if (this.unsub) return
    this.unsub = trainingStore.subscribe(() => this.schedule())
    // the flow result lives on the manager (not in the store): checked with the engineer pose
    this.engTimer = setInterval(() => { this.sendEng(false); if (this.manager.flowResult !== this.sentFlow) this.schedule() }, 50)
  }

  stop() {
    this.unsub?.(); this.unsub = null
    if (this.timer) clearTimeout(this.timer)
    if (this.engTimer) clearInterval(this.engTimer)
    this.timer = this.engTimer = null
  }

  private schedule() { if (!this.timer) this.timer = setTimeout(() => { this.timer = null; const m = this.simMsg(false); if (m) this.send(m) }, 50) }

  /** Changed keys only (or everything with `full`); null when nothing changed. */
  simMsg(full: boolean): SimMsg | null {
    const s = trainingStore.getState()
    const patch: Record<string, unknown> = {}
    for (const k of SIM_KEYS) if (full || this.sent.get(k) !== s[k]) { patch[k] = s[k]; this.sent.set(k, s[k]) }
    if (full || this.sent.get('plan') !== s.plan) { patch.plan = planLite(s.plan); this.sent.set('plan', s.plan) }
    const fr = this.manager.flowResult
    const flowChanged = full || fr !== this.sentFlow
    this.sentFlow = fr
    if (!Object.keys(patch).length && !flowChanged) return null
    const m: SimMsg = { t: 'sim', seq: ++this.seq, ts: Date.now(), patch, ...(full ? { full: true } : {}) }
    if (flowChanged) m.flow = fr ? { wettedGauges: fr.wettedGauges, intendedReached: fr.intendedReached } : null
    return m
  }

  engMsg(): EngMsg { const e = engineerPose(this.manager); this.lastEng = JSON.stringify(e); return { t: 'eng', seq: ++this.engSeq, ts: Date.now(), e } }

  private sendEng(force: boolean) {
    const e = engineerPose(this.manager)
    const j = JSON.stringify(e)
    if (!force && j === this.lastEng) return
    this.lastEng = j
    this.send({ t: 'eng', seq: ++this.engSeq, ts: Date.now(), e } satisfies EngMsg)
  }
}

// ------------------------------------------------------------------------------ phone side
const V = (a: V3) => new Vector3(a[0], a[1], a[2])
const handTarget = (h: HandPose | null): HandTarget | null => (h ? { grip: V(h.grip), fingerDir: V(h.fingerDir), palmNormal: V(h.palmNormal), curl: h.curl, weight: h.weight } : null)

export class MobileSimSync {
  private simSeq = -1
  private engSeq = -1
  /** Last applied simulation message time (laptop clock) — shown as sync age. */
  lastSimTs = 0

  constructor(private manager: TrainingSequenceManager) {}

  /** A full snapshot resets the sequence (laptop page reloaded / new sync stream). */
  applySim(m: SimMsg) {
    if (!m.full && m.seq <= this.simSeq) return
    this.simSeq = m.seq
    this.lastSimTs = m.ts
    if (Object.keys(m.patch).length) trainingStore.setState(m.patch as Partial<TrainingState>)
    if ('flow' in m) {
      this.manager.flowResult = m.flow
        ? ({ wettedEdges: new Set(), flowingEdges: new Set(), sinks: [], unexpectedSinks: [], blocked: false, wettedGauges: m.flow.wettedGauges, intendedReached: m.flow.intendedReached } satisfies FlowResult)
        : null
    }
  }

  applyEng(m: EngMsg, reset = false) {
    if (!reset && m.seq <= this.engSeq) return
    this.engSeq = m.seq
    const e = m.e, L = this.manager.loco
    L.pos.x = e.x; L.pos.z = e.z
    L.yaw = e.yaw
    L.speed = e.speed
    for (const k of ['L', 'R'] as const) {
      const f = L.feet[k], s = e.feet[k]
      f.pos.set(s.pos[0], s.pos[1], s.pos[2]); f.yaw = s.yaw; f.pitch = s.pitch; f.swinging = s.swinging; f.u = s.u
    }
    const fr = e.frame
    this.manager.frame = fr
      ? ({ hands: { L: handTarget(fr.hands.L), R: handTarget(fr.hands.R) }, lookAt: fr.lookAt ? V(fr.lookAt) : null, crouch: fr.crouch, lean: fr.lean, handsOnElement: fr.handsOnElement, label: fr.label, opening: null, done: false } satisfies ScriptFrame)
      : null
    this.manager.epoch = e.epoch
  }
}

/**
 * TrainingSequenceManager — the runtime orchestrator.
 *
 * Owns the session: procedure steps (ProcedureEngine), the engineer pipeline per component
 *   PLANNING → WALKING → TURNING → EXPLAINING (voice) → REACHING/OPERATING/CHECKING/INSPECTING → RELEASING → VALIDATING
 * the valve controller (the only writer of valve state), the voice channel, and the flow model.
 * Everything it knows is published to `trainingStore` (single source of truth). It has no React or
 * rendering dependency, so the complete workflow runs headless in the tests.
 *
 * Safety: the engineer never operates a valve before the lineup is confirmed; confirmations from the
 * PDF are presented as blocking dialogs; any validation failure stops the sequence (FAULT) and is logged.
 */
import { Vector3 } from 'three'
import { SIM } from '../config/simConfig'
import { MANIFOLDS, type Fuel } from '../config/plantConfig'
import type { DiagramModel } from '../engineering/diagram'
import { buildTopology, type Topology } from '../engineering/topology'
import { CLASS_LABEL, mapComponents, type AssetResolver, type ComponentRecord } from '../engineering/EngineeringComponentMapper'
import { buildLayout, type PlantLayout } from '../engineering/layout'
import { planLineup, receivingTanks, type LineupPlan } from '../engineering/lineup'
import { simulateFlow, type FlowResult } from '../engineering/FlowSimulation'
import { EngineeringCollisionValidator } from '../engineering/collision/EngineeringCollisionValidator'
import { EngineerNavigationController, type NavPath } from '../engineer/EngineerNavigationController'
import { Locomotion } from '../engineer/Locomotion'
import { chooseStandPoint, InteractionScript, type ScriptFrame, type StandPoint } from '../engineer/EngineerInteractionController'
import { ValveOperationController, type ValveRuntime } from './ValveOperationController'
import { buildProcedure, type ConfirmSpec, type EngineerTask, type ProcedureStep } from './ProcedureEngine'
import type { VoiceAutomationManager, VoiceState } from '../voice/VoiceAutomationManager'
import { initialFlow, log, resetLogClock, trainingStore, type EngineerStage, type PendingConfirmation } from '../state/trainingStore'

export type VoiceChannel = Pick<VoiceAutomationManager, 'play' | 'pause' | 'resume' | 'replay' | 'stop' | 'dispose' | 'state'>
export interface RigProbe { shoulder(side: 'L' | 'R'): Vector3; reachLength(side: 'L' | 'R'): number }

const FIXED_DT = 1 / 60
const TEXT_EXPLAIN_S = 3.0
const set = trainingStore.setState
const get = trainingStore.getState

interface Visit {
  task: EngineerTask
  comp: ComponentRecord
  stage: EngineerStage
  stand: StandPoint | null
  path: NavPath | null
  script: InteractionScript | null
  token: string | null
  stageT: number
  voiceDone: boolean
  /** Opening the engineer is driving towards (OPERATE) or null. */
  target: number | null
  expected: 'OPEN' | 'CLOSED' | null
  /** Already fixed a found-open valve once (troubleshoot). */
  corrected: boolean
}

export class TrainingSequenceManager {
  readonly topo: Topology
  readonly comps: Map<string, ComponentRecord>
  readonly layout: PlantLayout
  readonly validator: EngineeringCollisionValidator
  readonly nav: EngineerNavigationController
  readonly loco: Locomotion
  readonly valves: ValveOperationController
  rig: RigProbe | null = null
  /**
   * Scenario-based troubleshooting (scenario/H2SScenarioController): the owner of a scenario-driven fuel
   * transfer. While set, the autonomous procedure, selection changes and Reset are refused, and the
   * transfer (flow, tank volumes, engineer walking) is simulated with status READY.
   */
  scenarioLock: string | null = null
  /** Per-frame callbacks (real dt), run before the simulation step. */
  readonly tickers: ((dtReal: number) => void)[] = []
  /** Area personnel must not enter (emergency): engineer teleports into it are refused. */
  restrictedZone: { x: number; z: number; r: number; reason: string } | null = null
  private extAcc = 0

  /** Read by the renderer every frame. */
  frame: ScriptFrame | null = null
  /** Incremented whenever the engineer is placed (teleported) — the animation audit restarts. */
  epoch = 0
  /** Component + script phase of the current interaction (for the renderer's reach monitor). */
  get interactionLabel() { return this.visit ? `${this.visit.comp.id} ${this.frame?.label ?? this.visit.stage}` : null }
  /** Latest flow result (edge sets) — also mirrored in the store as arrays. */
  flowResult: FlowResult | null = null

  private steps: ProcedureStep[] = []
  private plan: LineupPlan | null = null
  private stepIdx = -1
  private taskIdx = -1
  private visit: Visit | null = null
  private lineupApproved = false
  private stepStarted = false
  private waitingFor: null | { kind: 'step' | 'lineup' | 'foundOpen'; stepId: string } = null
  private overrides = new Set<string>()
  private manualOps = new Map<string, { token: string; target: 'OPEN' | 'CLOSED'; settle: number }>()
  private lineupKey = ''
  private acc = 0
  private simTime = 0
  private lastPublish = 0
  private flowKey = ''
  private pressure = 0

  constructor(model: DiagramModel, assets: AssetResolver, private voice: VoiceChannel) {
    this.topo = buildTopology(model)
    this.comps = mapComponents(this.topo, assets)
    this.layout = buildLayout(this.topo, this.comps)
    this.validator = new EngineeringCollisionValidator(this.layout, this.topo)
    this.nav = new EngineerNavigationController(this.layout, this.validator)
    this.loco = new Locomotion((x, z) => this.nav.heightAt(x, z))
    this.valves = new ValveOperationController({
      getValves: () => get().valves,
      setValve: (id, patch) => set((s) => ({ valves: { ...s.valves, [id]: { ...(s.valves[id] ?? {}), ...patch } as ValveRuntime } })),
      log,
    })

    const collision = this.validator.validateScene()
    const tankOptions: Record<string, string[]> = {}
    for (const m of MANIFOLDS) tankOptions[m.id] = receivingTanks(this.topo, this.comps, m)
    set({ topologyIssues: this.topo.issues, collision, layoutAdjustments: this.layout.adjustments, tankOptions })
    for (const f of collision.findings.filter((x) => x.severity === 'error')) log('error', `Collision validation: ${f.detail}`)
    log('info', `Engineering data loaded: ${this.topo.edges.size} pipe segments, ${this.comps.size} components, ${this.nav.stiles.length} crossover stiles.`)
    for (const r of this.nav.unreachableRegions) log('warn', `Navigation: enclosed deck area near (${r.x.toFixed(1)}, ${r.z.toFixed(1)}) (${(r.cells * this.nav.cell * this.nav.cell).toFixed(1)} m²) cannot be connected by a crossover stile — unreachable.`)
    for (const c of this.comps.values()) if (!c.manifest) log('warn', `${c.id}: glb_id "${c.glbId}" has no asset — shown as placeholder, not operable.`)
    this.reset()
  }

  // ======================================================================== public commands
  label(id: string) {
    const c = this.comps.get(id)
    return c ? `${CLASS_LABEL[c.cls]} ${c.glbId}` : id
  }

  setSelection(fuel: Fuel, manifoldId: string, tankId: string) {
    if (get().status === 'RUNNING' || get().status === 'PAUSED' || get().status === 'WAITING') { log('warn', 'Stop the procedure before changing the selection.'); return }
    if (this.scenarioLock) { log('warn', `Selection locked by the ${this.scenarioLock} scenario.`); return }
    const m = MANIFOLDS.find((x) => x.id === manifoldId)
    if (!m || m.fuel !== fuel) { this.error(`Invalid selection: manifold ${manifoldId} does not carry ${fuel}.`); return }
    const tanks = get().tankOptions[manifoldId] ?? []
    if (!tanks.includes(tankId)) { this.error(`Invalid selection: ${tankId} is not reachable from ${manifoldId}.`); return }
    set({ selection: { fuel, manifoldId, tankId } })
    this.reset()
  }

  setTroubleshoot(on: boolean) {
    if (this.scenarioLock) { log('warn', `Troubleshoot mode locked by the ${this.scenarioLock} scenario.`); return }
    if (get().status !== 'READY' && get().status !== 'STOPPED' && get().status !== 'COMPLETE' && get().status !== 'FAULT') { log('warn', 'Troubleshoot mode can be changed only before starting.'); return }
    set({ troubleshoot: on })
    this.reset()
  }

  setTimeScale(k: number) { set({ timeScale: Math.max(0.25, Math.min(4, k)) }) }

  start() {
    const st = get().status
    if (st === 'PAUSED') return this.resume()
    if (st !== 'READY') { log('warn', `Start ignored (status ${st}). Use Reset first.`); return }
    if (this.scenarioLock) { log('warn', `Start ignored — the ${this.scenarioLock} scenario owns the fuel transfer. Reset the scenario first.`); return }
    if (!this.plan) { this.error('No lineup plan — check the selection.'); return }
    if (this.manualOps.size) { log('warn', `Start ignored — manual valve operation in progress (${[...this.manualOps.keys()].join(', ')}).`); return }
    set({ status: 'RUNNING' })
    log('info', `Procedure started: ${this.plan.manifold.fuel} via ${this.plan.manifold.id} → ${this.plan.tankId}.`)
    this.nextStep()
  }

  pause() {
    const st = get().status
    if (st !== 'RUNNING' && st !== 'WAITING') return
    this.voice.pause()
    set({ status: 'PAUSED' })
    log('info', 'Paused.')
  }

  resume() {
    if (get().status !== 'PAUSED' && !(get().voice.status === 'blocked')) return
    this.voice.resume()
    if (get().status === 'PAUSED') set({ status: this.waitingFor ? 'WAITING' : 'RUNNING' })
    log('info', 'Resumed.')
  }

  /** Interrupt the procedure. The engineer releases any element and stops; supply is stopped. */
  stop() {
    const st = get().status
    if (st === 'READY' || st === 'STOPPED' || st === 'LOADING') return
    this.voice.stop(true)
    if (this.visit?.token) { try { this.valves.endSession(this.visit.comp.id, this.visit.token) } catch { /* already released */ } }
    if (this.visit) this.setTask(this.visit.task, 'failed', 'Interrupted by Stop.')
    this.visit = null
    this.frame = null
    this.loco.stop()
    if (get().flow.supply !== 'STOPPED') { this.setSupply('STOPPED'); log('warn', 'Procedure interrupted — external supply stopped.') }
    this.waitingFor = null
    set({ status: 'STOPPED', confirmation: null, engineer: { ...get().engineer, stage: 'IDLE', note: 'Stopped' } })
    log('warn', 'Procedure stopped by user (interrupted).')
  }

  reset() {
    this.voice.stop(true)
    this.manualOps.clear()
    this.lineupKey = ''
    this.visit = null
    this.frame = null
    this.waitingFor = null
    this.lineupApproved = false
    this.overrides.clear()
    this.stepIdx = -1
    this.taskIdx = -1
    this.acc = 0
    this.pressure = 0
    this.flowKey = ''
    resetLogClock()
    const { manifoldId, tankId } = get().selection
    try {
      this.plan = planLineup(this.topo, this.comps, manifoldId, tankId)
    } catch (e) {
      this.plan = null
      this.error(`Lineup planning failed: ${(e as Error).message}`)
      return
    }
    this.steps = buildProcedure(this.plan, (id) => this.label(id))
    // valves: all closed (assumption) — troubleshoot opens one VERIFY_CLOSED valve partially
    const valveRecs = [...this.comps.values()].filter((c) => c.cls === 'valve').map((c) => ({ id: c.id, glbId: c.glbId }))
    const troubled = new Set<string>()
    if (get().troubleshoot) {
      const cand = this.plan.items.find((i) => i.action === 'VERIFY_CLOSED' && this.comps.get(i.componentId)?.cls === 'valve')
      if (cand) troubled.add(cand.componentId)
    }
    set({ valves: {} })
    this.valves.init(valveRecs, () => 0, troubled)
    const vol0 = (SIM.process.visualTankVolumeM3 * SIM.process.initialLevelPercent) / 100
    const tankVolumes: Record<string, number> = {}
    const tankFuel: Record<string, Fuel | null> = {}
    for (const c of this.comps.values()) if (c.cls === 'tank') { tankVolumes[c.id] = vol0; tankFuel[c.id] = vol0 > 0 ? get().selection.fuel : null }
    this.extAcc = 0
    // engineer start: free deck near the selected manifold
    const start = this.startPoint(manifoldId)
    this.loco.place(start.x, start.z, start.yaw)
    this.epoch++
    this.flowResult = null
    set({
      status: 'READY', phase: 'STANDBY', plan: this.plan, steps: this.snapshotSteps(), stepIndex: -1, taskIndex: -1, activeComponentId: null,
      flow: initialFlow, tankVolumes, tankFuel, confirmation: null, overrides: [], log: [],
      engineer: { stage: 'IDLE', x: start.x, z: start.z, yaw: start.yaw, speed: 0, distanceRemaining: 0, routeLength: 0, routeClearance: null, stilesUsed: 0, note: 'Standing by at the manifold' },
    })
    this.updateLineupPreview()
    log('info', `Ready: ${this.plan.manifold.label} → ${this.label(tankId)} (${tankId}). ${this.plan.items.length} lineup items, ${this.plan.issues.length} issue(s).`)
    for (const i of this.plan.issues) log(i.severity === 'error' ? 'error' : 'warn', `Lineup: ${i.message}`)
    if (troubled.size) log('warn', `TROUBLESHOOT: ${[...troubled].join(', ')} has been left partially open — the engineer must find it.`)
  }

  replayVoice() {
    const p = this.voice.replay()
    if (!p) log('warn', 'No voice has been played yet.')
    else log('info', `Replaying voice ${get().voice.voiceId ?? ''}.`)
  }

  /** Skip is permitted only for the voice explanation. Operations and confirmations cannot be skipped. */
  get canSkip() { return this.visit?.stage === 'EXPLAINING' }
  skip() {
    if (!this.canSkip) { log('warn', 'Skip is not permitted here — only the voice explanation can be skipped. Operations and safety confirmations cannot.'); return }
    this.voice.stop(true)
    this.visit!.voiceDone = true
    log('info', `Explanation for ${this.visit!.comp.id} skipped.`)
  }

  /** Answer the open confirmation dialog. */
  answer(optionId: string) {
    const w = this.waitingFor
    const c = get().confirmation
    if (!w || !c) return
    if (get().status === 'PAUSED') { log('warn', 'Resume before answering.'); return }
    if (optionId.startsWith('override:')) {
      const id = optionId.slice('override:'.length)
      this.overrides.add(id)
      set((s) => ({ overrides: [...s.overrides, { componentId: id, at: this.simTime }] }))
      log('warn', `TRAINER OVERRIDE: ${id} (${this.label(id)}) declared closed / not part of the flow path. Logged.`)
      // once every lineup error is isolated by an override, the lineup can be confirmed normally
      const open = (this.plan?.issues ?? []).filter((i) => i.severity === 'error' && !(i.overridable && this.overrides.has(i.overridable)))
      const options = c.options.filter((o) => o.id !== optionId).map((o) => (o.id === 'confirm' && open.length === 0 ? { ...o, label: 'Confirm approved lineup (with logged override)', kind: 'primary' as const } : o))
      this.ask(w.kind, w.stepId, { ...c, options, details: [...(c.details ?? []), `Override recorded: ${id} treated as closed.`] })
      return
    }
    this.waitingFor = null
    set({ confirmation: null, status: 'RUNNING' })
    const step = this.steps[this.stepIdx]
    if (w.kind === 'lineup') {
      this.lineupApproved = true
      log('info', `Lineup confirmed as approved lineup${this.overrides.size ? ` (overrides: ${[...this.overrides].join(', ')})` : ''}.`)
      return
    }
    if (w.kind === 'foundOpen') {
      const v = this.visit!
      if (optionId === 'close') { v.corrected = true; v.target = 0; v.expected = 'CLOSED'; this.beginOperate(v, 'OPERATE', 0); log('info', `${v.comp.id}: closing valve found open (confirmed by trainee).`) }
      else this.fault(`${v.comp.id} found open and not closed — lineup cannot be verified.`)
      return
    }
    log('info', `S${step.number}: "${c.options.find((o) => o.id === optionId)?.label ?? optionId}" confirmed.`)
    this.onStepConfirmed(step, optionId)
  }

  dispose() { this.voice.dispose() }

  // ======================================================================== frame loop
  update(dtReal: number) {
    for (const f of this.tickers) f(dtReal)
    this.updateManual(Math.min(0.1, dtReal))
    const st = get().status
    if (st !== 'RUNNING' && st !== 'WAITING') {
      // scenario-driven transfer: same flow / tank / engineer simulation, without the procedure steps
      if (this.scenarioLock && st === 'READY') {
        this.extAcc += Math.min(0.1, dtReal) * get().timeScale
        let n = 0
        while (this.extAcc >= FIXED_DT && n++ < 32) {
          this.extAcc -= FIXED_DT
          this.simTime += FIXED_DT
          this.loco.update(FIXED_DT)
          this.updateFlow(FIXED_DT)
          if (get().status !== 'READY') break
        }
        if (this.simTime - this.lastPublish > 0.1) this.publishEngineer()
      }
      return
    }
    this.acc += Math.min(0.1, dtReal) * get().timeScale
    let n = 0
    while (this.acc >= FIXED_DT && n++ < 32) {
      this.acc -= FIXED_DT
      this.tick(FIXED_DT)
      const s2 = get().status
      if (s2 !== 'RUNNING' && s2 !== 'WAITING') break
    }
    if (this.simTime - this.lastPublish > 0.1) this.publishEngineer()
  }

  private tick(dt: number) {
    this.simTime += dt
    this.loco.update(dt)
    if (this.visit) this.updateVisit(this.visit, dt)
    this.updateFlow(dt)
    if (!this.visit && !this.waitingFor && get().status === 'RUNNING') this.advanceStep()
  }

  // ======================================================================== steps
  private nextStep() {
    if (this.stepIdx >= 0) {
      const cur = this.steps[this.stepIdx]
      if (cur.status === 'active') cur.status = 'done'
    }
    this.stepIdx++
    this.taskIdx = -1
    this.stepStarted = false
    if (this.stepIdx >= this.steps.length) {
      set({ status: 'COMPLETE', phase: 'COMPLETE', steps: this.snapshotSteps(), activeComponentId: null })
      log('info', 'Procedure complete.')
      return
    }
    const s = this.steps[this.stepIdx]
    s.status = 'active'
    set({ phase: s.phase, stepIndex: this.stepIdx, taskIndex: -1, steps: this.snapshotSteps() })
    log('info', `Step ${s.number}: ${s.title} (${s.pdfRef}).`)
  }

  /** Called every tick when no visit and no dialog is open. */
  private advanceStep() {
    const s = this.steps[this.stepIdx]
    if (!s) return
    if (!this.stepStarted) {
      this.stepStarted = true
      // Lineup approval gate: before the first valve operation of the session
      if (!this.lineupApproved && s.tasks.some((t) => t.action === 'OPEN' || t.action === 'CLOSE')) {
        const s04 = this.steps.find((x) => x.id === 'S04')!
        this.ask('lineup', s.id, { ...s04.confirm!, title: `${s04.confirm!.title} (required before operating any valve)` })
        return
      }
      if (s.id === 'S11' && get().flow.supply !== 'STOPPED' && this.tankPercent() < SIM.process.targetPercent) { this.stepStarted = false; return }
      if (s.kind === 'INFO') { s.status = 'skipped'; log('info', `Step ${s.number}: ${s.note}`); this.nextStep(); return }
      if (s.kind === 'CONFIRM' || s.kind === 'SUPPLY') { this.ask('step', s.id, s.confirm!); return }
      if (s.kind === 'MONITOR') return // waits for its condition in updateFlow / monitorCondition
      if (s.id === 'S04' && !this.lineupApproved) { this.ask('lineup', s.id, s.confirm!); return }
    }
    if (s.kind === 'MONITOR') {
      if (this.monitorReady(s)) { this.ask('step', s.id, s.confirm!) }
      return
    }
    // tasks
    const next = s.tasks.findIndex((t) => t.status === 'pending')
    if (next < 0) { this.nextStep(); return }
    if (s.id === 'S11' && get().flow.supply !== 'STOPPED') return
    this.taskIdx = next
    this.beginVisit(s.tasks[next])
  }

  private monitorReady(s: ProcedureStep) {
    const pct = this.tankPercent()
    if (s.id === 'S08') return true // increase rate right after initial flow verification
    if (s.id === 'S10') return pct >= SIM.process.toppingOffPercent
    return true
  }

  private onStepConfirmed(s: ProcedureStep, optionId: string) {
    switch (s.id) {
      case 'S06':
        this.setSupply('INITIAL')
        log('info', `Supplier pump started at initial rate ${SIM.process.exampleInitialRateM3h} m³/h (example value).`)
        this.nextStep()
        return
      case 'S08':
        this.setSupply('NORMAL')
        log('info', `Rate increased to ${SIM.process.exampleTransferRateM3h} m³/h (example value).`)
        this.nextStep()
        return
      case 'S10':
        this.setSupply('TOPPING_OFF')
        log('info', `Topping-off: rate reduced to ${SIM.process.exampleInitialRateM3h} m³/h.`)
        this.nextStep()
        return
      case 'S11':
        this.setSupply('STOPPED')
        log('info', 'Supplier shutdown coordinated — flow stopped.')
        if (optionId === 'stop-only') {
          for (const t of s.tasks) { t.status = 'skipped'; t.result = 'Isolation per vessel procedure (not simulated).' }
          set({ steps: this.snapshotSteps() })
        }
        return // tasks (close lineup) follow in advanceStep
      default:
        if (s.tasks.length === 0) this.nextStep()
    }
  }

  private ask(kind: 'step' | 'lineup' | 'foundOpen', stepId: string, spec: ConfirmSpec) {
    this.waitingFor = { kind, stepId }
    const conf: PendingConfirmation = { stepId, key: `${kind}:${stepId}:${this.simTime.toFixed(2)}`, ...spec }
    set({ confirmation: conf, status: get().status === 'PAUSED' ? 'PAUSED' : 'WAITING' })
  }

  // ======================================================================== visits
  private beginVisit(task: EngineerTask) {
    const comp = this.comps.get(task.componentId)
    if (!comp) { this.setTask(task, 'failed', 'Unknown component id.'); this.fault(`Invalid component id ${task.componentId} in procedure.`); return }
    this.setTask(task, 'active')
    const v: Visit = { task, comp, stage: 'PLANNING', stand: null, path: null, script: null, token: null, stageT: 0, voiceDone: false, target: null, expected: null, corrected: false }
    this.visit = v
    set({ activeComponentId: comp.id, taskIndex: this.taskIdx })
    this.planVisit(v)
  }

  private planVisit(v: Visit) {
    const placed = this.layout.components.get(v.comp.id)
    if (!placed) { this.failVisit(v, `${v.comp.id} has no placed 3D position.`); return }
    const from = { x: this.loco.pos.x, z: this.loco.pos.z }
    const sp = chooseStandPoint(placed, this.opening(v.comp.id), from, this.nav, this.validator)
    if (!sp.ok) { this.failVisit(v, sp.reason); return }
    v.stand = sp.stand
    const dist = Math.hypot(sp.stand.x - from.x, sp.stand.z - from.z)
    this.setStage(v, 'PLANNING', `Operating position: ${sp.stand.note}`)
    if (dist < 0.08) { this.startTurn(v); return }
    const path = this.nav.findPath(from, sp.stand)
    if (!path.ok) { this.failVisit(v, `No navigation route to ${v.comp.id}: ${path.reason}`); return }
    // independent check of the route against the collision obstacles (never bypassed)
    // (segments on a crossover stile are excluded: there the engineer steps over the pipe on treads)
    const minAllowed = SIM.engineer.bodyRadiusM - 0.08
    let rc = { d: Infinity, id: '', x: 0, z: 0 }
    const wp = path.waypoints
    for (let i = 1; i < wp.length; i++) {
      if (wp[i - 1].stileId !== null || wp[i].stileId !== null) continue
      const seg = this.validator.routeClearance([{ x: wp[i - 1].p.x, z: wp[i - 1].p.z }, { x: wp[i].p.x, z: wp[i].p.z }], 0.1, new Set([v.comp.id]))
      if (seg.d < rc.d && !this.nearStile(seg.x, seg.z)) rc = seg
    }
    if (rc.d < minAllowed) {
      this.failVisit(v, `Route to ${v.comp.id} fails collision validation: ${(rc.d * 1000).toFixed(0)} mm from ${rc.id} at (${rc.x.toFixed(2)}, ${rc.z.toFixed(2)}).`)
      return
    }
    v.path = path
    set({ engineer: { ...get().engineer, routeLength: path.length, routeClearance: path.minClearance, stilesUsed: path.stilesUsed.length } })
    this.setStage(v, 'WALKING', `Walking ${path.length.toFixed(1)} m to ${this.label(v.comp.id)}${path.stilesUsed.length ? ` (${path.stilesUsed.length} crossover stile${path.stilesUsed.length > 1 ? 's' : ''})` : ''}`)
    this.loco.walk(path, () => { if (this.visit === v) this.startTurn(v) })
  }

  private nearStile(x: number, z: number) {
    return this.nav.stiles.some((s) => Math.hypot(s.centre.x - x, s.centre.z - z) < SIM.stile.halfLengthM + 0.4)
  }

  private startTurn(v: Visit) {
    this.setStage(v, 'TURNING', `Facing ${this.label(v.comp.id)}`)
    this.loco.turnTo(v.stand!.yaw, () => { if (this.visit === v) this.startExplain(v) })
  }

  private startExplain(v: Visit) {
    const placed = this.layout.components.get(v.comp.id)!
    v.script = new InteractionScript(this.ctx(placed), 'EXPLAIN')
    v.voiceDone = false
    this.setStage(v, 'EXPLAINING', v.comp.voiceId ? `Explaining (voice ${v.comp.voiceId})` : 'Explaining (no voice file — text only)')
    this.voice.play({ voiceId: v.comp.voiceId, url: v.comp.voiceUrl, componentId: v.comp.id, transcript: v.comp.manifest?.voiceTranscript ?? null })
  }

  private afterExplain(v: Visit) {
    const id = v.comp.id
    const op = this.opening(id)
    const placed = this.layout.components.get(id)!
    switch (v.task.action) {
      case 'OPEN':
        v.expected = 'OPEN'
        if (op >= 0.98) { this.beginOperate(v, 'CHECK', 1); log('info', `${id} already open — checking.`) }
        else { v.target = 1; this.beginOperate(v, 'OPERATE', 1) }
        return
      case 'CLOSE':
        v.expected = 'CLOSED'
        if (op <= 0.02) this.beginOperate(v, 'CHECK', 0)
        else { v.target = 0; this.beginOperate(v, 'OPERATE', 0) }
        return
      case 'VERIFY_CLOSED':
        v.expected = 'CLOSED'
        if (v.comp.cls !== 'valve') { this.inspect(v, placed); return }
        this.beginOperate(v, 'CHECK', 0)
        return
      case 'INSPECT':
        this.inspect(v, placed)
        return
    }
  }

  private inspect(v: Visit, placed: NonNullable<ReturnType<PlantLayout['components']['get']>>) {
    v.script = new InteractionScript(this.ctx(placed), 'INSPECT')
    this.setStage(v, 'INSPECTING', `Inspecting ${this.label(v.comp.id)}`)
  }

  private beginOperate(v: Visit, mode: 'OPERATE' | 'CHECK', target: number) {
    const placed = this.layout.components.get(v.comp.id)!
    if (!v.comp.manifest?.operable) { this.failVisit(v, `${v.comp.id} (${v.comp.glbId}) has no operable mechanism — cannot ${mode === 'OPERATE' ? 'operate' : 'check'} it.`); return }
    v.script = new InteractionScript(this.ctx(placed), mode, target)
    this.setStage(v, 'REACHING', `${mode === 'OPERATE' ? (target > 0.5 ? 'Opening' : 'Closing') : 'Checking'} ${this.label(v.comp.id)}`)
  }

  private ctx(placed: NonNullable<ReturnType<PlantLayout['components']['get']>>) {
    return {
      comp: placed,
      getOpening: () => this.opening(placed.id),
      yaw: this.loco.yaw,
      shoulder: (s: 'L' | 'R') => this.shoulder(s),
      reach: (s: 'L' | 'R') => this.rig?.reachLength(s) ?? 0.54,
    }
  }

  private shoulder(s: 'L' | 'R') {
    if (this.rig) return this.rig.shoulder(s)
    const left = Locomotion.leftOf(this.loco.yaw)
    return new Vector3(this.loco.pos.x, this.loco.pos.y + 1.42, this.loco.pos.z).addScaledVector(left, s === 'L' ? 0.19 : -0.19)
  }

  private updateVisit(v: Visit, dt: number) {
    v.stageT += dt
    if (v.stage === 'EXPLAINING') {
      const vs = get().voice.status
      const textOnly = vs === 'missing' || vs === 'error'
      if (!v.voiceDone && (vs === 'ended' || (textOnly && v.stageT >= TEXT_EXPLAIN_S))) {
        v.voiceDone = true
        if (vs === 'error') log('error', `Voice for ${v.comp.id}: ${get().voice.message ?? 'audio error'} — explanation shown as text.`)
        if (vs === 'missing') log('warn', `${v.comp.id} (${v.comp.glbId}): no voice file — explanation shown as text.`)
      }
      if (v.voiceDone && v.script) v.script.finishExplain()
    }
    if (!v.script) return
    const f = v.script.update(dt)
    this.frame = f
    const id = v.comp.id
    if (f.handsOnElement && !v.token && v.comp.cls === 'valve') {
      try { v.token = this.valves.beginSession(id, v.expected === 'OPEN' ? 'OPEN' : 'CLOSED') } catch (e) { this.failVisit(v, (e as Error).message); return }
      const verb = v.script.mode === 'CHECK' ? 'Checking position of' : v.target !== null && v.target > 0.5 ? 'Opening' : 'Closing'
      this.setStage(v, v.script.mode === 'CHECK' ? 'CHECKING' : 'OPERATING', `${verb} ${this.label(id)} — hands on operating element`)
    }
    if (f.opening !== null && v.token) {
      try { this.valves.advance(id, v.token, f.opening) } catch (e) { this.failVisit(v, (e as Error).message); return }
    }
    if (v.token && !f.handsOnElement && f.label === 'RELEASE') {
      this.valves.endSession(id, v.token)
      v.token = null
      this.setStage(v, 'RELEASING', 'Releasing')
    }
    if (!f.done) return
    if (v.token) { this.valves.endSession(id, v.token); v.token = null }
    this.frame = null
    if (v.stage === 'EXPLAINING') { this.afterExplain(v); return }
    this.validateVisit(v)
  }

  private validateVisit(v: Visit) {
    this.setStage(v, 'VALIDATING', 'Validating result')
    const id = v.comp.id
    const t = v.task
    if (v.comp.cls === 'valve' && v.expected) {
      const r = this.valves.verify(id, v.expected)
      if (!r.ok) {
        if (t.action === 'VERIFY_CLOSED' && !v.corrected && this.opening(id) > 0.02) {
          log('warn', `${id}: expected CLOSED but found ${(this.opening(id) * 100).toFixed(0)}% open.`)
          this.ask('foundOpen', this.steps[this.stepIdx].id, {
            title: `Valve found open: ${this.label(id)}`,
            message: `${id} must be closed to isolate an unintended path, but it is ${(this.opening(id) * 100).toFixed(0)}% open. Close it now?`,
            details: [t.reason],
            options: [{ id: 'close', label: 'Close the valve', kind: 'primary' }, { id: 'abort', label: 'Abort procedure', kind: 'danger' }],
          })
          return
        }
        this.failVisit(v, r.message)
        return
      }
      log('info', r.message)
      this.finishVisit(v, r.message)
      return
    }
    // inspections
    const c = v.comp
    let result = 'Inspected.'
    if (c.cls === 'gauge') {
      const wetted = this.flowResult?.wettedGauges.includes(id) ?? false
      result = `Pressure ${wetted ? this.pressure.toFixed(2) : '0.00'} kgf/cm² (limit ${SIM.process.nominalPressureKgfCm2} nominal, ${SIM.process.testPressureKgfCm2} test).`
      if (wetted && this.pressure > SIM.process.testPressureKgfCm2) { this.failVisit(v, `${id}: pressure ${this.pressure.toFixed(2)} kgf/cm² exceeds limits.`); return }
    } else if (c.cls === 'tank') {
      const fl = this.flowResult
      if (get().flow.supply !== 'STOPPED') {
        if (!fl?.intendedReached) { this.failVisit(v, `Flow does not reach ${id} — check lineup.`); return }
        result = `Level ${this.tankPercent().toFixed(1)}% and rising — flow reaches the intended tank.`
      } else result = `Level ${this.tankPercent(id).toFixed(1)}%.`
    } else if (c.cls === 'relief') {
      result = 'Relief valve seated; automatic device — inspected, not operated.'
    } else if (c.cls === 'coupling') {
      result = 'Coupling visually inspected (no leakage indicated).'
    } else if (c.cls === 'unknownInline' || c.cls === 'unknown') {
      result = `Unidentified item (glb_id ${c.glbId}) — state UNKNOWN; reported, not operated.`
    }
    log('info', `${id}: ${result}`)
    this.finishVisit(v, result)
  }

  private finishVisit(v: Visit, result: string) {
    this.setTask(v.task, 'done', result)
    this.visit = null
    this.frame = null
    set({ engineer: { ...get().engineer, stage: 'IDLE', note: 'Task complete' } })
  }

  private failVisit(v: Visit, reason: string) {
    if (v.token) { try { this.valves.endSession(v.comp.id, v.token) } catch { /* ignore */ } v.token = null }
    this.setTask(v.task, 'failed', reason)
    this.visit = null
    this.frame = null
    this.loco.stop()
    this.fault(reason)
  }

  private setStage(v: Visit, stage: EngineerStage, note: string) {
    v.stage = stage
    v.stageT = 0
    set({ engineer: { ...get().engineer, stage, note } })
  }

  private setTask(t: EngineerTask, status: EngineerTask['status'], result?: string) {
    t.status = status
    if (result) t.result = result
    set({ steps: this.snapshotSteps() })
  }

  // ======================================================================== flow
  private setSupply(mode: 'STOPPED' | 'INITIAL' | 'NORMAL' | 'TOPPING_OFF') {
    const rate = mode === 'NORMAL' ? SIM.process.exampleTransferRateM3h : mode === 'STOPPED' ? 0 : SIM.process.exampleInitialRateM3h
    set({ flow: { ...get().flow, supply: mode, rateM3h: rate } })
    this.flowKey = ''
  }

  private updateFlow(dt: number) {
    const plan = this.plan
    if (!plan) return
    this.updateLineupPreview()
    const fl = get().flow
    const running = fl.supply !== 'STOPPED'
    const valves = get().valves
    const key = `${fl.supply}|${Object.values(valves).map((v) => (v.opening > 0.02 ? 1 : 0)).join('')}|${[...this.overrides].join(',')}`
    if (key !== this.flowKey) {
      this.flowKey = key
      const r = simulateFlow(this.topo, this.comps, {
        sourceNodeId: plan.manifold.openEndId, supplyRunning: running, valveOpening: (id) => valves[id]?.opening ?? 0,
        overriddenClosed: this.overrides, intendedTankId: plan.tankId,
      })
      this.flowResult = r
      set({ flow: { ...get().flow, flowingEdges: [...r.flowingEdges], wettedEdges: [...r.wettedEdges], sinks: r.sinks } })
      if (running) {
        if (r.unexpectedSinks.length) {
          const what = r.unexpectedSinks.map((s) => `${s.id} (${s.kind === 'tank' ? 'unintended tank' : s.kind === 'vent' ? 'air vent — overflow/spill' : 'open pipe end — SPILL'})`).join(', ')
          this.addAlarm(`Unexpected transfer: ${what}`)
          this.setSupply('STOPPED')
          this.fault(`Unexpected transfer path — ${what}. Supply stopped (emergency stop).`)
          return
        }
      }
    }
    // pressure indication (training model)
    const r = this.flowResult
    const target = !running ? 0 : r?.blocked ? SIM.process.testPressureKgfCm2 * 1.15 : 0.6 + (SIM.process.nominalPressureKgfCm2 - 0.6) * (fl.rateM3h / SIM.process.exampleTransferRateM3h)
    this.pressure += (target - this.pressure) * Math.min(1, dt * 1.5)
    if (running && r?.blocked && this.pressure > SIM.process.testPressureKgfCm2) {
      this.addAlarm(`High line pressure ${this.pressure.toFixed(2)} kgf/cm² — no open path to a tank`)
      this.setSupply('STOPPED')
      this.fault('High pressure: supply against a closed line. Supply stopped.')
      return
    }
    let tankVolumes = get().tankVolumes
    if (running && r?.intendedReached) {
      const dV = (fl.rateM3h / 3600) * dt * (fl.supply === 'INITIAL' ? SIM.process.initialFlowTimeCompression : SIM.process.transferTimeCompression)
      tankVolumes = { ...tankVolumes, [plan.tankId]: tankVolumes[plan.tankId] + dV }
      const pct = this.tankPercent(plan.tankId, tankVolumes)
      if (pct >= SIM.process.lahhPercent) {
        this.addAlarm(`LAHH ${plan.tankId}: ${pct.toFixed(1)}%`)
        set({ tankVolumes })
        this.setSupply('STOPPED')
        this.fault(`Tank high-high level alarm (${pct.toFixed(1)}%). Supply stopped.`)
        return
      }
      const tankFuel = get().tankFuel[plan.tankId] === plan.manifold.fuel ? get().tankFuel : { ...get().tankFuel, [plan.tankId]: plan.manifold.fuel }
      set({ tankVolumes, tankFuel, flow: { ...get().flow, receivedM3: get().flow.receivedM3 + dV, pressureKgfCm2: this.pressure } })
    } else if (Math.abs(get().flow.pressureKgfCm2 - this.pressure) > 0.005) {
      set({ flow: { ...get().flow, pressureKgfCm2: this.pressure } })
    }
  }

  private addAlarm(a: string) {
    set({ flow: { ...get().flow, alarms: [...get().flow.alarms, a] } })
    log('error', `ALARM: ${a}`)
  }

  tankPercent(id = this.plan?.tankId ?? '', vols = get().tankVolumes) {
    return ((vols[id] ?? 0) / SIM.process.visualTankVolumeM3) * 100
  }

  // ======================================================================== manual valve operation
  /**
   * Manual open / close of one valve by the trainee (component control panel). Uses the same
   * session-gated ValveOperationController as the engineer: the opening moves over the valve's stroke
   * time, the GLB mechanism follows it every frame, and the result is verified against the rendered
   * mechanism pose. Refused while the autonomous procedure owns the valves or the valve is busy.
   */
  manualAvailability(id: string): { ok: true } | { ok: false; reason: string } {
    const c = this.comps.get(id)
    if (!c || c.cls !== 'valve') return { ok: false, reason: 'Not a valve.' }
    const m = c.manifest
    if (!m || !m.operable) return { ok: false, reason: `${m?.displayName ?? c.glbId} has no manual operating element in its GLB — not operable.` }
    const st = get().status
    if (st === 'RUNNING' || st === 'PAUSED' || st === 'WAITING') return { ok: false, reason: 'The autonomous procedure is in progress — the engineer operates the valves. Stop the procedure to operate manually.' }
    if (st === 'LOADING' || st === 'ERROR') return { ok: false, reason: `Not available (status ${st}).` }
    const v = get().valves[id]
    if (!v) return { ok: false, reason: 'Valve not registered.' }
    if (v.session) return { ok: false, reason: 'Valve is already being operated.' }
    return { ok: true }
  }

  /** Stroke time of the operating element (training values: turns × 1.2 s for handwheels, 2 s for a lever). */
  strokeSeconds(id: string) {
    const mech = this.comps.get(id)?.manifest?.mechanism
    if (!mech) return 3
    if (mech.kind === 'QUARTER_TURN_LEVER') return 2
    if (mech.kind === 'HANDWHEEL_RISING_STEM' || mech.kind === 'GEARBOX_BUTTERFLY') return Math.max(2, mech.turnsPerStroke * 1.2)
    return 3
  }

  manualOperate(id: string, target: 'OPEN' | 'CLOSED') {
    const av = this.manualAvailability(id)
    if (!av.ok) { log('warn', `Manual ${target === 'OPEN' ? 'open' : 'close'} ${id} refused: ${av.reason}`); return false }
    const v = get().valves[id]
    if ((target === 'OPEN' && v.opening >= 0.98) || (target === 'CLOSED' && v.opening <= 0.02)) { log('info', `${id} is already ${target}.`); return false }
    const token = this.valves.beginSession(id, target)
    this.manualOps.set(id, { token, target, settle: 0 })
    log('info', `MANUAL: ${id} (${this.label(id)}) ${target === 'OPEN' ? 'opening' : 'closing'} — stroke ${this.strokeSeconds(id).toFixed(1)} s.`)
    return true
  }

  private updateManual(dt: number) {
    if (!this.manualOps.size) return
    const step = dt * get().timeScale
    for (const [id, op] of [...this.manualOps]) {
      const v = get().valves[id]
      if (!v || v.session !== op.token) { this.manualOps.delete(id); continue }
      const goal = op.target === 'OPEN' ? 1 : 0
      if (v.opening !== goal) {
        const rate = step / this.strokeSeconds(id)
        const next = Math.abs(goal - v.opening) <= rate ? goal : v.opening + Math.sign(goal - v.opening) * rate
        this.valves.advance(id, op.token, next, 1, 'manual')
        continue
      }
      // at the end position: let the renderer report the mechanism pose, then verify and release
      op.settle += dt
      if (op.settle < 0.15) continue
      this.valves.endSession(id, op.token)
      this.manualOps.delete(id)
      const r = this.valves.verify(id, op.target)
      log(r.ok ? 'info' : 'error', `MANUAL: ${r.message}`)
    }
    this.updateLineupPreview()
  }

  /** Valve lineup preview (no supply): which edges / sinks the selected manifold reaches through open valves. */
  updateLineupPreview() {
    const plan = this.plan
    if (!plan) return
    const valves = get().valves
    const key = Object.values(valves).map((v) => (v.opening > 0.02 ? 1 : 0)).join('') + '|' + plan.manifold.openEndId
    if (key === this.lineupKey) return
    this.lineupKey = key
    const r = simulateFlow(this.topo, this.comps, {
      sourceNodeId: plan.manifold.openEndId, supplyRunning: true, valveOpening: (id) => valves[id]?.opening ?? 0,
      overriddenClosed: new Set(), intendedTankId: plan.tankId,
    })
    set({ flow: { ...get().flow, lineupEdges: [...r.wettedEdges], lineupSinks: r.sinks } })
  }

  // ======================================================================== scenario transfer API
  /** Lineup valves the plan opens (route, tank and gauge root valves), in route order. */
  /** Record the same logged acknowledgement the procedure requires for overridable lineup errors
   *  (e.g. the unidentified inline item on the HFO route). Returns the ids overridden; non-overridable errors are returned in `blocking`. */
  acknowledgeLineupOverrides(): { overridden: string[]; blocking: string[] } {
    const overridden: string[] = []
    const blocking: string[] = []
    for (const i of this.plan?.issues ?? []) {
      if (i.severity !== 'error') continue
      if (!i.overridable) { blocking.push(i.message); continue }
      if (this.overrides.has(i.overridable)) continue
      this.overrides.add(i.overridable)
      overridden.push(i.overridable)
      set((s) => ({ overrides: [...s.overrides, { componentId: i.overridable!, at: this.simTime }] }))
      log('warn', `SCENARIO LINEUP ACKNOWLEDGEMENT: ${i.overridable} (${this.label(i.overridable)}) treated as closed / not part of the flow path, as in the bunkering procedure. Logged.`)
    }
    return { overridden, blocking }
  }

  /** Sinks the route reaches with supply running, honouring logged overrides (same model as updateFlow). */
  routeSinks(): { id: string; kind: string }[] {
    const plan = this.plan
    if (!plan) return []
    const valves = get().valves
    return simulateFlow(this.topo, this.comps, {
      sourceNodeId: plan.manifold.openEndId, supplyRunning: true, valveOpening: (id) => valves[id]?.opening ?? 0,
      overriddenClosed: this.overrides, intendedTankId: plan.tankId,
    }).sinks
  }

  lineupOpenValves() {
    return (this.plan?.items ?? []).filter((i) => i.action === 'OPEN' && this.comps.get(i.componentId)?.cls === 'valve').map((i) => i.componentId)
  }

  /** Start the external supply for a scenario-owned transfer (status READY, lineup in place). */
  startScenarioTransfer(owner: string, mode: 'INITIAL' | 'NORMAL'): { ok: true } | { ok: false; reason: string } {
    if (this.scenarioLock !== owner) return { ok: false, reason: 'The transfer is not owned by this scenario.' }
    if (get().status !== 'READY') return { ok: false, reason: `Simulation status is ${get().status}.` }
    if (!this.plan) return { ok: false, reason: 'No lineup plan.' }
    this.flowKey = ''
    this.setSupply(mode)
    log('info', `SCENARIO: fuel transfer started (${mode === 'INITIAL' ? SIM.process.exampleInitialRateM3h : SIM.process.exampleTransferRateM3h} m³/h) ${this.plan.manifold.id} → ${this.plan.tankId}.`)
    return { ok: true }
  }

  /** Emergency stop of the fuel transfer: external supply stopped at once (any mode). */
  emergencyStop(reason: string) {
    const running = get().flow.supply !== 'STOPPED'
    if (running) this.setSupply('STOPPED')
    log('error', `EMERGENCY STOP: ${reason}${running ? ' — fuel transfer stopped.' : ' (no transfer was running).'}`)
    if (get().status === 'RUNNING' || get().status === 'WAITING' || get().status === 'PAUSED') this.stop()
    return running
  }

  /** Walk the engineer to (x, z) along a collision-free deck route. */
  walkEngineerTo(x: number, z: number, note: string, onDone: () => void): { ok: true; lengthM: number } | { ok: false; reason: string } {
    const st = get().status
    if (st === 'RUNNING' || st === 'WAITING' || st === 'PAUSED') return { ok: false, reason: 'The procedure owns the engineer.' }
    const path = this.nav.findPath(this.loco.pos, { x, z })
    if (!path.ok) return { ok: false, reason: path.reason }
    this.epoch++
    set({ engineer: { ...get().engineer, stage: 'WALKING', note, routeLength: path.length } })
    this.loco.walk(path, () => { set({ engineer: { ...get().engineer, stage: 'IDLE', note: 'Arrived' } }); onDone() })
    return { ok: true, lengthM: path.length }
  }

  /** World position of the selected manifold connection (bunkering area). */
  manifoldPoint(manifoldId = get().selection.manifoldId) {
    const m = MANIFOLDS.find((x) => x.id === manifoldId)
    const n = m ? this.topo.nodes.get(m.openEndId) : null
    return n ? this.layout.toWorld({ x: n.x, y: n.y }) : null
  }

  // ======================================================================== helpers
  opening(id: string) { return get().valves[id]?.opening ?? 0 }

  /**
   * Where to stand to look at / work on a component (map teleport): the engineer's operating position
   * (chooseStandPoint, as in a procedure) when the component has one, otherwise the nearest free deck
   * spot around its footprint, facing it. `focus` = component centre (for the camera). Pure query.
   */
  teleportSpot(id: string, from: { x: number; z: number }): { ok: true; x: number; z: number; yaw: number; focus: Vector3; note: string } | { ok: false; reason: string } {
    const pc = this.layout.components.get(id)
    if (!pc?.obb) return { ok: false, reason: `${id} has no placed 3D position.` }
    const o = pc.obb
    const focus = new Vector3(o.c[0], o.c[1], o.c[2])
    try {
      const sp = chooseStandPoint(pc, this.opening(id), from, this.nav, this.validator)
      if (sp.ok) return { ok: true, x: sp.stand.x, z: sp.stand.z, yaw: sp.stand.yaw, focus, note: `operating position (${sp.stand.note})` }
    } catch { /* no operating geometry: use a free spot */ }
    // footprint half-extents on the deck, then rings of candidates outward, nearest to `from` first
    const ex = Math.abs(o.u[0][0]) * o.h[0] + Math.abs(o.u[1][0]) * o.h[1] + Math.abs(o.u[2][0]) * o.h[2]
    const ez = Math.abs(o.u[0][2]) * o.h[0] + Math.abs(o.u[1][2]) * o.h[1] + Math.abs(o.u[2][2]) * o.h[2]
    const toFrom = Math.atan2(from.x - focus.x, from.z - focus.z)
    for (let r = Math.hypot(ex, ez) * 0.75 + 0.6; r < Math.hypot(ex, ez) + 4; r += 0.25) {
      const cands: { x: number; z: number; d: number }[] = []
      for (let i = 0; i < 32; i++) {
        const a = toFrom + (i / 32) * Math.PI * 2
        const x = focus.x + Math.sin(a) * r, z = focus.z + Math.cos(a) * r
        if (this.nav.isFree(x, z)) cands.push({ x, z, d: Math.hypot(x - from.x, z - from.z) })
      }
      if (cands.length) {
        cands.sort((a, b) => a.d - b.d)
        const c = cands[0]
        return { ok: true, x: c.x, z: c.z, yaw: Math.atan2(focus.x - c.x, focus.z - c.z), focus, note: `free deck ${r.toFixed(1)} m from its centre` }
      }
    }
    return { ok: false, reason: `No free deck space next to ${id}.` }
  }

  /** Map teleport: place the idle engineer at a component (not while a procedure is in progress). */
  teleportEngineer(id: string): { ok: true; x: number; z: number; yaw: number; focus: Vector3 } | { ok: false; reason: string } {
    const rz = this.restrictedZone
    if (rz) {
      const spot = this.teleportSpot(id, this.loco.pos)
      if (spot.ok && Math.hypot(spot.x - rz.x, spot.z - rz.z) < rz.r) return { ok: false, reason: `Restricted area — ${rz.reason}. Personnel must not enter until it is declared safe.` }
    }
    const st = get().status
    if (st === 'RUNNING' || st === 'WAITING' || st === 'PAUSED') return { ok: false, reason: 'The procedure is in progress — Stop it before teleporting the engineer.' }
    if (st === 'LOADING' || st === 'ERROR') return { ok: false, reason: `Not available (status ${st}).` }
    const spot = this.teleportSpot(id, { x: this.loco.pos.x, z: this.loco.pos.z })
    if (!spot.ok) return spot
    this.loco.place(spot.x, spot.z, spot.yaw)
    this.epoch++
    set({ engineer: { ...get().engineer, stage: 'IDLE', x: spot.x, z: spot.z, yaw: spot.yaw, speed: 0, distanceRemaining: 0, note: `Teleported to ${this.label(id)}` } })
    log('info', `Engineer teleported to ${this.label(id)} (${id}): ${spot.note}.`)
    return spot
  }

  private fault(reason: string) {
    this.voice.stop(true)
    this.waitingFor = null
    const cur = this.steps[this.stepIdx]
    if (cur && cur.status === 'active') cur.status = 'failed'
    set({ status: 'FAULT', phase: 'FAULT', confirmation: null, steps: this.snapshotSteps(), engineer: { ...get().engineer, stage: 'IDLE', note: 'Stopped — fault' } })
    log('error', `FAULT: ${reason}`)
  }

  private error(msg: string) {
    log('error', msg)
    set({ status: 'ERROR', loadMessage: msg })
  }

  private startPoint(manifoldId: string) {
    const m = MANIFOLDS.find((x) => x.id === manifoldId)!
    const n = this.topo.nodes.get(m.openEndId)!
    const p = this.layout.toWorld({ x: n.x, y: n.y })
    for (const r of [0.8, 1.2, 1.6, 2.2]) {
      for (let k = 0; k < 8; k++) {
        const a = (k / 8) * Math.PI * 2
        const q = this.nav.nearestFree(p.x + Math.cos(a) * r, p.z + Math.sin(a) * r, 0.3)
        if (q && !this.validator.bodyClearance(q.x, q.z, '')) return { x: q.x, z: q.z, yaw: Math.atan2(p.x - q.x, p.z - q.z) }
      }
    }
    const q = this.nav.nearestFree(p.x, p.z, 3)
    if (!q) throw new Error(`No free deck space near manifold ${manifoldId}.`)
    return { x: q.x, z: q.z, yaw: 0 }
  }

  private publishEngineer() {
    this.lastPublish = this.simTime
    set({ engineer: { ...get().engineer, x: this.loco.pos.x, z: this.loco.pos.z, yaw: this.loco.yaw, speed: this.loco.speed, distanceRemaining: this.loco.remaining } })
  }

  private snapshotSteps(): ProcedureStep[] {
    return this.steps.map((s) => ({ ...s, tasks: s.tasks.map((t) => ({ ...t })) }))
  }

  /** Voice state mirror — VoiceAutomationManager.onChange is wired to this by the app. */
  static voiceToStore(s: VoiceState) { set({ voice: s }) }
}

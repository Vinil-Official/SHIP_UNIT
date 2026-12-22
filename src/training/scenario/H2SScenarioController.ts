/**
 * H₂S Emergency Alarm — scenario-based troubleshooting on the real bunkering simulation.
 *
 * Runs on the same TrainingSequenceManager and store as everything else (no second simulation):
 *  - Simulate: the configured transfer is selected, its lineup valves are opened with the existing
 *    session-gated valve controller (animated, verified), the external supply is started and fuel
 *    entering the intended tank is confirmed from the flow simulation and the tank volume;
 *  - the atmospheric monitor records a normal atmosphere, then the configured example release raises
 *    the reading; above the stop threshold the alarm latches (acknowledging does not clear it);
 *  - every flowchart node turns green only from validated simulation state (supply stopped and no
 *    flowing edge, engineer arrived at the safe area, an independent report below the clearance …);
 *  - restart: only after a SAFE independent measurement, notifications, personnel safety and a
 *    separate simulated authorization; validated lineup, never automatic.
 * Readings are configurable training examples (config/scenarioConfig), not a gas-dispersion model.
 */
import { H2S, SCENARIO_TRANSFER } from '../config/scenarioConfig'
import { SIM } from '../config/simConfig'
import type { TrainingSequenceManager } from '../procedure/TrainingSequenceManager'
import { log, trainingStore } from '../state/trainingStore'
import { GasExposure, releaseReading } from './gasExposure'
import { emptyNodes, initialGas, initialScenario, type FlowNodeId, type GasState, type Guidance, type NodeState, type ScenarioState, type ScenarioStatus } from './types'

export const H2S_SCENARIO_ID = 'h2s-emergency'

/** Scenario card registry (reusable: further scenarios add an entry and a controller). */
export interface ScenarioCard { id: string; name: string; category: string; trigger: string; correctiveAction: string; restartPolicy: string }
export const SCENARIO_CARDS: ScenarioCard[] = [{
  id: H2S_SCENARIO_ID,
  name: 'H₂S Emergency Alarm',
  category: 'Bunkering Emergency',
  trigger: `Atmospheric H₂S above ${H2S.stopPpm} ppm.`,
  correctiveAction: 'Stop bunkering immediately, activate emergency notifications, ensure personnel safety, request independent measurement and await authorization.',
  restartPolicy: 'No automatic restart.',
}]

/** Audible alarm output (browser: WebAudio horn; tests: a stub). */
export interface AlarmOutput { on(): void; off(): void }

type Phase = 'IDLE' | 'INIT_VALVES' | 'CONFIRM_FLOW' | 'NORMAL_ATMOS' | 'RELEASE' | 'EMERGENCY_STOP' | 'NOTIFY' | 'PERSONNEL'
  | 'MEASURE' | 'AUTH' | 'RESTART' | 'RESTART_CONFIRM' | 'DONE' | 'FAILED'

const STATUS_OF: Record<Phase, ScenarioStatus> = {
  IDLE: 'NOT_STARTED', INIT_VALVES: 'INITIALIZING', CONFIRM_FLOW: 'INITIALIZING', NORMAL_ATMOS: 'IN_PROGRESS', RELEASE: 'IN_PROGRESS',
  EMERGENCY_STOP: 'EMERGENCY_ACTIVE', NOTIFY: 'EMERGENCY_ACTIVE', PERSONNEL: 'EMERGENCY_ACTIVE', MEASURE: 'AWAITING_VERIFICATION',
  AUTH: 'AWAITING_AUTHORIZATION', RESTART: 'AWAITING_AUTHORIZATION', RESTART_CONFIRM: 'IN_PROGRESS', DONE: 'COMPLETED', FAILED: 'FAILED',
}

const RECIPIENTS = ['Bridge (officer of the watch)', 'Master', 'Chief Engineer', 'Bunker supplier / terminal (person in charge)']
const r1 = (v: number) => Math.round(v * 10) / 10

export class H2SScenarioController {
  private phase: Phase = 'IDLE'
  private t = 0 // scenario clock (real s × time scale)
  private monitorT = 0 // monitor clock (real s × time scale), runs always
  private exposure = new GasExposure(H2S.twaWindowH * 3600, H2S.stelWindowMin * 60)
  private source: { kind: 'none' } | { kind: 'release'; from: number } | { kind: 'decay'; from: number; c0: number } = { kind: 'none' }
  private ppm = 0
  private alarm = false
  private phaseT = 0
  private lastVol = 0
  private flowOkFor = 0
  private stopOkFor = 0
  private pendingMeasure: { id: number; due: number } | null = null
  private nextMeasureAt = 0
  private authDue: number | null = null
  private notifyDue: number | null = null
  private gasPublishedAt = -1
  private muster: { x: number; z: number } | null = null
  private measureSeq = 0

  constructor(private m: TrainingSequenceManager, private sound: AlarmOutput = { on() {}, off() {} }) {
    m.tickers.push((dt) => this.tick(dt))
  }

  // ------------------------------------------------------------------ state helpers
  private get s() { return trainingStore.getState().scenario }
  private patch(p: Partial<ScenarioState>) { trainingStore.setState((st) => ({ scenario: { ...st.scenario, ...p } })) }
  private node(id: FlowNodeId, state: NodeState, extra: { branch?: 'yes' | 'no' | null; note?: string } = {}) {
    const cur = this.s.nodes[id]
    if (cur.state === state && (extra.branch === undefined || cur.branch === extra.branch) && (extra.note === undefined || cur.note === extra.note)) return
    this.patch({ nodes: { ...this.s.nodes, [id]: { ...cur, state, ...extra } } })
  }
  private event(text: string, level: 'info' | 'warn' | 'error' = 'info') {
    this.patch({ events: [...this.s.events.slice(-79), { t: this.t, level, text }] })
    log(level, `SCENARIO: ${text}`)
  }
  private feedback(text: string, level: 'info' | 'warn' | 'error' = 'warn') { this.patch({ feedback: { level, text, at: this.t } }) }
  private setPhase(p: Phase) {
    this.phase = p
    this.phaseT = 0
    this.patch({ status: STATUS_OF[p], guidance: this.guidanceFor(p) })
  }
  get currentPhase() { return this.phase }
  private get active() { return this.phase !== 'IDLE' && this.phase !== 'DONE' && this.phase !== 'FAILED' }

  // ------------------------------------------------------------------ trainee actions
  /** Simulate: initialise a valid bunkering operation (the release follows only after it is verified). */
  simulate(): string | null {
    if (this.active) return this.refuse('The scenario is already running — Reset it to start again.')
    const st = trainingStore.getState()
    if (st.fpp) return this.refuse('Exit first-person view (Esc) before starting a scenario — it repositions the engineer.')
    if (st.status === 'RUNNING' || st.status === 'WAITING' || st.status === 'PAUSED') return this.refuse('The autonomous procedure is running — stop it before starting a scenario.')
    if (st.status === 'LOADING' || st.status === 'ERROR') return this.refuse(`The simulator is not ready (status ${st.status}).`)
    const tanks = st.tankOptions[SCENARIO_TRANSFER.manifoldId] ?? []
    if (!tanks.includes(SCENARIO_TRANSFER.tankId)) return this.refuse(`Configured receiving tank ${SCENARIO_TRANSFER.tankId} is not reachable from ${SCENARIO_TRANSFER.manifoldId}.`)
    this.m.scenarioLock = null
    const sel = st.selection
    if (sel.fuel !== SCENARIO_TRANSFER.fuel || sel.manifoldId !== SCENARIO_TRANSFER.manifoldId || sel.tankId !== SCENARIO_TRANSFER.tankId) this.m.setSelection(SCENARIO_TRANSFER.fuel, SCENARIO_TRANSFER.manifoldId, SCENARIO_TRANSFER.tankId)
    else this.m.reset()
    if (trainingStore.getState().status !== 'READY') return this.refuse('The bunkering simulation could not be initialised (see the event log).')
    this.m.scenarioLock = 'H₂S Emergency Alarm'
    this.m.restrictedZone = null
    this.resetGas()
    this.t = 0
    this.source = { kind: 'none' }
    this.muster = this.findMuster()
    trainingStore.setState({ scenario: { ...initialScenario(), id: H2S_SCENARIO_ID, nodes: { ...emptyNodes(), start: { state: 'done', branch: null } } } })
    this.sound.off()
    this.event(`Scenario started: ${SCENARIO_TRANSFER.fuel} ${SCENARIO_TRANSFER.manifoldId} → ${this.m.label(SCENARIO_TRANSFER.tankId)} (${SCENARIO_TRANSFER.tankId}).`)
    this.setPhase('INIT_VALVES')
    this.node('init', 'current')
    return null
  }

  /** Emergency stop: always available. */
  emergencyStop(): string | null {
    const was = trainingStore.getState().flow.supply !== 'STOPPED'
    this.m.emergencyStop(this.alarm ? `H₂S ${r1(this.ppm)} ppm — emergency stop by the trainee` : 'emergency stop by the trainee')
    if (!this.active) return null
    if (!was) { this.feedback('No fuel transfer is running.', 'info'); return null }
    this.event('Emergency stop pressed — fuel transfer stopped.', 'warn')
    if (!this.alarm) {
      // stopped before the emergency condition: the scenario cannot reach its trigger any more
      this.fail('Emergency stop used before the H₂S emergency condition was reached — the transfer stopped, so the scenario cannot continue. Reset the scenario to repeat it.')
      return null
    }
    this.patch({ restartLocked: true, restartLockReason: 'Emergency shutdown: H₂S emergency.' })
    return null
  }

  silenceAlarm() {
    if (!this.alarm) { this.feedback('No alarm is sounding.', 'info'); return }
    this.sound.off()
    this.patch({ alarmSilenced: true })
    this.event('Audible alarm acknowledged / silenced — the emergency remains active until safe conditions are verified.')
    this.feedback('Alarm acknowledged. Acknowledging does not clear the emergency.', 'info')
  }

  activateNotifications(): string | null {
    if (this.phase === 'EMERGENCY_STOP') return this.refuse('Stop bunkering first — the fuel transfer must be stopped before anything else.')
    if (this.phase !== 'NOTIFY') return this.refuse(this.s.notifications ? 'Emergency notifications have already been sent.' : 'No emergency requires notifications now.')
    if (this.notifyDue !== null) return this.refuse('Notifications are being sent — awaiting acknowledgement.')
    this.notifyDue = this.t + H2S.notificationAckS
    this.patch({ notifications: { at: this.t, recipients: RECIPIENTS, acknowledged: false } })
    this.event(`Emergency notifications sent (simulated) to: ${RECIPIENTS.join(', ')}.`, 'warn')
    return null
  }

  evacuatePersonnel(): string | null {
    if (this.phase === 'EMERGENCY_STOP') return this.refuse('Stop bunkering first.')
    if (this.phase === 'NOTIFY') return this.refuse('Activate the emergency notifications first.')
    if (this.phase !== 'PERSONNEL') return this.refuse(this.s.personnel === 'SAFE' ? 'Personnel are already at the safe area.' : 'Personnel evacuation is not required now.')
    if (this.s.personnel === 'EVACUATING') return this.refuse('Personnel are already moving to the safe area.')
    if (!this.muster) return this.fail('No reachable safe area found on the deck for this layout.')
    const r = this.m.walkEngineerTo(this.muster.x, this.muster.z, 'Evacuating to the safe area', () => this.arrived())
    if (!r.ok) return this.refuse(`Evacuation route not available: ${r.reason}`)
    this.patch({ personnel: 'EVACUATING' })
    this.event(`Personnel ordered to the safe area (${r.lengthM.toFixed(1)} m route).`, 'warn')
    return null
  }

  requestMeasurement(): string | null {
    if (this.phase === 'EMERGENCY_STOP' || this.phase === 'NOTIFY' || this.phase === 'PERSONNEL') return this.refuse('Complete the emergency actions first: stop bunkering, notifications, personnel safety.')
    if (this.phase !== 'MEASURE') return this.refuse('An independent measurement is not required now.')
    if (this.pendingMeasure) return this.refuse('A measurement is already being taken — wait for the report.')
    if (this.t < this.nextMeasureAt) return this.refuse(`Next measurement possible in ${Math.ceil(this.nextMeasureAt - this.t)} s.`)
    const id = ++this.measureSeq
    this.pendingMeasure = { id, due: this.t + H2S.measurementS }
    this.patch({ measurements: [...this.s.measurements, { id, requestedAt: this.t, reportedAt: null, ppm: null, verdict: 'PENDING', by: 'Qualified gas-measurement person (simulated) — portable detector, from outside the restricted area' }] })
    this.node('measure', 'current')
    this.node('dSafe', 'waiting', { branch: null, note: 'Awaiting the measurement report' })
    this.event(`Independent measurement #${id} requested.`)
    return null
  }

  requestAuthorization(): string | null {
    if (this.phase !== 'AUTH') return this.refuse(this.phase === 'MEASURE' ? 'Safe conditions have not been independently verified — authorization cannot be requested.' : 'Restart authorization is not available now.')
    if (this.authDue !== null) return this.refuse('Authorization request already pending.')
    this.authDue = this.t + H2S.authorizationS
    this.patch({ authorization: 'REQUESTED', authorizationNote: 'Request sent to the authorized person (Chief Engineer, simulated) — under review.' })
    this.node('auth', 'done')
    this.node('dAuth', 'waiting', { branch: null, note: 'Awaiting decision' })
    this.event('Restart authorization requested.')
    return null
  }

  manualRestart(): string | null {
    if (this.phase !== 'RESTART') return this.refuse(this.s.authorization === 'GRANTED' ? 'Restart already in progress.' : 'Restart is locked: authorization has not been granted.')
    const why = this.restartBlockers()
    if (why.length) { this.node('restart', 'alarm', { note: why[0] }); return this.refuse(`Restart refused: ${why.join(' ')}`) }
    const r = this.m.startScenarioTransfer(this.m.scenarioLock!, 'INITIAL')
    if (!r.ok) return this.refuse(`Restart refused: ${r.reason}`)
    this.patch({ restartLocked: false, restartLockReason: null })
    this.event('Manual restart by the trainee (authorized) — fuel transfer resumed.', 'warn')
    this.node('restart', 'current', { note: 'Confirming fuel flow into the tank' })
    this.flowOkFor = 0
    this.lastVol = this.volume()
    this.setPhase('RESTART_CONFIRM')
    return null
  }

  /** Reset the scenario (separate from acknowledging the alarm): stops the transfer, clears the state. */
  reset() {
    if (trainingStore.getState().flow.supply !== 'STOPPED') this.m.emergencyStop('scenario reset')
    this.m.scenarioLock = null
    this.m.restrictedZone = null
    this.sound.off()
    this.phase = 'IDLE'
    this.source = { kind: 'none' }
    this.pendingMeasure = null; this.authDue = null; this.notifyDue = null
    this.resetGas()
    trainingStore.setState({ scenario: initialScenario() })
    this.m.reset()
    log('info', 'SCENARIO: reset.')
  }

  /** Trainer / test hook: a further release (the alarm must re-activate). */
  injectRelease() {
    this.source = { kind: 'release', from: this.t }
    this.event('Further H₂S release injected (trainer).', 'warn')
  }

  // ------------------------------------------------------------------ simulation
  private tick(dtReal: number) {
    const dt = Math.min(0.1, Math.max(0, dtReal)) * trainingStore.getState().timeScale
    this.monitorT += dt
    this.t += dt
    this.phaseT += dt
    this.updateGas()
    if (this.active) this.step(dt)
    // elapsed time is informational: publish at 1 Hz, not every frame (each store write re-runs every subscriber)
    if ((this.active || this.phase === 'DONE') && Math.floor(this.t) !== Math.floor(trainingStore.getState().scenario.elapsedS)) this.patch({ elapsedS: this.t })
  }

  private reading() {
    const src = this.source
    if (src.kind === 'release') return releaseReading(H2S.releaseProfile, this.t - src.from)
    if (src.kind === 'decay') return src.c0 * Math.exp(-(this.t - src.from) / H2S.decayTauS)
    return 0
  }

  private updateGas() {
    this.ppm = this.reading()
    const simT = this.monitorT * H2S.simSecondsPerRealSecond
    this.exposure.add(simT, this.ppm)
    // the emergency condition latches the alarm; it clears only through verified safe conditions
    if (this.ppm > H2S.stopPpm && !this.alarm) this.trigger()
    if (this.monitorT - this.gasPublishedAt >= 0.2 || this.gasPublishedAt < 0) {
      this.gasPublishedAt = this.monitorT
      const twa = this.exposure.twa(), stel = this.exposure.stel()
      const g: GasState = { ppm: this.ppm, twa: twa.ppm, twaCoverage: twa.coverage, stel: stel.ppm, stelCoverage: stel.coverage, peak: this.exposure.peak, sensor: 'HEALTHY', alarm: this.alarm ? 'EMERGENCY' : 'NORMAL', monitoring: 'ACTIVE', simTimeS: simT }
      // publish only when a displayed value changes (idle monitoring at 0.0 ppm writes nothing)
      const o = trainingStore.getState().gas
      const k = (x: GasState) => [x.ppm.toFixed(1), x.twa.toFixed(2), x.stel.toFixed(2), x.peak.toFixed(1), x.alarm, Math.round(x.twaCoverage * 100), Math.round(x.stelCoverage * 100), Math.round(x.simTimeS / 60)].join('|')
      if (k(g) !== k(o)) trainingStore.setState({ gas: g })
    } else if ((trainingStore.getState().gas.alarm === 'EMERGENCY') !== this.alarm) {
      trainingStore.setState((st) => ({ gas: { ...st.gas, alarm: this.alarm ? 'EMERGENCY' : 'NORMAL', ppm: this.ppm } }))
    }
  }

  private resetGas() {
    this.exposure.reset(); this.monitorT = 0; this.ppm = 0; this.alarm = false; this.gasPublishedAt = -1
    trainingStore.setState({ gas: initialGas() })
  }

  private trigger() {
    this.alarm = true
    this.sound.on()
    trainingStore.setState((st) => ({ gas: { ...st.gas, alarm: 'EMERGENCY', ppm: this.ppm } }))
    log('error', `ALARM: H₂S EMERGENCY — ${r1(this.ppm)} ppm (> ${H2S.stopPpm} ppm). Stop bunkering immediately.`)
    if (!this.active && this.phase !== 'DONE') return
    const mp = this.m.manifoldPoint()
    const zone = mp ? { x: mp.x, z: mp.z, r: H2S.restrictedRadiusM } : null
    this.m.restrictedZone = zone ? { ...zone, reason: 'H₂S emergency in the bunkering area' } : null
    const transferring = trainingStore.getState().flow.supply !== 'STOPPED'
    // (re)activation: everything from the alarm onward must be done again
    const nodes = { ...this.s.nodes }
    for (const n of ['alarm', 'stop', 'notify', 'personnel', 'measure', 'dSafe', 'auth', 'dAuth', 'restart', 'complete'] as FlowNodeId[]) nodes[n] = { state: 'pending', branch: null }
    nodes.release = { state: 'done', branch: null }
    nodes.dH2S = { state: 'alarm', branch: 'yes', note: `${r1(this.ppm)} ppm > ${H2S.stopPpm} ppm` }
    nodes.alarm = { state: 'alarm', branch: null, note: 'Emergency alarm active' }
    nodes.stop = { state: transferring ? 'current' : 'done', branch: null }
    this.patch({
      nodes, alarmSilenced: false, hazardZone: zone, restartLocked: true, restartLockReason: 'H₂S emergency active.',
      authorization: 'NONE', authorizationNote: null, personnel: this.s.personnel === 'SAFE' ? 'SAFE' : this.s.personnel, notifications: this.phase === 'DONE' || this.phase === 'RESTART_CONFIRM' || this.phase === 'RESTART' || this.phase === 'AUTH' ? null : this.s.notifications,
    })
    this.authDue = null; this.pendingMeasure = null
    this.event(`H₂S EMERGENCY ALARM: ${r1(this.ppm)} ppm exceeds ${H2S.stopPpm} ppm. Stop bunkering immediately.`, 'error')
    if (transferring) this.setPhase('EMERGENCY_STOP')
    else { this.patch({ notifications: null, personnel: this.s.personnel === 'SAFE' ? 'SAFE' : 'IN_AREA' }); this.stopValidated() }
  }

  private volume() { return trainingStore.getState().tankVolumes[SCENARIO_TRANSFER.tankId] ?? 0 }

  private step(dt: number) {
    const st = trainingStore.getState()
    if (st.status === 'FAULT' || st.status === 'ERROR') { this.fail(`The simulation stopped with a fault: ${[...st.flow.alarms].pop() ?? st.status}.`); return }
    switch (this.phase) {
      case 'INIT_VALVES': return this.stepValves()
      case 'CONFIRM_FLOW': {
        const v = this.volume(), fl = st.flow
        const into = fl.supply !== 'STOPPED' && fl.rateM3h > 0 && fl.flowingEdges.length > 0 && fl.sinks.some((k) => k.id === SCENARIO_TRANSFER.tankId) && v > this.lastVol
        this.flowOkFor = into ? this.flowOkFor + dt : 0
        this.lastVol = v
        if (this.flowOkFor >= H2S.normalBunkeringConfirmS) {
          this.node('transfer', 'done', { note: `${fl.rateM3h.toFixed(0)} m³/h into ${this.m.label(SCENARIO_TRANSFER.tankId)}` })
          this.event(`Bunkering verified: fuel entering ${SCENARIO_TRANSFER.tankId} at ${fl.rateM3h.toFixed(2)} m³/h.`)
          this.node('monitor', 'current')
          this.setPhase('NORMAL_ATMOS')
        }
        return
      }
      case 'NORMAL_ATMOS': {
        const g = st.gas
        if (g.monitoring === 'ACTIVE' && g.sensor === 'HEALTHY' && this.ppm < 0.05 && this.phaseT >= H2S.normalAtmosphereS) {
          this.node('monitor', 'done', { note: 'Sensor healthy, 0.0 ppm' })
          this.event('H₂S monitoring active — normal atmosphere (0.0 ppm). Simulated H₂S release starts.')
          this.source = { kind: 'release', from: this.t }
          this.node('release', 'current')
          this.node('dH2S', 'current', { branch: 'no', note: 'Monitoring' })
          this.setPhase('RELEASE')
        }
        return
      }
      case 'RELEASE':
        if (this.ppm > 0.05) this.node('release', 'done', { note: `${r1(this.ppm)} ppm rising` })
        this.node('dH2S', 'current', { branch: 'no', note: `${r1(this.ppm)} ppm ≤ ${H2S.stopPpm} ppm — keep monitoring` })
        return // the alarm (trigger) moves on
      case 'EMERGENCY_STOP': {
        const fl = st.flow, v = this.volume()
        const stopped = fl.supply === 'STOPPED' && fl.rateM3h === 0 && fl.flowingEdges.length === 0 && Math.abs(v - this.lastVol) < 1e-9
        this.stopOkFor = stopped ? this.stopOkFor + dt : 0
        this.lastVol = v
        if (this.stopOkFor >= 0.5) this.stopValidated()
        return
      }
      case 'NOTIFY':
        if (this.notifyDue !== null && this.t >= this.notifyDue) {
          this.notifyDue = null
          this.patch({ notifications: { ...this.s.notifications!, acknowledged: true } })
          this.node('notify', 'done', { note: `${RECIPIENTS.length} recipients acknowledged` })
          this.event('Emergency notifications acknowledged by all recipients (simulated).')
          this.node('personnel', 'current')
          this.setPhase('PERSONNEL')
        }
        return
      case 'PERSONNEL': return
      case 'MEASURE':
        if (this.pendingMeasure && this.t >= this.pendingMeasure.due) this.report()
        return
      case 'AUTH':
        if (this.authDue !== null && this.t >= this.authDue) this.decideAuthorization()
        return
      case 'RESTART_CONFIRM': {
        const v = this.volume(), fl = st.flow
        const into = fl.supply !== 'STOPPED' && fl.flowingEdges.length > 0 && fl.sinks.some((k) => k.id === SCENARIO_TRANSFER.tankId) && v > this.lastVol
        this.flowOkFor = into ? this.flowOkFor + dt : 0
        this.lastVol = v
        if (this.flowOkFor >= H2S.restartConfirmS) {
          this.node('restart', 'done', { note: 'Fuel flow into the tank confirmed' })
          this.node('complete', 'done', { note: 'H₂S monitoring continues' })
          this.event('Authorized manual restart confirmed — scenario completed. H₂S monitoring continues.')
          this.setPhase('DONE')
        }
        return
      }
    }
  }

  private stepValves() {
    const valves = trainingStore.getState().valves
    const ids = this.m.lineupOpenValves()
    if (!ids.length) { this.fail('The lineup has no valve to open.'); return }
    for (const id of ids) {
      const v = valves[id]
      if (!v) { this.fail(`Lineup valve ${id} is not registered.`); return }
      if (v.opening < 0.98 && !v.session) {
        if (!this.m.manualOperate(id, 'OPEN')) { this.fail(`Lineup valve ${id} could not be opened (see the event log).`); return }
        this.patch({ focusComponentId: id })
      }
    }
    const done = ids.every((id) => valves[id].opening >= 0.98 && !valves[id].session && valves[id].verified === 'OPEN')
    if (!done) return
    // lineup check: the opened route must reach the intended tank only
    const ack = this.m.acknowledgeLineupOverrides()
    if (ack.blocking.length) { this.fail(`Lineup has unresolved errors: ${ack.blocking.join(' ')}`); return }
    if (ack.overridden.length) this.event(`Lineup acknowledgement logged (as in the bunkering procedure): ${ack.overridden.join(', ')} treated as closed.`)
    const sinks = this.m.routeSinks()
    if (sinks.length !== 1 || sinks[0].id !== SCENARIO_TRANSFER.tankId) {
      this.fail(`Lineup check failed: the route reaches ${sinks.map((k) => k.id).join(', ') || 'nothing'} instead of ${SCENARIO_TRANSFER.tankId} only.`)
      return
    }
    this.node('init', 'done', { note: `${ids.length} lineup valves open and verified` })
    this.event(`Lineup established: ${ids.join(', ')} open and verified; route reaches ${SCENARIO_TRANSFER.tankId} only.`)
    this.patch({ focusComponentId: null })
    const r = this.m.startScenarioTransfer(this.m.scenarioLock!, 'INITIAL')
    if (!r.ok) { this.fail(`Fuel transfer could not be started: ${r.reason}`); return }
    this.node('transfer', 'current')
    this.flowOkFor = 0
    this.lastVol = this.volume()
    this.setPhase('CONFIRM_FLOW')
  }

  private stopValidated() {
    const v = this.volume()
    this.node('stop', 'done', { note: `Transfer stopped — inlet 0.00 m³/h, ${v.toFixed(2)} m³ held` })
    this.event(`Bunkering stop verified: inlet flow 0.00 m³/h, no flow in the transfer line, ${SCENARIO_TRANSFER.tankId} volume held at ${v.toFixed(2)} m³. Restart locked.`)
    this.patch({ restartLocked: true, restartLockReason: 'Emergency shutdown — restart needs verified safe conditions and authorization.' })
    // with the transfer stopped the release source is isolated: the reading decays (example model)
    if (this.source.kind === 'release') this.source = { kind: 'decay', from: this.t, c0: this.ppm }
    if (this.s.notifications?.acknowledged) {
      this.node('notify', 'done')
      if (this.s.personnel === 'SAFE') { this.node('personnel', 'done'); this.toMeasure(); return }
      this.node('personnel', 'current'); this.setPhase('PERSONNEL'); return
    }
    this.node('notify', 'current')
    this.setPhase('NOTIFY')
  }

  private arrived() {
    const p = this.m.loco.pos, z = this.m.restrictedZone
    const outside = !z || Math.hypot(p.x - z.x, p.z - z.z) >= z.r
    if (!outside) { this.patch({ personnel: 'IN_AREA' }); this.fail('The safe area is inside the restricted zone — check the configuration.'); return }
    this.patch({ personnel: 'SAFE' })
    this.node('personnel', 'done', { note: 'Personnel at the safe area, outside the restricted zone' })
    this.event('Personnel accounted for at the safe area; entry to the bunkering area restricted.')
    if (this.phase === 'PERSONNEL') this.toMeasure()
  }

  private toMeasure() {
    this.node('measure', 'current')
    this.node('dSafe', 'pending', { branch: null })
    this.setPhase('MEASURE')
  }

  private report() {
    const req = this.pendingMeasure!
    this.pendingMeasure = null
    this.nextMeasureAt = this.t + H2S.measurementCooldownS
    const ppm = r1(this.ppm)
    const sensorOk = trainingStore.getState().gas.sensor === 'HEALTHY'
    const safe = ppm < H2S.clearancePpm && this.ppm <= H2S.stopPpm && sensorOk
    this.patch({ measurements: this.s.measurements.map((x) => (x.id === req.id ? { ...x, reportedAt: this.t, ppm, verdict: safe ? 'SAFE' : 'UNSAFE' } : x)) })
    if (!safe) {
      this.node('measure', 'current', { note: `Report #${req.id}: ${ppm.toFixed(1)} ppm` })
      this.node('dSafe', 'alarm', { branch: 'no', note: `No — ${ppm.toFixed(1)} ppm ≥ ${H2S.clearancePpm.toFixed(1)} ppm clearance. Shutdown maintained; measure again.` })
      this.event(`Independent measurement #${req.id}: ${ppm.toFixed(1)} ppm — NOT SAFE (clearance < ${H2S.clearancePpm} ppm). Emergency shutdown maintained, restart locked.`, 'warn')
      this.patch({ restartLocked: true, restartLockReason: `Unsafe atmosphere (${ppm.toFixed(1)} ppm).` })
      return
    }
    this.alarm = false
    this.sound.off()
    this.m.restrictedZone = null
    trainingStore.setState((st) => ({ gas: { ...st.gas, alarm: 'NORMAL' } }))
    this.node('measure', 'done', { note: `Report #${req.id}: ${ppm.toFixed(1)} ppm` })
    this.node('dSafe', 'done', { branch: 'yes', note: `Yes — ${ppm.toFixed(1)} ppm < ${H2S.clearancePpm.toFixed(1)} ppm, sensor healthy` })
    this.node('dH2S', 'done', { note: 'Yes — emergency handled; atmosphere verified safe' })
    this.node('alarm', 'done', { note: 'Cleared after verified safe conditions' })
    this.node('auth', 'current')
    this.patch({ hazardZone: null, restartLockReason: 'Awaiting restart authorization.' })
    this.event(`Independent measurement #${req.id}: ${ppm.toFixed(1)} ppm — SAFE. Emergency alarm cleared; restart still locked pending authorization.`)
    this.setPhase('AUTH')
  }

  /** What still prevents an authorization / restart (empty = nothing). */
  private restartBlockers() {
    const st = trainingStore.getState(), why: string[] = []
    if (this.alarm || st.gas.alarm === 'EMERGENCY') why.push('The H₂S emergency is still active.')
    if (this.ppm > H2S.stopPpm) why.push(`H₂S ${r1(this.ppm)} ppm above ${H2S.stopPpm} ppm.`)
    const last = [...this.s.measurements].reverse().find((x) => x.verdict !== 'PENDING')
    if (!last || last.verdict !== 'SAFE') why.push('No independent SAFE measurement.')
    if (!this.s.notifications?.acknowledged) why.push('Emergency notifications not completed.')
    if (this.s.personnel !== 'SAFE') why.push('Personnel safety not confirmed.')
    if (this.s.nodes.stop.state !== 'done') why.push('Bunkering stop not verified.')
    if (this.phase === 'RESTART' && this.s.authorization !== 'GRANTED') why.push('No restart authorization.')
    if (this.phase === 'RESTART') {
      const valves = st.valves
      const closed = this.m.lineupOpenValves().filter((id) => (valves[id]?.opening ?? 0) < 0.98)
      if (closed.length) why.push(`Lineup not intact: ${closed.join(', ')} not fully open.`)
      const sinks = this.m.routeSinks()
      if (sinks.length !== 1 || sinks[0].id !== SCENARIO_TRANSFER.tankId) why.push('The lineup does not lead to the receiving tank only.')
      if (st.status !== 'READY') why.push(`Simulation status ${st.status}.`)
    }
    return why
  }

  private decideAuthorization() {
    this.authDue = null
    const why = this.restartBlockers()
    if (why.length) {
      this.patch({ authorization: 'DENIED', authorizationNote: `Denied by the authorized person: ${why.join(' ')}` })
      this.node('dAuth', 'alarm', { branch: 'no', note: 'No — conditions not met' })
      this.event(`Restart authorization DENIED: ${why.join(' ')}`, 'error')
      return
    }
    this.patch({ authorization: 'GRANTED', authorizationNote: 'Granted by the authorized person (Chief Engineer, simulated) after reviewing the independent measurement, notifications and personnel status.', restartLockReason: 'Authorized — awaiting manual restart by the trainee.' })
    this.node('dAuth', 'done', { branch: 'yes', note: 'Yes — authorized' })
    this.node('restart', 'current')
    this.event('Restart authorization GRANTED (simulated authorized person). Manual restart is now enabled.')
    this.setPhase('RESTART')
  }

  private fail(reason: string): string {
    const cur = (Object.entries(this.s.nodes) as [FlowNodeId, { state: NodeState }][]).find(([, n]) => n.state === 'current')?.[0]
    if (cur) this.node(cur, 'alarm', { note: 'Failed validation' })
    this.event(`Scenario failed: ${reason}`, 'error')
    this.feedback(reason, 'error')
    this.phase = 'FAILED'
    this.patch({ status: 'FAILED', guidance: { step: 'Scenario stopped', action: 'Reset the scenario and run Simulate again.', control: 'Reset scenario', expected: 'A fresh bunkering operation.', validation: reason, next: 'Simulate' } })
    return reason
  }

  private refuse(reason: string) { this.feedback(reason, 'warn'); log('warn', `SCENARIO: ${reason}`); return reason }

  /** Configured safe area: the free deck point at the layout corner farthest from the bunker manifold. */
  private findMuster() {
    const mp = this.m.manifoldPoint()
    if (!mp) return null
    const b = this.m.layout.bounds
    const corners = [[b.minX, b.minZ], [b.minX, b.maxZ], [b.maxX, b.minZ], [b.maxX, b.maxZ]].sort((a, c) => Math.hypot(c[0] - mp.x, c[1] - mp.z) - Math.hypot(a[0] - mp.x, a[1] - mp.z))
    for (const [x, z] of corners) {
      const q = this.m.nav.nearestFree(x, z, 4)
      if (q && Math.hypot(q.x - mp.x, q.z - mp.z) > H2S.restrictedRadiusM + 1) return q
    }
    return null
  }

  private guidanceFor(p: Phase): Guidance | null {
    const tank = this.m.label(SCENARIO_TRANSFER.tankId)
    switch (p) {
      case 'INIT_VALVES': return { step: 'Initialize bunkering', action: 'Watch the lineup being set: the route valves open one by one.', control: '3D view — highlighted lineup valves', expected: 'All lineup valves open and verified; the route reaches the receiving tank only.', validation: 'Valve positions verified by the valve controller and the flow simulation.', next: 'Fuel transfer starts.' }
      case 'CONFIRM_FLOW': return { step: 'Bunkering in progress', action: `Confirm fuel is entering ${tank}.`, control: 'Parameter page — receiving tank inlet flow and volume', expected: `Inlet ${SIM.process.exampleInitialRateM3h.toFixed(2)} m³/h, volume rising.`, validation: 'Flow simulation reaches the tank and its volume increases.', next: 'H₂S monitoring check.' }
      case 'NORMAL_ATMOS': return { step: 'H₂S monitoring active', action: 'Check the H₂S monitor: sensor healthy, normal atmosphere.', control: 'H₂S Gas Monitoring card', expected: '0.0 ppm, Alarm NORMAL, Monitoring ACTIVE.', validation: 'Monitor readings.', next: 'Watch the H₂S reading.' }
      case 'RELEASE': return { step: 'Simulated H₂S release', action: 'Watch the H₂S reading while bunkering continues.', control: 'H₂S Gas Monitoring card', expected: `Alarm above ${H2S.stopPpm} ppm.`, validation: `Reading compared with the ${H2S.stopPpm} ppm stop condition.`, next: 'Respond to the alarm.' }
      case 'EMERGENCY_STOP': return { step: 'Stop bunkering immediately', action: 'Press EMERGENCY STOP.', control: 'Emergency Stop button (always visible)', expected: 'Inlet flow 0.00 m³/h, transfer line not flowing, tank volume holds.', validation: 'Supply stopped and no flowing pipe in the flow simulation.', next: 'Activate emergency notifications.' }
      case 'NOTIFY': return { step: 'Activate emergency notifications', action: 'Send the emergency notifications.', control: 'Activate emergency notifications', expected: 'All recipients acknowledge.', validation: 'Notification event recorded and acknowledged.', next: 'Personnel safety.' }
      case 'PERSONNEL': return { step: 'Personnel safety', action: 'Order personnel to the safe area.', control: 'Evacuate to safe area', expected: 'Engineer walks out of the restricted bunkering area to the safe area.', validation: 'Engineer position outside the restricted zone, at the safe area.', next: 'Request independent measurement.' }
      case 'MEASURE': return { step: 'Independent measurement', action: 'Request an independent measurement by qualified personnel (you stay outside the area).', control: 'Request independent measurement', expected: `Report below ${H2S.clearancePpm} ppm for safe conditions.`, validation: 'Measurement report verdict — a falling sensor reading alone is not accepted.', next: 'Restart authorization.' }
      case 'AUTH': return { step: 'Restart authorization', action: 'Request restart authorization from the authorized person.', control: 'Request restart authorization', expected: 'Authorization granted after review.', validation: 'Separate authorized-person decision.', next: 'Manual restart.' }
      case 'RESTART': return { step: 'Authorized manual restart', action: 'Restart the transfer manually.', control: 'Manual restart', expected: 'Lineup validated, fuel flows into the tank again.', validation: 'Lineup check and flow into the receiving tank.', next: 'Scenario completion.' }
      case 'RESTART_CONFIRM': return { step: 'Authorized manual restart', action: 'Confirm the transfer has resumed.', control: 'Parameter page — inlet flow', expected: 'Fuel entering the tank.', validation: 'Flow simulation + tank volume.', next: 'Scenario completed.' }
      case 'DONE': return { step: 'Scenario completed', action: 'Emergency response completed. H₂S monitoring continues.', control: 'Reset scenario (when finished)', expected: '—', validation: 'All mandatory actions validated.', next: '—' }
      default: return null
    }
  }
}

// ---------------------------------------------------------------------------------- browser alarm horn
/** Two-tone alarm horn (WebAudio) while the emergency alarm is active and not silenced. */
export class WebAudioAlarm implements AlarmOutput {
  private ctx: AudioContext | null = null
  private timer: ReturnType<typeof setInterval> | null = null
  /** call from a user gesture (Simulate click) so the browser allows audio */
  unlock() {
    try { this.ctx ??= new AudioContext(); void this.ctx.resume() } catch { /* no audio */ }
  }
  on() {
    if (this.timer || typeof window === 'undefined') return
    this.unlock()
    const beep = () => {
      const c = this.ctx
      if (!c) return
      const o = c.createOscillator(), g = c.createGain()
      o.type = 'square'
      o.frequency.setValueAtTime(880, c.currentTime)
      o.frequency.setValueAtTime(660, c.currentTime + 0.35)
      g.gain.setValueAtTime(0.0001, c.currentTime)
      g.gain.exponentialRampToValueAtTime(0.08, c.currentTime + 0.02)
      g.gain.setValueAtTime(0.08, c.currentTime + 0.66)
      g.gain.exponentialRampToValueAtTime(0.0001, c.currentTime + 0.7)
      o.connect(g).connect(c.destination)
      o.start(); o.stop(c.currentTime + 0.72)
    }
    beep()
    this.timer = setInterval(beep, 1000)
  }
  off() { if (this.timer) clearInterval(this.timer); this.timer = null }
}

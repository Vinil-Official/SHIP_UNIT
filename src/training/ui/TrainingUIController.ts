/**
 * TrainingUIController — the bridge between React and the runtime.
 *
 *  - Loads the Diagram_json from src/assets/Diagram_json, builds the TrainingSequenceManager once.
 *  - Exposes `useTraining(selector)` (zustand selector over the single store) and `commands` (the only
 *    way the UI changes anything). The UI never writes engineering state itself.
 */
import { useStore } from 'zustand'
import { DIAGRAM_FILES, glbUrl, voiceUrl } from '../config/assetUrls'
import { loadDiagram } from '../engineering/diagram'
import { TrainingSequenceManager } from '../procedure/TrainingSequenceManager'
import { VoiceAutomationManager } from '../voice/VoiceAutomationManager'
import { log, trainingStore, VIEW_PRESET_AZIMUTH, type TrainingState, type ViewPreset } from '../state/trainingStore'
import type { Fuel } from '../config/plantConfig'
import type { DiagramModel } from '../engineering/diagram'
import { H2SScenarioController, WebAudioAlarm } from '../scenario/H2SScenarioController'

export function useTraining<T>(selector: (s: TrainingState) => T): T {
  return useStore(trainingStore, selector)
}

const get = trainingStore.getState
let manager: TrainingSequenceManager | null = null
let diagram: DiagramModel | null = null
let loading: Promise<TrainingSequenceManager> | null = null
const listeners = new Set<() => void>()

export function getManager() { return manager }

// ---- scenario-based troubleshooting (laptop simulator only; the phone VR page never creates it)
let scenario: H2SScenarioController | null = null
const alarmHorn = new WebAudioAlarm()
export function getScenario() {
  if (!scenario && manager) {
    scenario = new H2SScenarioController(manager, alarmHorn)
    const w = typeof window !== 'undefined' ? (window as unknown as { __training?: Record<string, unknown> }) : null
    if (w?.__training) w.__training.scenario = scenario
  }
  return scenario
}
const withScenario = (f: (sc: H2SScenarioController) => string | null | void) => (): string | null => {
  const sc = getScenario()
  if (!sc) { log('warn', 'Training system is still loading.'); return 'The simulator is still loading.' }
  return f(sc) ?? null
}
/** While a scenario owns the transfer, the procedure controls refuse with this reason. */
const notInScenario = <A extends unknown[]>(what: string, f: (...a: A) => void) => (...a: A) => {
  if (manager?.scenarioLock) { log('warn', `${what} is not available while the ${manager.scenarioLock} scenario runs — use Reset scenario on the Scenario Troubleshooting page.`); return }
  f(...a)
}
export function getDiagram() { return diagram }
export function onManagerReady(f: () => void) { listeners.add(f); return () => listeners.delete(f) }

export function initTraining(): Promise<TrainingSequenceManager> {
  if (loading) return loading
  loading = (async () => {
    trainingStore.setState({ status: 'LOADING', loadMessage: 'Loading Diagram_json…' })
    const file = DIAGRAM_FILES[0]
    if (!file) throw new Error('No Diagram_json file found in src/assets/Diagram_json.')
    if (DIAGRAM_FILES.length > 1) log('warn', `${DIAGRAM_FILES.length} Diagram_json files found — using ${file.path}.`)
    diagram = await loadDiagram(file.url, file.path)
    trainingStore.setState({ loadMessage: 'Building topology, layout, collision model and navigation…' })
    const voice = new VoiceAutomationManager((s) => TrainingSequenceManager.voiceToStore(s))
    manager = new TrainingSequenceManager(diagram, { glbUrl, voiceUrl }, voice)
    if (typeof window !== 'undefined') (window as unknown as { __training: unknown }).__training = { manager, store: trainingStore }
    listeners.forEach((f) => f())
    return manager
  })().catch((e: Error) => {
    log('error', e.message)
    trainingStore.setState({ status: 'ERROR', loadMessage: e.message })
    throw e
  })
  return loading
}

const withManager = (f: (m: TrainingSequenceManager) => void) => () => { if (manager) f(manager); else log('warn', 'Training system is still loading.') }

/**
 * First-person camera is camera-only: the engineer must stay where he is. Commands that would move him
 * (start / resume / reset / skip / answering a dialog) are refused while it is on; exit FPP first.
 */
const notInFpp = <A extends unknown[]>(what: string, f: (...a: A) => void) => (...a: A) => {
  if (trainingStore.getState().fpp) { log('warn', `${what} is not available in first-person view (the engineer stays still) — press Esc to exit FPP first.`); return }
  f(...a)
}
/** The procedure was running when FPP started and was paused for it → resume on exit. */
let fppPausedProcedure = false

/**
 * First-person free-fly camera on / off. Entering pauses a running procedure (the existing pause: the
 * engineer, voice and timeline hold still); leaving resumes it if FPP paused it.
 */
export function setFppMode(m: TrainingSequenceManager | null, on: boolean) {
  const s = get()
  if (s.fpp === on) return
  if (on) {
    if (!m || s.status === 'LOADING' || s.status === 'ERROR') { log('warn', 'First-person view: the plant is still loading.'); return }
    if (s.status === 'RUNNING' || s.status === 'WAITING') {
      m.pause()
      fppPausedProcedure = get().status === 'PAUSED'
      if (fppPausedProcedure) log('info', 'Procedure paused for first-person view (resumes on exit).')
    }
    trainingStore.setState({ fpp: true })
  } else {
    trainingStore.setState({ fpp: false })
    if (fppPausedProcedure && get().status === 'PAUSED') m?.resume()
    fppPausedProcedure = false
  }
}

export const commands = {
  start: notInScenario('Start', notInFpp('Start', withManager((m) => m.start()))),
  pause: withManager((m) => m.pause()),
  resume: notInFpp('Resume', withManager((m) => m.resume())),
  stop: withManager((m) => m.stop()),
  reset: notInScenario('Reset', notInFpp('Reset', withManager((m) => m.reset()))),
  // ---- scenario troubleshooting
  scenarioSimulate: withScenario((sc) => { alarmHorn.unlock(); return sc.simulate() }),
  scenarioReset: withScenario((sc) => sc.reset()),
  emergencyStop: withScenario((sc) => sc.emergencyStop()),
  silenceAlarm: withScenario((sc) => sc.silenceAlarm()),
  activateNotifications: withScenario((sc) => sc.activateNotifications()),
  evacuatePersonnel: withScenario((sc) => sc.evacuatePersonnel()),
  requestMeasurement: withScenario((sc) => sc.requestMeasurement()),
  requestAuthorization: withScenario((sc) => sc.requestAuthorization()),
  manualRestart: withScenario((sc) => sc.manualRestart()),
  replayVoice: withManager((m) => m.replayVoice()),
  skip: notInFpp('Skip', withManager((m) => m.skip())),
  answer: notInFpp('Answering', (id: string) => manager?.answer(id)),
  /** First-person free-fly camera on / off (see setFppMode). */
  setFpp: (on: boolean) => setFppMode(manager, on),
  // both reset the session, which places the engineer back at the manifold
  select: notInFpp('Changing the selection', (fuel: Fuel, manifoldId: string, tankId: string) => manager?.setSelection(fuel, manifoldId, tankId)),
  setTroubleshoot: notInFpp('Troubleshoot mode', (on: boolean) => manager?.setTroubleshoot(on)),
  setTimeScale: (k: number) => manager?.setTimeScale(k),
  setCameraFollow: (on: boolean) => trainingStore.setState({ cameraFollow: on }),
  /** Turn the view to `deg` (horizontal angle) and hold it there; null releases the lock (free 360° orbit). */
  setViewAngle: (deg: number | null) => trainingStore.setState((s) => ({ viewAzimuth: { deg, seq: s.viewAzimuth.seq + 1 }, viewPreset: { kind: null, seq: s.viewPreset.seq } })),
  /** Standard view (TOP / FRONT / SIDE): fits the whole plant and holds the matching angle. The angle lock
   *  is shown without re-triggering the angle turn (viewAzimuth.seq unchanged). */
  setViewPreset: (kind: ViewPreset) => trainingStore.setState((s) => ({
    cameraFollow: false,
    viewPreset: { kind, seq: s.viewPreset.seq + 1 },
    viewAzimuth: { deg: VIEW_PRESET_AZIMUTH[kind], seq: s.viewAzimuth.seq },
  })),
  toggleDiagram: () => trainingStore.setState((s) => ({ showDiagram: !s.showDiagram })),
  manualValve: (id: string, target: 'OPEN' | 'CLOSED') => manager?.manualOperate(id, target),
  /**
   * Map teleport to a component. In FPP the camera moves there (operating position, eye height, looking
   * at the component) and the engineer stays put; otherwise the engineer is placed there (not during a
   * running procedure) and the camera flies to frame him. Returns null on success, else the reason.
   */
  teleport: (id: string, from: { x: number; z: number }): string | null => {
    if (!manager) return 'The simulator is still loading.'
    const s = trainingStore.getState()
    if (s.vrCamera) return 'Not available while the phone controls the camera (VR).'
    if (s.fpp) {
      const spot = manager.teleportSpot(id, from)
      if (!spot.ok) return spot.reason
      trainingStore.setState((st) => ({ fppTeleport: { x: spot.x, z: spot.z, focus: [spot.focus.x, spot.focus.y, spot.focus.z], seq: st.fppTeleport.seq + 1 } }))
      log('info', `First-person camera teleported to ${manager.label(id)} (${id}): ${spot.note}.`)
      return null
    }
    const r = manager.teleportEngineer(id)
    if (!r.ok) { log('warn', `Teleport refused: ${r.reason}`); return r.reason }
    trainingStore.setState((st) => ({ cameraFocus: { x: r.x, z: r.z, focus: [r.focus.x, r.focus.y, r.focus.z], seq: st.cameraFocus.seq + 1 } }))
    return null
  },
}

/** Overall progress 0..1: finished steps plus finished tasks inside the active step. */
export function progressOf(s: TrainingState) {
  const n = s.steps.length
  if (!n) return 0
  let p = 0
  for (const st of s.steps) {
    if (st.status === 'done' || st.status === 'skipped') p += 1
    else if (st.status === 'active' && st.tasks.length) p += st.tasks.filter((t) => t.status === 'done' || t.status === 'skipped').length / st.tasks.length
  }
  return p / n
}

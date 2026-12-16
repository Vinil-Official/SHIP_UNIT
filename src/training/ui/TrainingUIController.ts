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

export function useTraining<T>(selector: (s: TrainingState) => T): T {
  return useStore(trainingStore, selector)
}

let manager: TrainingSequenceManager | null = null
let diagram: DiagramModel | null = null
let loading: Promise<TrainingSequenceManager> | null = null
const listeners = new Set<() => void>()

export function getManager() { return manager }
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

export const commands = {
  start: withManager((m) => m.start()),
  pause: withManager((m) => m.pause()),
  resume: withManager((m) => m.resume()),
  stop: withManager((m) => m.stop()),
  reset: withManager((m) => m.reset()),
  replayVoice: withManager((m) => m.replayVoice()),
  skip: withManager((m) => m.skip()),
  answer: (id: string) => manager?.answer(id),
  select: (fuel: Fuel, manifoldId: string, tankId: string) => manager?.setSelection(fuel, manifoldId, tankId),
  setTroubleshoot: (on: boolean) => manager?.setTroubleshoot(on),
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

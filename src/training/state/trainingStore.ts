/**
 * Single source of truth for the training session (zustand vanilla store, shared by the runtime
 * and React). Runtime classes write; React components only read and send commands.
 */
import { createStore } from 'zustand/vanilla'
import type { Phase, ProcedureStep } from '../procedure/ProcedureEngine'
import type { ValveRuntime } from '../procedure/ValveOperationController'
import type { VoiceState } from '../voice/VoiceAutomationManager'
import type { LineupPlan } from '../engineering/lineup'
import type { Issue } from '../engineering/topology'
import type { CollisionReport } from '../engineering/collision/EngineeringCollisionValidator'
import type { Adjustment } from '../engineering/layout'
import type { Fuel } from '../config/plantConfig'
import { initialGas, initialScenario, type GasState, type ScenarioState } from '../scenario/types'

export type SessionStatus = 'LOADING' | 'READY' | 'RUNNING' | 'PAUSED' | 'WAITING' | 'STOPPED' | 'COMPLETE' | 'FAULT' | 'ERROR'
export type EngineerStage = 'IDLE' | 'PLANNING' | 'WALKING' | 'TURNING' | 'EXPLAINING' | 'REACHING' | 'OPERATING' | 'CHECKING' | 'INSPECTING' | 'RELEASING' | 'VALIDATING'

export interface LogEntry { t: number; level: 'info' | 'warn' | 'error'; msg: string }
export interface PendingConfirmation { stepId: string; key: string; title: string; message: string; checklist?: string[]; details?: string[]; options: { id: string; label: string; kind: 'primary' | 'secondary' | 'danger' }[] }
export interface FlowState {
  supply: 'STOPPED' | 'INITIAL' | 'NORMAL' | 'TOPPING_OFF'
  rateM3h: number
  receivedM3: number
  spillM3: number
  flowingEdges: string[]
  wettedEdges: string[]
  sinks: { id: string; kind: string }[]
  /** Edges lined up from the selected manifold through open valves (no supply: nothing flows). */
  lineupEdges: string[]
  /** Sinks the current valve lineup would reach if supply were started. */
  lineupSinks: { id: string; kind: string }[]
  pressureKgfCm2: number
  alarms: string[]
}

export interface TrainingState {
  status: SessionStatus
  phase: Phase
  loadMessage: string
  selection: { fuel: Fuel; manifoldId: string; tankId: string }
  tankOptions: Record<string, string[]>
  plan: LineupPlan | null
  steps: ProcedureStep[]
  stepIndex: number
  taskIndex: number
  activeComponentId: string | null
  engineer: { stage: EngineerStage; x: number; z: number; yaw: number; speed: number; distanceRemaining: number; routeLength: number; routeClearance: number | null; stilesUsed: number; note: string }
  valves: Record<string, ValveRuntime>
  voice: VoiceState
  flow: FlowState
  tankVolumes: Record<string, number>
  /** Fuel held by each tank (null = empty). */
  tankFuel: Record<string, Fuel | null>
  confirmation: PendingConfirmation | null
  overrides: { componentId: string; at: number }[]
  log: LogEntry[]
  topologyIssues: Issue[]
  collision: CollisionReport | null
  layoutAdjustments: Adjustment[]
  animationAudit: { maxPlantedDriftM: number; maxReachErrorM: number }
  timeScale: number
  troubleshoot: boolean
  cameraFollow: boolean
  showDiagram: boolean
  /** Component clicked / searched by the user (info card; does not affect the procedure). */
  inspectedComponentId: string | null
  /** Incremented to request an overview camera reset. */
  viewRequest: number
  /** Trainer-entered view angle (degrees, horizontal orbit around the target; 0 = viewed from +Z,
   *  90 = from +X). deg null = free 360° mouse orbit. seq increments on every request. */
  viewAzimuth: { deg: number | null; seq: number }
  /** Standard views (whole plant fitted): TOP = straight down, FRONT = from +Z (0°), SIDE = from +X (90°).
   *  kind null once the trainer changes the angle / unlocks. seq increments on every request. */
  viewPreset: { kind: ViewPreset | null; seq: number }
  /** First-person free-fly camera active (camera only — the engineer stays where he is). */
  fpp: boolean
  /** Mobile VR: the phone owns the camera direction (HostCameraController). Never synchronised. */
  vrCamera: boolean
  /** Map teleport of the first-person camera: stand point (x, z), heading toward `focus`. seq per request. */
  fppTeleport: { x: number; z: number; focus: [number, number, number]; seq: number }
  /** Map teleport of the engineer: the orbit camera flies to frame him and the component. seq per request. */
  cameraFocus: { x: number; z: number; focus: [number, number, number]; seq: number }
  /** Scenario-based troubleshooting (scenario/H2SScenarioController). */
  scenario: ScenarioState
  /** Atmospheric H₂S monitor of the bunkering area. */
  gas: GasState
}

export type ViewPreset = 'TOP' | 'FRONT' | 'SIDE'
export const VIEW_PRESET_AZIMUTH: Record<ViewPreset, number> = { TOP: 0, FRONT: 0, SIDE: 90 }

export const initialFlow: FlowState = { supply: 'STOPPED', rateM3h: 0, receivedM3: 0, spillM3: 0, flowingEdges: [], wettedEdges: [], sinks: [], lineupEdges: [], lineupSinks: [], pressureKgfCm2: 0, alarms: [] }

export const trainingStore = createStore<TrainingState>(() => ({
  status: 'LOADING',
  phase: 'STANDBY',
  loadMessage: 'Loading engineering data…',
  selection: { fuel: 'HFO', manifoldId: 'FO-UPPER', tankId: 'symbol-gr7c9x' },
  tankOptions: {},
  plan: null,
  steps: [],
  stepIndex: -1,
  taskIndex: -1,
  activeComponentId: null,
  engineer: { stage: 'IDLE', x: 0, z: 0, yaw: 0, speed: 0, distanceRemaining: 0, routeLength: 0, routeClearance: null, stilesUsed: 0, note: '' },
  valves: {},
  voice: { status: 'idle', voiceId: null, componentId: null, url: null, transcript: null, message: null, position: 0, duration: 0 },
  flow: initialFlow,
  tankVolumes: {},
  tankFuel: {},
  confirmation: null,
  overrides: [],
  log: [],
  topologyIssues: [],
  collision: null,
  layoutAdjustments: [],
  animationAudit: { maxPlantedDriftM: 0, maxReachErrorM: 0 },
  timeScale: 1,
  troubleshoot: false,
  cameraFollow: true,
  showDiagram: false,
  inspectedComponentId: null,
  viewRequest: 0,
  viewAzimuth: { deg: null, seq: 0 },
  viewPreset: { kind: null, seq: 0 },
  fpp: false,
  vrCamera: false,
  fppTeleport: { x: 0, z: 0, focus: [0, 0, 0], seq: 0 },
  cameraFocus: { x: 0, z: 0, focus: [0, 0, 0], seq: 0 },
  scenario: initialScenario(),
  gas: initialGas(),
}))

let t0 = typeof performance !== 'undefined' ? performance.now() : 0
export function log(level: LogEntry['level'], msg: string) {
  const t = ((typeof performance !== 'undefined' ? performance.now() : 0) - t0) / 1000
  trainingStore.setState((s) => ({ log: [...s.log.slice(-299), { t, level, msg }] }))
  if (level === 'error') console.error(`[training] ${msg}`)
  else if (level === 'warn') console.warn(`[training] ${msg}`)
}
export function resetLogClock() { t0 = typeof performance !== 'undefined' ? performance.now() : 0 }

/** Scenario-based troubleshooting: state shapes (kept in the single training store). */

export type ScenarioStatus =
  | 'NOT_STARTED' | 'INITIALIZING' | 'IN_PROGRESS' | 'EMERGENCY_ACTIVE'
  | 'AWAITING_VERIFICATION' | 'AWAITING_AUTHORIZATION' | 'COMPLETED' | 'FAILED'

/** Flowchart node colours: grey pending, blue current, green done, amber waiting, red emergency / failed. */
export type NodeState = 'pending' | 'current' | 'done' | 'waiting' | 'alarm'

export type FlowNodeId =
  | 'start' | 'init' | 'transfer' | 'monitor' | 'release' | 'dH2S' | 'alarm' | 'stop' | 'notify'
  | 'personnel' | 'measure' | 'dSafe' | 'auth' | 'dAuth' | 'restart' | 'complete'

export interface FlowNode { state: NodeState; branch?: 'yes' | 'no' | null; note?: string }

export interface Guidance {
  step: string
  action: string
  control: string
  expected: string
  validation: string
  next: string
}

export interface MeasurementReport {
  id: number
  requestedAt: number
  reportedAt: number | null
  ppm: number | null
  verdict: 'PENDING' | 'UNSAFE' | 'SAFE'
  by: string
}

export interface ScenarioState {
  id: string | null
  status: ScenarioStatus
  nodes: Record<FlowNodeId, FlowNode>
  guidance: Guidance | null
  /** feedback on the trainee's last action (incorrect action, refusal, confirmation) */
  feedback: { level: 'info' | 'warn' | 'error'; text: string; at: number } | null
  events: { t: number; level: 'info' | 'warn' | 'error'; text: string }[]
  notifications: { at: number; recipients: string[]; acknowledged: boolean } | null
  personnel: 'IN_AREA' | 'EVACUATING' | 'SAFE'
  measurements: MeasurementReport[]
  authorization: 'NONE' | 'REQUESTED' | 'GRANTED' | 'DENIED'
  authorizationNote: string | null
  restartLocked: boolean
  restartLockReason: string | null
  alarmSilenced: boolean
  /** affected bunkering area (highlighted in 3D, restricted for personnel while emergency is active) */
  hazardZone: { x: number; z: number; r: number } | null
  /** real seconds since Simulate */
  elapsedS: number
  /** component highlighted in 3D for the current step */
  focusComponentId: string | null
}

export interface GasState {
  ppm: number
  twa: number
  twaCoverage: number
  stel: number
  stelCoverage: number
  peak: number
  sensor: 'HEALTHY' | 'FAULT'
  alarm: 'NORMAL' | 'EMERGENCY'
  monitoring: 'ACTIVE' | 'INACTIVE'
  /** simulation seconds the monitor has been recording */
  simTimeS: number
}

export const FLOW_NODES: FlowNodeId[] = ['start', 'init', 'transfer', 'monitor', 'release', 'dH2S', 'alarm', 'stop', 'notify', 'personnel', 'measure', 'dSafe', 'auth', 'dAuth', 'restart', 'complete']

export const emptyNodes = (): Record<FlowNodeId, FlowNode> =>
  Object.fromEntries(FLOW_NODES.map((n) => [n, { state: 'pending', branch: null }])) as Record<FlowNodeId, FlowNode>

export const initialScenario = (): ScenarioState => ({
  id: null, status: 'NOT_STARTED', nodes: emptyNodes(), guidance: null, feedback: null, events: [], notifications: null,
  personnel: 'IN_AREA', measurements: [], authorization: 'NONE', authorizationNote: null, restartLocked: false,
  restartLockReason: null, alarmSilenced: false, hazardZone: null, elapsedS: 0, focusComponentId: null,
})

export const initialGas = (): GasState => ({
  ppm: 0, twa: 0, twaCoverage: 0, stel: 0, stelCoverage: 0, peak: 0, sensor: 'HEALTHY', alarm: 'NORMAL', monitoring: 'ACTIVE', simTimeS: 0,
})

/**
 * VR bridge messages (JSON over WebSocket /__vr; the dev-server hub relays them unchanged).
 *
 * Ownership — no feedback loop is possible because each field has exactly one writer:
 *  - phone → laptop: head orientation (`cam`), phone view state (`state`);
 *  - laptop → phone: viewpoint position / height and a one-shot heading calibration (`pose`),
 *    simulation state (`sim`), engineer pose (`eng`), initial snapshot (`init`).
 * Every stream carries `seq` (per sender, increasing) and `ts` (sender ms clock); receivers drop
 * anything not newer than the last applied `seq`.
 */
export const VR_WS_PATH = '/__vr'
export const VR_INFO_PATH = '/__vr/info'

export type V3 = [number, number, number]
export type Q4 = [number, number, number, number]

export type MobileViewMode = '360' | 'cardboard' | 'webxr'
export type MobileVRState = 'connecting' | 'connected' | 'vr-ready' | 'vr-active' | 'disconnected' | 'ended' | 'rejected'

export interface DeviceInfo {
  model?: string
  browser?: string
  platform?: string
  screen?: string
  secure?: boolean
  gyro?: 'active' | 'permission' | 'unavailable' | 'insecure' | 'unknown'
  webxr?: boolean
  mode?: MobileViewMode | null
  address?: string
  connectedAt?: number
}

/** Head orientation from the phone (world quaternion of the camera). */
export interface CamMsg { t: 'cam'; seq: number; ts: number; q: Q4; yaw: number; pitch: number; h: number; mode: MobileViewMode }
/** Phone view state. */
export interface StateMsg { t: 'state'; seq: number; ts: number; state: MobileVRState; mode: MobileViewMode | null; device?: DeviceInfo }
/** Viewpoint from the laptop. `calibrateYaw`: align the phone's current heading to this yaw once. */
export interface PoseMsg { t: 'pose'; seq: number; ts: number; p: V3; calibrateYaw?: number }
/** Simulation state (subset of the training store the 3D scene reads). */
export interface SimMsg { t: 'sim'; seq: number; ts: number; full?: boolean; patch: Record<string, unknown>; flow?: { wettedGauges: string[]; intendedReached: boolean } | null }
/** Engineer pose inputs (the phone poses its own copy of the rig with the same controller). */
export interface EngMsg { t: 'eng'; seq: number; ts: number; e: EngineerPose }
export interface InitMsg { t: 'init'; seq: number; ts: number; pose: PoseMsg; sim: SimMsg; eng: EngMsg }

export interface HandPose { grip: V3; fingerDir: V3; palmNormal: V3; curl: number; weight: number }
export interface FootPose { pos: V3; yaw: number; pitch: number; swinging: boolean; u: number }
export interface EngineerPose {
  x: number; z: number; yaw: number; speed: number
  feet: { L: FootPose; R: FootPose }
  frame: { hands: { L: HandPose | null; R: HandPose | null }; lookAt: V3 | null; crouch: number; lean: number; handsOnElement: boolean; label: string } | null
  epoch: number
}

/** Store keys the scene reads (PlantScene) — the laptop sends these, the phone applies them. */
export const SIM_KEYS = [
  'status', 'phase', 'selection', 'valves', 'flow', 'tankVolumes', 'activeComponentId', 'inspectedComponentId',
  'showDiagram', 'timeScale', 'engineer', 'stepIndex',
] as const

export const wsUrl = (loc: Location = location) => `${loc.protocol === 'https:' ? 'wss' : 'ws'}://${loc.host}${VR_WS_PATH}`

export const round = (v: number, k = 1e5) => Math.round(v * k) / k

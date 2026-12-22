/**
 * VR session UI state (laptop side). Separate from the training store: it is never synchronised and
 * changes only on session events, so the simulator UI does not re-render while the phone streams.
 * High-rate data (head orientation) does not go through any store — see `mobileCam`.
 */
import { createStore } from 'zustand/vanilla'
import { useStore } from 'zustand'
import { Quaternion } from 'three'
import type { DeviceInfo, MobileViewMode } from './protocol'

/** Laptop connection states (spec): waiting for mobile, mobile connected, VR active, connection lost, session ended. */
export type HostVRState = 'idle' | 'starting' | 'waiting' | 'connected' | 'active' | 'lost' | 'ended' | 'error'

export interface ServerInfo {
  ok: boolean
  port: number | null
  httpsPort: number | null
  httpsError: string | null
  secureMain: boolean
  lanListening: boolean
  ips: { address: string; name: string; virtual: boolean }[]
}

export interface VRHostStore {
  state: HostVRState
  /** Problem to show (server unreachable, no LAN address, socket dropped…). */
  error: string | null
  note: string | null
  server: ServerInfo | null
  session: { id: string; token: string } | null
  device: DeviceInfo | null
  mode: MobileViewMode | null
  /** Dev-server socket up (laptop ↔ hub). */
  linked: boolean
  popupOpen: boolean
}

export const vrHostStore = createStore<VRHostStore>(() => ({
  state: 'idle', error: null, note: null, server: null, session: null, device: null, mode: null, linked: false, popupOpen: false,
}))
export const useVRHost = <T,>(sel: (s: VRHostStore) => T) => useStore(vrHostStore, sel)

/** Latest head orientation from the phone (written by the session socket, read in the R3F frame). */
export const mobileCam = { q: new Quaternion(), yaw: 0, pitch: 0, seq: -1, at: 0 }

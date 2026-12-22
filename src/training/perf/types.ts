/** Shared types of the performance monitor. A null value always means "not measured / not supported" (shown as N/A). */

export interface FrameStats {
  frames: number
  /** Sum of the frame intervals (ms). */
  durationMs: number
  /** frames / measured time. */
  avgFps: number
  /** Lowest / highest complete one-second bucket (null when no complete second). */
  minFps: number | null
  maxFps: number | null
  /** 1000 / mean of the slowest 1 % of frame intervals. */
  onePctLowFps: number
  avgMs: number
  p50Ms: number
  p95Ms: number
  p99Ms: number
  maxMs: number
  /** Frame intervals above the stall threshold (50 ms) and the severe threshold (100 ms). */
  stalls: number
  severeStalls: number
}

export interface MemorySample { usedMB: number; totalMB: number; limitMB: number }

export interface RendererSample {
  drawCalls: number
  triangles: number
  points: number
  lines: number
  geometries: number
  textures: number
  programs: number | null
}

export interface RenderingInfo {
  api: string
  webgl2: boolean
  pixelRatio: number
  canvasPx: [number, number]
  antialias: boolean | null
  shadows: string
  toneMapping: string
  outputColorSpace: string
  frameloop: string
  threeRevision: string
}

export interface DeviceInfo {
  userAgent: string
  uaBrands: string | null
  platform: string | null
  /** From User-Agent Client Hints when available, else a user-agent pattern match (see mobileSource). */
  mobile: boolean
  mobileSource: 'ua-client-hints' | 'user-agent'
  logicalCores: number | null
  /** navigator.deviceMemory: a coarse, privacy-bucketed hint (capped at 8 GB in Chromium). Not total RAM. */
  deviceMemoryHintGB: number | null
  maxTouchPoints: number
  screenPx: [number, number]
  viewportPx: [number, number]
  devicePixelRatio: number
  colorDepth: number
  orientation: string | null
  connection: { effectiveType: string | null; downlinkMbps: number | null; rttMs: number | null; saveData: boolean | null } | null
  gpu: { vendor: string | null; renderer: string | null; unmasked: boolean; maxTextureSize: number | null; webgl2: boolean } | null
  /** Metrics browsers do not expose; always reported as N/A, never estimated. */
  notExposed: string[]
}

export interface GlbRecord {
  url: string
  file: string
  loadStartMs: number
  parseStartMs: number | null
  /** GLTFLoader.parse() call → onLoad: GLB parse, scene graph build, texture decode. */
  parseMs: number | null
  /** GLTFLoader.load() call → onLoad (fetch + parse). */
  totalMs: number | null
  doneAtMs: number | null
  /** From Resource Timing (null when the entry is missing). */
  fetchMs: number | null
  transferBytes: number | null
  decodedBytes: number | null
  fromCache: boolean | null
  /** HTTP 304: only response headers were transferred, the body came from the browser cache. */
  revalidated: boolean | null
  meshes: number | null
  triangles: number | null
  error: string | null
}

export interface ResourceGroup { kind: string; count: number; transferBytes: number | null; decodedBytes: number; totalDurationMs: number; wallMs: number; cached: number }
export interface ResourceSummary {
  count: number
  transferBytes: number | null
  decodedBytes: number
  wallMs: number
  transferSizeSupported: boolean
  groups: ResourceGroup[]
}

export interface LoadingInfo {
  ttfbMs: number | null
  domInteractiveMs: number | null
  domContentLoadedMs: number | null
  loadEventMs: number | null
  fcpMs: number | null
  /** Training store first reached READY (engineering data, layout and scene loaded). */
  appReadyMs: number | null
  firstFrameMs: number | null
  glbCount: number
  glbAllLoadedMs: number | null
  glbParseTotalMs: number | null
}

export interface InteractionRecord { at: number; name: string; durationMs: number; inputDelayMs: number | null; processingMs: number | null; presentationMs: number | null }
export interface PaintRecord { at: number; name: string; ms: number }
export interface SwitchRecord { at: number; name: string; ms: number }
export interface LongTaskRecord { at: number; durationMs: number }
export interface ContextEvent { at: number; type: 'lost' | 'restored' }

export interface BenchmarkResult {
  id: string
  schema: 1
  timestamp: string
  label: string
  status: 'completed' | 'stopped'
  plannedDurationS: number
  measuredDurationS: number
  wallDurationS: number
  pausedS: number
  interruptions: number
  scene: { name: string; selection: string; procedureStatus: string }
  rendering: RenderingInfo | null
  device: DeviceInfo
  frames: FrameStats | null
  cpuFrameWork: { avgMs: number; p95Ms: number } | null
  perSecondFps: number[]
  histogram: { edgesMs: number[]; counts: number[] }
  memory: { supported: boolean; startMB: number | null; endMB: number | null; avgMB: number | null; peakMB: number | null; limitMB: number | null }
  renderer: { drawCallsAvg: number | null; drawCallsMax: number | null; trianglesAvg: number | null; trianglesMax: number | null; geometries: number | null; textures: number | null; programs: number | null }
  longTasks: { supported: boolean; count: number; totalMs: number; maxMs: number; perMin: number }
  stalls: { count: number; severe: number; perMin: number }
  interactions: { eventTimingSupported: boolean; count: number; p75Ms: number | null; maxMs: number | null; inputToPaintCount: number; inputToPaintP75Ms: number | null; inputToPaintMaxMs: number | null }
  switches: { count: number; avgMs: number | null; maxMs: number | null; items: SwitchRecord[] }
  contextLoss: { lost: number; restored: number }
  loading: LoadingInfo
  network: ResourceSummary
  glbs: GlbRecord[]
  monitorOverheadMsPerS: number | null
}

export interface BenchStatus {
  state: 'running' | 'paused' | 'auto-paused'
  label: string
  plannedS: number
  elapsedS: number
  frames: number
}

export interface LiveSnapshot {
  at: number
  liveFps: number | null
  rolling: FrameStats | null
  cpuFrameWork: { avgMs: number; p95Ms: number } | null
  perSecondFps: number[]
  recentFrameMs: number[]
  memory: MemorySample | null
  renderer: RendererSample | null
  rendering: RenderingInfo | null
  longTasks: { supported: boolean; count: number; totalMs: number; last60s: number }
  stalls: { count: number; severe: number }
  interactions: { eventTimingSupported: boolean; count: number; p75Ms: number | null; maxMs: number | null; last: InteractionRecord | null }
  inputToPaint: { count: number; p75Ms: number | null; maxMs: number | null; last: PaintRecord | null }
  switches: { count: number; avgMs: number | null; maxMs: number | null; recent: SwitchRecord[] }
  context: { lost: number; restored: number; isLost: boolean }
  loading: LoadingInfo
  glbs: GlbRecord[]
  network: ResourceSummary
  device: DeviceInfo
  scene: { name: string; selection: string; procedureStatus: string }
  bench: BenchStatus | null
  overheadMsPerS: number | null
  rendererAttached: boolean
}

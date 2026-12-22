/**
 * Benchmark history (localStorage), JSON / CSV export and comparison of two runs (A = baseline, B = compared run).
 */
import { HISTORY_KEY, HISTORY_MAX } from './perfConfig'
import type { BenchmarkResult } from './types'

export function loadHistory(): BenchmarkResult[] {
  try {
    const raw = localStorage.getItem(HISTORY_KEY)
    const list = raw ? (JSON.parse(raw) as BenchmarkResult[]) : []
    return Array.isArray(list) ? list.filter((r) => r && r.schema === 1) : []
  } catch {
    return []
  }
}

function write(list: BenchmarkResult[]) {
  // glb / per-second data make results a few kB each; keep the newest HISTORY_MAX
  let l = list.slice(0, HISTORY_MAX)
  for (;;) {
    try { localStorage.setItem(HISTORY_KEY, JSON.stringify(l)); return } catch {
      if (l.length <= 1) return
      l = l.slice(0, Math.ceil(l.length / 2)) // storage quota: drop the oldest half
    }
  }
}

export function saveResult(r: BenchmarkResult) { write([r, ...loadHistory().filter((x) => x.id !== r.id)]) }
export function deleteResult(id: string) { write(loadHistory().filter((x) => x.id !== id)) }
export function clearHistory() { localStorage.removeItem(HISTORY_KEY) }

// ---------------------------------------------------------------- comparable metrics
export interface Metric { key: string; label: string; unit: string; better: 'higher' | 'lower'; get: (r: BenchmarkResult) => number | null }

const n = (v: number | null | undefined) => (v === null || v === undefined || !Number.isFinite(v) ? null : v)

export const METRICS: Metric[] = [
  { key: 'avgFps', label: 'Average FPS', unit: 'fps', better: 'higher', get: (r) => n(r.frames?.avgFps) },
  { key: 'minFps', label: 'Minimum FPS (1 s bucket)', unit: 'fps', better: 'higher', get: (r) => n(r.frames?.minFps) },
  { key: 'onePctLowFps', label: '1 % low FPS', unit: 'fps', better: 'higher', get: (r) => n(r.frames?.onePctLowFps) },
  { key: 'avgMs', label: 'Average frame time', unit: 'ms', better: 'lower', get: (r) => n(r.frames?.avgMs) },
  { key: 'p95Ms', label: 'P95 frame time', unit: 'ms', better: 'lower', get: (r) => n(r.frames?.p95Ms) },
  { key: 'p99Ms', label: 'P99 frame time', unit: 'ms', better: 'lower', get: (r) => n(r.frames?.p99Ms) },
  { key: 'maxMs', label: 'Worst frame time', unit: 'ms', better: 'lower', get: (r) => n(r.frames?.maxMs) },
  { key: 'cpuAvgMs', label: 'CPU frame work (avg)', unit: 'ms', better: 'lower', get: (r) => n(r.cpuFrameWork?.avgMs) },
  { key: 'stallsPerMin', label: 'Frame stalls (>50 ms) / min', unit: '/min', better: 'lower', get: (r) => n(r.stalls.perMin) },
  { key: 'longTasksPerMin', label: 'Long tasks / min', unit: '/min', better: 'lower', get: (r) => (r.longTasks.supported ? n(r.longTasks.perMin) : null) },
  { key: 'longTaskTotalMs', label: 'Long-task time', unit: 'ms', better: 'lower', get: (r) => (r.longTasks.supported ? n(r.longTasks.totalMs) : null) },
  { key: 'heapAvgMB', label: 'JS heap used (avg)', unit: 'MB', better: 'lower', get: (r) => n(r.memory.avgMB) },
  { key: 'heapPeakMB', label: 'JS heap used (peak)', unit: 'MB', better: 'lower', get: (r) => n(r.memory.peakMB) },
  { key: 'drawCallsAvg', label: 'Draw calls (avg)', unit: '', better: 'lower', get: (r) => n(r.renderer.drawCallsAvg) },
  { key: 'trianglesAvg', label: 'Triangles (avg)', unit: '', better: 'lower', get: (r) => n(r.renderer.trianglesAvg) },
  { key: 'interactionP75Ms', label: 'Interaction duration P75 (Event Timing)', unit: 'ms', better: 'lower', get: (r) => n(r.interactions.p75Ms) },
  { key: 'inputToPaintP75Ms', label: 'Input → next paint P75', unit: 'ms', better: 'lower', get: (r) => n(r.interactions.inputToPaintP75Ms) },
  { key: 'switchAvgMs', label: 'System switching (avg)', unit: 'ms', better: 'lower', get: (r) => n(r.switches.avgMs) },
]

export interface Comparison { metric: Metric; before: number | null; after: number | null; deltaPct: number | null; verdict: 'improved' | 'degraded' | 'unchanged' | 'n/a' }

/** Percentage change of run B against run A; "improved" respects the metric direction. |Δ| < 1 % → unchanged. */
export function compare(before: BenchmarkResult, after: BenchmarkResult): Comparison[] {
  return METRICS.map((m) => {
    const b = m.get(before), a = m.get(after)
    if (b === null || a === null) return { metric: m, before: b, after: a, deltaPct: null, verdict: 'n/a' as const }
    if (b === 0) return a === 0 ? { metric: m, before: b, after: a, deltaPct: 0, verdict: 'unchanged' as const } : { metric: m, before: b, after: a, deltaPct: null, verdict: 'n/a' as const }
    const d = ((a - b) / Math.abs(b)) * 100
    const good = m.better === 'higher' ? d > 0 : d < 0
    return { metric: m, before: b, after: a, deltaPct: d, verdict: Math.abs(d) < 1 ? 'unchanged' : good ? 'improved' : 'degraded' }
  })
}

// ---------------------------------------------------------------- export
const csvCell = (v: unknown) => {
  const s = v === null || v === undefined ? 'N/A' : typeof v === 'number' ? (Number.isFinite(v) ? String(Math.round(v * 1000) / 1000) : 'N/A') : String(v)
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

/** One row per run (history export / spreadsheet comparison). */
export function resultsToCsv(list: BenchmarkResult[]): string {
  const head = ['id', 'timestamp', 'label', 'status', 'planned_s', 'measured_s', 'scene', 'selection', 'rendering', 'device', 'gpu', 'viewport', 'dpr',
    ...METRICS.map((m) => `${m.key}${m.unit ? `_${m.unit.replace('/', 'per')}` : ''}`)]
  const rows = list.map((r) => [
    r.id, r.timestamp, r.label, r.status, r.plannedDurationS, r.measuredDurationS, r.scene.name, r.scene.selection,
    r.rendering ? `${r.rendering.api} DPR ${r.rendering.pixelRatio} ${r.rendering.canvasPx.join('x')}` : null,
    `${r.device.platform ?? ''} ${r.device.mobile ? 'mobile' : 'desktop'}`.trim(), r.device.gpu?.renderer ?? null,
    r.device.viewportPx.join('x'), r.device.devicePixelRatio,
    ...METRICS.map((m) => m.get(r)),
  ])
  return [head, ...rows].map((row) => row.map(csvCell).join(',')).join('\n')
}

/** Detailed single-run CSV: section,metric,value,unit (+ per-second FPS and histogram). */
export function resultToDetailCsv(r: BenchmarkResult): string {
  const rows: unknown[][] = [['section', 'metric', 'value', 'unit']]
  const add = (s: string, m: string, v: unknown, u = '') => rows.push([s, m, v, u])
  add('run', 'timestamp', r.timestamp); add('run', 'label', r.label); add('run', 'status', r.status)
  add('run', 'planned duration', r.plannedDurationS, 's'); add('run', 'measured duration', r.measuredDurationS, 's'); add('run', 'paused', r.pausedS, 's')
  add('run', 'interruptions (tab hidden)', r.interruptions)
  add('scene', 'name', r.scene.name); add('scene', 'selection', r.scene.selection); add('scene', 'procedure status', r.scene.procedureStatus)
  if (r.rendering) for (const [k, v] of Object.entries(r.rendering)) add('rendering', k, Array.isArray(v) ? v.join('x') : v)
  for (const [k, v] of Object.entries(r.device)) if (k !== 'notExposed') add('device', k, v && typeof v === 'object' ? JSON.stringify(v) : v)
  add('device', 'not exposed by browsers', r.device.notExposed.join('; '))
  for (const m of METRICS) add('metrics', m.label, m.get(r), m.unit)
  if (r.frames) { add('frames', 'frames', r.frames.frames); add('frames', 'P50 frame time', r.frames.p50Ms, 'ms'); add('frames', 'max FPS (1 s)', r.frames.maxFps, 'fps'); add('frames', 'stalls >50 ms', r.frames.stalls); add('frames', 'severe stalls >100 ms', r.frames.severeStalls) }
  add('memory', 'supported', r.memory.supported); add('memory', 'start', r.memory.startMB, 'MB'); add('memory', 'end', r.memory.endMB, 'MB'); add('memory', 'limit', r.memory.limitMB, 'MB')
  add('renderer', 'draw calls max', r.renderer.drawCallsMax); add('renderer', 'triangles max', r.renderer.trianglesMax)
  add('renderer', 'geometries', r.renderer.geometries); add('renderer', 'textures', r.renderer.textures); add('renderer', 'programs', r.renderer.programs)
  add('long tasks', 'supported', r.longTasks.supported); add('long tasks', 'count', r.longTasks.count); add('long tasks', 'max', r.longTasks.maxMs, 'ms')
  add('interactions', 'Event Timing supported', r.interactions.eventTimingSupported); add('interactions', 'count', r.interactions.count); add('interactions', 'max', r.interactions.maxMs, 'ms')
  add('interactions', 'input → paint count', r.interactions.inputToPaintCount); add('interactions', 'input → paint max', r.interactions.inputToPaintMaxMs, 'ms')
  add('switching', 'count', r.switches.count); add('switching', 'max', r.switches.maxMs, 'ms')
  for (const s of r.switches.items) add('switching', s.name, s.ms, 'ms')
  add('webgl', 'context lost', r.contextLoss.lost); add('webgl', 'context restored', r.contextLoss.restored)
  for (const [k, v] of Object.entries(r.loading)) add('loading', k, v, k.endsWith('Ms') ? 'ms' : '')
  add('network', 'resources', r.network.count); add('network', 'transfer', r.network.transferBytes, 'bytes'); add('network', 'decoded', r.network.decodedBytes, 'bytes'); add('network', 'wall time', r.network.wallMs, 'ms')
  for (const g of r.network.groups) { add('network', `${g.kind} count`, g.count); add('network', `${g.kind} transfer`, g.transferBytes, 'bytes'); add('network', `${g.kind} duration (sum)`, g.totalDurationMs, 'ms') }
  for (const g of r.glbs) { add('glb', `${g.file} fetch`, g.fetchMs, 'ms'); add('glb', `${g.file} parse`, g.parseMs, 'ms'); add('glb', `${g.file} total`, g.totalMs, 'ms'); add('glb', `${g.file} transfer`, g.transferBytes, 'bytes') }
  add('monitor', 'overhead', r.monitorOverheadMsPerS, 'ms/s')
  r.perSecondFps.forEach((v, i) => add('per-second fps', `t=${i + 1}s`, v, 'fps'))
  r.histogram.counts.forEach((c, i) => add('frame-time histogram', `${r.histogram.edgesMs[i]}${i + 1 < r.histogram.edgesMs.length ? `–${r.histogram.edgesMs[i + 1]}` : '+'} ms`, c, 'frames'))
  return rows.map((row) => row.map(csvCell).join(',')).join('\n')
}

export function download(name: string, text: string, type: string) {
  const blob = new Blob([text], { type })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url; a.download = name
  document.body.appendChild(a); a.click(); a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 2000)
}

export const fileStamp = (iso: string) => iso.replace(/[:.]/g, '-').replace('T', '_').slice(0, 19)

/** Pure statistics used by the monitor and the benchmark (unit-tested in tests/perfStats.test.ts). */
import { HISTOGRAM_EDGES_MS, THRESHOLDS } from './perfConfig'
import type { FrameStats } from './types'

/** Nearest-rank percentile of an ascending array (p in 0..100). */
export function percentile(sorted: ArrayLike<number>, p: number): number {
  const n = sorted.length
  if (n === 0) return NaN
  const rank = Math.ceil((p / 100) * n)
  return sorted[Math.min(n - 1, Math.max(0, rank - 1))]
}

export function mean(a: ArrayLike<number>): number {
  if (a.length === 0) return NaN
  let s = 0
  for (let i = 0; i < a.length; i++) s += a[i]
  return s / a.length
}

/**
 * Frame statistics from frame intervals (ms) and complete one-second FPS buckets.
 * - avgFps = frames / sum(intervals)
 * - 1 % low = 1000 / mean(slowest ceil(1 %) of intervals)
 * - min / max FPS = lowest / highest complete one-second bucket
 */
export function frameStats(intervalsMs: ArrayLike<number>, perSecondFps: number[]): FrameStats | null {
  const n = intervalsMs.length
  if (n === 0) return null
  const sorted = Float64Array.from(intervalsMs as ArrayLike<number>).sort()
  let total = 0
  let stalls = 0, severe = 0
  for (let i = 0; i < n; i++) {
    const d = sorted[i]
    total += d
    if (d > THRESHOLDS.stallMs) stalls++
    if (d > THRESHOLDS.severeStallMs) severe++
  }
  const worst = Math.max(1, Math.ceil(n * 0.01))
  const lowMs = mean(sorted.subarray(n - worst))
  return {
    frames: n,
    durationMs: total,
    avgFps: (n * 1000) / total,
    minFps: perSecondFps.length ? Math.min(...perSecondFps) : null,
    maxFps: perSecondFps.length ? Math.max(...perSecondFps) : null,
    onePctLowFps: 1000 / lowMs,
    avgMs: total / n,
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    p99Ms: percentile(sorted, 99),
    maxMs: sorted[n - 1],
    stalls,
    severeStalls: severe,
  }
}

/** Counts per histogram bin (edges from HISTOGRAM_EDGES_MS; the last bin is open-ended). */
export function histogram(intervalsMs: ArrayLike<number>, edges: readonly number[] = HISTOGRAM_EDGES_MS): number[] {
  const counts = new Array(edges.length).fill(0)
  for (let i = 0; i < intervalsMs.length; i++) {
    const d = intervalsMs[i]
    let b = edges.length - 1
    for (let k = 1; k < edges.length; k++) if (d < edges[k]) { b = k - 1; break }
    counts[b]++
  }
  return counts
}

/** avg / max of a list, null for an empty list. */
export function avgMax(values: number[]): { avg: number | null; max: number | null } {
  if (!values.length) return { avg: null, max: null }
  return { avg: mean(values), max: Math.max(...values) }
}

/** p75 of a list (ascending copy), null for an empty list. */
export function p75(values: number[]): number | null {
  if (!values.length) return null
  return percentile([...values].sort((a, b) => a - b), 75)
}

export type Level = 'good' | 'warn' | 'bad' | 'na'
/** Colour level for a value where higher is better (FPS). */
export function levelHigher(v: number | null | undefined, good: number, warn: number): Level {
  if (v === null || v === undefined || !Number.isFinite(v)) return 'na'
  return v >= good ? 'good' : v >= warn ? 'warn' : 'bad'
}
/** Colour level for a value where lower is better (ms, ratios). */
export function levelLower(v: number | null | undefined, good: number, warn: number): Level {
  if (v === null || v === undefined || !Number.isFinite(v)) return 'na'
  return v <= good ? 'good' : v <= warn ? 'warn' : 'bad'
}

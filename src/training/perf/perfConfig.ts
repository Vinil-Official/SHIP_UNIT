/**
 * Performance monitor configuration.
 *
 * The monitor is off unless the page URL carries ?perf=1 (or ?perf=true). When it is off, nothing is
 * installed: no frame callbacks, observers, loader instrumentation or UI.
 */
export const PERF_PARAM = 'perf'

export function isPerfEnabled(): boolean {
  if (typeof window === 'undefined') return false
  const v = new URLSearchParams(window.location.search).get(PERF_PARAM)
  return v === '1' || v === 'true'
}

/**
 * Colour thresholds (green / amber / red). These are display conventions, not measurements:
 * - FPS: ≥ 50 good, ≥ 30 warning, below critical.
 * - Frame time: ≤ 20 ms good, ≤ 33.4 ms (30 FPS) warning.
 * - Interaction (Event Timing duration, INP-style): ≤ 200 ms good, ≤ 500 ms warning (web.dev INP bands).
 * - Stall: a frame interval longer than 50 ms; severe: longer than 100 ms.
 */
export const THRESHOLDS = {
  fps: { good: 50, warn: 30 },
  frameMs: { good: 20, warn: 33.4 },
  interactionMs: { good: 200, warn: 500 },
  switchMs: { good: 100, warn: 300 },
  heapRatio: { good: 0.7, warn: 0.9 },
  stallMs: 50,
  severeStallMs: 100,
} as const

/** Rolling window for the live statistics (avg / min / 1 % low / P95 / P99). */
export const LIVE_WINDOW_MS = 60_000
/** Frames kept for the live frame-time graph. */
export const GRAPH_FRAMES = 600
/** Per-second FPS values kept for the live FPS graph. */
export const GRAPH_SECONDS = 120

export const BENCH_DURATIONS_S = [30, 60, 120, 300] as const
export const HISTORY_KEY = 'perf.benchmarks.v1'
export const HISTORY_MAX = 100
export const PANEL_STATE_KEY = 'perf.panel.v1'

/** Frame-time histogram bin edges (ms). The last bin is open-ended. */
export const HISTOGRAM_EDGES_MS = [0, 8.4, 16.8, 25, 33.4, 50, 100] as const

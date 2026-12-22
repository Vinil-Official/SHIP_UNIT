import { describe, expect, it } from 'vitest'
import { frameStats, histogram, percentile, p75 } from '../src/training/perf/stats'
import { compare, resultsToCsv, resultToDetailCsv, METRICS } from '../src/training/perf/history'
import type { BenchmarkResult } from '../src/training/perf/types'

describe('performance statistics', () => {
  it('nearest-rank percentiles', () => {
    const s = Array.from({ length: 100 }, (_, i) => i + 1)
    expect(percentile(s, 50)).toBe(50)
    expect(percentile(s, 95)).toBe(95)
    expect(percentile(s, 99)).toBe(99)
    expect(percentile(s, 100)).toBe(100)
    expect(percentile([7], 99)).toBe(7)
    expect(p75([])).toBeNull()
  })

  it('steady 60 Hz frames', () => {
    const dt = new Array(600).fill(1000 / 60)
    const st = frameStats(dt, new Array(10).fill(60))!
    expect(st.avgFps).toBeCloseTo(60, 6)
    expect(st.onePctLowFps).toBeCloseTo(60, 6)
    expect(st.minFps).toBe(60)
    expect(st.p99Ms).toBeCloseTo(16.667, 2)
    expect(st.stalls).toBe(0)
  })

  it('1 % low, stalls and averages with spikes', () => {
    // 990 frames of 10 ms + 10 frames of 100 ms: worst 1 % = the ten 100 ms frames
    const dt = [...new Array(990).fill(10), ...new Array(10).fill(100)]
    const st = frameStats(dt, [100, 50])!
    expect(st.frames).toBe(1000)
    expect(st.durationMs).toBe(10900)
    expect(st.avgFps).toBeCloseTo(1000 / 10.9, 6)
    expect(st.onePctLowFps).toBeCloseTo(10, 6)
    expect(st.maxMs).toBe(100)
    expect(st.stalls).toBe(10) // > 50 ms
    expect(st.severeStalls).toBe(0) // > 100 ms (strict)
    expect(st.minFps).toBe(50)
    expect(st.p99Ms).toBe(10) // rank 990 is still a 10 ms frame
    expect(frameStats([], [])).toBeNull()
  })

  it('histogram bins', () => {
    expect(histogram([5, 10, 17, 30, 40, 70, 150])).toEqual([1, 1, 1, 1, 1, 1, 1])
  })
})

function result(over: Partial<BenchmarkResult> & { avgFps: number; p95: number }): BenchmarkResult {
  const { avgFps, p95, ...rest } = over
  return {
    id: Math.random().toString(36), schema: 1, timestamp: '2026-12-17T10:00:00.000Z', label: 'x', status: 'completed',
    plannedDurationS: 30, measuredDurationS: 30, wallDurationS: 30, pausedS: 0, interruptions: 0,
    scene: { name: 'Fuel Oil Bunkering System', selection: 'HFO', procedureStatus: 'READY' }, rendering: null,
    device: { userAgent: 'test', uaBrands: null, platform: 'test', mobile: false, mobileSource: 'user-agent', logicalCores: 8, deviceMemoryHintGB: null, maxTouchPoints: 0, screenPx: [1, 1], viewportPx: [1, 1], devicePixelRatio: 1, colorDepth: 24, orientation: null, connection: null, gpu: null, notExposed: ['CPU usage (%)'] },
    frames: { frames: 1800, durationMs: 30000, avgFps, minFps: avgFps - 5, maxFps: avgFps + 2, onePctLowFps: avgFps - 10, avgMs: 1000 / avgFps, p50Ms: 1000 / avgFps, p95Ms: p95, p99Ms: p95 + 2, maxMs: 40, stalls: 0, severeStalls: 0 },
    cpuFrameWork: { avgMs: 3, p95Ms: 5 }, perSecondFps: [60, 59.5], histogram: { edgesMs: [0, 8.4], counts: [1, 2] },
    memory: { supported: false, startMB: null, endMB: null, avgMB: null, peakMB: null, limitMB: null },
    renderer: { drawCallsAvg: 300, drawCallsMax: 310, trianglesAvg: 1e6, trianglesMax: 1e6, geometries: 100, textures: 20, programs: 10 },
    longTasks: { supported: true, count: 0, totalMs: 0, maxMs: 0, perMin: 0 }, stalls: { count: 0, severe: 0, perMin: 0 },
    interactions: { eventTimingSupported: true, count: 0, p75Ms: null, maxMs: null, inputToPaintCount: 0, inputToPaintP75Ms: null, inputToPaintMaxMs: null },
    switches: { count: 0, avgMs: null, maxMs: null, items: [] }, contextLoss: { lost: 0, restored: 0 },
    loading: { ttfbMs: 5, domInteractiveMs: 50, domContentLoadedMs: 60, loadEventMs: 900, fcpMs: 100, appReadyMs: 2000, firstFrameMs: 1500, glbCount: 9, glbAllLoadedMs: 1800, glbParseTotalMs: 400 },
    network: { count: 1, transferBytes: 10, decodedBytes: 10, wallMs: 5, transferSizeSupported: true, groups: [] }, glbs: [], monitorOverheadMsPerS: 0.2,
    ...rest,
  }
}

describe('benchmark comparison and export', () => {
  it('signs improvements by metric direction', () => {
    const before = result({ avgFps: 50, p95: 25 })
    const after = result({ avgFps: 60, p95: 20 })
    const rows = compare(before, after)
    const fps = rows.find((r) => r.metric.key === 'avgFps')!
    expect(fps.deltaPct).toBeCloseTo(20, 6)
    expect(fps.verdict).toBe('improved')
    const p95 = rows.find((r) => r.metric.key === 'p95Ms')!
    expect(p95.deltaPct).toBeCloseTo(-20, 6)
    expect(p95.verdict).toBe('improved')
    const worse = compare(after, before).find((r) => r.metric.key === 'avgFps')!
    expect(worse.verdict).toBe('degraded')
    // unsupported metric (heap) stays N/A, never 0
    expect(rows.find((r) => r.metric.key === 'heapAvgMB')!.verdict).toBe('n/a')
    // both zero → 0 %, unchanged
    const lt = rows.find((r) => r.metric.key === 'longTasksPerMin')!
    expect(lt.deltaPct).toBe(0)
    expect(lt.verdict).toBe('unchanged')
    // same value → unchanged
    expect(rows.find((r) => r.metric.key === 'drawCallsAvg')!.verdict).toBe('unchanged')
  })

  it('CSV exports', () => {
    const a = result({ avgFps: 58.25, p95: 21.5, label: 'run, "A"' })
    const csv = resultsToCsv([a])
    const [head, row] = csv.split('\n')
    expect(head.split(',').length).toBe(13 + METRICS.length)
    expect(row).toContain('"run, ""A"""')
    expect(row).toContain('58.25')
    expect(row).toContain('N/A') // heap not supported
    const detail = resultToDetailCsv(a)
    expect(detail.split('\n')[0]).toBe('section,metric,value,unit')
    expect(detail).toContain('per-second fps,t=2s,59.5,fps')
    expect(detail.toLowerCase()).not.toContain('webrtc')
  })
})

/**
 * Performance collector (singleton `perf`).
 *
 * Frame timing reuses the existing React Three Fiber loop: R3F's global effects run inside its own
 * requestAnimationFrame loop, `addEffect` just before the roots update (useFrame + gl.render) and
 * `addAfterEffect` right after. No second render loop is created.
 *  - frame interval = difference of consecutive rAF timestamps (what FPS is made of)
 *  - CPU frame work = before-effect → after-effect (useFrame callbacks + render submission on the main thread)
 * Each frame only writes three numbers into typed ring buffers. Statistics, renderer counters, memory,
 * resources and the UI snapshot are computed once per second (setInterval, not a render loop).
 */
import { addAfterEffect, addEffect } from '@react-three/fiber'
import type { Scene, WebGLRenderer } from 'three'
import { trainingStore } from '../state/trainingStore'
import { GRAPH_FRAMES, GRAPH_SECONDS, HISTOGRAM_EDGES_MS, LIVE_WINDOW_MS } from './perfConfig'
import { deviceInfo, loadingTimings, renderingInfo, resourceEntryFor, resourceSummary } from './environment'
import { installGlbInstrumentation } from './glbInstrumentation'
import { avgMax, frameStats, histogram, mean, p75, percentile } from './stats'
import { saveResult } from './history'
import type {
  BenchmarkResult, BenchStatus, ContextEvent, DeviceInfo, GlbRecord, InteractionRecord, LiveSnapshot, LoadingInfo,
  LongTaskRecord, MemorySample, PaintRecord, RendererSample, ResourceSummary, SwitchRecord,
} from './types'

type PerfMemory = { usedJSHeapSize: number; totalJSHeapSize: number; jsHeapSizeLimit: number }
const MB = 1024 * 1024
const CAP = 1 << 16 // 65 536 frames ≈ 9 min at 120 Hz

function readMemory(): MemorySample | null {
  const m = (performance as Performance & { memory?: PerfMemory }).memory
  if (!m || !m.jsHeapSizeLimit) return null
  return { usedMB: m.usedJSHeapSize / MB, totalMB: m.totalJSHeapSize / MB, limitMB: m.jsHeapSizeLimit / MB }
}

function supports(type: string): boolean {
  return typeof PerformanceObserver !== 'undefined' && (PerformanceObserver.supportedEntryTypes ?? []).includes(type)
}

interface BenchRun {
  label: string
  plannedMs: number
  activeMs: number
  wallStart: number
  pausedMs: number
  pauseStart: number | null
  state: 'running' | 'paused' | 'auto-paused'
  interruptions: number
  dt: number[]
  cpu: number[]
  secAcc: number
  secFrames: number
  perSecondFps: number[]
  mem: number[]
  memStart: number | null
  calls: number[]
  tris: number[]
  longTasks: LongTaskRecord[]
  interactions: InteractionRecord[]
  paints: PaintRecord[]
  switches: SwitchRecord[]
  contextLost: number
  contextRestored: number
  overhead: number[]
}

export class PerfCollector {
  installed = false
  // ---- per-frame ring buffers
  private tEnd = new Float64Array(CAP)
  private dt = new Float32Array(CAP)
  private cpu = new Float32Array(CAP)
  private head = 0
  private count = 0
  private lastTs: number | null = null
  private skipNext = true
  private beforeAt = 0
  private frameOverhead = 0
  // ---- session data
  private perSecondFps: number[] = []
  private renderer: WebGLRenderer | null = null
  private canvas: HTMLCanvasElement | null = null
  private device: DeviceInfo | null = null
  private longTasks: LongTaskRecord[] = []
  private longTaskSupported = false
  private eventTimingSupported = false
  private interactions = new Map<number, InteractionRecord>()
  private interactionOrder: number[] = []
  private paints: PaintRecord[] = []
  private switches: SwitchRecord[] = []
  private contextEvents: ContextEvent[] = []
  readonly glbs = new Map<string, GlbRecord>()
  private firstFrameAt: number | null = null
  private appReadyAt: number | null = null
  private network: ResourceSummary | null = null
  private loadingCache: LoadingInfo | null = null
  private tick = 0
  private lastOverheadPerS: number | null = null
  private bench: BenchRun | null = null
  private listeners = new Set<(s: LiveSnapshot) => void>()
  private resultListeners = new Set<(r: BenchmarkResult) => void>()
  latest: LiveSnapshot | null = null
  lastResult: BenchmarkResult | null = null

  /** Installs frame hooks, observers and loader instrumentation (idempotent). */
  install() {
    if (this.installed || typeof window === 'undefined') return
    this.installed = true
    try { performance.setResourceTimingBufferSize?.(3000) } catch { /* optional */ }
    installGlbInstrumentation(this.glbs, () => { this.loadingCache = null })
    addEffect(() => { this.beforeAt = performance.now() })
    addAfterEffect((ts) => this.onFrame(ts))
    document.addEventListener('visibilitychange', this.onVisibility)
    this.observe()
    this.trackInputs()
    // app ready: the training store reaches READY once data, layout and GLB scene are loaded
    const st = trainingStore.getState().status
    if (st !== 'LOADING') this.appReadyAt = performance.now()
    else {
      const off = trainingStore.subscribe((s) => {
        if (s.status !== 'LOADING' && this.appReadyAt === null) { this.appReadyAt = performance.now(); this.loadingCache = null; off() }
      })
    }
    setInterval(() => this.secondTick(), 1000)
  }

  /** Called by PerfProbe (inside the existing Canvas) with the existing renderer. */
  attachRenderer(gl: WebGLRenderer, _scene: Scene): () => void {
    this.renderer = gl
    this.canvas = gl.domElement
    this.device = deviceInfo(gl)
    const lost = (e: Event) => { this.contextEvents.push({ at: performance.now(), type: 'lost' }); if (this.bench) this.bench.contextLost++; void e }
    const restored = () => { this.contextEvents.push({ at: performance.now(), type: 'restored' }); if (this.bench) this.bench.contextRestored++; this.skipNext = true }
    this.canvas.addEventListener('webglcontextlost', lost)
    this.canvas.addEventListener('webglcontextrestored', restored)
    return () => {
      gl.domElement.removeEventListener('webglcontextlost', lost)
      gl.domElement.removeEventListener('webglcontextrestored', restored)
      if (this.renderer === gl) { this.renderer = null; this.canvas = null }
    }
  }

  subscribe(cb: (s: LiveSnapshot) => void) { this.listeners.add(cb); if (this.latest) cb(this.latest); return () => { this.listeners.delete(cb) } }
  onResult(cb: (r: BenchmarkResult) => void) { this.resultListeners.add(cb); return () => { this.resultListeners.delete(cb) } }

  // ------------------------------------------------------------------ per frame (hot path)
  private onFrame(ts: number) {
    const t0 = performance.now()
    if (this.firstFrameAt === null) { this.firstFrameAt = t0; this.loadingCache = null }
    if (this.lastTs !== null && !this.skipNext) {
      const d = ts - this.lastTs
      if (d > 0) {
        const c = t0 - this.beforeAt
        const i = this.head
        this.tEnd[i] = ts; this.dt[i] = d; this.cpu[i] = c
        this.head = (i + 1) & (CAP - 1)
        if (this.count < CAP) this.count++
        const b = this.bench
        if (b && b.state === 'running') {
          b.dt.push(d); b.cpu.push(c)
          b.activeMs += d
          b.secAcc += d; b.secFrames++
          if (b.secAcc >= 1000) { b.perSecondFps.push((b.secFrames * 1000) / b.secAcc); b.secAcc = 0; b.secFrames = 0 }
          if (b.activeMs >= b.plannedMs) this.finish('completed')
        }
      }
    }
    this.skipNext = false
    this.lastTs = ts
    this.frameOverhead += performance.now() - t0
  }

  private onVisibility = () => {
    if (document.hidden) {
      this.skipNext = true
      const b = this.bench
      if (b && b.state === 'running') { b.state = 'auto-paused'; b.pauseStart = performance.now(); b.interruptions++ }
    } else {
      this.skipNext = true
      const b = this.bench
      if (b && b.state === 'auto-paused') this.resumeRun(b)
    }
  }

  // ------------------------------------------------------------------ observers
  private observe() {
    if (supports('longtask')) {
      this.longTaskSupported = true
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          const r = { at: e.startTime, durationMs: e.duration }
          this.longTasks.push(r)
          if (this.longTasks.length > 1000) this.longTasks.shift()
          if (this.bench && this.bench.state === 'running') this.bench.longTasks.push(r)
        }
      }).observe({ type: 'longtask', buffered: true })
    }
    if (supports('event')) {
      this.eventTimingSupported = true
      const po = new PerformanceObserver((list) => {
        for (const raw of list.getEntries()) {
          const e = raw as PerformanceEventTiming & { interactionId?: number }
          const id = e.interactionId ?? 0
          if (!id) continue
          const rec: InteractionRecord = {
            at: e.startTime, name: e.name, durationMs: e.duration,
            inputDelayMs: e.processingStart - e.startTime, processingMs: e.processingEnd - e.processingStart,
            presentationMs: e.startTime + e.duration - e.processingEnd,
          }
          const prev = this.interactions.get(id)
          if (!prev) {
            this.interactions.set(id, rec); this.interactionOrder.push(id)
            if (this.interactionOrder.length > 500) this.interactions.delete(this.interactionOrder.shift()!)
            if (this.bench && this.bench.state === 'running') this.bench.interactions.push(rec)
          } else if (rec.durationMs > prev.durationMs) {
            Object.assign(prev, rec)
          }
        }
      })
      // durationThreshold 16 ms is the smallest the API allows
      po.observe({ type: 'event', buffered: true, durationThreshold: 16 } as PerformanceObserverInit)
    }
  }

  /** Runs fn after the next paint: rAF (before paint) → message task (after paint). */
  private afterNextPaint(fn: () => void) {
    requestAnimationFrame(() => {
      const ch = new MessageChannel()
      ch.port1.onmessage = () => { ch.port1.close(); fn() }
      ch.port2.postMessage(0)
    })
  }

  /**
   * Interaction response measured on every browser: input event timestamp → after the next paint.
   * System switching: same measurement for controls tagged data-perf-switch="<name>".
   */
  private trackInputs() {
    const onInput = (e: Event) => {
      const t0 = e.timeStamp
      const el = e.target instanceof Element ? e.target : null
      const name = `${e.type} ${el ? el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') : ''}`.trim()
      this.afterNextPaint(() => {
        const r = { at: t0, name, ms: performance.now() - t0 }
        this.paints.push(r); if (this.paints.length > 500) this.paints.shift()
        if (this.bench && this.bench.state === 'running') this.bench.paints.push(r)
      })
    }
    document.addEventListener('pointerdown', onInput, { capture: true, passive: true })
    document.addEventListener('keydown', onInput, { capture: true, passive: true })
    const onSwitch = (e: Event) => {
      const el = e.target instanceof Element ? e.target.closest('[data-perf-switch]') : null
      if (!el) return
      const isSelect = el.tagName === 'SELECT' || el.tagName === 'INPUT'
      if ((e.type === 'click' && isSelect) || (e.type === 'change' && !isSelect)) return
      const name = el.getAttribute('data-perf-switch') ?? 'switch'
      const t0 = e.timeStamp
      this.afterNextPaint(() => {
        const r = { at: t0, name, ms: performance.now() - t0 }
        this.switches.push(r); if (this.switches.length > 300) this.switches.shift()
        if (this.bench && this.bench.state === 'running') this.bench.switches.push(r)
      })
    }
    document.addEventListener('click', onSwitch, true)
    document.addEventListener('change', onSwitch, true)
  }

  // ------------------------------------------------------------------ once per second
  private rendererSample(): RendererSample | null {
    const gl = this.renderer
    if (!gl) return null
    const i = gl.info
    return {
      drawCalls: i.render.calls, triangles: i.render.triangles, points: i.render.points, lines: i.render.lines,
      geometries: i.memory.geometries, textures: i.memory.textures, programs: i.programs ? i.programs.length : null,
    }
  }

  private loading(): LoadingInfo {
    if (this.loadingCache) return this.loadingCache
    const g = [...this.glbs.values()]
    const done = g.filter((r) => r.doneAtMs !== null)
    this.loadingCache = {
      ...loadingTimings(),
      appReadyMs: this.appReadyAt,
      firstFrameMs: this.firstFrameAt,
      glbCount: g.length,
      glbAllLoadedMs: done.length && done.length === g.length ? Math.max(...done.map((r) => r.doneAtMs!)) : null,
      glbParseTotalMs: done.length ? done.reduce((s, r) => s + (r.parseMs ?? 0), 0) : null,
    }
    return this.loadingCache
  }

  private glbList(): GlbRecord[] {
    for (const r of this.glbs.values()) {
      if (r.fetchMs !== null) continue
      const e = resourceEntryFor(r.url)
      if (!e) continue
      r.fetchMs = e.duration
      if ('transferSize' in e) {
        r.transferBytes = e.transferSize
        r.fromCache = e.transferSize === 0 && e.decodedBodySize > 0
        // 304: a few hundred header bytes transferred for a cached body
        r.revalidated = e.transferSize > 0 && e.encodedBodySize > 0 && e.transferSize < Math.min(2048, e.encodedBodySize)
      }
      r.decodedBytes = e.decodedBodySize || null
    }
    // copies: the snapshot must not change when a record is updated later
    return [...this.glbs.values()].map((r) => ({ ...r })).sort((a, b) => a.loadStartMs - b.loadStartMs)
  }

  /** Frames of the last `windowMs` (newest last). */
  private recent(windowMs: number, nowTs: number) {
    const dts: number[] = [], cpus: number[] = []
    let i = (this.head - 1) & (CAP - 1)
    for (let k = 0; k < this.count; k++) {
      if (this.tEnd[i] < nowTs - windowMs) break
      dts.push(this.dt[i]); cpus.push(this.cpu[i])
      i = (i - 1) & (CAP - 1)
    }
    return { dts: dts.reverse(), cpus: cpus.reverse() }
  }

  private secondTick() {
    const t0 = performance.now()
    this.tick++
    const nowTs = this.lastTs ?? t0
    const live = this.recent(LIVE_WINDOW_MS, nowTs)
    // live FPS: frames whose timestamp lies in the last second (null when the loop is not running)
    let n1 = 0, s1 = 0
    for (let k = live.dts.length - 1; k >= 0 && s1 < 1000; k--) { s1 += live.dts[k]; n1++ }
    const running = this.lastTs !== null && t0 - this.lastTs < 1500
    const liveFps = running && s1 > 0 ? (n1 * 1000) / s1 : null
    if (liveFps !== null) { this.perSecondFps.push(liveFps); if (this.perSecondFps.length > 600) this.perSecondFps.shift() }
    const rolling = frameStats(live.dts, this.perSecondFps.slice(-Math.round(LIVE_WINDOW_MS / 1000)))
    const sortedCpu = [...live.cpus].sort((a, b) => a - b)
    const mem = readMemory()
    const rs = this.rendererSample()
    const b = this.bench
    if (b && b.state === 'running') {
      if (mem) { b.mem.push(mem.usedMB); if (b.memStart === null) b.memStart = mem.usedMB }
      if (rs) { b.calls.push(rs.drawCalls); b.tris.push(rs.triangles) }
    }
    if (this.tick % 5 === 1 || !this.network) { this.network = resourceSummary(); this.loadingCache = null }
    if (!this.device) this.device = deviceInfo(this.renderer)
    else { this.device.viewportPx = [window.innerWidth, window.innerHeight]; this.device.devicePixelRatio = window.devicePixelRatio || 1; this.device.orientation = screen.orientation?.type ?? null }
    const inter = [...this.interactions.values()]
    const nowP = performance.now()
    const snap: LiveSnapshot = {
      at: nowP,
      liveFps,
      rolling,
      cpuFrameWork: sortedCpu.length ? { avgMs: mean(sortedCpu), p95Ms: percentile(sortedCpu, 95) } : null,
      perSecondFps: this.perSecondFps.slice(-GRAPH_SECONDS),
      recentFrameMs: live.dts.slice(-GRAPH_FRAMES),
      memory: mem,
      renderer: rs,
      rendering: renderingInfo(this.renderer),
      longTasks: {
        supported: this.longTaskSupported, count: this.longTasks.length,
        totalMs: this.longTasks.reduce((s, r) => s + r.durationMs, 0),
        last60s: this.longTasks.filter((r) => r.at > nowP - 60000).length,
      },
      stalls: rolling ? { count: rolling.stalls, severe: rolling.severeStalls } : { count: 0, severe: 0 },
      interactions: {
        eventTimingSupported: this.eventTimingSupported, count: inter.length,
        p75Ms: p75(inter.map((r) => r.durationMs)), maxMs: avgMax(inter.map((r) => r.durationMs)).max,
        last: this.interactionOrder.length ? this.interactions.get(this.interactionOrder[this.interactionOrder.length - 1]) ?? null : null,
      },
      inputToPaint: {
        count: this.paints.length, p75Ms: p75(this.paints.map((r) => r.ms)), maxMs: avgMax(this.paints.map((r) => r.ms)).max,
        last: this.paints[this.paints.length - 1] ?? null,
      },
      switches: {
        count: this.switches.length, avgMs: avgMax(this.switches.map((r) => r.ms)).avg, maxMs: avgMax(this.switches.map((r) => r.ms)).max,
        recent: this.switches.slice(-6).reverse(),
      },
      context: {
        lost: this.contextEvents.filter((e) => e.type === 'lost').length,
        restored: this.contextEvents.filter((e) => e.type === 'restored').length,
        isLost: !!this.renderer && this.renderer.getContext().isContextLost(),
      },
      loading: this.loading(),
      glbs: this.glbList(),
      network: this.network,
      device: this.device,
      scene: this.sceneInfo(),
      bench: this.benchStatus(),
      overheadMsPerS: this.lastOverheadPerS,
      rendererAttached: !!this.renderer,
    }
    this.latest = snap
    for (const cb of this.listeners) cb(snap)
    // monitor overhead: frame hooks of the last second + this tick (UI rendering not included)
    const tickMs = performance.now() - t0
    this.lastOverheadPerS = this.frameOverhead + tickMs
    if (b && b.state === 'running') b.overhead.push(this.lastOverheadPerS)
    this.frameOverhead = 0
  }

  private sceneInfo() {
    const s = trainingStore.getState()
    return {
      name: 'Fuel Oil Bunkering System',
      selection: `${s.selection.fuel} · ${s.selection.manifoldId} → ${s.selection.tankId.replace('symbol-', '')}`,
      procedureStatus: s.status,
    }
  }

  // ------------------------------------------------------------------ benchmark
  private benchStatus(): BenchStatus | null {
    const b = this.bench
    if (!b) return null
    return { state: b.state, label: b.label, plannedS: b.plannedMs / 1000, elapsedS: b.activeMs / 1000, frames: b.dt.length }
  }

  startBenchmark(durationS: number, label = '') {
    if (this.bench) return
    this.skipNext = true
    this.bench = {
      label, plannedMs: durationS * 1000, activeMs: 0, wallStart: performance.now(), pausedMs: 0, pauseStart: null,
      state: document.hidden ? 'auto-paused' : 'running', interruptions: 0, dt: [], cpu: [], secAcc: 0, secFrames: 0, perSecondFps: [],
      mem: [], memStart: null, calls: [], tris: [], longTasks: [], interactions: [], paints: [], switches: [],
      contextLost: 0, contextRestored: 0, overhead: [],
    }
    if (this.bench.state === 'auto-paused') this.bench.pauseStart = performance.now()
    this.pushNow()
  }

  pauseBenchmark() {
    const b = this.bench
    if (!b || b.state !== 'running') return
    b.state = 'paused'; b.pauseStart = performance.now()
    this.pushNow()
  }

  resumeBenchmark() {
    const b = this.bench
    if (!b || b.state === 'running' || document.hidden) return
    this.resumeRun(b)
    this.pushNow()
  }

  private resumeRun(b: BenchRun) {
    if (b.pauseStart !== null) b.pausedMs += performance.now() - b.pauseStart
    b.pauseStart = null
    b.state = 'running'
    this.skipNext = true
  }

  stopBenchmark() { if (this.bench) this.finish('stopped') }

  /** Discards the current run and clears the live session counters (load / GLB records are kept). */
  reset() {
    this.bench = null
    this.head = 0; this.count = 0; this.skipNext = true
    this.perSecondFps = []
    this.longTasks = []
    this.interactions.clear(); this.interactionOrder = []
    this.paints = []; this.switches = []; this.contextEvents = []
    this.pushNow()
  }

  private pushNow() {
    if (!this.latest) return
    this.latest = { ...this.latest, bench: this.benchStatus() }
    for (const cb of this.listeners) cb(this.latest)
  }

  private finish(status: 'completed' | 'stopped') {
    const b = this.bench
    if (!b) return
    this.bench = null
    const now = performance.now()
    if (b.pauseStart !== null) b.pausedMs += now - b.pauseStart
    const durMin = Math.max(1e-9, b.activeMs / 60000)
    const mem = readMemory()
    const rs = this.rendererSample()
    const sortedCpu = [...b.cpu].sort((x, y) => x - y)
    const calls = avgMax(b.calls), tris = avgMax(b.tris)
    const lt = b.longTasks
    const res: BenchmarkResult = {
      id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      schema: 1,
      timestamp: new Date().toISOString(),
      label: b.label,
      status,
      plannedDurationS: b.plannedMs / 1000,
      measuredDurationS: b.activeMs / 1000,
      wallDurationS: (now - b.wallStart) / 1000,
      pausedS: b.pausedMs / 1000,
      interruptions: b.interruptions,
      scene: this.sceneInfo(),
      rendering: renderingInfo(this.renderer),
      device: this.device ?? deviceInfo(this.renderer),
      frames: frameStats(b.dt, b.perSecondFps),
      cpuFrameWork: sortedCpu.length ? { avgMs: mean(sortedCpu), p95Ms: percentile(sortedCpu, 95) } : null,
      perSecondFps: b.perSecondFps.map((v) => Math.round(v * 10) / 10),
      histogram: { edgesMs: [...HISTOGRAM_EDGES_MS], counts: histogram(b.dt) },
      memory: {
        supported: mem !== null,
        startMB: b.memStart, endMB: mem ? mem.usedMB : null,
        avgMB: avgMax(b.mem).avg, peakMB: avgMax(b.mem).max, limitMB: mem ? mem.limitMB : null,
      },
      renderer: {
        drawCallsAvg: calls.avg, drawCallsMax: calls.max, trianglesAvg: tris.avg, trianglesMax: tris.max,
        geometries: rs?.geometries ?? null, textures: rs?.textures ?? null, programs: rs?.programs ?? null,
      },
      longTasks: {
        supported: this.longTaskSupported, count: lt.length, totalMs: lt.reduce((s, r) => s + r.durationMs, 0),
        maxMs: lt.length ? Math.max(...lt.map((r) => r.durationMs)) : 0, perMin: lt.length / durMin,
      },
      stalls: (() => { const f = frameStats(b.dt, []); return { count: f?.stalls ?? 0, severe: f?.severeStalls ?? 0, perMin: (f?.stalls ?? 0) / durMin } })(),
      interactions: {
        eventTimingSupported: this.eventTimingSupported, count: b.interactions.length,
        p75Ms: p75(b.interactions.map((r) => r.durationMs)), maxMs: avgMax(b.interactions.map((r) => r.durationMs)).max,
        inputToPaintCount: b.paints.length, inputToPaintP75Ms: p75(b.paints.map((r) => r.ms)), inputToPaintMaxMs: avgMax(b.paints.map((r) => r.ms)).max,
      },
      switches: { count: b.switches.length, avgMs: avgMax(b.switches.map((r) => r.ms)).avg, maxMs: avgMax(b.switches.map((r) => r.ms)).max, items: b.switches },
      contextLoss: { lost: b.contextLost, restored: b.contextRestored },
      loading: this.loading(),
      network: resourceSummary(),
      glbs: this.glbList(),
      monitorOverheadMsPerS: avgMax(b.overhead).avg,
    }
    this.lastResult = res
    saveResult(res)
    this.pushNow()
    for (const cb of this.resultListeners) cb(res)
  }
}

export const perf = new PerfCollector()

/**
 * Floating performance panel (top-right, draggable, minimise / expand / close) and the detailed
 * benchmark report view. Numbers and graphs refresh once per second from the collector snapshot;
 * frame timings are collected independently in the R3F loop hooks (collector.ts).
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import './perf.css'
import { perf } from './collector'
import { BENCH_DURATIONS_S, PANEL_STATE_KEY, THRESHOLDS } from './perfConfig'
import { levelHigher, levelLower, type Level } from './stats'
import { renderingLabel } from './environment'
import { clearHistory, compare, deleteResult, download, fileStamp, loadHistory, resultsToCsv, resultToDetailCsv } from './history'
import type { BenchmarkResult, LiveSnapshot } from './types'

// ------------------------------------------------------------------ formatting
const NA = 'N/A'
const f = (v: number | null | undefined, d = 1) => (v === null || v === undefined || !Number.isFinite(v) ? NA : v.toFixed(d))
const ms = (v: number | null | undefined, d = 1) => (f(v, d) === NA ? NA : `${f(v, d)} ms`)
const bytes = (v: number | null | undefined) => {
  if (v === null || v === undefined || !Number.isFinite(v)) return NA
  if (v < 1024) return `${v} B`
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} kB`
  return `${(v / 1024 / 1024).toFixed(2)} MB`
}
const int = (v: number | null | undefined) => (v === null || v === undefined || !Number.isFinite(v) ? NA : Math.round(v).toLocaleString())
const fpsLevel = (v: number | null | undefined) => levelHigher(v, THRESHOLDS.fps.good, THRESHOLDS.fps.warn)
const msLevel = (v: number | null | undefined) => levelLower(v, THRESHOLDS.frameMs.good, THRESHOLDS.frameMs.warn)
const interLevel = (v: number | null | undefined) => levelLower(v, THRESHOLDS.interactionMs.good, THRESHOLDS.interactionMs.warn)
const switchLevel = (v: number | null | undefined) => levelLower(v, THRESHOLDS.switchMs.good, THRESHOLDS.switchMs.warn)
const countLevel = (v: number, warnAt = 1, badAt = 5): Level => (v >= badAt ? 'bad' : v >= warnAt ? 'warn' : 'good')

function M({ label, value, level = 'good', title }: { label: string; value: ReactNode; level?: Level; title?: string }) {
  return (
    <div className="pm-m" title={title}>
      <span className="pm-ml">{label}</span>
      <b className={`pm-v pm-${value === NA ? 'na' : level}`}>{value}</b>
    </div>
  )
}

// ------------------------------------------------------------------ graphs (redrawn once per second)
function useCanvas(draw: (ctx: CanvasRenderingContext2D, w: number, h: number) => void, deps: unknown[]) {
  const ref = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const c = ref.current
    if (!c) return
    const dpr = Math.min(2, window.devicePixelRatio || 1)
    const w = c.clientWidth, h = c.clientHeight
    if (c.width !== Math.round(w * dpr)) c.width = Math.round(w * dpr)
    if (c.height !== Math.round(h * dpr)) c.height = Math.round(h * dpr)
    const ctx = c.getContext('2d')
    if (!ctx) return
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, w, h)
    draw(ctx, w, h)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps)
  return ref
}

const COL = { good: '#3fb950', warn: '#d29922', bad: '#f85149', grid: 'rgba(139,148,158,.25)', text: '#8b949e' }

function guide(ctx: CanvasRenderingContext2D, w: number, y: number, label: string) {
  ctx.strokeStyle = COL.grid; ctx.setLineDash([3, 3]); ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke(); ctx.setLineDash([])
  ctx.fillStyle = COL.text; ctx.font = '9px ui-monospace, monospace'; ctx.fillText(label, 2, y - 2)
}

function FpsGraph({ values, height = 64, seconds = 120 }: { values: number[]; height?: number; seconds?: number }) {
  const ref = useCanvas((ctx, w, h) => {
    const max = Math.max(65, ...values) * 1.08
    const y = (v: number) => h - (v / max) * (h - 4)
    guide(ctx, w, y(60), '60'); guide(ctx, w, y(30), '30')
    if (values.length < 2) return
    const step = w / Math.max(1, seconds - 1)
    const x0 = w - (values.length - 1) * step
    ctx.beginPath()
    values.forEach((v, i) => { const X = x0 + i * step; if (i === 0) ctx.moveTo(X, y(v)); else ctx.lineTo(X, y(v)) })
    ctx.strokeStyle = COL.good; ctx.lineWidth = 1.5; ctx.stroke()
    ctx.lineTo(x0 + (values.length - 1) * step, h); ctx.lineTo(x0, h); ctx.closePath()
    ctx.fillStyle = 'rgba(63,185,80,.12)'; ctx.fill()
    values.forEach((v, i) => { if (v < THRESHOLDS.fps.good) { ctx.fillStyle = v < THRESHOLDS.fps.warn ? COL.bad : COL.warn; ctx.fillRect(x0 + i * step - 1, y(v) - 1, 3, 3) } })
  }, [values, seconds])
  return <canvas ref={ref} className="pm-graph" style={{ height }} />
}

function FrameGraph({ values, height = 64 }: { values: number[]; height?: number }) {
  const ref = useCanvas((ctx, w, h) => {
    const max = 50
    const y = (v: number) => h - (Math.min(v, max) / max) * (h - 4)
    guide(ctx, w, y(16.7), '16.7'); guide(ctx, w, y(33.3), '33.3')
    if (!values.length) return
    const bw = w / Math.max(values.length, 300)
    const x0 = w - values.length * bw
    values.forEach((v, i) => {
      ctx.fillStyle = v > THRESHOLDS.frameMs.warn ? COL.bad : v > THRESHOLDS.frameMs.good ? COL.warn : COL.good
      ctx.fillRect(x0 + i * bw, y(v), Math.max(1, bw - 0.3), h - y(v))
    })
  }, [values])
  return <canvas ref={ref} className="pm-graph" style={{ height }} />
}

// ------------------------------------------------------------------ panel state
interface PanelState { x: number | null; y: number | null; minimized: boolean; expanded: boolean; closed: boolean }
function loadPanel(): PanelState {
  const small = window.innerWidth < 640
  try {
    const s = JSON.parse(localStorage.getItem(PANEL_STATE_KEY) ?? 'null') as PanelState | null
    if (s) return { ...s, closed: false }
  } catch { /* default */ }
  return { x: null, y: null, minimized: small, expanded: false, closed: false }
}

// ------------------------------------------------------------------ root
export default function PerfOverlay() {
  const [snap, setSnap] = useState<LiveSnapshot | null>(perf.latest)
  const [ps, setPs] = useState<PanelState>(loadPanel)
  const [report, setReport] = useState<BenchmarkResult | 'live' | null>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  useEffect(() => perf.subscribe(setSnap), [])
  useEffect(() => perf.onResult((r) => setReport(r)), [])
  useEffect(() => { localStorage.setItem(PANEL_STATE_KEY, JSON.stringify(ps)) }, [ps])
  // keep the panel on screen after a resize / rotation
  useEffect(() => {
    const fit = () => setPs((p) => {
      const el = panelRef.current
      if (p.x === null || p.y === null || !el) return p
      const x = Math.max(4, Math.min(p.x, window.innerWidth - el.offsetWidth - 4))
      const y = Math.max(4, Math.min(p.y, window.innerHeight - 40))
      return x === p.x && y === p.y ? p : { ...p, x, y }
    })
    window.addEventListener('resize', fit)
    return () => window.removeEventListener('resize', fit)
  }, [])

  const drag = useRef<{ dx: number; dy: number } | null>(null)
  const onDown = (e: React.PointerEvent) => {
    if ((e.target as HTMLElement).closest('button')) return
    const r = panelRef.current!.getBoundingClientRect()
    drag.current = { dx: e.clientX - r.left, dy: e.clientY - r.top }
    ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
  }
  const onMove = (e: React.PointerEvent) => {
    if (!drag.current || !panelRef.current) return
    const w = panelRef.current.offsetWidth
    const x = Math.max(4, Math.min(e.clientX - drag.current.dx, window.innerWidth - w - 4))
    const y = Math.max(4, Math.min(e.clientY - drag.current.dy, window.innerHeight - 40))
    setPs((p) => ({ ...p, x, y }))
  }
  const onUp = () => { drag.current = null }

  if (ps.closed) {
    return <button className="pm-reopen" title="Open performance monitor" onClick={() => setPs((p) => ({ ...p, closed: false }))}>PERF {snap?.liveFps != null ? `${Math.round(snap.liveFps)} fps` : ''}</button>
  }
  // the panel never runs past the bottom of the screen (its body scrolls instead)
  const pos = ps.x === null || ps.y === null
    ? { top: 12, right: 12, maxHeight: 'calc(100vh - 24px)' }
    : { left: ps.x, top: ps.y, maxHeight: `calc(100vh - ${Math.round(ps.y) + 8}px)` }
  const s = snap
  return (
    <>
      <div ref={panelRef} className={`pm-panel ${ps.minimized ? 'is-min' : ''} ${ps.expanded ? 'is-exp' : ''}`} style={pos} role="region" aria-label="Performance monitor">
        <div className="pm-head" onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onUp}>
          <span className="pm-title">PERF MONITOR</span>
          <span className={`pm-live pm-${fpsLevel(s?.liveFps)}`}>{s?.liveFps != null ? `${f(s.liveFps, 0)} FPS` : 'N/A'}</span>
          <span className={`pm-live-ms pm-${msLevel(s?.rolling?.avgMs)}`}>{s?.liveFps != null ? `${f(1000 / s.liveFps, 1)} ms` : ''}</span>
          {s?.bench && <span className={`pm-rec ${s.bench.state !== 'running' ? 'is-paused' : ''}`} title="Benchmark running">● {Math.floor(s.bench.elapsedS)}/{s.bench.plannedS}s</span>}
          {s?.context.isLost && <span className="pm-rec">CONTEXT LOST</span>}
          <span className="pm-btns">
            <button title="Benchmark report" onClick={() => setReport(perf.lastResult ?? 'live')}>▤</button>
            <button title={ps.minimized ? 'Restore' : 'Minimise'} onClick={() => setPs((p) => ({ ...p, minimized: !p.minimized }))}>{ps.minimized ? '▢' : '–'}</button>
            {!ps.minimized && <button title={ps.expanded ? 'Collapse details' : 'Expand details'} onClick={() => setPs((p) => ({ ...p, expanded: !p.expanded }))}>{ps.expanded ? '⇲' : '⇱'}</button>}
            <button title="Close (a PERF button stays to reopen)" onClick={() => setPs((p) => ({ ...p, closed: true }))}>×</button>
          </span>
        </div>
        {!ps.minimized && (
          <div className="pm-body">
            {!s ? <div className="pm-note">Collecting… (first values after 1 s)</div> : <PanelBody s={s} expanded={ps.expanded} onReport={() => setReport(perf.lastResult ?? 'live')} />}
          </div>
        )}
      </div>
      {report && <Report initial={report === 'live' ? null : report} snap={s} onClose={() => setReport(null)} />}
    </>
  )
}

// ------------------------------------------------------------------ panel body
function PanelBody({ s, expanded, onReport }: { s: LiveSnapshot; expanded: boolean; onReport: () => void }) {
  const r = s.rolling
  const heapRatio = s.memory ? s.memory.usedMB / s.memory.limitMB : null
  return (
    <>
      <div className="pm-sec-t">Frame rate <em>(rolling 60 s)</em></div>
      <div className="pm-grid">
        <M label="Live" value={f(s.liveFps, 0)} level={fpsLevel(s.liveFps)} title="Frames in the last second" />
        <M label="Avg" value={f(r?.avgFps, 1)} level={fpsLevel(r?.avgFps)} />
        <M label="Min (1 s)" value={f(r?.minFps, 0)} level={fpsLevel(r?.minFps)} title="Lowest complete one-second bucket" />
        <M label="1% low" value={f(r?.onePctLowFps, 1)} level={fpsLevel(r?.onePctLowFps)} title="1000 / mean of the slowest 1 % of frame intervals" />
      </div>
      <FpsGraph values={s.perSecondFps} />
      <div className="pm-sec-t">Frame time</div>
      <div className="pm-grid">
        <M label="Avg" value={ms(r?.avgMs)} level={msLevel(r?.avgMs)} />
        <M label="P95" value={ms(r?.p95Ms)} level={msLevel(r?.p95Ms)} />
        <M label="P99" value={ms(r?.p99Ms)} level={msLevel(r?.p99Ms)} />
        <M label="CPU work" value={ms(s.cpuFrameWork?.avgMs, 2)} level={msLevel(s.cpuFrameWork?.avgMs)} title="useFrame callbacks + render submission per frame (main thread)" />
      </div>
      <FrameGraph values={s.recentFrameMs} />
      <div className="pm-sec-t">Renderer · memory · stability</div>
      <div className="pm-grid">
        <M label="Draw calls" value={int(s.renderer?.drawCalls)} />
        <M label="Triangles" value={int(s.renderer?.triangles)} />
        <M label="Geometries" value={int(s.renderer?.geometries)} />
        <M label="Textures" value={int(s.renderer?.textures)} />
        <M label="JS heap" value={s.memory ? `${f(s.memory.usedMB, 0)} MB` : NA} level={levelLower(heapRatio, THRESHOLDS.heapRatio.good, THRESHOLDS.heapRatio.warn)} title="performance.memory (Chromium only)" />
        <M label="Long tasks" value={s.longTasks.supported ? `${s.longTasks.last60s}/min` : NA} level={countLevel(s.longTasks.last60s, 1, 10)} title="Long Tasks API (>50 ms), last 60 s" />
        <M label="Stalls >50ms" value={String(s.stalls.count)} level={countLevel(s.stalls.count, 1, 5)} title="Frame intervals above 50 ms in the last 60 s" />
        <M label="WebGL ctx" value={s.context.isLost ? 'LOST' : s.context.lost ? `lost ×${s.context.lost}` : 'OK'} level={s.context.isLost ? 'bad' : s.context.lost ? 'warn' : 'good'} />
      </div>
      <BenchControls s={s} onReport={onReport} />
      {expanded && <Details s={s} />}
      <div className="pm-foot">
        <span>{renderingLabel(s.rendering)}</span>
        <span>monitor overhead {s.overheadMsPerS === null ? NA : `${f(s.overheadMsPerS, 2)} ms/s`}</span>
      </div>
    </>
  )
}

function BenchControls({ s, onReport }: { s: LiveSnapshot; onReport: () => void }) {
  const [dur, setDur] = useState<number>(60)
  const [label, setLabel] = useState('')
  const b = s.bench
  const pct = b ? Math.min(100, (b.elapsedS / b.plannedS) * 100) : 0
  return (
    <div className="pm-bench">
      <div className="pm-sec-t">Benchmark</div>
      <div className="pm-row">
        <select value={dur} disabled={!!b} onChange={(e) => setDur(Number(e.target.value))} aria-label="Benchmark duration">
          {BENCH_DURATIONS_S.map((d) => <option key={d} value={d}>{d} s</option>)}
        </select>
        <input value={label} disabled={!!b} placeholder="label (optional)" onChange={(e) => setLabel(e.target.value)} aria-label="Benchmark label" />
      </div>
      <div className="pm-row">
        {!b && <button className="pm-btn pm-go" onClick={() => perf.startBenchmark(dur, label.trim())}>▶ Start</button>}
        {b && b.state === 'running' && <button className="pm-btn" onClick={() => perf.pauseBenchmark()}>❚❚ Pause</button>}
        {b && b.state !== 'running' && <button className="pm-btn pm-go" disabled={b.state === 'auto-paused'} onClick={() => perf.resumeBenchmark()}>▶ Resume</button>}
        <button className="pm-btn" disabled={!b} onClick={() => perf.stopBenchmark()} title="Stop now and save the partial result">■ Stop</button>
        <button className="pm-btn" onClick={() => { if (!b || confirm('Discard the running benchmark and reset live counters?')) perf.reset() }} title="Discard the run and reset live counters">↺ Reset</button>
        <button className="pm-btn" onClick={onReport}>Report</button>
      </div>
      {b && (
        <div className="pm-prog" title={`${b.frames} frames`}>
          <i style={{ width: `${pct}%` }} />
          <span>{b.label ? `${b.label} · ` : ''}{b.state === 'running' ? 'running' : b.state === 'paused' ? 'paused' : 'paused (tab hidden)'} · {f(b.elapsedS, 0)} / {b.plannedS} s</span>
        </div>
      )}
    </div>
  )
}

function Details({ s }: { s: LiveSnapshot }) {
  const l = s.loading
  const d = s.device
  return (
    <>
      <div className="pm-sec-t">Loading <em>(ms since navigation start)</em></div>
      <div className="pm-grid">
        <M label="TTFB" value={ms(l.ttfbMs, 0)} />
        <M label="DOMContentLoaded" value={ms(l.domContentLoadedMs, 0)} />
        <M label="First paint (FCP)" value={ms(l.fcpMs, 0)} />
        <M label="First 3D frame" value={ms(l.firstFrameMs, 0)} />
        <M label="App ready" value={ms(l.appReadyMs, 0)} title="Training store left LOADING (data, layout and scene ready)" />
        <M label="All GLBs loaded" value={ms(l.glbAllLoadedMs, 0)} />
        <M label="GLB files" value={String(l.glbCount)} />
        <M label="GLB parse (sum)" value={ms(l.glbParseTotalMs, 0)} />
      </div>
      <div className="pm-sec-t">Responsiveness</div>
      <div className="pm-grid">
        <M label="Interaction P75" value={s.interactions.eventTimingSupported ? ms(s.interactions.p75Ms, 0) : NA} level={interLevel(s.interactions.p75Ms)} title="Event Timing API: input → processed → next frame presented (INP-style)" />
        <M label="Interaction max" value={s.interactions.eventTimingSupported ? ms(s.interactions.maxMs, 0) : NA} level={interLevel(s.interactions.maxMs)} />
        <M label="Input→paint P75" value={ms(s.inputToPaint.p75Ms, 0)} level={interLevel(s.inputToPaint.p75Ms)} title="pointerdown / keydown → after the next paint (all browsers)" />
        <M label="Switch avg" value={ms(s.switches.avgMs, 0)} level={switchLevel(s.switches.avgMs)} title="Tab / fuel / manifold / tank / view switch → after the next paint" />
      </div>
      {s.switches.recent.length > 0 && (
        <table className="pm-tbl"><tbody>
          {s.switches.recent.map((w, i) => <tr key={i}><td>{w.name}</td><td className={`pm-${switchLevel(w.ms)}`}>{ms(w.ms, 0)}</td></tr>)}
        </tbody></table>
      )}
      <div className="pm-sec-t">Network <em>(Resource Timing)</em></div>
      <div className="pm-grid">
        <M label="Resources" value={String(s.network.count)} />
        <M label="Transferred" value={s.network.transferSizeSupported ? bytes(s.network.transferBytes) : NA} />
        <M label="Decoded" value={bytes(s.network.decodedBytes)} />
        <M label="Wall time" value={ms(s.network.wallMs, 0)} />
      </div>
      <div className="pm-sec-t">Device</div>
      <table className="pm-tbl"><tbody>
        <tr><td>Platform</td><td>{d.platform ?? NA} · {d.mobile ? 'mobile' : 'desktop'}</td></tr>
        <tr><td>GPU</td><td>{d.gpu?.renderer ?? NA}</td></tr>
        <tr><td>Viewport / DPR</td><td>{d.viewportPx.join('×')} · DPR {d.devicePixelRatio}</td></tr>
        <tr><td>Logical cores</td><td>{d.logicalCores ?? NA}</td></tr>
        <tr><td>Not exposed</td><td className="pm-na">{d.notExposed.join(' · ')}: N/A</td></tr>
      </tbody></table>
    </>
  )
}

// ------------------------------------------------------------------ report view
function Report({ initial, snap, onClose }: { initial: BenchmarkResult | null; snap: LiveSnapshot | null; onClose: () => void }) {
  const [history, setHistory] = useState<BenchmarkResult[]>(loadHistory)
  const [sel, setSel] = useState<BenchmarkResult | null>(initial ?? history[0] ?? null)
  const [tab, setTab] = useState<'result' | 'history'>(initial || history.length ? 'result' : 'history')
  // A = baseline (older), B = compared run (newest) by default
  const [before, setBefore] = useState<string | null>(() => history[1]?.id ?? null)
  const [after, setAfter] = useState<string | null>(() => history[0]?.id ?? null)
  const refresh = () => setHistory(loadHistory())
  useEffect(() => perf.onResult((r) => { refresh(); setSel(r); setTab('result') }), [])
  const cmp = useMemo(() => {
    const b = history.find((h) => h.id === before), a = history.find((h) => h.id === after)
    return b && a && b.id !== a.id ? { b, a, rows: compare(b, a) } : null
  }, [history, before, after])
  return (
    <div className="pm-report-back" onClick={onClose}>
      <div className="pm-report" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Benchmark report">
        <div className="pm-rhead">
          <b>Benchmark report</b>
          <div className="pm-tabs">
            <button className={tab === 'result' ? 'is-on' : ''} onClick={() => setTab('result')}>Result</button>
            <button className={tab === 'history' ? 'is-on' : ''} onClick={() => setTab('history')}>History &amp; compare ({history.length})</button>
          </div>
          <button className="pm-x" onClick={onClose} title="Close report">×</button>
        </div>
        <div className="pm-rbody">
          {tab === 'result' && (sel ? <ResultView r={sel} /> : (
            <div className="pm-note">No benchmark yet. Start a 30 / 60 / 120 / 300 s run from the panel. {snap ? `Live now: ${f(snap.liveFps, 0)} FPS, P95 ${ms(snap.rolling?.p95Ms)}.` : ''}</div>
          ))}
          {tab === 'history' && (
            <>
              <div className="pm-row">
                <button className="pm-btn" disabled={!history.length} onClick={() => download(`benchmarks_${fileStamp(new Date().toISOString())}.json`, JSON.stringify(history, null, 2), 'application/json')}>Export all JSON</button>
                <button className="pm-btn" disabled={!history.length} onClick={() => download(`benchmarks_${fileStamp(new Date().toISOString())}.csv`, resultsToCsv(history), 'text/csv')}>Export all CSV</button>
                <button className="pm-btn pm-danger" disabled={!history.length} onClick={() => { if (confirm('Delete all saved benchmark results?')) { clearHistory(); refresh() } }}>Clear history</button>
              </div>
              {!history.length ? <div className="pm-note">No saved runs.</div> : (
                <div className="pm-scroll">
                  <table className="pm-tbl pm-hist">
                    <thead><tr><th>Run A</th><th>Run B</th><th>Time</th><th>Label</th><th>Dur.</th><th>Avg FPS</th><th>1% low</th><th>P95</th><th>Status</th><th /></tr></thead>
                    <tbody>
                      {history.map((h) => (
                        <tr key={h.id} className={sel?.id === h.id ? 'is-sel' : ''}>
                          <td><input type="radio" name="pm-before" checked={before === h.id} onChange={() => setBefore(h.id)} aria-label="Use as run A (baseline)" /></td>
                          <td><input type="radio" name="pm-after" checked={after === h.id} onChange={() => setAfter(h.id)} aria-label="Use as run B" /></td>
                          <td>{new Date(h.timestamp).toLocaleString()}</td>
                          <td>{h.label || '—'}</td>
                          <td>{f(h.measuredDurationS, 0)} s</td>
                          <td className={`pm-${fpsLevel(h.frames?.avgFps)}`}>{f(h.frames?.avgFps)}</td>
                          <td className={`pm-${fpsLevel(h.frames?.onePctLowFps)}`}>{f(h.frames?.onePctLowFps)}</td>
                          <td className={`pm-${msLevel(h.frames?.p95Ms)}`}>{ms(h.frames?.p95Ms)}</td>
                          <td>{h.status}</td>
                          <td className="pm-act">
                            <button onClick={() => { setSel(h); setTab('result') }}>open</button>
                            <button onClick={() => { deleteResult(h.id); refresh() }} title="Delete">✕</button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              <div className="pm-sec-t">Comparison <em>(run B vs run A, % change)</em></div>
              {!cmp ? <div className="pm-note">Select one run as A (baseline) and a different run as B.</div> : (
                <>
                  <div className="pm-note">A: {new Date(cmp.b.timestamp).toLocaleString()}{cmp.b.label ? ` (${cmp.b.label})` : ''} · B: {new Date(cmp.a.timestamp).toLocaleString()}{cmp.a.label ? ` (${cmp.a.label})` : ''}
                    {(cmp.b.device.gpu?.renderer !== cmp.a.device.gpu?.renderer || cmp.b.device.viewportPx.join() !== cmp.a.device.viewportPx.join()) && <span className="pm-warn"> · Different device / viewport: the comparison is not like for like.</span>}
                  </div>
                  <table className="pm-tbl">
                    <thead><tr><th>Metric</th><th>Run A</th><th>Run B</th><th>Δ %</th><th>Result</th></tr></thead>
                    <tbody>
                      {cmp.rows.map((c) => (
                        <tr key={c.metric.key}>
                          <td>{c.metric.label}{c.metric.unit ? ` (${c.metric.unit})` : ''} <em>{c.metric.better === 'higher' ? '↑ better' : '↓ better'}</em></td>
                          <td>{f(c.before, 2)}</td><td>{f(c.after, 2)}</td>
                          <td>{c.deltaPct === null ? NA : `${c.deltaPct > 0 ? '+' : ''}${c.deltaPct.toFixed(1)} %`}</td>
                          <td className={c.verdict === 'improved' ? 'pm-good' : c.verdict === 'degraded' ? 'pm-bad' : 'pm-na'}>{c.verdict === 'n/a' ? NA : c.verdict}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  )
}

function ResultView({ r }: { r: BenchmarkResult }) {
  const fr = r.frames
  const total = r.histogram.counts.reduce((a, b) => a + b, 0) || 1
  return (
    <>
      <div className="pm-row pm-wrap">
        <span className="pm-badge">Benchmark</span>
        <span>{new Date(r.timestamp).toLocaleString()}</span>
        <span>{r.label || 'no label'}</span>
        <span className={r.status === 'completed' ? 'pm-good' : 'pm-warn'}>{r.status === 'completed' ? 'completed' : 'stopped early'}</span>
        <span>{f(r.measuredDurationS, 1)} / {r.plannedDurationS} s measured{r.pausedS > 0.5 ? ` · paused ${f(r.pausedS, 0)} s` : ''}{r.interruptions ? ` · ${r.interruptions} tab-hidden interruption(s)` : ''}</span>
        <span className="pm-grow" />
        <button className="pm-btn" onClick={() => download(`benchmark_${fileStamp(r.timestamp)}.json`, JSON.stringify(r, null, 2), 'application/json')}>Save JSON</button>
        <button className="pm-btn" onClick={() => download(`benchmark_${fileStamp(r.timestamp)}.csv`, resultToDetailCsv(r), 'text/csv')}>Save CSV</button>
      </div>
      <div className="pm-note">{r.scene.name} · {r.scene.selection} · procedure {r.scene.procedureStatus}<br />{renderingLabel(r.rendering)}</div>
      <div className="pm-cols">
        <section>
          <div className="pm-sec-t">Frame rate</div>
          <div className="pm-grid">
            <M label="Average" value={f(fr?.avgFps)} level={fpsLevel(fr?.avgFps)} />
            <M label="Minimum (1 s)" value={f(fr?.minFps)} level={fpsLevel(fr?.minFps)} />
            <M label="1% low" value={f(fr?.onePctLowFps)} level={fpsLevel(fr?.onePctLowFps)} />
            <M label="Maximum (1 s)" value={f(fr?.maxFps)} />
          </div>
          <FpsGraph values={r.perSecondFps} height={90} seconds={Math.max(2, r.perSecondFps.length)} />
          <div className="pm-sec-t">Frame time ({int(fr?.frames)} frames)</div>
          <div className="pm-grid">
            <M label="Average" value={ms(fr?.avgMs, 2)} level={msLevel(fr?.avgMs)} />
            <M label="P50" value={ms(fr?.p50Ms, 2)} level={msLevel(fr?.p50Ms)} />
            <M label="P95" value={ms(fr?.p95Ms, 2)} level={msLevel(fr?.p95Ms)} />
            <M label="P99" value={ms(fr?.p99Ms, 2)} level={msLevel(fr?.p99Ms)} />
            <M label="Worst" value={ms(fr?.maxMs, 1)} level={msLevel(fr?.maxMs)} />
            <M label="CPU work avg" value={ms(r.cpuFrameWork?.avgMs, 2)} />
            <M label="Stalls >50 ms" value={`${r.stalls.count} (${f(r.stalls.perMin, 1)}/min)`} level={countLevel(r.stalls.count)} />
            <M label="Severe >100 ms" value={String(r.stalls.severe)} level={countLevel(r.stalls.severe)} />
          </div>
          <div className="pm-hist-bars">
            {r.histogram.counts.map((c, i) => (
              <div key={i} className="pm-hb">
                <span>{r.histogram.edgesMs[i]}{i + 1 < r.histogram.edgesMs.length ? `–${r.histogram.edgesMs[i + 1]}` : '+'} ms</span>
                <i style={{ width: `${(c / total) * 100}%` }} className={r.histogram.edgesMs[i] >= THRESHOLDS.frameMs.warn ? 'bad' : r.histogram.edgesMs[i] >= THRESHOLDS.frameMs.good - 4 ? 'warn' : ''} />
                <b>{c}</b>
              </div>
            ))}
          </div>
        </section>
        <section>
          <div className="pm-sec-t">Renderer · memory</div>
          <div className="pm-grid">
            <M label="Draw calls avg / max" value={`${int(r.renderer.drawCallsAvg)} / ${int(r.renderer.drawCallsMax)}`} />
            <M label="Triangles avg" value={int(r.renderer.trianglesAvg)} />
            <M label="Geometries" value={int(r.renderer.geometries)} />
            <M label="Textures" value={int(r.renderer.textures)} />
            <M label="Shader programs" value={int(r.renderer.programs)} />
            <M label="JS heap avg / peak" value={r.memory.supported ? `${f(r.memory.avgMB, 0)} / ${f(r.memory.peakMB, 0)} MB` : NA} />
            <M label="Heap start → end" value={r.memory.supported ? `${f(r.memory.startMB, 0)} → ${f(r.memory.endMB, 0)} MB` : NA} />
            <M label="WebGL context lost" value={String(r.contextLoss.lost)} level={r.contextLoss.lost ? 'bad' : 'good'} />
          </div>
          <div className="pm-sec-t">Main thread · responsiveness</div>
          <div className="pm-grid">
            <M label="Long tasks" value={r.longTasks.supported ? `${r.longTasks.count} (${f(r.longTasks.perMin, 1)}/min)` : NA} level={countLevel(r.longTasks.count, 1, 10)} />
            <M label="Long-task time / max" value={r.longTasks.supported ? `${f(r.longTasks.totalMs, 0)} / ${f(r.longTasks.maxMs, 0)} ms` : NA} />
            <M label="Interactions (ET)" value={r.interactions.eventTimingSupported ? `${r.interactions.count} · P75 ${ms(r.interactions.p75Ms, 0)}` : NA} level={interLevel(r.interactions.p75Ms)} />
            <M label="Interaction max" value={r.interactions.eventTimingSupported ? ms(r.interactions.maxMs, 0) : NA} level={interLevel(r.interactions.maxMs)} />
            <M label="Input→paint P75" value={`${ms(r.interactions.inputToPaintP75Ms, 0)} (${r.interactions.inputToPaintCount})`} level={interLevel(r.interactions.inputToPaintP75Ms)} />
            <M label="Switching avg / max" value={r.switches.count ? `${ms(r.switches.avgMs, 0)} / ${ms(r.switches.maxMs, 0)}` : NA} level={switchLevel(r.switches.avgMs)} />
          </div>
          <div className="pm-sec-t">Loading <em>(ms since navigation start)</em></div>
          <table className="pm-tbl"><tbody>
            <tr><td>TTFB · DOMContentLoaded · load</td><td>{ms(r.loading.ttfbMs, 0)} · {ms(r.loading.domContentLoadedMs, 0)} · {ms(r.loading.loadEventMs, 0)}</td></tr>
            <tr><td>First contentful paint</td><td>{ms(r.loading.fcpMs, 0)}</td></tr>
            <tr><td>First 3D frame · app ready</td><td>{ms(r.loading.firstFrameMs, 0)} · {ms(r.loading.appReadyMs, 0)}</td></tr>
            <tr><td>GLBs ({r.loading.glbCount}) all loaded · parse sum</td><td>{ms(r.loading.glbAllLoadedMs, 0)} · {ms(r.loading.glbParseTotalMs, 0)}</td></tr>
          </tbody></table>
        </section>
      </div>
      <div className="pm-sec-t">GLB models: load and parse</div>
      <div className="pm-scroll">
        <table className="pm-tbl">
          <thead><tr><th>File</th><th>Fetch</th><th>Parse + build</th><th>Total</th><th>Transfer</th><th>Size</th><th>Meshes</th><th>Triangles</th></tr></thead>
          <tbody>{r.glbs.map((g) => (
            <tr key={g.url}><td>{g.file}{g.error ? ` (error: ${g.error})` : ''}</td><td>{ms(g.fetchMs, 0)}</td><td>{ms(g.parseMs, 0)}</td><td>{ms(g.totalMs, 0)}</td>
              <td>{g.fromCache ? 'cache' : g.revalidated ? `revalidated (${bytes(g.transferBytes)})` : bytes(g.transferBytes)}</td><td>{bytes(g.decodedBytes)}</td><td>{int(g.meshes)}</td><td>{int(g.triangles)}</td></tr>
          ))}</tbody>
        </table>
      </div>
      <div className="pm-sec-t">Network resources</div>
      <table className="pm-tbl">
        <thead><tr><th>Type</th><th>Count</th><th>Transferred</th><th>Decoded</th><th>Duration (sum)</th><th>Cached</th></tr></thead>
        <tbody>
          {r.network.groups.map((g) => <tr key={g.kind}><td>{g.kind}</td><td>{g.count}</td><td>{r.network.transferSizeSupported ? bytes(g.transferBytes) : NA}</td><td>{bytes(g.decodedBytes)}</td><td>{ms(g.totalDurationMs, 0)}</td><td>{r.network.transferSizeSupported ? g.cached : NA}</td></tr>)}
          <tr className="pm-total"><td>Total</td><td>{r.network.count}</td><td>{r.network.transferSizeSupported ? bytes(r.network.transferBytes) : NA}</td><td>{bytes(r.network.decodedBytes)}</td><td>wall {ms(r.network.wallMs, 0)}</td><td /></tr>
        </tbody>
      </table>
      <div className="pm-sec-t">Device</div>
      <table className="pm-tbl"><tbody>
        <tr><td>User agent</td><td className="pm-small">{r.device.userAgent}</td></tr>
        <tr><td>Platform · type</td><td>{r.device.platform ?? NA} · {r.device.mobile ? 'mobile' : 'desktop'} ({r.device.mobileSource})</td></tr>
        <tr><td>GPU</td><td>{r.device.gpu ? `${r.device.gpu.vendor ?? NA} · ${r.device.gpu.renderer ?? NA}${r.device.gpu.unmasked ? '' : ' (masked)'} · max texture ${r.device.gpu.maxTextureSize ?? NA}` : NA}</td></tr>
        <tr><td>Screen · viewport · DPR</td><td>{r.device.screenPx.join('×')} · {r.device.viewportPx.join('×')} · {r.device.devicePixelRatio}</td></tr>
        <tr><td>Logical cores · memory hint</td><td>{r.device.logicalCores ?? NA} · {r.device.deviceMemoryHintGB === null ? NA : `${r.device.deviceMemoryHintGB} GB (navigator.deviceMemory bucket, not total RAM)`}</td></tr>
        <tr><td>Network (Network Information API)</td><td>{r.device.connection ? `${r.device.connection.effectiveType ?? NA} · ${r.device.connection.downlinkMbps ?? NA} Mbit/s · RTT ${r.device.connection.rttMs ?? NA} ms` : NA}</td></tr>
        <tr><td>Not exposed by browsers</td><td className="pm-na">{r.device.notExposed.join(' · ')}: N/A</td></tr>
        <tr><td>Monitor overhead</td><td>{r.monitorOverheadMsPerS === null ? NA : `${f(r.monitorOverheadMsPerS, 2)} ms per second (frame hooks + 1 Hz sampling)`}</td></tr>
      </tbody></table>
    </>
  )
}

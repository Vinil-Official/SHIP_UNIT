/**
 * Device, rendering, loading and network information, read from standard browser APIs.
 * Anything a browser does not expose is null (N/A); nothing is estimated.
 */
import { REVISION, type WebGLRenderer } from 'three'
import type { DeviceInfo, LoadingInfo, RenderingInfo, ResourceGroup, ResourceSummary } from './types'

type NavExtra = Navigator & {
  userAgentData?: { brands?: { brand: string; version: string }[]; mobile?: boolean; platform?: string }
  deviceMemory?: number
  connection?: { effectiveType?: string; downlink?: number; rtt?: number; saveData?: boolean }
}

export const NOT_EXPOSED = [
  'CPU usage (%)',
  'GPU utilisation (%)',
  'Device / battery temperature',
  'Total system RAM (exact)',
  'Display refresh rate (not reported; FPS is capped by it)',
]

export function deviceInfo(gl: WebGLRenderer | null): DeviceInfo {
  const nav = navigator as NavExtra
  const ua = nav.userAgentData
  const conn = nav.connection
  let gpu: DeviceInfo['gpu'] = null
  if (gl) {
    try {
      const ctx = gl.getContext()
      const ext = ctx.getExtension('WEBGL_debug_renderer_info')
      const vendor = ext ? String(ctx.getParameter(ext.UNMASKED_VENDOR_WEBGL)) : String(ctx.getParameter(ctx.VENDOR))
      const renderer = ext ? String(ctx.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : String(ctx.getParameter(ctx.RENDERER))
      gpu = { vendor, renderer, unmasked: !!ext, maxTextureSize: Number(ctx.getParameter(ctx.MAX_TEXTURE_SIZE)) || null, webgl2: gl.capabilities.isWebGL2 }
    } catch {
      gpu = null
    }
  }
  return {
    userAgent: navigator.userAgent,
    uaBrands: ua?.brands?.map((b) => `${b.brand} ${b.version}`).join(', ') ?? null,
    platform: ua?.platform ?? (navigator.platform || null),
    mobile: ua?.mobile ?? /Mobi|Android|iPhone|iPad|iPod/i.test(navigator.userAgent),
    mobileSource: typeof ua?.mobile === 'boolean' ? 'ua-client-hints' : 'user-agent',
    logicalCores: navigator.hardwareConcurrency || null,
    deviceMemoryHintGB: typeof nav.deviceMemory === 'number' ? nav.deviceMemory : null,
    maxTouchPoints: navigator.maxTouchPoints ?? 0,
    screenPx: [screen.width, screen.height],
    viewportPx: [window.innerWidth, window.innerHeight],
    devicePixelRatio: window.devicePixelRatio || 1,
    colorDepth: screen.colorDepth,
    orientation: screen.orientation?.type ?? null,
    connection: conn ? { effectiveType: conn.effectiveType ?? null, downlinkMbps: conn.downlink ?? null, rttMs: conn.rtt ?? null, saveData: conn.saveData ?? null } : null,
    gpu,
    notExposed: NOT_EXPOSED,
  }
}

const SHADOW_TYPES = ['Basic', 'PCF', 'PCFSoft', 'VSM']
const TONE_MAPPING: Record<number, string> = { 0: 'None', 1: 'Linear', 2: 'Reinhard', 3: 'Cineon', 4: 'ACESFilmic', 5: 'Custom', 6: 'AgX', 7: 'Neutral' }

export function renderingInfo(gl: WebGLRenderer | null): RenderingInfo | null {
  if (!gl) return null
  const attrs = gl.getContext().getContextAttributes()
  const c = gl.domElement
  return {
    api: gl.capabilities.isWebGL2 ? 'WebGL 2' : 'WebGL 1',
    webgl2: gl.capabilities.isWebGL2,
    pixelRatio: gl.getPixelRatio(),
    canvasPx: [c.width, c.height],
    antialias: attrs ? attrs.antialias ?? null : null,
    shadows: gl.shadowMap.enabled ? (SHADOW_TYPES[gl.shadowMap.type] ?? String(gl.shadowMap.type)) : 'off',
    toneMapping: TONE_MAPPING[gl.toneMapping] ?? String(gl.toneMapping),
    outputColorSpace: String(gl.outputColorSpace),
    frameloop: 'React Three Fiber (always)',
    threeRevision: REVISION,
  }
}

export function renderingLabel(r: RenderingInfo | null): string {
  if (!r) return 'N/A (renderer not attached)'
  return `${r.api} · three r${r.threeRevision} · R3F · DPR ${r.pixelRatio.toFixed(2)} · ${r.canvasPx[0]}×${r.canvasPx[1]} px · AA ${r.antialias === null ? 'N/A' : r.antialias ? 'on' : 'off'} · shadows ${r.shadows}`
}

/** Navigation / paint timings (ms since navigation start). */
export function loadingTimings(): Pick<LoadingInfo, 'ttfbMs' | 'domInteractiveMs' | 'domContentLoadedMs' | 'loadEventMs' | 'fcpMs'> {
  const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined
  const fcp = performance.getEntriesByType('paint').find((e) => e.name === 'first-contentful-paint')
  const pos = (v: number | undefined) => (v && v > 0 ? v : null)
  return {
    ttfbMs: pos(nav?.responseStart),
    domInteractiveMs: pos(nav?.domInteractive),
    domContentLoadedMs: pos(nav?.domContentLoadedEventEnd),
    loadEventMs: pos(nav?.loadEventEnd),
    fcpMs: fcp ? fcp.startTime : null,
  }
}

function kindOf(e: PerformanceResourceTiming): string {
  const n = e.name.split('?')[0].toLowerCase()
  if (n.endsWith('.glb') || n.endsWith('.gltf')) return 'GLB / glTF'
  if (/\.(mp3|wav|ogg|m4a|aac)$/.test(n)) return 'Audio'
  if (/\.(png|jpe?g|webp|svg|gif|ktx2|hdr|exr|avif)$/.test(n)) return 'Image / texture'
  if (n.endsWith('.json')) return 'JSON data'
  if (n.endsWith('.pdf')) return 'PDF'
  if (n.endsWith('.css') || e.initiatorType === 'css') return 'CSS'
  if (e.initiatorType === 'script' || /\.(m?js|jsx|tsx?)$/.test(n) || n.includes('/@vite/') || n.includes('/node_modules/')) return 'Script / module'
  if (e.initiatorType === 'fetch' || e.initiatorType === 'xmlhttprequest') return 'Fetch / XHR'
  return 'Other'
}

/** Resource Timing summary. transferSize is 0 for cache hits and for cross-origin entries without Timing-Allow-Origin. */
export function resourceSummary(): ResourceSummary {
  const entries = performance.getEntriesByType('resource') as PerformanceResourceTiming[]
  const supported = entries.length === 0 || 'transferSize' in entries[0]
  const groups = new Map<string, ResourceGroup & { t0: number; t1: number }>()
  let t0 = Infinity, t1 = 0, transfer = 0, decoded = 0
  for (const e of entries) {
    const k = kindOf(e)
    let g = groups.get(k)
    if (!g) { g = { kind: k, count: 0, transferBytes: supported ? 0 : null, decodedBytes: 0, totalDurationMs: 0, wallMs: 0, cached: 0, t0: Infinity, t1: 0 }; groups.set(k, g) }
    g.count++
    if (supported) { g.transferBytes = (g.transferBytes ?? 0) + (e.transferSize || 0); transfer += e.transferSize || 0 }
    g.decodedBytes += e.decodedBodySize || 0
    decoded += e.decodedBodySize || 0
    g.totalDurationMs += e.duration
    g.t0 = Math.min(g.t0, e.startTime); g.t1 = Math.max(g.t1, e.responseEnd)
    t0 = Math.min(t0, e.startTime); t1 = Math.max(t1, e.responseEnd)
    if (supported && e.transferSize === 0 && e.decodedBodySize > 0) g.cached++
  }
  const list = [...groups.values()].map(({ t0: a, t1: b, ...g }) => ({ ...g, wallMs: b > a ? b - a : 0 }))
  list.sort((a, b) => b.decodedBytes - a.decodedBytes)
  return { count: entries.length, transferBytes: supported ? transfer : null, decodedBytes: decoded, wallMs: t1 > t0 ? t1 - t0 : 0, transferSizeSupported: supported, groups: list }
}

/** Resource Timing entry of a URL (absolute or relative), matched after URL decoding. */
export function resourceEntryFor(url: string): PerformanceResourceTiming | null {
  let abs: string
  try { abs = decodeURI(new URL(url, window.location.href).href) } catch { return null }
  const list = performance.getEntriesByType('resource') as PerformanceResourceTiming[]
  for (let i = list.length - 1; i >= 0; i--) {
    let n = list[i].name
    try { n = decodeURI(n) } catch { /* keep raw */ }
    if (n === abs) return list[i]
  }
  return null
}

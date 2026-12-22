/**
 * Live top-down mini-map for the first-person camera (DOM 2D canvas over the 3D view).
 *
 * World X/Z straight from the layout (no extra scene): X → right, Z → down — the same orientation as
 * the TOP view. The plant (deck boundary, pipe routes, valves, tanks, other equipment) is drawn once into
 * an off-screen layer; on every camera pose change (fppPose, published from the R3F frame) only that
 * layer is blitted and the camera dot + view cone drawn on top. No React state changes while flying.
 *
 * Click the map: full-screen map (same live view, scaled to the window). Click again, ✕ or Esc closes it
 * (Esc then does not also leave FPP).
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { TrainingSequenceManager } from '../procedure/TrainingSequenceManager'
import { fppPose, onFppPose, type FppPose } from '../camera/fppPose'
import { commands, useTraining } from './TrainingUIController'

const MAX_PX = 236
const DECK_MARGIN_M = 4 // the deck plane extends 4 m beyond the layout bounds (PlantScene Deck)

/**
 * `fullOnly`: opened from the toolbar MAP button — always full screen. In FPP it shows the camera and teleports
 * the camera; otherwise no camera marker (the orbit camera is not on the deck) and it teleports the engineer. `onClose` closes it.
 */
export function MiniMap({ manager, fullOnly = false, onClose }: { manager: TrainingSequenceManager; fullOnly?: boolean; onClose?: () => void }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const readout = useRef<HTMLDivElement>(null)
  const [bigState, setBigState] = useState(fullOnly)
  const big = fullOnly || bigState
  // FPP: camera marker + camera teleport; otherwise engineer only + engineer teleport
  const fpp = useTraining((st) => st.fpp)
  const [sel, setSel] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const selRef = useRef<string | null>(null)
  selRef.current = sel
  const setBig = (v: boolean | ((b: boolean) => boolean)) => {
    const nv = typeof v === 'function' ? v(big) : v
    if (!nv) { setSel(null); setErr(null); if (fullOnly) { onClose?.(); return } }
    setBigState(nv)
  }
  const setBigRef = useRef(setBig)
  setBigRef.current = setBig
  const [view, setView] = useState(() => ({ w: innerWidth, h: innerHeight }))
  useEffect(() => {
    if (!big) return
    const resize = () => setView({ w: innerWidth, h: innerHeight })
    // capture phase: Esc closes the full-screen map before FppCamera sees it (which would leave FPP)
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); setBigRef.current(false) } }
    resize()
    addEventListener('resize', resize)
    addEventListener('keydown', key, true)
    return () => { removeEventListener('resize', resize); removeEventListener('keydown', key, true) }
  }, [big])
  const geo = useMemo(() => {
    const b = manager.layout.bounds
    const minX = b.minX - DECK_MARGIN_M, maxX = b.maxX + DECK_MARGIN_M, minZ = b.minZ - DECK_MARGIN_M, maxZ = b.maxZ + DECK_MARGIN_M
    const W = maxX - minX, D = maxZ - minZ
    // px per metre: small corner map, or fitted to the window (room for the header + legend)
    const s = big ? Math.min((view.w - 80) / W, (view.h - 150) / D) : MAX_PX / Math.max(W, D)
    // markers grow only a little with the map (big symbols crowd neighbouring components)
    const k = Math.max(1, Math.min(1.8, Math.sqrt((s * Math.max(W, D)) / MAX_PX) * 0.85))
    return { minX, minZ, W, D, s, k, w: Math.round(W * s), h: Math.round(D * s) }
  }, [manager, big, view])

  // ---- static layer: drawn once per plant -----------------------------------------------------------
  const layer = useMemo(() => {
    const dpr = Math.min(2, window.devicePixelRatio || 1)
    const k = geo.k
    const c = document.createElement('canvas')
    c.width = Math.round(geo.w * dpr); c.height = Math.round(geo.h * dpr)
    const g = c.getContext('2d')
    if (!g) return { c, dpr }
    g.scale(dpr, dpr)
    const X = (x: number) => (x - geo.minX) * geo.s, Z = (z: number) => (z - geo.minZ) * geo.s
    // room / deck boundary
    g.fillStyle = '#e7eaee'; g.fillRect(0, 0, geo.w, geo.h)
    g.strokeStyle = '#8b939c'; g.lineWidth = 1.5; g.strokeRect(0.75, 0.75, geo.w - 1.5, geo.h - 1.5)
    // pipe routes: connected centre-line polylines
    g.strokeStyle = '#5d7f97'; g.lineWidth = 1.6 * k; g.lineJoin = 'round'; g.lineCap = 'round'
    for (const p of manager.layout.pipes) {
      if (p.points.length < 2) continue
      g.beginPath()
      p.points.forEach((v, i) => (i ? g.lineTo(X(v.x), Z(v.z)) : g.moveTo(X(v.x), Z(v.z))))
      g.stroke()
    }
    // components: tanks as footprints, valves as diamonds, gauges as dots, other equipment as squares
    const comps = [...manager.layout.components.values()].filter((pc) => pc.obb)
    const ext = (pc: (typeof comps)[number]) => {
      const o = pc.obb!
      return {
        cx: o.c[0], cz: o.c[2],
        ex: Math.abs(o.u[0][0]) * o.h[0] + Math.abs(o.u[1][0]) * o.h[1] + Math.abs(o.u[2][0]) * o.h[2],
        ez: Math.abs(o.u[0][2]) * o.h[0] + Math.abs(o.u[1][2]) * o.h[1] + Math.abs(o.u[2][2]) * o.h[2],
      }
    }
    for (const pc of comps) {
      if (pc.rec.cls !== 'tank') continue
      const e = ext(pc)
      g.fillStyle = 'rgba(201,143,18,.35)'; g.strokeStyle = '#8f5a17'; g.lineWidth = 1.2
      g.beginPath(); g.roundRect(X(e.cx - e.ex), Z(e.cz - e.ez), e.ex * 2 * geo.s, e.ez * 2 * geo.s, 3); g.fill(); g.stroke()
    }
    for (const pc of comps) {
      const e = ext(pc), x = X(e.cx), z = Z(e.cz)
      switch (pc.rec.cls) {
        case 'tank': break
        case 'valve': case 'relief': {
          g.fillStyle = pc.rec.cls === 'relief' ? '#dc2626' : '#16a34a'; g.strokeStyle = '#fff'; g.lineWidth = 1
          const r = 4 * k
          g.beginPath(); g.moveTo(x, z - r); g.lineTo(x + r, z); g.lineTo(x, z + r); g.lineTo(x - r, z); g.closePath(); g.fill(); g.stroke()
          break
        }
        case 'gauge':
          g.fillStyle = '#7c3aed'; g.beginPath(); g.arc(x, z, 2.6 * k, 0, Math.PI * 2); g.fill()
          break
        default: {
          // machinery / equipment: footprint (at least 5 px)
          const wpx = Math.max(5 * k, e.ex * 2 * geo.s), hpx = Math.max(5 * k, e.ez * 2 * geo.s)
          g.fillStyle = '#6b7280'; g.fillRect(x - wpx / 2, z - hpx / 2, wpx, hpx)
        }
      }
    }
    return { c, dpr }
  }, [geo, manager])

  // ---- dynamic: camera dot + view cone, redrawn only when the pose changes -------------------------
  useEffect(() => {
    const cv = canvas.current
    if (!cv) return
    cv.width = layer.c.width; cv.height = layer.c.height
    const g = cv.getContext('2d')
    if (!g) return
    const X = (x: number) => (x - geo.minX) * geo.s, Z = (z: number) => (z - geo.minZ) * geo.s
    const k = geo.k
    const draw = (p: FppPose) => {
      g.setTransform(1, 0, 0, 1, 0, 0)
      g.drawImage(layer.c, 0, 0)
      g.setTransform(layer.dpr, 0, 0, layer.dpr, 0, 0)
      // engineer (stationary in FPP): small orange marker for reference
      const L = manager.loco.pos
      g.fillStyle = '#ea580c'; g.strokeStyle = '#fff'; g.lineWidth = 1.2
      g.beginPath(); g.arc(X(L.x), Z(L.z), 3.2 * k, 0, Math.PI * 2); g.fill(); g.stroke()
      // selected component: ring
      const sp = selRef.current ? manager.layout.components.get(selRef.current) : null
      if (sp?.obb) {
        g.strokeStyle = '#facc15'; g.lineWidth = 2.5
        g.beginPath(); g.arc(X(sp.obb.c[0]), Z(sp.obb.c[2]), 9 * k, 0, Math.PI * 2); g.stroke()
        g.strokeStyle = '#111827'; g.lineWidth = 1
        g.beginPath(); g.arc(X(sp.obb.c[0]), Z(sp.obb.c[2]), 10.5 * k, 0, Math.PI * 2); g.stroke()
      }
      if (!fpp) {
        if (readout.current) readout.current.textContent = `Engineer  X ${L.x.toFixed(1)}  Z ${L.z.toFixed(1)}  ·  heading ${Math.round(((manager.loco.yaw * 180) / Math.PI + 360) % 360)}°`
        return
      }
      // view cone: heading (−sin yaw, −cos yaw) in X/Z, opening = horizontal field of view
      const cx = X(p.x), cz = Z(p.z)
      const fx = -Math.sin(p.yaw), fz = -Math.cos(p.yaw)
      const a = Math.atan2(fz, fx), half = Math.min(Math.PI / 2.2, p.hfov / 2), R = 30 * k
      const grad = g.createRadialGradient(cx, cz, 2, cx, cz, R)
      grad.addColorStop(0, 'rgba(37,99,235,.45)'); grad.addColorStop(1, 'rgba(37,99,235,0)')
      g.fillStyle = grad
      g.beginPath(); g.moveTo(cx, cz); g.arc(cx, cz, R, a - half, a + half); g.closePath(); g.fill()
      // direction arrow + camera dot
      g.strokeStyle = '#1d4ed8'; g.lineWidth = 2
      g.beginPath(); g.moveTo(cx, cz); g.lineTo(cx + fx * 14 * k, cz + fz * 14 * k); g.stroke()
      g.fillStyle = '#2563eb'; g.strokeStyle = '#fff'; g.lineWidth = 2
      g.beginPath(); g.arc(cx, cz, 4 * k, 0, Math.PI * 2); g.fill(); g.stroke()
      if (readout.current) readout.current.textContent = `X ${p.x.toFixed(1)}  Z ${p.z.toFixed(1)}  ·  height ${p.y.toFixed(2)} m  ·  heading ${Math.round(((Math.atan2(fx, -fz) * 180) / Math.PI + 360) % 360)}°`
    }
    draw(fppPose)
    redraw.current = () => draw(fppPose)
    // the engineer moves without a camera pose change: refresh a few times a second
    const iv = setInterval(() => draw(fppPose), 200)
    const off = onFppPose(draw)
    return () => { clearInterval(iv); off() }
  }, [layer, geo, manager, fpp])
  const redraw = useRef<() => void>(() => {})
  useEffect(() => redraw.current(), [sel])

  /** Component under a click (tanks: footprint; others: nearest centre within ~12 px). */
  const pick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const r = e.currentTarget.getBoundingClientRect()
    const wx = geo.minX + (e.clientX - r.left) / geo.s, wz = geo.minZ + (e.clientY - r.top) / geo.s
    let best: string | null = null, bd = (12 * geo.k) / geo.s
    let tank: string | null = null
    for (const pc of manager.layout.components.values()) {
      const o = pc.obb
      if (!o) continue
      const d = Math.hypot(o.c[0] - wx, o.c[2] - wz)
      if (d < bd) { bd = d; best = pc.id }
      if (pc.rec.cls === 'tank') {
        const ex = Math.abs(o.u[0][0]) * o.h[0] + Math.abs(o.u[1][0]) * o.h[1] + Math.abs(o.u[2][0]) * o.h[2]
        const ez = Math.abs(o.u[0][2]) * o.h[0] + Math.abs(o.u[1][2]) * o.h[1] + Math.abs(o.u[2][2]) * o.h[2]
        if (Math.abs(wx - o.c[0]) <= ex && Math.abs(wz - o.c[2]) <= ez) tank = pc.id
      }
    }
    return best ?? tank
  }
  const teleport = () => {
    if (!sel) return
    const from = fpp ? fppPose : manager.loco.pos
    const reason = commands.teleport(sel, { x: from.x, z: from.z })
    if (reason) { setErr(reason); return }
    setBig(false)
  }
  const selPc = sel ? manager.layout.components.get(sel) : null

  const map = (
    <div className={big ? 'minimap minimap-full' : 'minimap'} aria-label="Mini-map: camera position and view direction"
      onClick={big ? (e) => { if (e.target === e.currentTarget) setBig(false) } : undefined}>
      {big && <div className="minimap-head"><b>Plant map</b><span>Click a valve, tank or any component, then Teleport · Esc or × closes</span>
        <button className="minimap-x" aria-label="Close map" onClick={() => setBig(false)}>×</button></div>}
      <canvas ref={canvas} style={{ width: geo.w, height: geo.h, cursor: big ? 'pointer' : 'zoom-in' }}
        title={big ? 'Select a component' : 'Open full-screen map'}
        onClick={(e) => { if (!big) { setBig(true); return } setSel(pick(e)); setErr(null) }} />
      {big && selPc && <div className="minimap-card" role="dialog" aria-label="Selected component">
        <div><b>{manager.label(selPc.id)}</b><small>{selPc.rec.cls} · {selPc.id}</small></div>
        {err && <p className="minimap-err">{err}</p>}
        <div className="minimap-card-btns">
          <button className="minimap-tp" onClick={teleport}>{fpp ? 'Teleport camera' : 'Teleport engineer'}</button>
          <button onClick={() => { setSel(null); setErr(null) }}>Clear</button>
        </div>
      </div>}
      <div className="minimap-read" ref={readout} />
      <div className="minimap-legend">
        {fpp && <span><i className="lg-cam" />Camera</span>}
        <span><i className="lg-pipe" />Pipe</span>
        <span><i className="lg-valve" />Valve</span>
        <span><i className="lg-relief" />Relief</span>
        <span><i className="lg-tank" />Tank</span>
        <span><i className="lg-gauge" />Gauge</span>
        <span><i className="lg-eq" />Equipment</span>
        <span><i className="lg-eng" />Engineer</span>
      </div>
    </div>
  )
  // full screen: rendered at the page root so it covers the side panels / toolbar (the HUD's stacking
  // context would keep it under them)
  return big ? createPortal(map, document.body) : map
}

/**
 * Phone page (/vr?s=<session>&k=<pairing token>), opened from the laptop's QR code.
 *
 * Renders the real ship environment (PlantWorld: same GLB assets, layout, materials) with its own
 * renderer; the laptop streams the simulation state, engineer pose and viewpoint; this page streams
 * back the head direction. Two view modes:
 *  - 360°: full-screen single camera, motion-sensor head tracking;
 *  - VR headset: WebXR immersive-vr when the browser supports it, otherwise Cardboard-style stereo
 *    (VRStereoRenderer: two eyes, adjustable IPD, lens pre-distortion) with motion-sensor head tracking.
 * Before a view: motion permission → sensor verification → tracking active → forward calibration
 * (Recenter; in the headset a 3 s "look straight ahead" countdown after the phone is inserted). Only
 * head movement turns the camera — no touch, mouse or keyboard look. Without working sensors a view is
 * refused with the reason. Exit returns to the menu (laptop camera restored); "Exit VR" leaves.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Canvas, type RootState } from '@react-three/fiber'
import { Color, type WebGLRenderer } from 'three'
import { PlantWorld } from '../render/PlantScene'
import { RENDER } from '../render/renderContext'
import { getManager, initTraining, useTraining } from '../ui/TrainingUIController'
import type { TrainingSequenceManager } from '../procedure/TrainingSequenceManager'
import { DeviceOrientationController, type GyroStatus, type SensorReport } from './DeviceOrientationController'
import { MobileConnectionManager, type MobileLinkStatus } from './MobileConnectionManager'
import { createCalibration, MobileVRCameraController } from './MobileVRCameraController'
import { AdaptiveQuality, DEFAULT_STEREO, VRDiagnostics, VRStereoRenderer, type StereoSettings, ShaderWarmup } from './VRStereoRenderer'
import type { MobileViewMode } from './protocol'
import './mobileVR.css'

// phone rendering budget (rendering LOD only — same assets): fasteners only up close, transmissive
// materials always as their transparent stand-in (transmission re-renders the scene, twice in stereo)
RENDER.mobile = true
RENDER.detailDistanceM = 9
RENDER.transmissionNearM = 6

const STATE_LABEL: Record<MobileLinkStatus['state'], string> = {
  connecting: 'Connecting', connected: 'Connected', 'vr-ready': 'VR ready', 'vr-active': 'VR active',
  disconnected: 'Disconnected', ended: 'Session ended', rejected: 'Not connected',
}
/** Why head tracking cannot run (shown instead of entering a view). */
const SENSOR_ERROR: Partial<Record<GyroStatus, string>> = {
  permission: 'Motion sensor permission was denied. Allow motion & orientation access for this site in the browser settings, then tap Enable motion sensors again.',
  insecure: 'This page was opened over http, where the browser blocks motion sensors. Open the https link (QR code on the simulator) instead.',
  unavailable: 'No orientation data from this phone: it has no usable gyroscope / motion sensors, or the browser does not provide them. VR head tracking is not possible on this device.',
}
const CALIBRATE_S = 3

function loadStereo(): StereoSettings {
  try { return { ...DEFAULT_STEREO, ...JSON.parse(localStorage.getItem('vr.stereo.v2') ?? '{}') } } catch { return DEFAULT_STEREO }
}

type WakeLock = { release: () => Promise<void>; released?: boolean }

export default function MobileVRApp() {
  const params = useMemo(() => new URLSearchParams(location.search), [])
  const sid = params.get('s'), tok = params.get('k')
  if (!sid || !tok) {
    return (
      <div className="mvr mvr-screen">
        <h1>Ship Simulator VR</h1>
        <p>Open this page by scanning the QR code in the simulator: <b>VR</b> button → scan with the phone camera.</p>
      </div>
    )
  }
  return <MobileVR sid={sid} tok={tok} />
}

function MobileVR({ sid, tok }: { sid: string; tok: string }) {
  const [manager, setManager] = useState<TrainingSequenceManager | null>(getManager())
  const [loadErr, setLoadErr] = useState<string | null>(null)
  const loadMsg = useTraining((s) => s.loadMessage)
  useEffect(() => { initTraining().then(setManager).catch((e: Error) => setLoadErr(e.message)) }, [])

  const link = useMemo(() => (manager ? new MobileConnectionManager(sid, tok, manager) : null), [manager, sid, tok])
  const [status, setStatus] = useState<MobileLinkStatus>({ state: 'connecting', message: null, hostOnline: false, synced: false })
  useEffect(() => {
    if (!link) return
    link.onStatus = setStatus
    link.connect()
    return () => { link.onStatus = null; link.leave() }
  }, [link])

  const gyro = useMemo(() => new DeviceOrientationController(), [])
  const [gyroStatus, setGyroStatus] = useState<GyroStatus>(window.isSecureContext ? 'unknown' : 'insecure')
  const [sensors, setSensors] = useState<SensorReport>(() => gyro.report())
  useEffect(() => {
    gyro.onStatus = setGyroStatus
    gyro.onChange = setSensors
    return () => { gyro.onStatus = null; gyro.onChange = null; gyro.stop() }
  }, [gyro])
  const [sensorErr, setSensorErr] = useState<string | null>(null)
  // sensors that start working later (listener still attached) clear an earlier error
  useEffect(() => { if (sensors.status === 'active') setSensorErr(null) }, [sensors.status])
  const [checking, setChecking] = useState(false)
  // forward calibration (Recenter) shared with the camera controller
  const calib = useMemo(() => createCalibration(), [])
  const [calibrated, setCalibrated] = useState(false)
  useEffect(() => { calib.onChange = setCalibrated; return () => { calib.onChange = null } }, [calib])
  const recenter = useCallback(() => { calib.seq++ }, [calib])
  const [countdown, setCountdown] = useState<number | null>(null)
  /** Permission → listen → verify (orientation samples must arrive). From a tap. */
  const enableSensors = useCallback(async () => {
    setChecking(true)
    const g = await gyro.start()
    setChecking(false)
    setGyroStatus(g)
    setSensors(gyro.report())
    setSensorErr(g === 'active' ? null : SENSOR_ERROR[g] ?? 'Motion sensors are not available.')
    return g
  }, [gyro])

  const [webxr, setWebxr] = useState(false)
  useEffect(() => {
    const xr = (navigator as unknown as { xr?: { isSessionSupported: (m: string) => Promise<boolean> } }).xr
    xr?.isSessionSupported('immersive-vr').then(setWebxr).catch(() => setWebxr(false))
  }, [])
  useEffect(() => { link?.updateDevice({ gyro: gyroStatus, webxr }) }, [link, gyroStatus, webxr])

  const [stereo, setStereo] = useState<StereoSettings>(loadStereo)
  useEffect(() => { localStorage.setItem('vr.stereo.v2', JSON.stringify(stereo)) }, [stereo])
  const [preferXR, setPreferXR] = useState(true)

  const [view, setView] = useState<MobileViewMode | null>(null)
  // debug handle (browser verification)
  useEffect(() => { (window as unknown as { __vrMobile: unknown }).__vrMobile = { link, gyro, gl: glRef, calib } }, [link, gyro, calib])
  const glRef = useRef<WebGLRenderer | null>(null)
  const wake = useRef<WakeLock | null>(null)
  // keep the screen on for the whole VR page (menu included): a phone that dims and sleeps suspends the
  // page and drops the connection. The browser releases the lock when the page is hidden → re-acquire.
  useEffect(() => {
    let lock: WakeLock | null = null, gone = false
    const take = async () => {
      if (gone || document.visibilityState !== 'visible' || (lock && !lock.released)) return
      try { lock = await (navigator as unknown as { wakeLock?: { request: (t: string) => Promise<WakeLock> } }).wakeLock?.request('screen') ?? null } catch { /* needs a tap first / unsupported */ }
    }
    void take()
    document.addEventListener('visibilitychange', take)
    document.addEventListener('pointerdown', take) // some browsers grant it only after a user gesture
    return () => { gone = true; document.removeEventListener('visibilitychange', take); document.removeEventListener('pointerdown', take); void lock?.release().catch(() => {}) }
  }, [])
  const xrSession = useRef<{ end: () => Promise<void> } | null>(null)
  const [portrait, setPortrait] = useState(() => innerHeight > innerWidth)
  useEffect(() => {
    const on = () => setPortrait(innerHeight > innerWidth)
    addEventListener('resize', on)
    screen.orientation?.addEventListener?.('change', on)
    return () => { removeEventListener('resize', on); screen.orientation?.removeEventListener?.('change', on) }
  }, [])

  // ---- leave a view mode: sensors, fullscreen, orientation lock, wake lock, WebXR -----------------
  const exitView = useCallback(async (notify = true) => {
    // the sensors stay on in the menu (live preview, Recenter); they stop when the page / session goes
    setCountdown(null)
    try { wake.current?.release() } catch { /* released */ }
    wake.current = null
    const s = xrSession.current
    xrSession.current = null
    if (s) { try { await s.end() } catch { /* ended */ } }
    try { screen.orientation?.unlock?.() } catch { /* not locked */ }
    if (document.fullscreenElement) { try { await document.exitFullscreen() } catch { /* not allowed */ } }
    setView(null)
    if (notify) link?.setView('vr-ready', null)
  }, [gyro, link])

  // ---- enter a view mode (must run from a tap) ---------------------------------------------------
  const enter = useCallback(async (want: '360' | 'headset') => {
    if (!link) return
    let mode: MobileViewMode = want === '360' ? '360' : webxr && preferXR ? 'webxr' : 'cardboard'
    if (mode === 'webxr') {
      try {
        const xr = (navigator as unknown as { xr: { requestSession: (m: string, o: object) => Promise<{ end: () => Promise<void>; addEventListener: (e: string, f: () => void) => void }> } }).xr
        const session = await xr.requestSession('immersive-vr', { optionalFeatures: ['local-floor'] })
        xrSession.current = session
        session.addEventListener('end', () => { if (xrSession.current === session) { xrSession.current = null; void exitView() } })
        await glRef.current!.xr.setSession(session as never)
        setView('webxr')
        link.setView('vr-active', 'webxr', { gyro: gyroStatus, webxr })
        return
      } catch (e) {
        console.warn('[vr] WebXR session failed, using Cardboard stereo instead:', e)
        mode = 'cardboard'
      }
    }
    // sensors first (permission prompts need the tap): no working head tracking → no view, with the reason
    const g = await enableSensors()
    if (g !== 'active') return
    try { await document.documentElement.requestFullscreen?.({ navigationUI: 'hide' }) } catch { /* not allowed */ }
    try { await (screen.orientation as unknown as { lock?: (o: string) => Promise<void> })?.lock?.('landscape') } catch { /* not supported */ }
    try { wake.current = await (navigator as unknown as { wakeLock?: { request: (t: string) => Promise<WakeLock> } }).wakeLock?.request('screen') ?? null } catch { /* not supported */ }
    setView(mode)
    link.setView('vr-active', mode, { gyro: g, webxr })
    // forward calibration: 360° — now (the phone is in the hand, facing the screen's direction);
    // headset — after the phone is inserted: look straight ahead during the countdown
    if (mode === '360') recenter()
    else setCountdown(CALIBRATE_S)
  }, [link, webxr, preferXR, gyroStatus, exitView, enableSensors, recenter])

  // headset calibration countdown (head tracking runs throughout; the forward is taken at 0)
  useEffect(() => {
    if (countdown === null) return
    if (countdown <= 0) { recenter(); setCountdown(null); return }
    const t = setTimeout(() => setCountdown((c) => (c === null ? null : c - 1)), 1000)
    return () => clearTimeout(t)
  }, [countdown, recenter])

  // leaving full screen with the system back gesture also leaves the view
  useEffect(() => {
    const on = () => { if (!document.fullscreenElement && view && view !== 'webxr') void exitView() }
    document.addEventListener('fullscreenchange', on)
    return () => document.removeEventListener('fullscreenchange', on)
  }, [view, exitView])
  // the session ended / was refused: leave the view
  useEffect(() => { if ((status.state === 'ended' || status.state === 'rejected') && view) void exitView(false) }, [status.state, view, exitView])

  const leave = async () => { await exitView(false); gyro.stop(); link?.leave() }
  const rejoin = () => link?.rejoin()

  const ended = status.state === 'ended' || status.state === 'rejected'
  const onCreated = useCallback((s: RootState) => {
    s.gl.xr.enabled = true
    s.scene.background = new Color('#d6d8db')
    s.events.disconnect?.()
    glRef.current = s.gl
  }, [])
  const [quality, setQuality] = useState<'high' | 'ultra' | 'adaptive'>('high')
  const nativeDpr = window.devicePixelRatio || 1
  const dprMax = quality === 'ultra' ? nativeDpr : Math.min(nativeDpr, 2)

  return (
    <div className={`mvr ${view ? 'is-viewing' : ''} ${view === 'cardboard' ? 'is-stereo' : ''}`}
>
      {manager && link && !ended && (
        <Canvas className="mvr-canvas" shadows={false} dpr={dprMax} gl={{ antialias: true, alpha: false, powerPreference: 'high-performance' }}
          camera={{ fov: 70, near: 0.05, far: 600, position: [0, 1.6, 0] }} onCreated={onCreated}>
          <PlantWorld manager={manager} />
          <MobileVRCameraController link={link} gyro={gyro} mode={view} calib={calib} />
          {view === 'cardboard' && <VRStereoRenderer settings={stereo} maxScale={quality === 'ultra' ? 2 : quality === 'adaptive' ? 1.25 : 1.5} />}
          <AdaptiveQuality max={dprMax} adaptive={quality === 'adaptive'} />
          <VRDiagnostics quality={quality} />
          <ShaderWarmup enabled={!view} />
        </Canvas>
      )}

      {/* ---- viewing: minimal controls ---- */}
      {view && view !== 'webxr' && (
        <>
          <span className="mvr-quality">{quality.toUpperCase()}</span>
          <button className="mvr-exit" onClick={() => void exitView()} onPointerDown={(e) => e.stopPropagation()} aria-label="Exit view">✕</button>
          {view === 'cardboard' && portrait && <div className="mvr-rotate">Rotate the phone to landscape and place it in the headset</div>}
          {status.state === 'disconnected' && <div className="mvr-banner">{status.message ?? 'Connection lost — reconnecting…'}</div>}
          {view === 'cardboard' && countdown !== null && !portrait && (
            <div className="mvr-cal" aria-live="polite">
              {[0, 1].map((eye) => <div key={eye}><b>{countdown}</b><span>Look straight ahead</span></div>)}
            </div>
          )}
          {!sensors.tracking && gyroStatus === 'active' && <div className="mvr-banner mvr-banner-low">Motion sensor stopped sending data — head tracking paused</div>}
        </>
      )}

      {/* ---- menu ---- */}
      {!view && !ended && (
        <div className="mvr-menu" onPointerDown={(e) => e.stopPropagation()}>
          <div className="mvr-top">
            <b>Ship Simulator VR</b>
            <span className={`mvr-chip st-${status.state}`}>{STATE_LABEL[status.state]}</span>
          </div>
          {loadErr && <div className="mvr-err">Could not load the ship: {loadErr}</div>}
          {!manager && !loadErr && <div className="mvr-load">{loadMsg || 'Loading the ship…'}</div>}
          {status.message && <div className="mvr-msg">{status.message}</div>}
          {manager && !status.synced && status.state !== 'disconnected' && <div className="mvr-load">Waiting for the simulator…</div>}
          <div className="mvr-modes">
            <button className="mvr-btn" disabled={!status.synced} onClick={() => void enter('360')}>
              <b>360° view</b><span>Full screen · move the phone to look around</span>
            </button>
            <button className="mvr-btn" disabled={!status.synced} onClick={() => void enter('headset')}>
              <b>VR headset</b><span>{webxr && preferXR ? 'WebXR immersive mode' : 'Cardboard stereo · two eyes'}</span>
            </button>
          </div>
          <SensorPanel s={sensors} calibrated={calibrated} vr={status.state === 'vr-active' ? 'Active' : status.synced ? 'Ready' : 'Not ready'} />
          {sensorErr && <div className="mvr-err">{sensorErr}</div>}
          {sensors.status === 'active' && sensors.gyroscope === 'no' && <div className="mvr-msg">This phone reports no gyroscope: orientation comes from the accelerometer and compass and may lag or drift.</div>}
          <div className="mvr-row">
            {gyroStatus !== 'active'
              ? <button className="mvr-sec" disabled={checking || gyroStatus === 'insecure'} onClick={() => void enableSensors()}>{checking ? 'Checking sensors…' : 'Enable motion sensors'}</button>
              : <button className="mvr-sec" onClick={recenter}>Recenter (face forward, then tap)</button>}
          </div>
          <label>Rendering quality: <select value={quality} onChange={(e) => setQuality(e.target.value as typeof quality)}>
            <option value="high">HIGH</option><option value="ultra">ULTRA</option><option value="adaptive">ADAPTIVE</option>
          </select></label>
          <p className="mvr-sensor">In the headset only head movement turns the view. After tapping VR headset, put the phone in the viewer and look straight ahead — the forward direction is set after {CALIBRATE_S} s.</p>
          <details className="mvr-set">
            <summary>Headset settings</summary>
            <label>Eye distance (IPD) <b>{stereo.ipdMm} mm</b>
              <input type="range" min={50} max={78} step={1} value={stereo.ipdMm} onChange={(e) => setStereo({ ...stereo, ipdMm: Number(e.target.value) })} /></label>
            <label>Lens offset <b>{Math.round(stereo.lensOffset * 100)} %</b>
              <input type="range" min={-0.1} max={0.15} step={0.01} value={stereo.lensOffset} onChange={(e) => setStereo({ ...stereo, lensOffset: Number(e.target.value) })} /></label>
            <label>Lens distortion correction <b>{Math.round(stereo.distortion * 100)} %</b>
              <input type="range" min={0} max={1.5} step={0.05} value={stereo.distortion} onChange={(e) => setStereo({ ...stereo, distortion: Number(e.target.value) })} /></label>
            {webxr && <label className="mvr-check"><input type="checkbox" checked={preferXR} onChange={(e) => setPreferXR(e.target.checked)} /> Use WebXR when available</label>}
            <button className="mvr-link" onClick={() => setStereo(DEFAULT_STEREO)}>Reset to Cardboard defaults</button>
          </details>
          <button className="mvr-leave" onClick={() => void leave()}>Exit VR</button>
        </div>
      )}

      {/* ---- ended / refused ---- */}
      {ended && (
        <div className="mvr-screen">
          <h1>{status.state === 'rejected' ? 'Not connected' : 'VR session ended'}</h1>
          <p>{status.message}</p>
          {status.state === 'ended' && status.message === 'You left the VR session.' && <button className="mvr-btn" onClick={rejoin}><b>Join again</b><span>Same session</span></button>}
          <p className="mvr-small">To start again, scan the QR code on the simulator.</p>
        </div>
      )}
    </div>
  )
}

const yn = (v: boolean) => (v ? 'Active' : 'Inactive')
const PERMISSION_LABEL: Record<SensorReport['permission'], string> = {
  'not-requested': 'Not requested yet', granted: 'Granted', denied: 'Denied', 'not-required': 'Granted (no prompt needed)',
}

/** Real sensor state — every value comes from events / permission results, nothing is assumed. */
function SensorPanel({ s, calibrated, vr }: { s: SensorReport; calibrated: boolean; vr: string }) {
  const started = s.status !== 'unknown'
  const presence = (p: SensorReport['gyroscope'], live: boolean) => (p === 'yes' ? yn(live) : p === 'no' ? 'Not available' : started ? 'Checking…' : 'Inactive')
  const rows: [string, string, boolean | null][] = [
    ['Gyroscope', presence(s.gyroscope, s.tracking), s.gyroscope === 'yes' && s.tracking],
    ['Accelerometer', presence(s.accelerometer, s.tracking), s.accelerometer === 'yes' && s.tracking],
    ['Orientation tracking', s.tracking ? (s.rateHz >= 5 ? `Active · ${Math.round(s.rateHz)} Hz` : 'Active') : s.status === 'insecure' ? 'Blocked (http)' : s.status === 'unavailable' ? 'Not available' : 'Inactive', s.tracking],
    ['Permission', s.status === 'insecure' ? 'Blocked (http page)' : PERMISSION_LABEL[s.permission], s.permission === 'granted' || s.permission === 'not-required'],
    ['Calibration', calibrated ? 'Complete' : 'Required', calibrated],
    ['VR status', vr, vr !== 'Not ready'],
  ]
  return (
    <div className="mvr-sensors">
      {rows.map(([k, v, ok]) => <div key={k}><span>{k}</span><b className={ok ? 'ok' : ''}>{v}</b></div>)}
    </div>
  )
}

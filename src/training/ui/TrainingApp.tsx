/**
 * Application shell following the supplied UI reference: black sidebar (ESTEEM DISCOVERY), top bar
 * (search, "Procedure based training" pill, user chip), white card with SIMULATION / PARAMETERS /
 * DISMANTLE tabs, TROUBLESHOOTE toggle, three icon buttons, large 3D viewport and footer breadcrumb
 * with "Overall parameters". The training panel lives inside the viewport card.
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { useTraining, commands, initTraining, getManager, onManagerReady, progressOf } from './TrainingUIController'
import { trainingStore } from '../state/trainingStore'
import { PlantScene } from '../render/PlantScene'
import { MANIFOLDS, FUEL_INFO, type Fuel } from '../config/plantConfig'
import { ASSUMPTIONS, SIM } from '../config/simConfig'
import { CLASS_LABEL } from '../engineering/EngineeringComponentMapper'
import { VOICE_FILES } from '../config/assetUrls'
import type { TrainingSequenceManager } from '../procedure/TrainingSequenceManager'
import { valveDisplayState } from '../procedure/ValveOperationController'
import './training.css'

// ------------------------------------------------------------------------------ icons
const I = {
  grid: <path d="M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z" />,
  engine: <path d="M4 9h3l2-3h6v3h3v3h2v5h-2v2h-5l-2 2H7v-4H4z" />,
  gen: <path d="M13 2 4 14h7l-1 8 9-12h-7z" />,
  fuel: <path d="M5 21V4a1 1 0 0 1 1-1h7a1 1 0 0 1 1 1v17M3 21h13M14 9h2a2 2 0 0 1 2 2v6a1.5 1.5 0 0 0 3 0V8l-3-3" />,
  oil: <path d="M12 3c3 4 6 7.5 6 11a6 6 0 0 1-12 0c0-3.5 3-7 6-11z" />,
  water: <path d="M2 15c2.5 0 2.5-2 5-2s2.5 2 5 2 2.5-2 5-2 2.5 2 5 2M2 9c2.5 0 2.5-2 5-2s2.5 2 5 2 2.5-2 5-2 2.5 2 5 2" />,
  boiler: <path d="M6 21V7a6 6 0 0 1 12 0v14zM9 3c0 1 1 1 1 2M14 3c0 1 1 1 1 2M9 13h6" />,
  air: <path d="M3 8h11a3 3 0 1 0-3-3M3 12h15a3 3 0 1 1-3 3M3 16h7" />,
  bilge: <path d="M3 10h18l-2 8H5zM8 10V6h8v4M12 6V3" />,
  elec: <path d="M7 2v6M17 2v6M5 8h14v4a7 7 0 0 1-14 0zM12 19v3" />,
  safety: <path d="M12 2 4 5v6c0 5 3.5 9.5 8 11 4.5-1.5 8-6 8-11V5z" />,
  bunker: <path d="M3 20h18M5 20V10l7-5 7 5v10M9 20v-6h6v6" />,
  other: <path d="M5 12h.01M12 12h.01M19 12h.01" />,
  user: <path d="M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 21a8 8 0 0 1 16 0" />,
  search: <path d="m21 21-4.3-4.3M11 18a7 7 0 1 1 0-14 7 7 0 0 1 0 14z" />,
  home: <path d="M3 11 12 3l9 8M5 9v12h14V9" />,
  chev: <path d="m9 6 6 6-6 6" />,
  down: <path d="m6 9 6 6 6-6" />,
  target: <path d="M12 2v4M12 18v4M2 12h4M18 12h4M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8z" />,
  expand: <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />,
  fullscreen: <path d="M3 3h6M3 3v6M21 3h-6M21 3v6M3 21h6M3 21v-6M21 21h-6M21 21v-6M8 8l-5-5M16 8l5-5M8 16l-5 5M16 16l5 5" />,
  shrink: <path d="M9 3v6H3M15 3v6h6M9 21v-6H3M15 21v-6h6" />,
  layers: <path d="m12 3 9 5-9 5-9-5zM3 13l9 5 9-5" />,
  menu: <path d="M4 6h16M4 12h16M4 18h16" />,
  hide: <path d="m11 17-5-5 5-5M18 17l-5-5 5-5" />,
  hideRight: <path d="m13 17 5-5-5-5M6 17l5-5-5-5" />,
  panel: <path d="M3 4h18v16H3zM15 4v16" />,
}
const Icon = ({ d, size = 18 }: { d: ReactNode; size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{d}</svg>
)

// ------------------------------------------------------------------------------ shell
const MENU: { label: string; icon: ReactNode; sub?: string[] }[] = [
  { label: 'Dashboard', icon: I.grid }, { label: 'Main Engine', icon: I.engine }, { label: 'Generators', icon: I.gen, sub: ['User'] },
  { label: 'Fuel oil system', icon: I.fuel }, { label: 'Lubrication oil', icon: I.oil }, { label: 'Cooling water', icon: I.water },
  { label: 'Boiler & steam', icon: I.boiler }, { label: 'Compressed air', icon: I.air }, { label: 'Billage & ballast', icon: I.bilge },
  { label: 'Electrical systems', icon: I.elec }, { label: 'Safety systems', icon: I.safety }, { label: 'Bunkering', icon: I.bunker }, { label: 'Others', icon: I.other },
]
const ACTIVE_MODULE = 'Bunkering'

function Sidebar({ onHide }: { onHide: () => void }) {
  return (
    <aside className="sb">
      <div className="sb-brand">
        <div className="sb-brand-mark">E</div>
        <div className="sb-brand-text"><b>ESTEEM</b><span>DISCOVERY</span></div>
        <button className="sb-hide" title="Hide menu" aria-label="Hide menu" onClick={onHide}><Icon d={I.hide} size={16} /></button>
      </div>
      <nav className="sb-menu">
        {MENU.map((m) => (
          <div key={m.label}>
            <button className={`sb-item ${m.label === ACTIVE_MODULE ? 'is-active' : ''}`} title={m.label === ACTIVE_MODULE ? m.label : `${m.label} — not part of this training module`}>
              <Icon d={m.icon} /> <span>{m.label}</span>
            </button>
            {m.sub?.map((s) => <button key={s} className="sb-item sb-sub"><Icon d={I.user} size={15} /> <span>{s}</span></button>)}
          </div>
        ))}
      </nav>
      <div className="sb-foot">
        <svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6}><circle cx="12" cy="5" r="2" /><path d="M12 7v14M8 11h8M5 14a7 7 0 0 0 14 0M3 14h4M17 14h4" /></svg>
        <b>IZH TECH</b>
      </div>
    </aside>
  )
}

function TopBar({ manager, navHidden, onToggleNav }: { manager: TrainingSequenceManager | null; navHidden: boolean; onToggleNav: () => void }) {
  const [q, setQ] = useState('')
  const [open, setOpen] = useState(false)
  const results = useMemo(() => {
    if (!manager || q.trim().length < 2) return []
    const t = q.trim().toLowerCase()
    return [...manager.comps.values()].filter((c) => c.id.toLowerCase().includes(t) || c.glbId.toLowerCase().includes(t) || CLASS_LABEL[c.cls].toLowerCase().includes(t) || (c.manifest?.displayName ?? '').toLowerCase().includes(t)).slice(0, 8)
  }, [q, manager])
  return (
    <header className="tb">
      <button className={`ib tb-menu-btn ${navHidden ? 'is-on' : ''}`} title={navHidden ? 'Show menu' : 'Hide menu'} aria-label={navHidden ? 'Show menu' : 'Hide menu'} onClick={onToggleNav}><Icon d={I.menu} /></button>
      <div className="tb-search">
        <Icon d={I.search} size={16} />
        <input placeholder="Search component, glb_id or type…" value={q} onChange={(e) => setQ(e.target.value)} />
        {results.length > 0 && (
          <div className="tb-results">
            {results.map((c) => (
              <button key={c.id} onClick={() => { trainingStore.setState({ inspectedComponentId: c.id }); setQ('') }}>
                <b>{c.glbId}</b> {CLASS_LABEL[c.cls]} <span>{c.id}</span>
              </button>
            ))}
          </div>
        )}
      </div>
      <div className="tb-right">
        <div className="tb-pill-wrap">
          <button className="tb-pill" onClick={() => setOpen(!open)}>Procedure based training <Icon d={I.down} size={15} /></button>
          {open && (
            <div className="tb-menu" onMouseLeave={() => setOpen(false)}>
              <button className="is-active" onClick={() => setOpen(false)}>Procedure based training</button>
              <button disabled title="Not available in this module">Free exploration (not available)</button>
            </div>
          )}
        </div>
        <div className="tb-user"><span className="tb-avatar">JR</span><div><b>John Reads</b><span>Administrator</span></div></div>
      </div>
    </header>
  )
}

// ------------------------------------------------------------------------------ training panel
const STATUS_LABEL: Record<string, string> = { LOADING: 'Loading', READY: 'Ready', RUNNING: 'Running', PAUSED: 'Paused', WAITING: 'Awaiting confirmation', STOPPED: 'Stopped', COMPLETE: 'Complete', FAULT: 'Fault', ERROR: 'Error' }

function Controls() {
  const status = useTraining((s) => s.status)
  const stage = useTraining((s) => s.engineer.stage)
  const voice = useTraining((s) => s.voice.status)
  const ts = useTraining((s) => s.timeScale)
  const running = status === 'RUNNING' || status === 'WAITING'
  return (
    <div className="tp-controls">
      <button className="btn btn-primary" disabled={status !== 'READY'} onClick={commands.start}>▶ Start</button>
      <button className="btn" disabled={!running} onClick={commands.pause}>❚❚ Pause</button>
      <button className="btn" disabled={status !== 'PAUSED' && voice !== 'blocked'} onClick={commands.resume}>⏵ Resume</button>
      <button className="btn btn-danger" disabled={!(running || status === 'PAUSED')} onClick={commands.stop}>■ Stop</button>
      <button className="btn" disabled={voice === 'idle' || voice === 'missing'} onClick={commands.replayVoice}>↻ Replay voice</button>
      <button className="btn" disabled={stage !== 'EXPLAINING' || status !== 'RUNNING'} title="Only the voice explanation may be skipped" onClick={commands.skip}>⏭ Skip instruction</button>
      <button className="btn" disabled={status === 'LOADING'} onClick={commands.reset}>⟲ Reset</button>
      <div className="tp-speed" title="Simulation speed">
        {[1, 2, 4].map((k) => <button key={k} className={ts === k ? 'is-on' : ''} onClick={() => commands.setTimeScale(k)}>{k}×</button>)}
      </div>
    </div>
  )
}

function Selection() {
  const sel = useTraining((s) => s.selection)
  const opts = useTraining((s) => s.tankOptions)
  const status = useTraining((s) => s.status)
  const locked = !(status === 'READY' || status === 'STOPPED' || status === 'COMPLETE' || status === 'FAULT' || status === 'ERROR')
  const manifolds = MANIFOLDS.filter((m) => m.fuel === sel.fuel)
  const label = (id: string) => getManager()?.label(id) ?? id
  const pick = (fuel: Fuel, manifoldId?: string, tankId?: string) => {
    const m = manifoldId ?? MANIFOLDS.find((x) => x.fuel === fuel)!.id
    const t = tankId && (opts[m] ?? []).includes(tankId) ? tankId : (opts[m] ?? [])[0]
    if (t) commands.select(fuel, m, t)
  }
  return (
    <div className="tp-sel">
      <label>Fuel<select disabled={locked} value={sel.fuel} onChange={(e) => pick(e.target.value as Fuel)}>
        {(['HFO', 'MGO'] as Fuel[]).map((f) => <option key={f} value={f}>{f} — {FUEL_INFO[f].name}</option>)}
      </select></label>
      <label>Manifold<select disabled={locked} value={sel.manifoldId} onChange={(e) => pick(sel.fuel, e.target.value)}>
        {manifolds.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
      </select></label>
      <label>Receiving tank<select disabled={locked} value={sel.tankId} onChange={(e) => pick(sel.fuel, sel.manifoldId, e.target.value)}>
        {(opts[sel.manifoldId] ?? []).map((t) => <option key={t} value={t}>{label(t)} · {t.replace('symbol-', '')}</option>)}
      </select></label>
    </div>
  )
}

function Row({ k, children }: { k: string; children: ReactNode }) { return <div className="kv"><span>{k}</span><div>{children}</div></div> }

function StatusPanel() {
  const s = useTraining((x) => x)
  const m = getManager()
  const step = s.steps[s.stepIndex]
  const task = step?.tasks[s.taskIndex]
  const comp = s.activeComponentId ? m?.comps.get(s.activeComponentId) : null
  const valve = s.activeComponentId ? s.valves[s.activeComponentId] : null
  const pct = m?.tankPercent() ?? 0
  const prog = progressOf(s)
  return (
    <div className="tp-status">
      <div className={`tp-badge st-${s.status.toLowerCase()}`}>{STATUS_LABEL[s.status]} · {s.phase}</div>
      <div className="tp-progress"><div style={{ width: `${(prog * 100).toFixed(1)}%` }} /><span>{(prog * 100).toFixed(0)}%</span></div>
      <Row k="Current component">{comp ? <><b>{comp.glbId}</b> {comp.manifest?.displayName ?? CLASS_LABEL[comp.cls]} <code>{comp.id}</code></> : '—'}</Row>
      <Row k="Current procedure">{step ? <>Step {step.number} — {step.title}<small>{step.pdfRef}{task ? ` · ${task.action.replace('_', ' ')}: ${task.reason}` : ''}</small></> : '—'}</Row>
      <Row k="Engineer status"><b>{s.engineer.stage}</b> — {s.engineer.note}{s.engineer.stage === 'WALKING' && <small>{s.engineer.distanceRemaining.toFixed(1)} m remaining · route {s.engineer.routeLength.toFixed(1)} m · min clearance {s.engineer.routeClearance?.toFixed(2) ?? '—'} m</small>}</Row>
      <Row k="Valve status">{valve ? <><Meter v={valve.opening} /> {(valve.opening * 100).toFixed(0)}% open{valve.session ? ' · hands on' : ''}{valve.verified ? ` · verified ${valve.verified}` : ''}<small>mechanism {valve.mechanismOpening === null ? 'not bound' : `${(valve.mechanismOpening * 100).toFixed(0)}%`}</small></> : '—'}</Row>
      <Row k="Voice status"><b>{s.voice.status}</b>{s.voice.voiceId ? ` · ${s.voice.voiceId}.mp3` : ''}{s.voice.duration > 0 && ` · ${s.voice.position.toFixed(1)}/${s.voice.duration.toFixed(1)} s`}
        {s.voice.message && <small className="warn">{s.voice.message}</small>}
        {s.voice.transcript && s.engineer.stage === 'EXPLAINING' && <small className="quote">“{s.voice.transcript}”</small>}
      </Row>
      <Row k="Transfer">{s.flow.supply} · {s.flow.rateM3h} m³/h · {s.flow.pressureKgfCm2.toFixed(2)} kgf/cm²
        <div className="tank-bar" title={`Placeholder volume ${SIM.process.visualTankVolumeM3} m³ (capacity not specified in PDF)`}>
          <div style={{ width: `${Math.min(100, pct)}%`, background: FUEL_INFO[s.selection.fuel].colour }} />
          <i style={{ left: `${SIM.process.toppingOffPercent}%` }} /><i className="hh" style={{ left: `${SIM.process.lahhPercent}%` }} />
        </div>
        <small>Tank {pct.toFixed(1)}% · received {s.flow.receivedM3.toFixed(1)} m³ (topping-off {SIM.process.toppingOffPercent}%, LAHH {SIM.process.lahhPercent}% — trainer values)</small>
        {s.flow.alarms.map((a, i) => <small key={i} className="alarm">⚠ {a}</small>)}
      </Row>
    </div>
  )
}

const Meter = ({ v }: { v: number }) => <span className="meter"><span style={{ width: `${v * 100}%` }} /></span>

function Timeline() {
  const steps = useTraining((s) => s.steps)
  const idx = useTraining((s) => s.stepIndex)
  const mark = (st: string) => (st === 'done' ? '✓' : st === 'failed' ? '✕' : st === 'skipped' ? '–' : st === 'active' ? '●' : '○')
  return (
    <ol className="timeline">
      {steps.map((s, i) => (
        <li key={s.id} className={`tl-${s.status}`}>
          <div className="tl-head"><span className="tl-mark">{mark(s.status)}</span><b>{s.number}</b> {s.title}<em>{s.phase}</em></div>
          {(i === idx || s.status === 'failed') && (
            <div className="tl-body">
              <p>{s.pdfText}</p>
              {s.note && <p className="note">{s.note}</p>}
              {s.tasks.length > 0 && (
                <ul>{s.tasks.map((t) => (
                  <li key={t.id} className={`task-${t.status}`} title={`${t.reason}\nBasis: ${t.basis}`}>
                    <span>{mark(t.status)}</span> {t.action.replace('_', ' ')} <code>{t.componentId.replace('symbol-', '')}</code> <i>{t.role.replace(/_/g, ' ').toLowerCase()}</i>
                    {t.result && <small>{t.result}</small>}
                  </li>
                ))}</ul>
              )}
            </div>
          )}
        </li>
      ))}
    </ol>
  )
}

function LogView() {
  const logs = useTraining((s) => s.log)
  return <div className="log">{logs.slice(-60).reverse().map((l, i) => <div key={i} className={`log-${l.level}`}><span>{l.t.toFixed(1)}s</span> {l.msg}</div>)}</div>
}

function ConfirmDialog() {
  const c = useTraining((s) => s.confirmation)
  const paused = useTraining((s) => s.status === 'PAUSED')
  const [checked, setChecked] = useState<Record<string, boolean>>({})
  useEffect(() => setChecked({}), [c?.key])
  if (!c || paused) return null
  const allChecked = (c.checklist ?? []).every((x) => checked[x])
  return (
    <div className="dlg-back">
      <div className="dlg" role="dialog" aria-modal="true" aria-labelledby="dlg-title">
        <div className="dlg-step">Safety confirmation · {c.stepId}</div>
        <h3 id="dlg-title">{c.title}</h3>
        <p>{c.message}</p>
        {c.details && <ul className="dlg-details">{c.details.map((d, i) => <li key={i} className={d.startsWith('⚠') ? 'err' : d.startsWith('△') ? 'warn' : ''}>{d}</li>)}</ul>}
        {c.checklist && (
          <div className="dlg-check">{c.checklist.map((x) => (
            <label key={x}><input type="checkbox" checked={!!checked[x]} onChange={(e) => setChecked({ ...checked, [x]: e.target.checked })} /> {x}</label>
          ))}</div>
        )}
        <div className="dlg-actions">
          {c.options.map((o) => (
            <button key={o.id} className={`btn btn-${o.kind}`} disabled={o.id !== 'abort' && !o.id.startsWith('override:') && !allChecked} onClick={() => commands.answer(o.id)}>{o.label}</button>
          ))}
        </div>
      </div>
    </div>
  )
}

function InspectCard() {
  const id = useTraining((s) => s.inspectedComponentId)
  const valves = useTraining((s) => s.valves)
  useTraining((s) => s.status) // re-render on status change (manual availability)
  const lineupSinks = useTraining((s) => s.flow.lineupSinks)
  const m = getManager()
  const c = id ? m?.comps.get(id) : null
  if (!c || !m) return null
  const v = valves[c.id]
  const pc = m.layout.components.get(c.id)
  const checks = m.layout.connections.filter((k) => k.componentId === c.id)
  const nodeLabel = (nid: string) => {
    if (nid.startsWith('openEnd@')) return `open pipe end (${nid.split('@')[1]})`
    if (nid.startsWith('tee@')) return 'tee on the drawn line'
    const n = m.topo.nodes.get(nid)
    if (n?.kind === 'junction') {
      // name the components behind the junction
      const beyond = (m.topo.adjacency.get(nid) ?? []).map((a) => a.other).filter((o) => m.comps.has(o) && o !== c.id)
      return beyond.length ? `junction → ${beyond.map((o) => `${m.comps.get(o)!.glbId} ${o}`).join(', ')}` : 'pipe junction'
    }
    const oc = m.comps.get(nid)
    return oc ? `${oc.glbId} ${nid}` : nid
  }
  const portRow = (role: string) => {
    const pl = pc?.ports.find((p) => p.role === role)
    if (!pl) return <span className="muted">—</span>
    const k = checks.find((x) => x.role === role && x.edgeId === pl.edgeId)
    const line = m.layout.pipes.find((p) => p.edgeId === pl.edgeId)
    return <span><span className="mono">{line?.lineNo || line?.pipeId}</span> ↔ {nodeLabel(pl.otherNodeId)} {k && <em className={`chk chk-${k.status.toLowerCase()}`}>{k.status}{k.gapMm !== null ? ` · ${k.gapMm.toFixed(1)} mm` : ''}{k.angleDeg !== null ? ` · ${k.angleDeg.toFixed(1)}°` : ''}{k.portBoreMm ? ` · bore Ø${k.portBoreMm}` : ''}</em>}{k?.joint && <div className="muted small">{k.joint}</div>}</span>
  }
  const isValve = c.cls === 'valve'
  const state = valveDisplayState(v)
  const av = isValve ? m.manualAvailability(c.id) : null
  const allOk = checks.length > 0 && checks.every((k) => k.status === 'OK')
  const roles = pc?.ports.map((p) => p.role) ?? []
  const hasInOut = roles.includes('inlet') || roles.includes('outlet')
  const spill = lineupSinks.filter((k) => k.kind !== 'tank')
  return (
    <div className="inspect">
      <button className="x" onClick={() => trainingStore.setState({ inspectedComponentId: null })}>×</button>
      <b>{c.glbId}</b> · {c.manifest?.displayName ?? CLASS_LABEL[c.cls]}
      <div className="mono">{c.id} · drawing name “{c.name}”</div>
      {pc && pc.scale !== 1 && <div className="muted small">Sized to the {SIM.layout.line.nominal} line: GLB scaled ×{pc.scale.toFixed(3)} {pc.ports.some((q) => q.spec?.boreR != null && Math.abs(q.spec.boreR - m.layout.line.boreR) < 1e-4)
        ? <> (measured port bore → line bore {(m.layout.line.boreR * 2000).toFixed(1)} mm)</>
        : <> (common valve size {SIM.layout.line.valveEnvelopeM} m; smaller bore joined to the line by reducers)</>}</div>}
      {isValve && (
        <div className="vctl">
          <div className="vctl-state">
            <span className={`vstate vs-${state.toLowerCase()}`}>{state}</span>
            {v && <span>{(v.opening * 100).toFixed(0)}% open · by {v.operatedBy}</span>}
            {v && <span className="muted">{v.mechanismOpening === null ? 'mechanism pose: not reported' : `mechanism pose ${(v.mechanismOpening * 100).toFixed(0)}%`}</span>}
          </div>
          <div className="vctl-btns">
            <button className="btn btn-primary" disabled={!av?.ok || state === 'TRANSITIONING' || (v?.opening ?? 0) >= 0.98} onClick={() => commands.manualValve(c.id, 'OPEN')}>Open valve</button>
            <button className="btn" disabled={!av?.ok || state === 'TRANSITIONING' || (v?.opening ?? 1) <= 0.02} onClick={() => commands.manualValve(c.id, 'CLOSED')}>Close valve</button>
          </div>
          {av && !av.ok && <div className="muted small">{av.reason}</div>}
          {av?.ok && <div className="muted small">Stroke {m.strokeSeconds(c.id).toFixed(1)} s · {c.manifest?.mechanism.kind === 'QUARTER_TURN_LEVER' ? 'quarter-turn lever (ball)' : c.manifest?.mechanism.kind === 'GEARBOX_BUTTERFLY' ? 'gearbox handwheel → disc 90°' : 'handwheel → rising stem / disc'}</div>}
        </div>
      )}
      <div className="conn">
        {hasInOut ? (<>
          <div><span className="k">Inlet</span>{portRow('inlet')}</div>
          <div><span className="k">Outlet</span>{portRow('outlet')}</div>
        </>) : pc?.ports.map((p, i) => <div key={i}><span className="k">{p.role}</span>{portRow(p.role)}</div>)}
        <div><span className="k">Validation</span>{checks.length === 0 ? <span className="muted">no connections</span> : allOk ? <em className="chk chk-ok">all {checks.length} port connection(s) OK</em> : <em className={`chk chk-${checks.some((k) => k.status === 'FAIL') ? 'fail' : 'unverified'}`}>{checks.filter((k) => k.status !== 'OK').map((k) => k.detail).join(' ')}</em>}</div>
        {pc && <div className="muted small">Inlet/outlet basis: {pc.flowBasis}</div>}
      </div>
      {isValve && spill.length > 0 && <div className="warn">Current lineup would also reach: {spill.map((k) => `${k.id} (${k.kind === 'vent' ? 'air vent' : 'open pipe end'})`).join(', ')}</div>}
      <div>Voice: {c.voiceId ? `${c.voiceId}.mp3` : 'no voice file (unknown)'}</div>
      {c.notes.map((n, i) => <div key={i} className="warn">{n}</div>)}
    </div>
  )
}

// ------------------------------------------------------------------------------ parameters tab
function Parameters() {
  const s = useTraining((x) => x)
  const m = getManager()
  if (!m) return null
  const counts = new Map<string, number>()
  for (const c of m.comps.values()) counts.set(c.glbId, (counts.get(c.glbId) ?? 0) + 1)
  return (
    <div className="params">
      <section>
        <h4>Approved lineup (derived from Diagram_json — {s.plan?.manifold.label} → {s.plan?.tankId})</h4>
        <table><thead><tr><th>#</th><th>Component</th><th>Type</th><th>Role</th><th>Action</th><th>State</th><th>Basis</th></tr></thead>
          <tbody>{s.plan?.items.map((i, n) => {
            const c = m.comps.get(i.componentId)!
            const v = s.valves[i.componentId]
            return <tr key={i.componentId}><td>{n + 1}</td><td className="mono">{i.componentId}</td><td>{c.glbId} {CLASS_LABEL[c.cls]}</td><td>{i.role.replace(/_/g, ' ')}</td><td>{i.action}</td><td>{v ? `${(v.opening * 100).toFixed(0)}%` : '—'}</td><td>{i.basis}</td></tr>
          })}</tbody></table>
        {s.plan?.issues.map((i, n) => <p key={n} className={i.severity === 'error' ? 'err' : 'warn'}>{i.severity.toUpperCase()}: {i.message}</p>)}
      </section>
      <section>
        <h4>Voice mapping (by glb_id — src/assets/Voices)</h4>
        <table><thead><tr><th>glb_id</th><th>Instances</th><th>Voice file</th><th>Transcript</th></tr></thead>
          <tbody>{[...counts.entries()].sort().map(([g, n]) => <tr key={g}><td>{g}</td><td>{n}</td><td>{VOICE_FILES[g] ? `${g}.mp3` : 'none (unknown)'}</td><td>{[...m.comps.values()].find((c) => c.glbId === g)?.manifest?.voiceTranscript ?? '—'}</td></tr>)}</tbody></table>
      </section>
      <section>
        <h4>Pipe ↔ component connection validation ({m.layout.connections.filter((k) => k.status === 'OK').length} OK · {m.layout.connections.filter((k) => k.status === 'FAIL').length} FAIL · {m.layout.connections.filter((k) => k.status === 'UNVERIFIED').length} unverified — tolerance 2 mm / 1.5°)</h4>
        <table><thead><tr><th>Component</th><th>glb</th><th>Port</th><th>Line</th><th>Connects to</th><th>Gap</th><th>Angle</th><th>Port bore</th><th>Pipe bore</th><th>Joint</th><th>Result</th></tr></thead>
          <tbody>{m.layout.connections.map((k, i) => <tr key={i}><td className="mono">{k.componentId}</td><td>{k.glbId}</td><td>{k.role}</td><td className="mono">{k.lineNo || k.edgeId}</td><td className="mono">{k.otherNodeId}</td><td>{k.gapMm === null ? '—' : `${k.gapMm.toFixed(1)} mm`}</td><td>{k.angleDeg === null ? '—' : `${k.angleDeg.toFixed(2)}°`}</td><td>{k.portBoreMm ? `Ø${k.portBoreMm}` : '—'}</td><td>{k.pipeBoreMm ? `Ø${k.pipeBoreMm}` : '—'}</td><td className="small">{k.joint ?? '—'}</td><td className={k.status === 'OK' ? '' : k.status === 'FAIL' ? 'err' : 'warn'}>{k.status}</td></tr>)}</tbody></table>
      </section>
      <section>
        <h4>Collision screening ({s.collision?.checkedPairs ?? 0} pairs)</h4>
        <p className="note">{s.collision?.disclaimer}</p>
        <ul>{s.collision?.findings.filter((f) => f.severity !== 'info').map((f, i) => <li key={i} className={f.severity === 'error' ? 'err' : 'warn'}>{f.detail}</li>)}</ul>
        {!s.collision?.findings.some((f) => f.severity === 'error') && <p>No collision errors. {s.collision?.findings.filter((f) => f.severity === 'info').length ?? 0} intentional contacts (short spools) exempted.</p>}
        <p>Navigation: {m.nav.stiles.length} crossover stiles · animation audit: planted-foot drift {(s.animationAudit.maxPlantedDriftM * 1000).toFixed(1)} mm, max reach error {(s.animationAudit.maxReachErrorM * 1000).toFixed(0)} mm</p>
      </section>
      <section>
        <h4>Drawing / data issues (reported, not changed)</h4>
        <ul>{s.topologyIssues.filter((i) => i.severity !== 'info').map((i, n) => <li key={n} className={i.severity === 'error' ? 'err' : 'warn'}>{i.message}</li>)}</ul>
        <h4>Layout adjustments (rendering only — diagram coordinates unchanged)</h4>
        <ul>{[...new Map(s.layoutAdjustments.map((a) => [a.kind + a.detail, a])).values()].slice(0, 12).map((a, n) => <li key={n}>{a.detail}</li>)}</ul>
      </section>
      <section>
        <h4>Assumptions (not in the supplied sources)</h4>
        <table><tbody>{ASSUMPTIONS.map((a) => <tr key={a.key}><td>{a.key}</td><td>{a.value}</td><td>{a.reason}</td></tr>)}</tbody></table>
      </section>
    </div>
  )
}

// ------------------------------------------------------------------------------ view angle
/** Horizontal view angle: type a number (degrees) → the camera turns there and stays (locked).
 *  0° = viewed from +Z, 90° = from +X, 180° = from −Z, 270° = from −X. Unlock → free 360° orbit. */
function ViewAngle() {
  const locked = useTraining((s) => s.viewAzimuth.deg)
  const preset = useTraining((s) => s.viewPreset.kind)
  const [text, setText] = useState('')
  // a standard view (or any outside change) shows its angle in the box
  useEffect(() => {
    if (locked === null) return
    setText((t) => { const v = Number(t); return t.trim() !== '' && Number.isFinite(v) && Math.round((((v % 360) + 360) % 360)) === Math.round(locked) ? t : String(Math.round(locked)) })
  }, [locked])
  // live: every change of the number (typing, ▲▼ arrows, arrow keys) turns the view at once
  const change = (t: string) => {
    setText(t)
    const v = Number(t.trim())
    if (t.trim() === '' || t.trim() === '-' || !Number.isFinite(v)) return
    commands.setViewAngle(((v % 360) + 360) % 360)
  }
  return (
    <>
    <div className="views" role="group" aria-label="Standard views">
      {([['TOP', 'Top view — whole plant from straight above'], ['FRONT', 'Front view — whole plant from +Z (0°)'], ['SIDE', 'Side view — whole plant from +X (90°)']] as const).map(([k, tip]) =>
        <button key={k} className={preset === k ? 'is-active' : ''} title={tip} onClick={() => commands.setViewPreset(k)}>{k}</button>)}
    </div>
    <div className={`angle ${locked !== null ? 'is-locked' : ''}`} title="Horizontal view angle. 0° = from +Z, 90° = from +X, 180° = from −Z, 270° = from −X. Zoom and pan stay free.">
      <span className="angle-lbl">ANGLE</span>
      <input type="number" inputMode="decimal" step={1} placeholder="0–360" value={text}
        onChange={(e) => change(e.target.value)} aria-label="View angle in degrees" />
      <span className="angle-deg">°</span>
      {locked !== null
        ? <button className="angle-lock" title="Unlock: free 360° rotation with the mouse" onClick={() => { setText(''); commands.setViewAngle(null) }}>🔒 {Math.round(locked)}° ✕</button>
        : <span className="angle-now" title="Current view angle">now <b id="cam-angle-now">—</b>°</span>}
    </div>
    </>
  )
}

// ------------------------------------------------------------------------------ app
type Tab = 'SIMULATION' | 'PARAMETERS' | 'DISMANTLE'

export default function TrainingApp() {
  const [manager, setManager] = useState<TrainingSequenceManager | null>(getManager())
  const [tab, setTab] = useState<Tab>('SIMULATION')
  const [navHidden, setNavHidden] = useState(() => localStorage.getItem('training.navHidden') === '1')
  const toggleNav = () => setNavHidden((h) => { localStorage.setItem('training.navHidden', h ? '0' : '1'); return !h })
  const [panelHidden, setPanelHidden] = useState(() => localStorage.getItem('training.panelHidden') === '1')
  const togglePanel = () => setPanelHidden((h) => { localStorage.setItem('training.panelHidden', h ? '0' : '1'); return !h })
  const [panel, setPanel] = useState<'status' | 'timeline' | 'log'>('status')
  const status = useTraining((s) => s.status)
  const loadMessage = useTraining((s) => s.loadMessage)
  const troubleshoot = useTraining((s) => s.troubleshoot)
  const follow = useTraining((s) => s.cameraFollow)
  const showDiagram = useTraining((s) => s.showDiagram)
  const active = useTraining((s) => s.activeComponentId)
  useEffect(() => {
    const off = onManagerReady(() => setManager(getManager()))
    initTraining().then((m) => setManager(m)).catch(() => undefined)
    return () => { off() }
  }, [])
  const comp = active ? manager?.comps.get(active) : null
  // browser full screen for the 3D view (Esc leaves)
  const [full, setFull] = useState(false)
  useEffect(() => {
    const on = () => setFull(!!document.fullscreenElement)
    document.addEventListener('fullscreenchange', on)
    return () => document.removeEventListener('fullscreenchange', on)
  }, [])
  const toggleFull = () => { if (document.fullscreenElement) void document.exitFullscreen(); else void document.documentElement.requestFullscreen?.() }
  const trouble = !manager || !(status === 'READY' || status === 'STOPPED' || status === 'COMPLETE' || status === 'FAULT')
  return (
    <div className={`app ${navHidden || full ? 'nav-hidden' : ''} ${full ? 'is-full' : ''}`}>
      {!navHidden && !full && <Sidebar onHide={toggleNav} />}
      <div className="main">
        {!full && <TopBar manager={manager} navHidden={navHidden} onToggleNav={toggleNav} />}
        <div className="card">
          <div className="card-head">
            <div className="tabs">
              {(['SIMULATION', 'PARAMETERS', 'DISMANTLE'] as Tab[]).map((t) => <button key={t} className={tab === t ? 'is-active' : ''} onClick={() => setTab(t)}>{t}</button>)}
            </div>
            <div className="card-tools">
              {tab === 'SIMULATION' && <ViewAngle />}
              <label className={`toggle ${trouble ? 'is-disabled' : ''}`} title="Start with an isolation valve left partly open — the engineer must find and close it">
                <span>TROUBLESHOOTE</span>
                <input type="checkbox" checked={troubleshoot} disabled={trouble} onChange={(e) => commands.setTroubleshoot(e.target.checked)} />
                <i />
              </label>
              <button className={`ib ib-dark ${follow ? 'is-on' : ''}`} title="Follow engineer / focus current component" onClick={() => commands.setCameraFollow(!follow)}><Icon d={I.target} /></button>
              <button className="ib" title="Overview" onClick={() => trainingStore.setState((s) => ({ viewRequest: s.viewRequest + 1 }))}><Icon d={I.expand} /></button>
              <button className={`ib ${showDiagram ? 'is-on' : ''}`} title="Show source drawing (Diagram_json trace image) on deck" onClick={commands.toggleDiagram}><Icon d={I.layers} /></button>
              <button className={`ib ${full ? 'is-on' : ''}`} title={full ? 'Exit full screen (Esc)' : 'Full screen 3D view'} onClick={toggleFull}><Icon d={full ? I.shrink : I.fullscreen} /></button>
            </div>
          </div>
          <div className="card-body">
            <div className={`viewport ${tab === 'SIMULATION' ? '' : 'is-hidden'} ${panelHidden ? 'panel-hidden' : ''}`}>
              {manager ? <PlantScene manager={manager} /> : <div className="loading">{loadMessage}</div>}
              <div id="scene-label" className="scene-tag scene-floating" style={{ display: 'none' }} />
              {manager && tab === 'SIMULATION' && (
                <>
                  <InspectCard />
                  {panelHidden ? (
                    <button className="tp-tab" title="Show training panel" aria-label="Show training panel" onClick={togglePanel}>
                      <Icon d={I.panel} size={16} /> <span>Training panel</span>
                      <em className={`st-${status.toLowerCase()}`}>{STATUS_LABEL[status]}</em>
                    </button>
                  ) : (
                  <aside className="tp">
                    <div className="tp-head">
                      <b>Training</b>
                      <button className="tp-hide" title="Hide training panel" aria-label="Hide training panel" onClick={togglePanel}><Icon d={I.hideRight} size={16} /></button>
                    </div>
                    <Selection />
                    <Controls />
                    <div className="tp-tabs">
                      {(['status', 'timeline', 'log'] as const).map((p) => <button key={p} className={panel === p ? 'is-active' : ''} onClick={() => setPanel(p)}>{p === 'status' ? 'Status' : p === 'timeline' ? 'Procedure timeline' : 'Event log'}</button>)}
                    </div>
                    <div className="tp-body">{panel === 'status' ? <StatusPanel /> : panel === 'timeline' ? <Timeline /> : <LogView />}</div>
                  </aside>
                  )}
                  <ConfirmDialog />
                </>
              )}
            </div>
            {tab === 'PARAMETERS' && <Parameters />}
            {tab === 'DISMANTLE' && <div className="placeholder-tab">Dismantling is not part of the bunkering procedure training module. No dismantling sequence is supplied in the documentation.</div>}
          </div>
        </div>
        {!full && <footer className="foot">
          <div className="crumb"><Icon d={I.home} size={16} /><Icon d={I.chev} size={14} /> Bunkering <Icon d={I.chev} size={14} /> Fuel Oil Bunkering System {comp && <><Icon d={I.chev} size={14} /> <b>{comp.manifest?.displayName ?? CLASS_LABEL[comp.cls]} {comp.id.replace('symbol-', '')}</b></>}</div>
          <button className="btn-outline" onClick={() => setTab('PARAMETERS')}>Overall parameters</button>
        </footer>}
      </div>
    </div>
  )
}

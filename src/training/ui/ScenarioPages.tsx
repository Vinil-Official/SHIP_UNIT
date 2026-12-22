/**
 * Parameter page (7 fuel-oil tank cards + H₂S monitor card) and the Scenario Troubleshooting page
 * (scenario cards, H₂S emergency panel, guided steps, live flowchart). Everything shown here is read
 * from the single training store; the buttons only call scenario commands — no UI state decides
 * progress.
 */
import type { ReactNode } from 'react'
import { useTraining, commands, getManager } from './TrainingUIController'
import { SIM } from '../config/simConfig'
import { FUEL_PROPS, H2S } from '../config/scenarioConfig'
import { tankParameters } from '../scenario/tankParams'
import { SCENARIO_CARDS } from '../scenario/H2SScenarioController'
import type { FlowNodeId, ScenarioStatus } from '../scenario/types'

const f1 = (v: number | null, d = 1) => (v === null || !Number.isFinite(v) ? '—' : v.toFixed(d))

// ------------------------------------------------------------------------------ parameter page
function Disp({ label, value, unit, tone, wide }: { label: string; value: string; unit: string; tone?: 'warn' | 'alarm' | null; wide?: boolean }) {
  return (
    <div className={`pv ${wide ? 'pv-wide' : ''}`}>
      <span className="pv-l">{label}</span>
      <span className={`pv-d ${tone ? `pv-${tone}` : ''}`}><b>{value}</b><i>{unit}</i></span>
    </div>
  )
}

function TankCard({ id }: { id: string }) {
  const vol = useTraining((s) => s.tankVolumes[id] ?? 0)
  const fuel = useTraining((s) => s.tankFuel[id] ?? null)
  const inlet = useTraining((s) => (s.flow.supply !== 'STOPPED' && s.plan?.tankId === id && s.flow.sinks.some((k) => k.id === id) ? s.flow.rateM3h : 0))
  const m = getManager()
  const cap = SIM.process.visualTankVolumeM3
  const p = tankParameters({ volumeM3: vol, capacityM3: cap, inletM3h: inlet, outletM3h: 0, fuel: fuel ? FUEL_PROPS[fuel] : null })
  const lvlTone = p.levelPct >= SIM.process.lahhPercent ? 'alarm' : p.levelPct >= SIM.process.toppingOffPercent ? 'warn' : null
  return (
    <article className="pcard tank-card" data-tank={id}>
      <header><b>{m?.label(id) ?? 'Tank'} · {id.replace('symbol-', '')}</b><span>{fuel ?? 'Empty'}{inlet > 0 ? ' · filling' : ''}</span></header>
      <div className="pv-grid">
        <Disp label="Fuel Level" value={f1(p.levelPct)} unit="%" tone={lvlTone} />
        <Disp label="Sounding" value={f1(p.soundingMm, 0)} unit="mm" />
        <Disp label="Ullage" value={f1(p.ullageMm, 0)} unit="mm" />
        <Disp label="Tank Capacity" value={f1(p.capacityM3)} unit="m³" />
        <Disp label="Current Fuel Volume" value={f1(p.volumeM3, 2)} unit="m³" />
        <Disp label="Fuel Temperature" value={f1(p.temperatureC)} unit="°C" />
        <Disp label="Fuel Density" value={f1(p.densityKgM3, 0)} unit="kg/m³" />
        <Disp label="Fuel Quantity" value={f1(p.quantityMt, 2)} unit="MT" />
        <Disp label="Inlet Flow" value={f1(p.inletM3h)} unit="m³/h" />
        <Disp label="Outlet Flow" value={f1(p.outletM3h)} unit="m³/h" />
        <Disp label="Available Capacity" value={f1(p.availableM3, 2)} unit="m³" wide tone={lvlTone} />
      </div>
    </article>
  )
}

function H2SCard({ big }: { big?: boolean }) {
  const g = useTraining((s) => s.gas)
  const emergency = g.alarm === 'EMERGENCY'
  const tone = (v: number, lim: number) => (v > lim ? 'alarm' : v > lim * 0.8 ? 'warn' : null)
  const part = (c: number) => (c < 1 ? ` (window ${(c * 100).toFixed(0)}% — incomplete)` : '')
  return (
    <article className={`pcard h2s-card ${emergency ? 'is-emergency' : g.ppm > H2S.stopPpm * 0.8 ? 'is-warn' : ''} ${big ? 'is-big' : ''}`}>
      <header><b>H₂S Gas Monitor</b><span>Bunkering area</span></header>
      <div className={`h2s-now ${emergency ? 'pv-alarm' : g.ppm > H2S.stopPpm * 0.8 ? 'pv-warn' : ''}`}>
        <b>{g.ppm.toFixed(1)}</b><i>ppm</i>
        <small>Current reading · stop above {H2S.stopPpm} ppm</small>
      </div>
      <div className="pv-grid">
        <Disp label={`${H2S.twaWindowH}-h TWA${part(g.twaCoverage)}`} value={g.twa.toFixed(2)} unit="ppm" tone={tone(g.twa, H2S.twaLimitPpm)} />
        <Disp label={`${H2S.stelWindowMin}-min STEL${part(g.stelCoverage)}`} value={g.stel.toFixed(2)} unit="ppm" tone={tone(g.stel, H2S.stelLimitPpm)} />
        <Disp label="Peak" value={g.peak.toFixed(1)} unit="ppm" tone={tone(g.peak, H2S.stopPpm)} />
        <Disp label="Sensor" value={g.sensor === 'HEALTHY' ? 'Healthy' : 'Fault'} unit="" tone={g.sensor === 'HEALTHY' ? null : 'alarm'} />
        <Disp label="Alarm" value={emergency ? 'EMERGENCY' : 'Normal'} unit="" tone={emergency ? 'alarm' : null} />
        <Disp label="Monitoring" value={g.monitoring === 'ACTIVE' ? 'Active' : 'Inactive'} unit="" tone={g.monitoring === 'ACTIVE' ? null : 'warn'} />
      </div>
      <p className="pnote">Limits: TWA {H2S.twaLimitPpm} ppm / {H2S.twaWindowH} h · STEL {H2S.stelLimitPpm} ppm / {H2S.stelWindowMin} min. Averages integrate the reading history over simulation time (×{H2S.simSecondsPerRealSecond}); {Math.round(g.simTimeS / 60)} min monitored.</p>
    </article>
  )
}

export function ParametersPage() {
  const ready = useTraining((s) => s.status !== 'LOADING')
  const m = getManager()
  if (!m || !ready) return <div className="placeholder-tab">Loading…</div>
  const tanks = [...m.comps.values()].filter((c) => c.cls === 'tank').map((c) => c.id)
  return (
    <div className="param-page">
      <div className="pgrid">
        {tanks.map((id) => <TankCard key={id} id={id} />)}
        <H2SCard />
      </div>
      <p className="pfoot">
        Sounding / ullage from the T001 tank interior geometry (horizontal cylinder with ellipsoidal heads), the same mapping the 3D level uses.
        Tank capacity {SIM.process.visualTankVolumeM3} m³ is a placeholder — the PDF gives no capacity. Fuel temperature / density are training assumptions
        (HFO {FUEL_PROPS.HFO.densityKgM3} kg/m³ at {FUEL_PROPS.HFO.temperatureC} °C, MGO {FUEL_PROPS.MGO.densityKgM3} kg/m³ at {FUEL_PROPS.MGO.temperatureC} °C).
        Outlet flow is 0: no tank outlet is modelled. Fuel level amber ≥ {SIM.process.toppingOffPercent}% (topping-off), red ≥ {SIM.process.lahhPercent}% (LAHH).
      </p>
    </div>
  )
}

// ------------------------------------------------------------------------------ scenario page
const STATUS_TXT: Record<ScenarioStatus, string> = {
  NOT_STARTED: 'Not Started', INITIALIZING: 'Initializing', IN_PROGRESS: 'In Progress', EMERGENCY_ACTIVE: 'Emergency Active',
  AWAITING_VERIFICATION: 'Awaiting Verification', AWAITING_AUTHORIZATION: 'Awaiting Authorization', COMPLETED: 'Completed', FAILED: 'Failed',
}

const NODE_TXT: Record<FlowNodeId, string> = {
  start: 'Start', init: 'Initialize bunkering', transfer: 'Bunkering in progress', monitor: 'H₂S monitoring active', release: 'H₂S release',
  dH2S: 'H₂S > 5 ppm?', alarm: 'Emergency alarm', stop: 'Stop bunkering', notify: 'Emergency notifications', personnel: 'Personnel to safe area',
  measure: 'Independent measurement', dSafe: 'Safe conditions verified?', auth: 'Restart authorization', dAuth: 'Authorized?',
  restart: 'Authorized manual restart', complete: 'Completed',
}
const LOOP: Partial<Record<FlowNodeId, string>> = { dH2S: 'No → keep monitoring', dSafe: 'No → shutdown kept, measure again', dAuth: 'No → restart stays locked' }

function Flowchart() {
  const nodes = useTraining((s) => s.scenario.nodes)
  const order = Object.keys(NODE_TXT) as FlowNodeId[]
  return (
    <div className="flow">
      {order.map((id, i) => {
        const n = nodes[id]
        const decision = id.startsWith('d')
        return (
          <div key={id} className="flow-row">
            {i > 0 && <div className={`flow-arrow ${n.state !== 'pending' ? 'is-lit' : ''}`}>{decision || !order[i - 1].startsWith('d') ? '' : 'Yes'}</div>}
            <div className={`flow-node st-${n.state} ${decision ? 'is-decision' : ''}`} data-node={id} title={n.note ?? ''}>
              <span>{NODE_TXT[id]}</span>
              {decision && n.branch && <em className={`br-${n.branch}`}>{n.branch === 'yes' ? 'Yes' : 'No'}</em>}
            </div>
            {decision && <div className={`flow-loop ${n.branch === 'no' ? 'is-on' : ''}`}>{LOOP[id]}</div>}
            {n.note && !decision && n.state !== 'pending' && <div className="flow-note">{n.note}</div>}
          </div>
        )
      })}
      <div className="flow-legend"><i className="st-pending" />Pending <i className="st-current" />Current <i className="st-done" />Done <i className="st-waiting" />Waiting <i className="st-alarm" />Emergency / failed</div>
    </div>
  )
}

function Btn({ onClick, children, tone, disabled, title }: { onClick: () => void; children: ReactNode; tone?: string; disabled?: boolean; title?: string }) {
  return <button className={`sbtn ${tone ? `sbtn-${tone}` : ''}`} disabled={disabled} title={title} onClick={onClick}>{children}</button>
}

export function EStopButton({ compact }: { compact?: boolean }) {
  const supply = useTraining((s) => s.flow.supply)
  const lock = useTraining((s) => s.scenario.status)
  const active = lock !== 'NOT_STARTED' && lock !== 'COMPLETED' && lock !== 'FAILED'
  return (
    <button className={`estop ${compact ? 'is-compact' : ''}`} disabled={!active} title={active ? 'Emergency stop: stop the fuel transfer now' : 'No scenario transfer is running'}
      onClick={() => commands.emergencyStop()}>
      <span>EMERGENCY STOP</span>{!compact && <small>{supply === 'STOPPED' ? 'Transfer stopped' : 'Stops the fuel transfer'}</small>}
    </button>
  )
}

export function EmergencyBanner({ onOpen }: { onOpen: () => void }) {
  const alarm = useTraining((s) => s.gas.alarm)
  const ppm = useTraining((s) => s.gas.ppm)
  const status = useTraining((s) => s.scenario.status)
  if (alarm !== 'EMERGENCY' && status !== 'EMERGENCY_ACTIVE') return null
  return (
    <div className="em-banner" role="alert">
      <b>H₂S EMERGENCY</b><span>{ppm.toFixed(1)} ppm · {STATUS_TXT[status]}</span>
      <button className="em-open" onClick={onOpen}>Open scenario</button>
      <EStopButton compact />
    </div>
  )
}

export function ScenarioPage() {
  const sc = useTraining((s) => s.scenario)
  const supply = useTraining((s) => s.flow.supply)
  const g = useTraining((s) => s.gas)
  const m = getManager()
  if (!m) return <div className="placeholder-tab">Loading…</div>
  const st = sc.status
  const started = st !== 'NOT_STARTED'
  const running = st !== 'NOT_STARTED' && st !== 'COMPLETED' && st !== 'FAILED'
  const card = SCENARIO_CARDS[0]
  const lastM = sc.measurements[sc.measurements.length - 1]
  return (
    <div className={`scen-page ${started ? '' : 'is-idle'}`}>
      <div className="scen-left">
        {SCENARIO_CARDS.map((c) => (
          <article key={c.id} className={`scard st-${st.toLowerCase()}`}>
            <header><b>{c.name}</b><span className={`spill sp-${st.toLowerCase()}`}>{STATUS_TXT[st]}</span></header>
            <dl>
              <dt>Category</dt><dd>{c.category}</dd>
              <dt>Trigger</dt><dd>{c.trigger}</dd>
              <dt>Corrective action</dt><dd>{c.correctiveAction}</dd>
              <dt>Restart policy</dt><dd>{c.restartPolicy}</dd>
            </dl>
            <div className="scard-btns">
              <Btn tone="primary" disabled={running} onClick={() => commands.scenarioSimulate()} title={running ? 'Already running' : 'Start a normal bunkering operation, then inject the H₂S release'}>Simulate</Btn>
              <Btn disabled={st === 'NOT_STARTED'} onClick={() => commands.scenarioReset()} title="Reset the scenario (separate from acknowledging the alarm)">Reset scenario</Btn>
            </div>
          </article>
        ))}

        {started && <>
        <H2SCard big />

        <div className="scen-ctl">
          <EStopButton />
          <div className="scen-locks">
            <span className={`lockpill ${sc.restartLocked ? 'is-locked' : ''}`}>Restart: {sc.restartLocked ? 'Locked' : st === 'COMPLETED' ? 'Done' : 'Unlocked'}</span>
            {sc.restartLockReason && <small>{sc.restartLockReason}</small>}
            <span className="lockpill">Transfer: {supply === 'STOPPED' ? 'Stopped' : supply === 'INITIAL' ? 'Initial rate' : 'Normal rate'}</span>
            <span className="lockpill">Personnel: {sc.personnel === 'SAFE' ? 'Safe area' : sc.personnel === 'EVACUATING' ? 'Moving to safe area' : 'In area'}</span>
            <span className="lockpill">Authorization: {sc.authorization.toLowerCase()}</span>
          </div>
          <Btn disabled={g.alarm !== 'EMERGENCY' || sc.alarmSilenced} onClick={() => commands.silenceAlarm()} title="Silences the horn only — the alarm stays active until safe conditions are verified">{sc.alarmSilenced ? 'Horn silenced' : 'Silence horn'}</Btn>
        </div>

        {sc.guidance && (
          <section className="guide">
            <h4>{card.name} — {sc.guidance.step}</h4>
            <div className="guide-grid">
              <span>Action</span><p>{sc.guidance.action}</p>
              <span>Control</span><p><b>{sc.guidance.control}</b></p>
              <span>Expected result</span><p>{sc.guidance.expected}</p>
              <span>Validation</span><p>{sc.guidance.validation}</p>
              <span>Next step</span><p>{sc.guidance.next}</p>
            </div>
            {sc.feedback && <p className={`guide-fb fb-${sc.feedback.level}`}>{sc.feedback.text}</p>}
            <div className="guide-btns">
              <Btn tone="danger" disabled={!running} onClick={() => commands.emergencyStop()}>1 · Stop bunkering</Btn>
              <Btn disabled={!running} onClick={() => commands.activateNotifications()}>2 · Activate notifications</Btn>
              <Btn disabled={!running} onClick={() => commands.evacuatePersonnel()}>3 · Personnel to safe area</Btn>
              <Btn disabled={!running} onClick={() => commands.requestMeasurement()}>4 · Request independent measurement</Btn>
              <Btn disabled={!running} onClick={() => commands.requestAuthorization()}>5 · Request restart authorization</Btn>
              <Btn tone="primary" disabled={!running} onClick={() => commands.manualRestart()}>6 · Manual restart</Btn>
            </div>
          </section>
        )}

        {sc.measurements.length > 0 && (
          <section className="reports">
            <h4>Independent measurement reports</h4>
            <table><thead><tr><th>#</th><th>By</th><th>Reading</th><th>Verdict</th></tr></thead>
              <tbody>{sc.measurements.map((r) => <tr key={r.id}><td>{r.id}</td><td>{r.by}</td><td>{r.ppm === null ? 'measuring…' : `${r.ppm.toFixed(1)} ppm`}</td>
                <td className={r.verdict === 'SAFE' ? 'ok' : r.verdict === 'UNSAFE' ? 'err' : ''}>{r.verdict}</td></tr>)}</tbody></table>
            {lastM?.verdict === 'UNSAFE' && <p className="err">Not safe — shutdown maintained. A falling sensor reading alone is not proof of safe conditions.</p>}
          </section>
        )}
        {sc.notifications && <section className="reports"><h4>Notifications {sc.notifications.acknowledged ? '(acknowledged)' : '(sending…)'}</h4><p>{sc.notifications.recipients.join(' · ')}</p></section>}

        <section className="reports">
          <h4>Scenario events</h4>
          <ol className="sevents">{[...sc.events].reverse().slice(0, 30).map((e, i) => <li key={i} className={e.level}><code>{e.t.toFixed(1)} s</code> {e.text}</li>)}</ol>
        </section>
        <p className="pfoot">Training example: the release readings ({H2S.releaseProfile.map((p) => p.ppm).join(' → ')} ppm), the decay after the stop, the measurement clearance (&lt; {H2S.clearancePpm} ppm), the notification recipients and the muster point are configurable simulation values — not a gas-dispersion model and not vessel data.</p>
        </>}
      </div>
      {started && <aside className="scen-right">
        <h4>Live flow</h4>
        <Flowchart />
      </aside>}
    </div>
  )
}

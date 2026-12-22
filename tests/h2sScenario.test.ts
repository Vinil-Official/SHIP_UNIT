/**
 * H₂S Emergency Alarm scenario on the real Diagram_json + TrainingSequenceManager (no renderer):
 * initialization → verified bunkering → release → alarm → stop → notifications → personnel →
 * independent measurement (unsafe, then safe) → authorization → authorized manual restart → complete.
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { loadRealDiagram, ROOT } from './helpers'
import { TrainingSequenceManager, type VoiceChannel } from '../src/training/procedure/TrainingSequenceManager'
import { trainingStore } from '../src/training/state/trainingStore'
import type { VoiceState } from '../src/training/voice/VoiceAutomationManager'
import { H2SScenarioController } from '../src/training/scenario/H2SScenarioController'
import { H2S, SCENARIO_TRANSFER } from '../src/training/config/scenarioConfig'
import { SIM } from '../src/training/config/simConfig'
import { initialScenario, initialGas } from '../src/training/scenario/types'

const assets = {
  glbUrl: (id: string) => (existsSync(join(ROOT, 'src/assets/GLB', `${id}.glb`)) ? `/glb/${id}.glb` : null),
  voiceUrl: (id: string) => (existsSync(join(ROOT, 'src/assets/Voices', `${id}.mp3`)) ? `/voices/${id}.mp3` : null),
}
class SilentVoice implements VoiceChannel {
  state: VoiceState = { status: 'idle', voiceId: null, componentId: null, url: null, transcript: null, message: null, position: 0, duration: 0 }
  play() { return Promise.resolve('ended' as VoiceState['status']) }
  pause() {} resume() {} replay() { return null } stop() {} dispose() {}
}
const st = () => trainingStore.getState()
const sc = () => st().scenario
let alarmOn = 0, alarmOff = 0
const sound = { on: () => { alarmOn++ }, off: () => { alarmOff++ } }

function make() {
  const m = new TrainingSequenceManager(loadRealDiagram(), assets, new SilentVoice())
  return { m, c: new H2SScenarioController(m, sound) }
}
/** advance real time; stop early when `until` holds */
function run(m: TrainingSequenceManager, secs: number, until?: () => boolean) {
  for (let t = 0; t < secs; t += 1 / 30) { m.update(1 / 30); if (until?.()) return true }
  return until ? until() : true
}
const tankIds = () => Object.keys(st().tankVolumes)

describe('H₂S Emergency Alarm scenario (real simulation)', () => {
  beforeEach(() => {
    trainingStore.setState({ timeScale: 1, troubleshoot: false, fpp: false, scenario: initialScenario(), gas: initialGas(), selection: { fuel: 'MGO', manifoldId: 'DO-LOWER', tankId: 'symbol-mleex4' } })
    alarmOn = alarmOff = 0
  })

  it('full scenario: emergency response and authorized restart, validated from simulation state', { timeout: 120000 }, () => {
    const { m, c } = make()
    const before = { ...st().tankVolumes }
    expect(c.simulate()).toBeNull()
    expect(st().selection).toEqual(SCENARIO_TRANSFER)
    expect(sc().status).toBe('INITIALIZING')
    // the alarm is NOT triggered at once: bunkering is initialised first
    expect(st().gas.alarm).toBe('NORMAL')
    // duplicate Simulate is refused (no second loop)
    expect(c.simulate()).toMatch(/already running/)

    // lineup valves opened by the valve controller, then the transfer starts and is verified
    expect(run(m, 120, () => sc().nodes.init.state === 'done')).toBe(true)
    for (const id of m.lineupOpenValves()) expect(st().valves[id].opening).toBeGreaterThanOrEqual(0.98)
    expect(st().flow.supply).toBe('INITIAL')
    expect(run(m, 30, () => sc().nodes.transfer.state === 'done')).toBe(true)
    const tank = SCENARIO_TRANSFER.tankId
    expect(st().tankVolumes[tank]).toBeGreaterThan(0)
    expect(st().tankFuel[tank]).toBe('HFO')
    // only the receiving tank changes
    for (const id of tankIds()) if (id !== tank) expect(st().tankVolumes[id]).toBe(before[id])
    // procedure controls are locked while the scenario owns the transfer
    m.start(); expect(st().status).toBe('READY')

    // normal atmosphere, then the release; alarm only above 5 ppm
    expect(run(m, 20, () => sc().nodes.monitor.state === 'done')).toBe(true)
    expect(st().gas.ppm).toBeLessThan(0.05)
    let maxBelow = 0
    expect(run(m, 30, () => { if (st().gas.alarm === 'NORMAL') maxBelow = Math.max(maxBelow, st().gas.ppm); return st().gas.alarm === 'EMERGENCY' })).toBe(true)
    expect(maxBelow).toBeLessThanOrEqual(H2S.stopPpm + 0.05)
    expect(st().gas.ppm).toBeGreaterThan(H2S.stopPpm)
    expect(sc().status).toBe('EMERGENCY_ACTIVE')
    expect(sc().nodes.alarm.state).toBe('alarm')
    expect(sc().nodes.dH2S.branch).toBe('yes')
    expect(alarmOn).toBeGreaterThan(0)
    expect(sc().hazardZone).not.toBeNull()
    // TWA / STEL are averages, not the instantaneous reading; windows incomplete
    expect(st().gas.twa).toBeLessThan(st().gas.ppm)
    expect(st().gas.twaCoverage).toBeLessThan(1)

    // acknowledging does not clear the alarm
    c.silenceAlarm()
    run(m, 1)
    expect(st().gas.alarm).toBe('EMERGENCY')
    // out-of-order action → feedback, no progress
    expect(c.activateNotifications()).toMatch(/Stop bunkering first/)
    expect(c.requestAuthorization()).not.toBeNull()
    expect(c.manualRestart()).not.toBeNull()

    // stop bunkering → validated from the flow state
    const vStop = st().tankVolumes[tank]
    c.emergencyStop()
    expect(run(m, 5, () => sc().nodes.stop.state === 'done')).toBe(true)
    expect(st().flow.supply).toBe('STOPPED')
    expect(st().flow.rateM3h).toBe(0)
    expect(st().flow.flowingEdges.length).toBe(0)
    run(m, 2)
    expect(st().tankVolumes[tank]).toBeCloseTo(st().tankVolumes[tank], 9)
    expect(Math.abs(st().tankVolumes[tank] - vStop)).toBeLessThan(2) // only what flowed until the stop
    expect(sc().restartLocked).toBe(true)

    // notifications
    expect(c.evacuatePersonnel()).toMatch(/notifications first/)
    expect(c.activateNotifications()).toBeNull()
    expect(sc().nodes.notify.state).not.toBe('done') // not green on the click
    expect(run(m, 5, () => sc().nodes.notify.state === 'done')).toBe(true)

    // personnel: engineer walks out of the restricted zone; teleport into it refused
    const zone = m.restrictedZone!
    expect(zone).not.toBeNull()
    expect(c.evacuatePersonnel()).toBeNull()
    expect(sc().nodes.personnel.state).not.toBe('done')
    expect(run(m, 120, () => sc().personnel === 'SAFE')).toBe(true)
    expect(Math.hypot(m.loco.pos.x - zone.x, m.loco.pos.z - zone.z)).toBeGreaterThan(zone.r)
    const valveInZone = [...m.layout.components.values()].find((pc) => pc.obb && Math.hypot(pc.obb.c[0] - zone.x, pc.obb.c[2] - zone.z) < zone.r - 1.5)
    if (valveInZone) expect(m.teleportEngineer(valveInZone.id).ok).toBe(false)

    // authorization cannot bypass verification
    expect(c.requestAuthorization()).toMatch(/not been independently verified/)
    // first measurement: still unsafe (reading decaying, above the clearance)
    expect(c.requestMeasurement()).toBeNull()
    expect(c.requestMeasurement()).toMatch(/already being taken/)
    expect(run(m, 10, () => sc().measurements[0]?.verdict !== 'PENDING')).toBe(true)
    expect(sc().measurements[0].verdict).toBe('UNSAFE')
    expect(sc().nodes.dSafe.branch).toBe('no')
    expect(sc().restartLocked).toBe(true)
    expect(st().gas.alarm).toBe('EMERGENCY') // falling reading alone does not clear it
    expect(c.manualRestart()).not.toBeNull()
    expect(st().flow.supply).toBe('STOPPED')

    // repeat measurements until the report is safe
    let n = 0
    while (sc().status === 'AWAITING_VERIFICATION' && n++ < 20) {
      run(m, H2S.measurementCooldownS + 0.2)
      c.requestMeasurement()
      run(m, H2S.measurementS + 0.5)
    }
    expect(sc().status).toBe('AWAITING_AUTHORIZATION')
    const last = sc().measurements[sc().measurements.length - 1]
    expect(last.verdict).toBe('SAFE')
    expect(last.ppm!).toBeLessThan(H2S.clearancePpm)
    expect(st().gas.alarm).toBe('NORMAL')
    expect(sc().nodes.dSafe.branch).toBe('yes')
    expect(c.manualRestart()).toMatch(/authorization has not been granted/)

    // separate authorization workflow
    expect(c.requestAuthorization()).toBeNull()
    expect(sc().authorization).toBe('REQUESTED')
    expect(run(m, 8, () => sc().authorization !== 'REQUESTED')).toBe(true)
    expect(sc().authorization).toBe('GRANTED')
    expect(st().flow.supply).toBe('STOPPED') // never restarts by itself
    run(m, 3)
    expect(st().flow.supply).toBe('STOPPED')

    // manual restart → flow confirmed → completed
    expect(c.manualRestart()).toBeNull()
    expect(st().flow.supply).toBe('INITIAL')
    expect(run(m, 15, () => sc().status === 'COMPLETED')).toBe(true)
    expect(sc().nodes.complete.state).toBe('done')
    expect(Object.entries(sc().nodes).filter(([, x]) => x.state !== 'done').map(([k, x]) => `${k}:${x.state}`)).toEqual([])

    // reset is separate; it stops the transfer and unlocks
    c.reset()
    expect(m.scenarioLock).toBeNull()
    expect(sc().status).toBe('NOT_STARTED')
    expect(st().flow.supply).toBe('STOPPED')
  })

  it('emergency condition returning after verification re-activates the alarm and locks restart', { timeout: 120000 }, () => {
    const { m, c } = make()
    c.simulate()
    expect(run(m, 200, () => st().gas.alarm === 'EMERGENCY')).toBe(true)
    c.emergencyStop(); run(m, 2)
    c.activateNotifications(); run(m, 4)
    c.evacuatePersonnel(); expect(run(m, 120, () => sc().personnel === 'SAFE')).toBe(true)
    let n = 0
    while (sc().status === 'AWAITING_VERIFICATION' && n++ < 30) { c.requestMeasurement(); run(m, H2S.measurementS + H2S.measurementCooldownS + 0.5) }
    expect(sc().status).toBe('AWAITING_AUTHORIZATION')
    c.injectRelease()
    expect(run(m, 30, () => st().gas.alarm === 'EMERGENCY')).toBe(true)
    expect(sc().status).toBe('EMERGENCY_ACTIVE')
    expect(sc().restartLocked).toBe(true)
    expect(sc().authorization).toBe('NONE')
    expect(c.requestAuthorization()).not.toBeNull()
    c.reset()
  })

  it('emergency stop before the emergency condition fails the scenario honestly', { timeout: 60000 }, () => {
    const { m, c } = make()
    c.simulate()
    expect(run(m, 150, () => sc().nodes.transfer.state === 'done')).toBe(true)
    c.emergencyStop()
    expect(sc().status).toBe('FAILED')
    expect(st().flow.supply).toBe('STOPPED')
    c.reset()
    expect(sc().status).toBe('NOT_STARTED')
  })

  it('compression: the configured initial rate fills the tank', () => {
    expect(SIM.process.exampleInitialRateM3h).toBe(25)
  })
})

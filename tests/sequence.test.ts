import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { loadRealDiagram, ROOT } from './helpers'
import { TrainingSequenceManager, type VoiceChannel } from '../src/training/procedure/TrainingSequenceManager'
import { trainingStore } from '../src/training/state/trainingStore'
import type { VoiceRequest, VoiceState } from '../src/training/voice/VoiceAutomationManager'
import { SIM } from '../src/training/config/simConfig'

/** Resolves only files that exist on disk (same rule as assetUrls.ts). */
const assets = {
  glbUrl: (id: string) => (existsSync(join(ROOT, 'src/assets/GLB', `${id}.glb`)) ? `/glb/${id}.glb` : null),
  voiceUrl: (id: string) => (existsSync(join(ROOT, 'src/assets/Voices', `${id}.mp3`)) ? `/voices/${id}.mp3` : null),
}

/** Voice stub: records requests; a voice plays for 8 simulated seconds (like the real files). */
class FakeVoice implements VoiceChannel {
  played: VoiceRequest[] = []
  private left = 0
  tick(dt: number) { if (this.state.status === 'playing' && (this.left -= dt) <= 0) this.set({ status: 'ended' }) }
  state: VoiceState = { status: 'idle', voiceId: null, componentId: null, url: null, transcript: null, message: null, position: 0, duration: 0 }
  private set(p: Partial<VoiceState>) { this.state = { ...this.state, ...p }; TrainingSequenceManager.voiceToStore(this.state) }
  play(req: VoiceRequest) {
    this.played.push(req)
    if (!req.url) this.set({ status: 'missing', voiceId: req.voiceId, componentId: req.componentId })
    else { this.left = 8; this.set({ status: 'playing', voiceId: req.voiceId, componentId: req.componentId, url: req.url }) }
    return Promise.resolve(this.state.status)
  }
  pause() {}
  resume() {}
  replay() { return null }
  stop() {}
  dispose() {}
}

let activeVoice: FakeVoice | null = null
function run(m: TrainingSequenceManager, opts: { answer?: (id: string, options: string[]) => string; maxSeconds?: number } = {}) {
  const st = () => trainingStore.getState()
  let t = 0
  const answered: string[] = []
  while (t < (opts.maxSeconds ?? 4000)) {
    const s = st()
    if (s.status === 'COMPLETE' || s.status === 'FAULT' || s.status === 'ERROR') break
    if (s.confirmation) {
      const ids = s.confirmation.options.map((o) => o.id)
      const a = opts.answer?.(s.confirmation.stepId, ids) ?? 'confirm'
      answered.push(`${s.confirmation.stepId}:${a}`)
      m.answer(a)
      continue
    }
    m.update(1 / 30)
    activeVoice?.tick((1 / 30) * s.timeScale)
    t += (1 / 30) * s.timeScale
  }
  return { answered, t }
}

describe('TrainingSequenceManager — full procedure on the real Diagram_json', () => {
  let voice: FakeVoice
  beforeEach(() => {
    voice = new FakeVoice()
    activeVoice = voice
    trainingStore.setState({ troubleshoot: false, timeScale: 4, selection: { fuel: 'MGO', manifoldId: 'DO-LOWER', tankId: 'symbol-mleex4' } })
  })

  it('MGO DO-LOWER → mleex4 runs S01–S13 to COMPLETE with real valve operation, voices and flow', { timeout: 60000 }, () => {
    const m = new TrainingSequenceManager(loadRealDiagram(), assets, voice)
    expect(trainingStore.getState().status).toBe('READY')
    m.start()
    const r = run(m)
    const s = trainingStore.getState()
    const errors = s.log.filter((l) => l.level === 'error').map((l) => l.msg)
    expect(errors, errors.join('\n')).toEqual([])
    expect(s.status).toBe('COMPLETE')
    // every step done or (INFO) skipped
    for (const st of s.steps) expect(['done', 'skipped'], `${st.id} ${st.status}`).toContain(st.status)
    // lineup approved before any valve was operated
    expect(r.answered[0]).toBe('S01:confirm')
    // opened valves end CLOSED again (S11 reverse isolation, training assumption) and were operated by the engineer
    const opened = s.plan!.items.filter((i) => i.action === 'OPEN').map((i) => i.componentId)
    expect(opened.length).toBeGreaterThan(0)
    for (const id of opened) {
      expect(s.valves[id].operatedBy).toBe('engineer')
      expect(s.valves[id].opening).toBeLessThanOrEqual(0.02)
    }
    // tank received fuel to the target
    const pct = (s.tankVolumes['symbol-mleex4'] / SIM.process.visualTankVolumeM3) * 100
    expect(pct).toBeGreaterThanOrEqual(SIM.process.targetPercent)
    expect(pct).toBeLessThan(SIM.process.lahhPercent)
    // voices: each played voice matches the component's glb_id
    expect(voice.played.length).toBeGreaterThan(0)
    for (const p of voice.played) {
      const c = m.comps.get(p.componentId)!
      expect(p.voiceId === null || p.voiceId === c.glbId).toBe(true)
    }
  })

  it('troubleshoot: a valve left partly open is found, confirmed and closed', { timeout: 60000 }, () => {
    trainingStore.setState({ troubleshoot: true })
    const m = new TrainingSequenceManager(loadRealDiagram(), assets, voice)
    const troubled = Object.values(trainingStore.getState().valves).find((v) => v.operatedBy === 'troubleshoot')
    expect(troubled).toBeTruthy()
    m.start()
    const r = run(m, { answer: (_s, ids) => (ids.includes('abort') ? 'abort' : 'confirm') })
    expect(r.answered.some((a) => a.endsWith(':abort'))).toBe(true)
    expect(trainingStore.getState().status).toBe('FAULT')
    expect(trainingStore.getState().valves[troubled!.id].opening).toBeCloseTo(0.35)
  })

  it('troubleshoot with the trainee closing the found-open valve completes', { timeout: 60000 }, () => {
    trainingStore.setState({ troubleshoot: true })
    const m = new TrainingSequenceManager(loadRealDiagram(), assets, voice)
    const troubled = Object.values(trainingStore.getState().valves).find((v) => v.operatedBy === 'troubleshoot')!.id
    m.start()
    run(m, { answer: (_s, ids) => (ids.includes('close') ? 'close' : 'confirm') })
    const s = trainingStore.getState()
    expect(s.status).toBe('COMPLETE')
    expect(s.valves[troubled].opening).toBeLessThanOrEqual(0.02)
    expect(s.valves[troubled].operatedBy).toBe('engineer')
  })

  it('HFO lineup cannot run without acknowledging the unidentified inline item', { timeout: 60000 }, () => {
    trainingStore.setState({ selection: { fuel: 'HFO', manifoldId: 'FO-UPPER', tankId: 'symbol-gr7c9x' } })
    const m = new TrainingSequenceManager(loadRealDiagram(), assets, voice)
    m.start()
    let sawOverride = false
    run(m, { answer: (_s, ids) => { const o = ids.find((i) => i.startsWith('override:')); if (o) { sawOverride = true; return o } return 'confirm' }, maxSeconds: 3000 })
    expect(sawOverride).toBe(true)
    const s = trainingStore.getState()
    expect(s.overrides.map((o) => o.componentId)).toContain('symbol-4fta4f')
    const errors = s.log.filter((l) => l.level === 'error' && !l.msg.startsWith('Lineup:')).map((l) => l.msg)
    expect(errors, errors.join('\n')).toEqual([])
    expect(s.status).toBe('COMPLETE')
  })

  it('Stop interrupts safely and Skip is refused outside explanations', { timeout: 60000 }, () => {
    const m = new TrainingSequenceManager(loadRealDiagram(), assets, voice)
    m.start()
    m.skip()
    expect(trainingStore.getState().log.some((l) => l.msg.startsWith('Skip is not permitted'))).toBe(true)
    run(m, { maxSeconds: 20 })
    m.stop()
    const s = trainingStore.getState()
    expect(s.status).toBe('STOPPED')
    expect(Object.values(s.valves).every((v) => v.session === null)).toBe(true)
    expect(s.flow.supply).toBe('STOPPED')
  })
})

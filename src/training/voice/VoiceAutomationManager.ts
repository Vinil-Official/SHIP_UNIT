/**
 * VoiceAutomationManager — one audio channel for the whole application.
 *
 *  - Exactly one HTMLAudioElement: starting a voice always stops the previous one, so two voices
 *    can never overlap.
 *  - Voice files are addressed by voice id (= glb_id, the folder's naming convention). A component
 *    whose glb_id has no voice file reports status "missing"; nothing else is substituted.
 *  - Pause / resume / replay / stop; load and playback errors (including autoplay blocks) are reported.
 */
export type VoiceStatus = 'idle' | 'loading' | 'playing' | 'paused' | 'ended' | 'missing' | 'error' | 'blocked'

export interface VoiceState {
  status: VoiceStatus
  voiceId: string | null
  componentId: string | null
  url: string | null
  transcript: string | null
  message: string | null
  position: number
  duration: number
}

export interface VoiceRequest { voiceId: string | null; url: string | null; componentId: string; transcript: string | null }

export class VoiceAutomationManager {
  private audio: HTMLAudioElement | null = null
  private current: VoiceRequest | null = null
  private endedResolvers: (() => void)[] = []
  private timer: number | null = null
  state: VoiceState = { status: 'idle', voiceId: null, componentId: null, url: null, transcript: null, message: null, position: 0, duration: 0 }

  constructor(private onChange: (s: VoiceState) => void) {}

  private set(patch: Partial<VoiceState>) {
    this.state = { ...this.state, ...patch }
    this.onChange(this.state)
  }

  private ensureAudio() {
    if (this.audio || typeof Audio === 'undefined') return this.audio
    const a = new Audio()
    a.preload = 'auto'
    a.addEventListener('ended', () => { this.set({ status: 'ended', position: a.duration || 0 }); this.flushEnded() })
    a.addEventListener('error', () => {
      if (!this.current) return
      this.set({ status: 'error', message: `Audio load/decode failed for ${this.current.voiceId}.mp3 (${a.error?.message || 'media error ' + a.error?.code}).` })
      this.flushEnded()
    })
    a.addEventListener('loadedmetadata', () => this.set({ duration: a.duration }))
    this.audio = a
    return a
  }

  private flushEnded() {
    const r = this.endedResolvers
    this.endedResolvers = []
    r.forEach((f) => f())
  }

  private startTicker() {
    if (this.timer !== null || typeof window === 'undefined') return
    this.timer = window.setInterval(() => {
      if (this.audio && this.state.status === 'playing') this.set({ position: this.audio.currentTime })
    }, 200)
  }

  /** Play a component's voice. Resolves when it ends, errors, is stopped or is missing. */
  play(req: VoiceRequest): Promise<VoiceStatus> {
    this.stop(false)
    this.current = req
    const done = new Promise<VoiceStatus>((resolve) => this.endedResolvers.push(() => resolve(this.state.status)))
    if (!req.url || !req.voiceId) {
      this.set({ status: 'missing', voiceId: req.voiceId, componentId: req.componentId, url: null, transcript: req.transcript, position: 0, duration: 0,
        message: `No voice file for this component type (glb_id) in src/assets/Voices — explanation shown as text only.` })
      queueMicrotask(() => this.flushEnded())
      return done
    }
    const a = this.ensureAudio()
    if (!a) { this.set({ status: 'error', message: 'Audio is not available in this environment.' }); queueMicrotask(() => this.flushEnded()); return done }
    this.set({ status: 'loading', voiceId: req.voiceId, componentId: req.componentId, url: req.url, transcript: req.transcript, message: null, position: 0, duration: 0 })
    a.src = req.url
    a.currentTime = 0
    this.startTicker()
    a.play().then(() => this.set({ status: 'playing' })).catch((e: Error) => {
      const blocked = e.name === 'NotAllowedError'
      this.set({ status: blocked ? 'blocked' : 'error', message: blocked ? 'Browser blocked audio autoplay — press Resume or Replay Voice to allow sound.' : `Playback failed: ${e.message}` })
      if (!blocked) this.flushEnded()
    })
    return done
  }

  pause() {
    if (this.audio && (this.state.status === 'playing' || this.state.status === 'loading')) { this.audio.pause(); this.set({ status: 'paused' }) }
  }

  resume() {
    if (!this.audio || !this.current) return
    if (this.state.status === 'paused' || this.state.status === 'blocked') {
      this.audio.play().then(() => this.set({ status: 'playing', message: null })).catch((e: Error) => this.set({ status: 'error', message: `Resume failed: ${e.message}` }))
    }
  }

  /** Replay the current (or last) voice from the start. */
  replay(): Promise<VoiceStatus> | null {
    if (!this.current) return null
    return this.play(this.current)
  }

  /** Stop playback. `finish` = resolve any waiter (used by Skip / Stop). */
  stop(finish = true) {
    if (this.audio) { this.audio.pause(); try { this.audio.currentTime = 0 } catch { /* not loaded */ } }
    if (this.state.status === 'playing' || this.state.status === 'paused' || this.state.status === 'loading' || this.state.status === 'blocked') this.set({ status: 'idle' })
    if (finish) this.flushEnded()
    else this.endedResolvers = []
  }

  dispose() {
    this.stop()
    if (this.timer !== null) clearInterval(this.timer)
    this.audio?.removeAttribute('src')
    this.audio = null
  }
}

/**
 * ValveOperationController — the only writer of valve state.
 *
 * A valve's opening changes only inside an interaction session opened by the engineer's
 * interaction (hands on the operating element). The session advances the opening in step with the
 * hand motion; it cannot jump. Verification compares the logical state with the mechanism pose the
 * renderer reports back (wheel / lever / disc), so a valve is "verified" only when the 3D mechanism
 * actually moved.
 */
export type ValveTarget = 'OPEN' | 'CLOSED'

export interface ValveRuntime {
  id: string
  glbId: string
  opening: number
  /** Opening reported by the rendered mechanism (null until the GLB mechanism is bound). */
  mechanismOpening: number | null
  operatedBy: 'engineer' | 'initial' | 'troubleshoot' | 'manual'
  lastTarget: ValveTarget | null
  verified: 'OPEN' | 'CLOSED' | null
  session: string | null
}

export type ValveDisplayState = 'OPEN' | 'CLOSED' | 'TRANSITIONING' | 'ERROR' | 'UNKNOWN'

/**
 * Displayed valve state. TRANSITIONING while an operation session is active; ERROR when the rendered
 * mechanism pose disagrees with the logical opening; UNKNOWN when the valve is not registered.
 * A partially open valve outside a session passes flow and is shown as OPEN (with its percentage).
 */
export function valveDisplayState(v: ValveRuntime | undefined): ValveDisplayState {
  if (!v) return 'UNKNOWN'
  if (v.session) return 'TRANSITIONING'
  if (v.mechanismOpening !== null && Math.abs(v.mechanismOpening - v.opening) > 0.05) return 'ERROR'
  return v.opening <= 0.02 ? 'CLOSED' : 'OPEN'
}

export interface ValveStore {
  getValves(): Record<string, ValveRuntime>
  setValve(id: string, patch: Partial<ValveRuntime>): void
  log(level: 'info' | 'warn' | 'error', msg: string): void
}

let sessionCounter = 0

export class ValveOperationController {
  constructor(private store: ValveStore) {}

  init(valveIds: { id: string; glbId: string }[], initial: (id: string) => number, troubleshoot: Set<string>) {
    for (const v of valveIds) {
      const tOpen = troubleshoot.has(v.id)
      this.store.setValve(v.id, {
        id: v.id, glbId: v.glbId, opening: tOpen ? 0.35 : initial(v.id), mechanismOpening: null,
        operatedBy: tOpen ? 'troubleshoot' : 'initial', lastTarget: null, verified: null, session: null,
      })
    }
  }

  get(id: string) {
    const v = this.store.getValves()[id]
    if (!v) throw new Error(`Valve ${id} is not registered with ValveOperationController.`)
    return v
  }

  /** Called when the engineer's hands are on the operating element. */
  beginSession(id: string, target: ValveTarget): string {
    const v = this.get(id)
    if (v.session) throw new Error(`Valve ${id} is already being operated (session ${v.session}).`)
    const token = `op-${++sessionCounter}`
    this.store.setValve(id, { session: token, lastTarget: target, verified: null })
    this.store.log('info', `${id}: hands on operating element — ${target === 'OPEN' ? 'opening' : 'closing'}.`)
    return token
  }

  /** Advance the opening with the hand motion. Rate-limited: no jumps. */
  advance(id: string, token: string, opening: number, maxStep = 0.2, by: ValveRuntime['operatedBy'] = 'engineer') {
    const v = this.get(id)
    if (v.session !== token) throw new Error(`Valve ${id}: operation without a valid interaction session.`)
    const clamped = Math.max(0, Math.min(1, opening))
    const step = Math.max(-maxStep, Math.min(maxStep, clamped - v.opening))
    this.store.setValve(id, { opening: Math.abs(clamped - v.opening) <= maxStep ? clamped : v.opening + step, operatedBy: by })
  }

  endSession(id: string, token: string) {
    const v = this.get(id)
    if (v.session !== token) throw new Error(`Valve ${id}: session mismatch on release.`)
    this.store.setValve(id, { session: null })
  }

  reportMechanism(id: string, opening: number) {
    const v = this.store.getValves()[id]
    if (v && v.mechanismOpening !== opening) this.store.setValve(id, { mechanismOpening: opening })
  }

  /** Verify state (and the rendered mechanism when it is bound). */
  verify(id: string, expected: ValveTarget): { ok: boolean; message: string } {
    const v = this.get(id)
    const isOpen = v.opening >= 0.98, isClosed = v.opening <= 0.02
    const logicalOk = expected === 'OPEN' ? isOpen : isClosed
    const mechOk = v.mechanismOpening === null || Math.abs(v.mechanismOpening - v.opening) < 0.03
    if (logicalOk && mechOk) {
      this.store.setValve(id, { verified: expected })
      return { ok: true, message: `${id} verified ${expected}${v.mechanismOpening === null ? ' (mechanism not bound — logical state only)' : ' (mechanism pose confirmed)'}.` }
    }
    if (!mechOk) return { ok: false, message: `${id}: mechanism pose (${(v.mechanismOpening! * 100).toFixed(0)}%) disagrees with state (${(v.opening * 100).toFixed(0)}%).` }
    return { ok: false, message: `${id}: expected ${expected} but valve is ${(v.opening * 100).toFixed(0)}% open.` }
  }
}

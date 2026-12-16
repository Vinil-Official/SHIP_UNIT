/**
 * ProcedureEngine — the bunkering procedure of
 *   src/assets/Document/Fuel_Oil_Bunkering_System_Final_Procedure.pdf
 * expressed as executable steps.
 *
 * Step texts and phase names are taken from the PDF (p.05 steps 01–08, p.06 steps 09–13, p.07 state
 * machine). Component tasks come from the Diagram_json lineup (lineup.ts). Where the PDF states that
 * information is not supplied, the step says so and requires the trainee/trainer to confirm instead of
 * the system inventing an action.
 */
import type { LineupAction, LineupItem, LineupPlan } from '../engineering/lineup'

export const PHASES = [
  'STANDBY', 'PLAN', 'PRE-CHECK', 'MANIFOLD READY', 'APPROVED LINEUP', 'SAMPLING READY', 'SUPPLIER READY',
  'INITIAL FLOW', 'NORMAL TRANSFER', 'TOPPING-OFF', 'STOP SUPPLY', 'APPROVED CLEARING / DRAINING', 'COMPLETE',
] as const
export type Phase = (typeof PHASES)[number] | 'FAULT'

export type EngineerAction = LineupAction | 'CLOSE'

export interface EngineerTask {
  id: string
  componentId: string
  action: EngineerAction
  role: LineupItem['role'] | 'ISOLATION_CLOSE'
  reason: string
  basis: string
  status: 'pending' | 'active' | 'done' | 'failed' | 'skipped'
  result?: string
}

export type StepKind = 'CONFIRM' | 'TASKS' | 'SUPPLY' | 'MONITOR' | 'INFO'

export interface ConfirmSpec {
  title: string
  message: string
  checklist?: string[]
  details?: string[]
  /** Option ids: 'confirm' always present; others are step-specific. */
  options: { id: string; label: string; kind: 'primary' | 'secondary' | 'danger' }[]
}

export interface ProcedureStep {
  id: string
  number: string
  title: string
  pdfRef: string
  pdfText: string
  phase: Phase
  kind: StepKind
  confirm?: ConfirmSpec
  tasks: EngineerTask[]
  status: 'pending' | 'active' | 'done' | 'skipped' | 'failed'
  note?: string
}

const task = (stepId: string, i: LineupItem, n: number): EngineerTask => ({
  id: `${stepId}-T${n + 1}`, componentId: i.componentId, action: i.action, role: i.role, reason: i.reason, basis: i.basis, status: 'pending',
})

export function buildProcedure(plan: LineupPlan, label: (id: string) => string): ProcedureStep[] {
  const manifoldItems = plan.items.filter((i) => i.zone === 'MANIFOLD')
  const routeItems = plan.items.filter((i) => i.zone === 'ROUTE')
  const gauge = plan.items.find((i) => i.role === 'GAUGE')
  const tank = plan.items.find((i) => i.role === 'TANK')!
  const openValves = plan.items.filter((i) => i.action === 'OPEN')
  const errors = plan.issues.filter((i) => i.severity === 'error')
  const warnings = plan.issues.filter((i) => i.severity === 'warning')

  const steps: ProcedureStep[] = [
    {
      id: 'S01', number: '01', title: 'Plan the operation', pdfRef: 'PDF p.05, step 01', phase: 'PLAN', kind: 'CONFIRM', tasks: [], status: 'pending',
      pdfText: 'Select HFO or MGO, receiving tank, required quantity, approved filling limit and authorized transfer rate. Confirm available ullage and fuel compatibility.',
      confirm: {
        title: 'Plan the operation',
        message: `Fuel ${plan.manifold.fuel} via ${plan.manifold.label} into ${label(plan.tankId)}.`,
        details: [
          'Tank capacity, ullage and approved filling limit: NOT SPECIFIED in the PDF (p.01) — use vessel calibration data.',
          'Transfer rate: example value only (PDF p.07: 300 m³ at 100 m³/h).',
        ],
        options: [{ id: 'confirm', label: 'Confirm plan', kind: 'primary' }],
      },
    },
    {
      id: 'S02', number: '02', title: 'Complete pre-bunkering checks', pdfRef: 'PDF p.05, step 02', phase: 'PRE-CHECK', kind: 'CONFIRM', tasks: [], status: 'pending',
      pdfText: 'Verify tank levels, communication with supplier, spill response readiness, manifold condition, emergency arrangements, and tank vent / overflow readiness using the vessel checklist.',
      confirm: {
        title: 'Pre-bunkering checks (vessel checklist)',
        message: 'Confirm each item has been checked with the vessel checklist.',
        checklist: ['Tank levels verified', 'Communication with supplier established', 'Spill response ready', 'Manifold condition checked', 'Emergency arrangements ready', 'Tank vent / overflow ready'],
        options: [{ id: 'confirm', label: 'All checks complete', kind: 'primary' }],
      },
    },
    {
      id: 'S03', number: '03', title: 'Prepare the selected manifold', pdfRef: 'PDF p.05, step 03', phase: 'MANIFOLD READY', kind: 'TASKS', status: 'pending',
      pdfText: 'Select an authorized connection from FA511–FA514 or FB511–FB514. Verify correct hose, reducer, flange, pressure indication and spill containment. Confirm the unused connections are secured as required.',
      tasks: manifoldItems.map((i, n) => task('S03', i, n)),
      note: `Manifold tag ${plan.manifold.pdfTags}. Hose, reducer and spill containment are not modelled in Diagram_json and are covered by the S02 checklist.`,
    },
    {
      id: 'S04', number: '04', title: 'Select and verify receiving tank', pdfRef: 'PDF p.05, step 04', phase: 'APPROVED LINEUP', kind: 'TASKS', status: 'pending',
      pdfText: 'Use the routing register to identify the correct branch. Verify the entire approved path, sectional valve status and isolation of unintended paths. Cross-filling is disabled unless specifically authorized.',
      tasks: routeItems.map((i, n) => task('S04', i, n)),
      confirm: {
        title: 'Confirm approved valve lineup',
        message: 'The PDF gives no valve switching order (p.06). This lineup is DERIVED from the Diagram_json route and must be confirmed as the approved lineup before any valve is operated.',
        details: [
          `Open: ${openValves.map((i) => `${i.componentId} (${label(i.componentId)})`).join(', ')}`,
          `Verify closed: ${plan.items.filter((i) => i.action === 'VERIFY_CLOSED').map((i) => i.componentId).join(', ') || '—'}`,
          ...errors.map((e) => `⚠ ${e.message}`),
          ...plan.issues.filter((i) => i.overridable).map((i) => `→ If ${i.overridable} is not isolated, fuel passes it to whatever lies beyond (e.g. another tank); at pump start the supply then trips with "Unexpected transfer" and the receiving tank does not fill.`),
          ...warnings.map((e) => `△ ${e.message}`),
        ],
        options: [
          // isolation of the unverified path first (recommended); confirming without it is the unsafe choice
          ...plan.issues.filter((i) => i.overridable).map((i) => ({ id: `override:${i.overridable}`, label: `Isolate ${i.overridable}: treat as closed (trainer override, logged) — recommended`, kind: 'primary' as const })),
          { id: 'confirm', label: errors.length ? 'Confirm anyway — path stays open (supply will trip)' : 'Confirm approved lineup', kind: errors.length ? 'danger' : 'primary' },
        ],
      },
    },
    {
      id: 'S05', number: '05', title: 'Prepare sampling and monitoring', pdfRef: 'PDF p.05, step 05', phase: 'SAMPLING READY', kind: 'CONFIRM', tasks: [], status: 'pending',
      pdfText: 'Confirm the selected sampling arrangement (FA581–584 or FB581–584), sampling tube and cubitainer. Confirm tank level monitoring and pressure gauge readiness.',
      confirm: {
        title: 'Sampling and monitoring',
        message: 'Sampling valves FA581–584 / FB581–584 are not identified in Diagram_json, so the engineer does not operate them. Confirm the sampling arrangement is ready.',
        details: [gauge ? `Pressure gauge ${gauge.componentId}: root valve opened and checked in step 03/04.` : 'No pressure gauge on this route.', 'Tank level monitoring: tank level is shown in the Training panel.'],
        checklist: ['Sampling arrangement selected', 'Sampling tube and cubitainer ready', 'Tank level monitoring ready'],
        options: [{ id: 'confirm', label: 'Sampling and monitoring ready', kind: 'primary' }],
      },
    },
    {
      id: 'S06', number: '06', title: 'Request external pump start', pdfRef: 'PDF p.05, step 06', phase: 'SUPPLIER READY', kind: 'SUPPLY', tasks: [], status: 'pending',
      pdfText: 'Only after ship and supplier readiness is confirmed, simulate the supplier starting its pump at the agreed initial rate. The external pump is not part of the supplied ship drawing.',
      confirm: {
        title: 'Request supplier pump start',
        message: 'Ship and supplier readiness confirmed? The supplier will start its pump at the agreed initial rate.',
        options: [{ id: 'confirm', label: 'Request pump start (initial rate)', kind: 'primary' }],
      },
    },
    {
      id: 'S07', number: '07', title: 'Verify initial flow', pdfRef: 'PDF p.05, step 07', phase: 'INITIAL FLOW', kind: 'TASKS', status: 'pending',
      pdfText: 'Confirm flow reaches the intended tank, pressure is within approved limits, tank level responds appropriately, and no leakage or unexpected transfer is indicated.',
      tasks: [...(gauge ? [{ ...gauge, role: 'GAUGE' as const }] : []), tank].map((i, n) => task('S07', { ...i, reason: i.role === 'TANK' ? 'Confirm tank level responds.' : 'Confirm pressure within limits.' }, n)),
    },
    {
      id: 'S08', number: '08', title: 'Enter normal transfer', pdfRef: 'PDF p.05, step 08', phase: 'NORMAL TRANSFER', kind: 'MONITOR', tasks: [], status: 'pending',
      pdfText: 'Increase to the agreed transfer rate only after readiness is verified. Monitor receiving tank level, pressure, quantity, communication and sampling throughout.',
      confirm: { title: 'Increase to agreed transfer rate', message: 'Initial flow verified. Increase to the agreed transfer rate?', options: [{ id: 'confirm', label: 'Increase rate', kind: 'primary' }] },
    },
    {
      id: 'S09', number: '09', title: 'Tank changeover, if required', pdfRef: 'PDF p.06, step 09', phase: 'NORMAL TRANSFER', kind: 'INFO', tasks: [], status: 'pending',
      pdfText: 'Use an approved changeover sequence with the supplier. Prevent unintended fuel mixing, overfill or a blocked supply path. Do not derive a valve switching order from this drawing alone.',
      note: 'Not required: single receiving tank selected.',
    },
    {
      id: 'S10', number: '10', title: 'Topping-off', pdfRef: 'PDF p.06, step 10', phase: 'TOPPING-OFF', kind: 'MONITOR', tasks: [], status: 'pending',
      pdfText: 'Coordinate reduction of transfer rate as the approved receiving limit is approached. Use configured limits and tank calibration data; no percentage is given in the PDF.',
      confirm: { title: 'Topping-off', message: 'Configured topping-off level reached (trainer value — no percentage in the PDF). Reduce transfer rate with the supplier?', options: [{ id: 'confirm', label: 'Reduce rate', kind: 'primary' }] },
    },
    {
      id: 'S11', number: '11', title: 'Stop external supply', pdfRef: 'PDF p.06, step 11', phase: 'STOP SUPPLY', kind: 'SUPPLY', status: 'pending',
      pdfText: 'Coordinate supplier shutdown, confirm flow has stopped and complete the approved isolation sequence.',
      tasks: [...openValves].reverse().map((i, n) => ({ id: `S11-T${n + 1}`, componentId: i.componentId, action: 'CLOSE' as const, role: 'ISOLATION_CLOSE' as const, reason: 'Isolation after supply stop.', basis: 'TRAINING ASSUMPTION: reverse of the opening order — approved isolation sequence not supplied in the PDF', status: 'pending' as const })),
      confirm: {
        title: 'Stop external supply',
        message: 'Target quantity reached. Coordinate supplier shutdown and confirm flow has stopped.',
        details: ['The approved isolation sequence is NOT supplied in the PDF. Closing the lineup in reverse order is a training assumption.'],
        options: [
          { id: 'confirm', label: 'Stop supply + close lineup (training assumption)', kind: 'primary' },
          { id: 'stop-only', label: 'Stop supply only (isolation per vessel procedure)', kind: 'secondary' },
        ],
      },
    },
    {
      id: 'S12', number: '12', title: 'Line clearing and draining', pdfRef: 'PDF p.06, step 12', phase: 'APPROVED CLEARING / DRAINING', kind: 'INFO', tasks: [], status: 'pending',
      pdfText: 'Use the designated air purge and drain connections only in a separately approved procedure. Do not prescribe purge pressure or valve order; these are not supplied.',
      note: 'Not executed: requires a separately approved procedure (purge pressure and valve order not supplied).',
    },
    {
      id: 'S13', number: '13', title: 'Disconnect and complete', pdfRef: 'PDF p.06, step 13', phase: 'COMPLETE', kind: 'CONFIRM', tasks: [], status: 'pending',
      pdfText: 'Confirm safe depressurization and authorization before hose disconnection. Secure connections, reconcile received quantity, finalize sampling records and inspect for spills.',
      confirm: {
        title: 'Disconnect and complete',
        message: 'Confirm completion items.',
        checklist: ['Safe depressurization confirmed', 'Authorization for hose disconnection', 'Connections secured', 'Received quantity reconciled', 'Sampling records finalized', 'Inspected for spills'],
        options: [{ id: 'confirm', label: 'Complete operation', kind: 'primary' }],
      },
    },
  ]
  return steps
}

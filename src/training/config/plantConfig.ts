/**
 * Plant identification that is read from the source drawing, not computed.
 *
 * Manifold connections: the trace image embedded in Diagram_json labels the two vertical
 * headers "F.O" (right) and "D.O" (centre) at both ends, with flange marks at the pipe ends.
 * The four open ends below are those header ends. PDF p.03 identifies HFO = FA (F.O) and
 * MGO = FB (D.O) manifold groups; which drawing end is port or starboard is NOT stated, so the
 * ends are named by drawing position only.
 */
export type Fuel = 'HFO' | 'MGO'

export interface ManifoldConnection {
  id: string
  /** Open-end node id produced by the topology builder (pipe id + end). */
  openEndId: string
  fuel: Fuel
  label: string
  pdfTags: string
}

export const MANIFOLDS: ManifoldConnection[] = [
  { id: 'FO-UPPER', openEndId: 'openEnd@pipe-7470g0:S', fuel: 'HFO', label: 'F.O manifold — upper end of drawing', pdfTags: 'FA511–FA514 (exact tag not identified)' },
  { id: 'FO-LOWER', openEndId: 'openEnd@pipe-vwl4oo:E', fuel: 'HFO', label: 'F.O manifold — lower end of drawing', pdfTags: 'FA511–FA514 (exact tag not identified)' },
  { id: 'DO-UPPER', openEndId: 'openEnd@pipe-kq97xq:S', fuel: 'MGO', label: 'D.O manifold — upper end of drawing', pdfTags: 'FB511–FB514 (exact tag not identified)' },
  { id: 'DO-LOWER', openEndId: 'openEnd@pipe-6jquia:E', fuel: 'MGO', label: 'D.O manifold — lower end of drawing', pdfTags: 'FB511–FB514 (exact tag not identified)' },
]

export const FUEL_INFO: Record<Fuel, { name: string; colour: string; liquid: { body: string; surface: string }; pdfTanks: string; header: string }> = {
  /** colour: PDF p.07 "Suggested visualization colours" (UI legend / progress bar).
   *  liquid: the fuel as seen in the 3D pipes and tanks (trainer request: MGO looked wrong in blue;
   *  golden gas oil, amber-brown heavy fuel — visual choice, not a PDF value). */
  HFO: { name: 'Heavy fuel oil', colour: '#B77925', liquid: { body: '#8f5a17', surface: '#b77925' }, pdfTanks: 'Port, Centre, Starboard (PDF p.01)', header: 'FA101 150A' },
  MGO: { name: 'Marine gas oil', colour: '#1268C4', liquid: { body: '#c98f12', surface: '#e9b52c' }, pdfTanks: 'Port, Starboard (PDF p.01)', header: 'FB101 100A' },
}

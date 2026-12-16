/**
 * EngineeringComponentMapper — the single mapping between
 *   Diagram_json symbol id ↔ glb_id ↔ GLB file ↔ asset manifest ↔ voice id/file ↔ engineering class.
 *
 * Voice ids are the glb_id: the voice folder names its files by glb_id (J001, P001, V001…V006),
 * and each transcription describes that component type. No other assignment is made.
 */
import { ASSET_MANIFESTS, type AssetManifest } from '../config/assetCatalog'
import type { DiagramSymbol } from './diagram'
import type { Topology } from './topology'

export type ComponentClass = 'valve' | 'relief' | 'gauge' | 'coupling' | 'vent' | 'tank' | 'unknownInline' | 'unknown'

export interface ComponentRecord {
  id: string
  name: string
  glbId: string
  manifest: AssetManifest | null
  glbUrl: string | null
  voiceId: string | null
  voiceUrl: string | null
  cls: ComponentClass
  degree: number
  notes: string[]
}

export interface AssetResolver {
  glbUrl(glbId: string): string | null
  voiceUrl(voiceId: string): string | null
}

export function classify(symbol: DiagramSymbol, degree: number): ComponentClass {
  const m = ASSET_MANIFESTS[symbol.glbId]
  if (!m) return degree >= 2 ? 'unknownInline' : 'unknown'
  // A tank or vent GLB placed inline between two pipes under the name "Valve" is a drawing
  // inconsistency: it is neither a valid tank connection nor a valve.
  if ((m.category === 'tank' || m.category === 'vent') && degree >= 2 && symbol.name !== symbol.glbId) return 'unknownInline'
  switch (m.category) {
    case 'valve': return 'valve'
    case 'relief-valve': return 'relief'
    case 'gauge': return 'gauge'
    case 'coupling': return 'coupling'
    case 'vent': return 'vent'
    case 'tank': return 'tank'
  }
}

export function mapComponents(topo: Topology, assets: AssetResolver): Map<string, ComponentRecord> {
  const out = new Map<string, ComponentRecord>()
  for (const s of topo.symbols.values()) {
    const degree = topo.adjacency.get(s.id)?.length ?? 0
    const manifest = ASSET_MANIFESTS[s.glbId] ?? null
    const glbUrl = manifest ? assets.glbUrl(s.glbId) : null
    const voiceUrl = assets.voiceUrl(s.glbId)
    const notes: string[] = []
    if (!manifest) notes.push(`glb_id "${s.glbId}" has no asset manifest.`)
    if (manifest && !glbUrl) notes.push(`GLB file ${manifest.file} is missing from src/assets/GLB.`)
    if (!voiceUrl) notes.push(`No voice file named ${s.glbId}.mp3 in src/assets/Voices.`)
    out.set(s.id, {
      id: s.id, name: s.name, glbId: s.glbId, manifest, glbUrl,
      voiceId: voiceUrl ? s.glbId : null, voiceUrl, cls: classify(s, degree), degree, notes,
    })
  }
  return out
}

export const CLASS_LABEL: Record<ComponentClass, string> = {
  valve: 'Valve', relief: 'Relief valve', gauge: 'Pressure gauge', coupling: 'Coupling', vent: 'Air vent',
  tank: 'Tank', unknownInline: 'Unidentified inline item', unknown: 'Unidentified item',
}

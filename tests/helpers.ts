import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { parseDiagram } from '../src/training/engineering/diagram'

export const ROOT = join(__dirname, '..')
export const DIAGRAM_DIR = join(ROOT, 'src/assets/Diagram_json')

let cached: ReturnType<typeof parseDiagram> | null = null
export function loadRealDiagram() {
  if (cached) return cached
  const file = readdirSync(DIAGRAM_DIR).find((f) => f.endsWith('.json'))!
  cached = parseDiagram(JSON.parse(readFileSync(join(DIAGRAM_DIR, file), 'utf8')), `src/assets/Diagram_json/${file}`)
  return cached
}

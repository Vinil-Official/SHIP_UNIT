/**
 * Diagram_json reader. Keeps every original id, name, glb_id, coordinate and rotation.
 * Drawing coordinates: x right, y down, units = drawing units (no scale in the file).
 */
export interface DPoint { x: number; y: number }

export interface DiagramPipe {
  id: string
  lineNo: string
  diameter: string
  wall: string
  material: string
  points: DPoint[]
  startPipeEnd: string | null
  endPipeEnd: string | null
}

export interface DiagramPort { name: string; x: number; y: number }

export interface DiagramSymbol {
  id: string
  name: string
  glbId: string
  definitionId: string
  x: number
  y: number
  rotationDeg: number
  width: number
  height: number
  /** Port positions in drawing coordinates (offset rotated about the symbol centre). */
  ports: DiagramPort[]
}

export interface DiagramTrace { name: string; x: number; y: number; width: number; height: number; dataUrl: string | null }

export interface DiagramModel {
  sourcePath: string
  project: string
  format: string
  pipes: DiagramPipe[]
  symbols: DiagramSymbol[]
  trace: DiagramTrace | null
  flowEntryPort: string | null
  flowExitPort: string | null
}

type Raw = Record<string, any>

export function parseDiagram(raw: Raw, sourcePath: string, keepTraceImage = false): DiagramModel {
  if (!raw || raw.format !== 'MARINECAD' || !Array.isArray(raw.objects)) {
    throw new Error(`Diagram_json "${sourcePath}" is not a MARINECAD document (format=${raw?.format}).`)
  }
  const defs = new Map<string, Raw>((raw.components ?? []).map((c: Raw) => [c.id, c]))
  const pipes: DiagramPipe[] = []
  const symbols: DiagramSymbol[] = []
  let trace: DiagramTrace | null = null
  let flowEntryPort: string | null = null
  let flowExitPort: string | null = null

  for (const o of raw.objects as Raw[]) {
    if (o.type === 'pipe') {
      if (!Array.isArray(o.points) || o.points.length < 2) throw new Error(`Pipe ${o.id} has fewer than 2 points.`)
      pipes.push({
        id: o.id, lineNo: o.lineNo ?? '', diameter: o.diameter ?? '', wall: o.wall ?? '', material: o.material ?? '',
        points: o.points.map((p: Raw) => ({ x: +p.x, y: +p.y })),
        startPipeEnd: o.startPipeEnd ?? null, endPipeEnd: o.endPipeEnd ?? null,
      })
    } else if (o.type === 'symbol') {
      const r = ((+o.rotation || 0) * Math.PI) / 180
      const c = Math.cos(r), s = Math.sin(r)
      const offsets: Raw[] = o.portOffsets ?? defs.get(o.definitionId)?.portOffsets ?? []
      const def = defs.get(o.definitionId)
      if (def?.flowEntryPort) flowEntryPort = def.flowEntryPort
      if (def?.flowExitPort) flowExitPort = def.flowExitPort
      symbols.push({
        id: o.id, name: o.name ?? '', glbId: o.glb_id ?? '', definitionId: o.definitionId ?? '',
        x: +o.x, y: +o.y, rotationDeg: +o.rotation || 0, width: +o.width || 0, height: +o.height || 0,
        ports: offsets.map((p) => ({ name: p.name, x: +o.x + p.x * c - p.y * s, y: +o.y + p.x * s + p.y * c })),
      })
    } else if (o.type === 'traceImage') {
      trace = { name: o.name, x: +o.x, y: +o.y, width: +o.width, height: +o.height, dataUrl: keepTraceImage ? (o.image ?? null) : null }
    }
  }
  return { sourcePath, project: raw.project ?? '', format: raw.format, pipes, symbols, trace, flowEntryPort, flowExitPort }
}

export async function loadDiagram(url: string, sourcePath: string): Promise<DiagramModel> {
  let res: Response
  try {
    res = await fetch(url)
  } catch (e) {
    throw new Error(`Could not fetch Diagram_json ${sourcePath}: ${(e as Error).message}`)
  }
  if (!res.ok) throw new Error(`Diagram_json ${sourcePath}: HTTP ${res.status}`)
  return parseDiagram(await res.json(), sourcePath, true)
}

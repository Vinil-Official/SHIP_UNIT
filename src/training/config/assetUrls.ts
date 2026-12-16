/**
 * Resolves asset files that actually exist on disk. Nothing is assigned by guess: a GLB or
 * voice is found only when a file named exactly `<glb_id>.glb` / `<glb_id>.mp3` exists.
 */
const glbFiles = import.meta.glob('../../assets/GLB/*.glb', { eager: true, query: '?url', import: 'default' }) as Record<string, string>
const voiceFiles = import.meta.glob('../../assets/Voices/*.mp3', { eager: true, query: '?url', import: 'default' }) as Record<string, string>
const diagramFiles = import.meta.glob('../../assets/Diagram_json/*.json', { query: '?url', import: 'default', eager: true }) as Record<string, string>
const documentFiles = import.meta.glob('../../assets/Document/**/*.pdf', { query: '?url', import: 'default', eager: true }) as Record<string, string>

const baseName = (p: string) => p.split('/').pop()!.replace(/\.[^.]+$/, '')

function index(files: Record<string, string>) {
  const out: Record<string, { url: string; path: string }> = {}
  for (const [path, url] of Object.entries(files)) out[baseName(path)] = { url, path: path.replace('../../', 'src/') }
  return out
}

export const GLB_FILES = index(glbFiles)
export const VOICE_FILES = index(voiceFiles)
export const DIAGRAM_FILES = Object.entries(diagramFiles).map(([path, url]) => ({ path: path.replace('../../', 'src/'), url }))
export const DOCUMENT_FILES = Object.entries(documentFiles).map(([path, url]) => ({ path: path.replace('../../', 'src/'), url }))

export function glbUrl(glbId: string): string | null {
  return GLB_FILES[glbId]?.url ?? null
}

export function voiceUrl(voiceId: string): string | null {
  return VOICE_FILES[voiceId]?.url ?? null
}

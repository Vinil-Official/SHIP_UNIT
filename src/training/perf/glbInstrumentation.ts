/**
 * GLB load / parse timing.
 *
 * drei's useGLTF loads every model with three-stdlib's GLTFLoader, which fetches the file with three's
 * FileLoader and then calls GLTFLoader.parse(). Only when the monitor is enabled (?perf=1), these
 * prototype methods are wrapped to read timestamps; arguments and results are passed through unchanged,
 * so the loaded models, materials and scene graphs are exactly the same.
 *
 * - FileLoader.load: maps the received ArrayBuffer to its URL (WeakMap, no copy).
 * - GLTFLoader.load: load start time per URL.
 * - GLTFLoader.parse: parse start → onLoad (GLB parse, scene build, texture decode); mesh / triangle count.
 */
import { FileLoader, type Object3D } from 'three'
import { GLTFLoader } from 'three-stdlib'
import type { GlbRecord } from './types'

type AnyFn = (...args: unknown[]) => unknown
let installed = false

export function installGlbInstrumentation(records: Map<string, GlbRecord>, onChange: () => void) {
  if (installed) return
  installed = true
  const urlOfBuffer = new WeakMap<ArrayBuffer, string>()
  const fileLoad = FileLoader.prototype.load as unknown as AnyFn
  FileLoader.prototype.load = function (this: FileLoader, url: string, onLoad?: (d: unknown) => void, ...rest: unknown[]) {
    const wrapped = onLoad
      ? (data: unknown) => {
        if (data instanceof ArrayBuffer) urlOfBuffer.set(data, url)
        onLoad(data)
      }
      : onLoad
    return fileLoad.call(this, url, wrapped, ...rest)
  } as typeof FileLoader.prototype.load

  const proto = GLTFLoader.prototype as unknown as { load: AnyFn; parse: AnyFn }
  const gltfLoad = proto.load
  proto.load = function (this: unknown, url: unknown, ...rest: unknown[]) {
    if (typeof url === 'string' && !records.has(url)) {
      records.set(url, {
        url, file: decodeURIComponent(url.split('/').pop() ?? url), loadStartMs: performance.now(),
        parseStartMs: null, parseMs: null, totalMs: null, doneAtMs: null, fetchMs: null, transferBytes: null,
        decodedBytes: null, fromCache: null, revalidated: null, meshes: null, triangles: null, error: null,
      })
      onChange()
    }
    return gltfLoad.call(this, url, ...rest)
  }
  const gltfParse = proto.parse
  proto.parse = function (this: unknown, data: unknown, path: unknown, onLoad: unknown, onError: unknown) {
    const url = data instanceof ArrayBuffer ? urlOfBuffer.get(data) : undefined
    const rec = url ? records.get(url) : undefined
    const t0 = performance.now()
    if (rec) rec.parseStartMs = t0
    const ok = (gltf: { scene?: Object3D }) => {
      if (rec) {
        const t1 = performance.now()
        rec.parseMs = t1 - t0
        rec.totalMs = t1 - rec.loadStartMs
        rec.doneAtMs = t1
        let meshes = 0, tris = 0
        gltf.scene?.traverse((o) => {
          const m = o as Object3D & { isMesh?: boolean; geometry?: { index: { count: number } | null; attributes: { position?: { count: number } } } }
          if (!m.isMesh || !m.geometry) return
          meshes++
          tris += (m.geometry.index ? m.geometry.index.count : m.geometry.attributes.position?.count ?? 0) / 3
        })
        rec.meshes = meshes
        rec.triangles = Math.round(tris)
        onChange()
      }
      ;(onLoad as (g: unknown) => void)(gltf)
    }
    const err = (e: unknown) => {
      if (rec) { rec.error = e instanceof Error ? e.message : String(e); onChange() }
      if (typeof onError === 'function') (onError as (e: unknown) => void)(e)
    }
    return gltfParse.call(this, data, path, ok, err)
  }
}

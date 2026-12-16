/**
 * Draw-call reduction for repeated GLBs (rendering only — the GLB files, node names, transforms and
 * materials are unchanged).
 *
 * For each GLB url, once:
 *  - meshes that never move (not under a mechanism node) are baked into native GLB space and merged
 *    per material → a handful of shared geometries, reused by every instance of that glb_id;
 *  - fastener-type parts are merged into a separate "detail" set (distance LOD);
 *  - mechanism subtrees (stem, wheel, disc, lever, pointer, fuel, beacon) stay as real nodes in a
 *    per-instance clone so MechanismBinding animates the authored nodes;
 *  - effect nodes (manifest.effectNodes) are dropped.
 */
import { BufferGeometry, Group, Material, Matrix4, Mesh, MeshPhysicalMaterial, MeshStandardMaterial, Object3D } from 'three'
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js'
import type { AssetManifest } from '../config/assetCatalog'
import { applyClearShell } from './TankLook'

export const DETAIL_PART = /Fastener|Bolt|Stud|Nut|Washer|Tie_Rod|Bubbles/i

interface Part { geometry: BufferGeometry; material: Material }
export interface PreparedGlb { statics: Part[]; details: Part[]; dynamicNames: Set<string>; dropNames: Set<string>; sourceMeshes: number }

const cache = new Map<string, PreparedGlb>()

export function mechanismNodeNames(m: AssetManifest): string[] {
  const k = m.mechanism
  switch (k.kind) {
    case 'HANDWHEEL_RISING_STEM': return [k.stemNode, k.wheelNode]
    case 'GEARBOX_BUTTERFLY': return [...k.discNodes, k.wheelNode]
    case 'QUARTER_TURN_LEVER': return [...k.leverNodes]
    case 'GAUGE': return [k.pointerNode]
    // blind flanges stay per-instance: hidden only on the nozzles a pipe is connected to
    case 'TANK': return [...k.fuelNodes, ...k.beaconNodes, ...(m.mounting.kind === 'TANK_ON_DECK' ? m.mounting.nozzles.flatMap((n) => n.blindNodes) : [])]
    case 'STATIC': return []
  }
}

const norm = (n: string) => n.replace(/\s/g, '_')

function classify(o: Object3D, dynamic: Set<string>, drop: Set<string>): 'dynamic' | 'drop' | 'static' {
  for (let p: Object3D | null = o; p; p = p.parent) {
    if (drop.has(norm(p.name))) return 'drop'
    if (dynamic.has(norm(p.name))) return 'dynamic'
  }
  return 'static'
}

export function prepareGlb(url: string, scene: Object3D, manifest: AssetManifest): PreparedGlb {
  const hit = cache.get(url)
  if (hit) return hit
  const dynamicNames = new Set(mechanismNodeNames(manifest).map(norm))
  const dropNames = new Set((manifest.effectNodes ?? []).map(norm))
  // T001's shell material was exported without transparency → clear acrylic (see TankLook.ts)
  if (manifest.mechanism.kind === 'TANK') applyClearShell(scene)
  scene.updateMatrixWorld(true)
  const inv = new Matrix4().copy(scene.matrixWorld).invert()
  const groups = new Map<string, { material: Material; detail: boolean; geoms: BufferGeometry[] }>()
  let sourceMeshes = 0
  scene.traverse((o) => {
    const mesh = o as Mesh
    if (!mesh.isMesh) return
    sourceMeshes++
    if (classify(mesh, dynamicNames, dropNames) !== 'static' || Array.isArray(mesh.material)) return
    const g = mesh.geometry.clone().applyMatrix4(new Matrix4().multiplyMatrices(inv, mesh.matrixWorld))
    g.morphAttributes = {}
    const detail = DETAIL_PART.test(`${mesh.name} ${mesh.parent?.name ?? ''}`)
    const key = `${(mesh.material as Material).uuid}|${detail ? 'd' : 's'}|${Object.keys(g.attributes).sort().join(',')}|${g.index ? 'i' : 'n'}`
    const grp = groups.get(key) ?? { material: mesh.material as Material, detail, geoms: [] }
    grp.geoms.push(g)
    groups.set(key, grp)
  })
  const statics: Part[] = [], details: Part[] = []
  for (const grp of groups.values()) {
    const merged = grp.geoms.length === 1 ? grp.geoms[0] : mergeGeometries(grp.geoms, false)
    const parts = merged ? [merged] : grp.geoms // incompatible attributes → keep separately (still shared)
    for (const geometry of parts) {
      geometry.computeBoundingSphere()
      ;(grp.detail ? details : statics).push({ geometry, material: grp.material })
    }
    if (merged && grp.geoms.length > 1) grp.geoms.forEach((g) => g.dispose())
  }
  const prep: PreparedGlb = { statics, details, dynamicNames, dropNames, sourceMeshes }
  cache.set(url, prep)
  return prep
}

/**
 * Transmission (refractive glass / fuel) makes three.js render the whole scene a second time every
 * frame. Far from the camera, those meshes use a cached transparent stand-in of the same colour;
 * the authored material object is kept and restored when the camera is near. Rendering LOD only.
 */
const standIns = new Map<string, MeshStandardMaterial>()
function standInFor(m: MeshPhysicalMaterial) {
  let s = standIns.get(m.uuid)
  if (!s) {
    s = new MeshStandardMaterial({ color: m.color, roughness: m.roughness, metalness: m.metalness, transparent: true, opacity: Math.max(0.25, Math.min(0.75, m.opacity < 1 ? m.opacity + 0.2 : 0.7)), side: m.side, depthWrite: false })
    s.name = `${m.name} (distance stand-in)`
    standIns.set(m.uuid, s)
  }
  return s
}

export interface TransmissiveSwap { mesh: Mesh; authored: Material; standIn: Material }
export function transmissiveMeshes(root: Object3D): TransmissiveSwap[] {
  const out: TransmissiveSwap[] = []
  root.traverse((o) => {
    const m = o as Mesh
    if (!m.isMesh || Array.isArray(m.material)) return
    const mat = m.material as MeshPhysicalMaterial
    if (mat.isMeshPhysicalMaterial && mat.transmission > 0) out.push({ mesh: m, authored: mat, standIn: standInFor(mat) })
  })
  return out
}

/** One instance: shared static meshes + detail group + a clone holding only the mechanism nodes. */
export function instantiate(prep: PreparedGlb, scene: Object3D) {
  const root = new Group()
  for (const p of prep.statics) {
    const m = new Mesh(p.geometry, p.material)
    m.renderOrder = (p.material.userData.renderOrder as number | undefined) ?? 0
    root.add(m)
  }
  const detail = new Group()
  for (const p of prep.details) detail.add(new Mesh(p.geometry, p.material))
  root.add(detail)
  const dyn = scene.clone(true)
  const remove: Object3D[] = []
  dyn.traverse((o) => {
    const c = classify(o, prep.dynamicNames, prep.dropNames)
    if (c === 'drop') remove.push(o)
    else if ((o as Mesh).isMesh && c === 'static' && !Array.isArray((o as Mesh).material)) remove.push(o)
  })
  for (const o of remove) o.parent?.remove(o)
  root.add(dyn)
  return { root, detail, mechanismRoot: dyn }
}

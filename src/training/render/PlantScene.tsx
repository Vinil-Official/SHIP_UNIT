/**
 * 3D scene (React Three Fiber). Renders state only — every value comes from the training store or
 * the TrainingSequenceManager; nothing here decides engineering behaviour.
 *
 * Background: the canvas is transparent; the viewport container carries the required
 * linear-gradient(135deg, #D0D0D0 0%, #DEDEDE 100%). GLB materials are never modified.
 */
import { Component, Suspense, useEffect, useMemo, useRef, type ReactNode } from 'react'
import { Canvas, useFrame, useThree } from '@react-three/fiber'
import { OrbitControls, useGLTF } from '@react-three/drei'
import { instantiate, prepareGlb, transmissiveMeshes } from './GlbPrep'
import { TankLiquid } from './TankLook'
import { SteamPlume } from './Particles'
import {
  BoxGeometry, MeshBasicMaterial, BufferAttribute, BufferGeometry, Color, CylinderGeometry, DoubleSide, EdgesGeometry, Group, InstancedMesh, LatheGeometry, Matrix4, Mesh,
  MeshPhysicalMaterial, MeshStandardMaterial, Object3D, PMREMGenerator, Quaternion, ShaderMaterial, Spherical, SRGBColorSpace, TextureLoader, Vector2, Vector3,
  type PerspectiveCamera,
} from 'three'
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js'
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js'
import { clone as cloneSkinned } from 'three/examples/jsm/utils/SkeletonUtils.js'
import type { OrbitControls as OrbitControlsImpl } from 'three-stdlib'
import type { TrainingSequenceManager } from '../procedure/TrainingSequenceManager'
import type { Fitting, PlacedComponent, PipeRun } from '../engineering/layout'
import { placementManifest } from '../engineering/layout'
import { trainingStore, log, VIEW_PRESET_AZIMUTH } from '../state/trainingStore'
import { useTraining, getDiagram } from '../ui/TrainingUIController'
import { MechanismBinding } from './MechanismBinding'
import { PerfProbe } from '../perf/PerfProbe'
import { FppCamera } from './FppCamera'
import { HostCameraController } from './HostCameraController'
import { RENDER } from './renderContext'
import { HumanAnimationController } from '../engineer/HumanAnimationController'
import { Locomotion } from '../engineer/Locomotion'
import { GLB_FILES } from '../config/assetUrls'
import { ENGINEER_ASSET } from '../config/assetCatalog'
import { FUEL_INFO } from '../config/plantConfig'
import { SIM } from '../config/simConfig'
import { CLASS_LABEL } from '../engineering/EngineeringComponentMapper'

const ACCENT = '#16a34a'
/** Fastener-type parts (GlbPrep.DETAIL_PART) are hidden beyond RENDER.detailDistanceM — rendering LOD only. */
const get = trainingStore.getState
/** Component click → info card. In FPP a mouse drag looks around, so a click that ends a drag is ignored. */
const inspect = (id: string) => (e: { stopPropagation: () => void; delta: number }) => {
  e.stopPropagation()
  if (get().fpp && e.delta > 4) return
  trainingStore.setState({ inspectedComponentId: id })
}

// ------------------------------------------------------------------------------ error boundary
class AssetBoundary extends Component<{ fallback: ReactNode; what: string; children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  componentDidCatch(e: Error) { log('error', `${this.props.what}: ${e.message}`) }
  render() { return this.state.failed ? this.props.fallback : this.props.children }
}

// ------------------------------------------------------------------------------ pipes
/**
 * Pipes = glass pipe.glb, measured: one straight tube along native +x, length 0.55 m, OD 0.076 m,
 * bore radius 0.0355 m, material GP_Clear_Glass (transmission 1, IOR 1.45, roughness 0.03).
 * Every straight run of every pipe is one instance of that geometry, placed from the run's two end
 * points: translated to the midpoint, rotated native x → run direction, scaled to the run length and
 * to the line's outside diameter (SIM.layout.line) — the cross-section is scaled
 * uniformly, never distorted. One InstancedMesh → one draw call for all shells. The glass stops where
 * joint hardware (reducer, cap) starts (`trimStart` / `trimEnd`).
 * The authored transmission is rendered as alpha-blended clear glass with clear-coat reflections
 * (a transmission pass would re-render the whole opaque scene every frame); IOR / roughness / colour
 * are taken from the GLB material.
 * Inside the glass the line content is shown: fuel core when wetted, moving stripes when flowing,
 * a faint tint when the valve lineup connects it to the manifold but no supply is running.
 */
const GLASS_URL = GLB_FILES['glass pipe']?.url ?? null
const GLASS = { length: 0.55, outerR: 0.038, boreR: 0.0355 }

/** Pipe polyline without the lengths taken by joint hardware at either end. */
function trimmed(p: PipeRun): Vector3[] {
  let pts = p.points.map((v) => v.clone())
  const cut = (arr: Vector3[], t: number) => {
    // remove length t from the START of arr
    let left = t
    while (arr.length > 1 && left > 1e-6) {
      const L = arr[0].distanceTo(arr[1])
      if (L > left) { arr[0] = arr[0].clone().lerp(arr[1], left / L); break }
      left -= L
      arr = arr.slice(1)
    }
    return arr
  }
  if (p.trimStart) pts = cut(pts, p.trimStart)
  if (p.trimEnd) pts = cut(pts.reverse(), p.trimEnd).reverse()
  return pts
}

/**
 * Rounded pipe path: each bend of the centreline polyline becomes a long-radius elbow arc
 * (SIM.layout.line.elbowRadiusM), tangent to both legs. Straight legs are shortened by the tangent
 * length R·tan(θ/2); if a leg is too short the radius is reduced so two bends never overlap.
 * Rendering only: the diagram points (collision, flow graph) are not changed.
 */
type PathPart = { kind: 'straight'; a: Vector3; b: Vector3 } | { kind: 'arc'; pts: Vector3[] }
function roundCorners(P: Vector3[]): PathPart[] {
  const R0 = SIM.layout.line.elbowRadiusM
  // drop duplicate / collinear points
  const Q: Vector3[] = []
  for (const v of P) if (!Q.length || Q[Q.length - 1].distanceTo(v) > 1e-4) Q.push(v)
  const C: Vector3[] = Q.length ? [Q[0]] : []
  for (let i = 1; i < Q.length - 1; i++) {
    const d0 = Q[i].clone().sub(C[C.length - 1]).normalize(), d1 = Q[i + 1].clone().sub(Q[i]).normalize()
    if (d0.dot(d1) < 0.99999) C.push(Q[i])
  }
  if (Q.length > 1) C.push(Q[Q.length - 1])
  const parts: PathPart[] = []
  let start = C[0]
  for (let i = 1; i < C.length - 1; i++) {
    const din = C[i].clone().sub(C[i - 1]), dout = C[i + 1].clone().sub(C[i])
    const Lin = din.length(), Lout = dout.length()
    din.normalize(); dout.normalize()
    const theta = Math.acos(Math.min(1, Math.max(-1, din.dot(dout))))
    if (theta > Math.PI - 0.02) { parts.push({ kind: 'straight', a: start, b: C[i] }); start = C[i]; continue }
    const tanH = Math.tan(theta / 2)
    // the leg before may already be shortened by the previous bend: share each leg 50/50
    const t = Math.min(R0 * tanH, 0.5 * Lin * (i === 1 ? 2 : 1) * 0.98, 0.5 * Lout * (i === C.length - 2 ? 2 : 1) * 0.98)
    const R = t / tanH
    const A = C[i].clone().addScaledVector(din, -t), B = C[i].clone().addScaledVector(dout, t)
    if (start.distanceTo(A) > 1e-4) parts.push({ kind: 'straight', a: start, b: A })
    const n = dout.clone().addScaledVector(din, -din.dot(dout)).normalize()
    const centre = A.clone().addScaledVector(n, R)
    const seg = Math.max(4, Math.ceil(theta / (Math.PI / 24)))
    const pts: Vector3[] = []
    for (let k = 0; k <= seg; k++) {
      const ph = (theta * k) / seg
      pts.push(centre.clone().addScaledVector(n, -R * Math.cos(ph)).addScaledVector(din, R * Math.sin(ph)))
    }
    pts[seg] = B
    parts.push({ kind: 'arc', pts })
    start = B
  }
  if (C.length > 1 && start.distanceTo(C[C.length - 1]) > 1e-4) parts.push({ kind: 'straight', a: start, b: C[C.length - 1] })
  return parts
}

/** Open tube swept along a polyline (parallel-transport frames); aS = arc length from s0. */
function sweepTube(pts: Vector3[], r: number, radial: number, s0: number) {
  const n = pts.length
  const pos: number[] = [], nor: number[] = [], aS: number[] = [], idx: number[] = []
  const tang = pts.map((_, i) => {
    const a = pts[Math.max(0, i - 1)], b = pts[Math.min(n - 1, i + 1)]
    return b.clone().sub(a).normalize()
  })
  let u = Math.abs(tang[0].y) < 0.9 ? new Vector3(0, 1, 0) : new Vector3(1, 0, 0)
  u = u.addScaledVector(tang[0], -u.dot(tang[0])).normalize()
  let s = s0
  for (let i = 0; i < n; i++) {
    if (i > 0) {
      s += pts[i].distanceTo(pts[i - 1])
      u.addScaledVector(tang[i], -u.dot(tang[i])).normalize()
    }
    const w = tang[i].clone().cross(u)
    for (let j = 0; j <= radial; j++) {
      const ph = (j / radial) * Math.PI * 2
      const d = u.clone().multiplyScalar(Math.cos(ph)).addScaledVector(w, Math.sin(ph))
      pos.push(pts[i].x + d.x * r, pts[i].y + d.y * r, pts[i].z + d.z * r)
      nor.push(d.x, d.y, d.z)
      aS.push(s)
    }
  }
  for (let i = 0; i < n - 1; i++) for (let j = 0; j < radial; j++) {
    const a = i * (radial + 1) + j, b = a + radial + 1
    idx.push(a, b, a + 1, b, b + 1, a + 1)
  }
  const g = new BufferGeometry()
  g.setAttribute('position', new BufferAttribute(new Float32Array(pos), 3))
  g.setAttribute('normal', new BufferAttribute(new Float32Array(nor), 3))
  g.setAttribute('aS', new BufferAttribute(new Float32Array(aS), 1))
  g.setIndex(idx)
  return { geom: g, length: s - s0 }
}

/** Fuel core / stripes: one continuous tube along the rounded path (straights + elbows). */
function pipeGeometry(p: PipeRun, r: number) {
  const pts: Vector3[] = []
  for (const part of roundCorners(trimmed(p))) {
    const seg = part.kind === 'straight' ? [part.a, part.b] : part.pts
    for (const v of seg) if (!pts.length || pts[pts.length - 1].distanceTo(v) > 1e-5) pts.push(v)
  }
  if (pts.length < 2) pts.push(...trimmed(p).slice(0, 2))
  const t = sweepTube(pts, r, 16, 0)
  return { geom: t.geom.toNonIndexed(), length: t.length }
}

/** Instance transforms of the glass shells (straight legs) and the swept elbow geometry (bends). */
function glassInstances(pipes: PipeRun[]) {
  const runs: Matrix4[] = [], bends: BufferGeometry[] = []
  const X = new Vector3(1, 0, 0)
  for (const p of pipes) {
    const k = p.radius / GLASS.outerR
    for (const part of roundCorners(trimmed(p))) {
      if (part.kind === 'arc') { bends.push(sweepTube(part.pts, p.radius, 24, 0).geom); continue }
      const L = part.a.distanceTo(part.b)
      if (L < 1e-4) continue
      const q = new Quaternion().setFromUnitVectors(X, part.b.clone().sub(part.a).normalize())
      runs.push(new Matrix4().compose(part.a.clone().add(part.b).multiplyScalar(0.5), q, new Vector3(L / GLASS.length, k, k)))
    }
  }
  return { runs, bends }
}

/**
 * The glass pipe GLB is a closed tube segment: its flat end rims (faces whose normal is along the
 * tube axis, X) show as a ring wherever one instance meets an elbow or the next run. The instanced
 * copy keeps only the cylindrical walls; the source GLB is not modified.
 */
function withoutEndFaces(src: BufferGeometry) {
  const g = src.index ? src.toNonIndexed() : src
  const pos = g.getAttribute('position')
  const keep: number[] = []
  const a = new Vector3(), b = new Vector3(), c = new Vector3()
  for (let t = 0; t < pos.count; t += 3) {
    a.fromBufferAttribute(pos, t); b.fromBufferAttribute(pos, t + 1); c.fromBufferAttribute(pos, t + 2)
    const n = b.clone().sub(a).cross(c.clone().sub(a))
    if (n.lengthSq() < 1e-14 || Math.abs(n.normalize().x) < 0.7) keep.push(t, t + 1, t + 2)
  }
  const out = new BufferGeometry()
  for (const name of Object.keys(g.attributes)) {
    const at = g.getAttribute(name) as BufferAttribute
    const arr = new (at.array.constructor as Float32ArrayConstructor)(keep.length * at.itemSize)
    keep.forEach((v, i) => { for (let k = 0; k < at.itemSize; k++) arr[i * at.itemSize + k] = at.array[v * at.itemSize + k] })
    out.setAttribute(name, new BufferAttribute(arr, at.itemSize, at.normalized))
  }
  log('info', `Pipes: glass pipe.glb end rims removed from the instanced copy (${(pos.count - keep.length) / 3} of ${pos.count / 3} triangles).`)
  return out
}

function GlassShells({ pipes }: { pipes: PipeRun[] }) {
  const gltf = useGLTF(GLASS_URL!)
  const gl = useThree((t) => t.gl)
  const env = useMemo(() => {
    const pm = new PMREMGenerator(gl)
    const t = pm.fromScene(new RoomEnvironment(), 0.04).texture
    pm.dispose()
    return t
  }, [gl])
  const { geom, mat } = useMemo(() => {
    let mesh: Mesh | null = null
    gltf.scene.updateMatrixWorld(true)
    gltf.scene.traverse((o) => { if (!mesh && (o as Mesh).isMesh && /Glass_Pipe/i.test(o.name)) mesh = o as Mesh })
    if (!mesh) throw new Error('glass pipe.glb: node GP-01_Transparent_Glass_Pipe not found')
    const m = mesh as Mesh
    const g = withoutEndFaces(m.geometry.clone().applyMatrix4(m.matrixWorld))
    const authored = m.material as MeshPhysicalMaterial
    const glass = new MeshPhysicalMaterial({
      color: new Color('#5d7f97'), roughness: authored.roughness ?? 0.03, metalness: 0, ior: authored.ior ?? 1.45,
      transparent: true, opacity: 1, depthWrite: false, side: DoubleSide,
      clearcoat: 1, clearcoatRoughness: 0.03, specularIntensity: 1, envMap: env, envMapIntensity: 1.1,
    })
    // Glass look without a transmission pass: view-angle (Fresnel) alpha — clear across the bore so the
    // content stays visible, dense steel-blue toward the silhouette so the tube reads against the grey deck
    // even in the whole-plant view.
    glass.onBeforeCompile = (sh) => {
      sh.fragmentShader = sh.fragmentShader.replace('#include <dithering_fragment>', `#include <dithering_fragment>
        float glassFacing = abs(dot(normalize(normal), normalize(vViewPosition)));
        gl_FragColor.a = mix(0.9, 0.07, pow(glassFacing, 0.5));`)
    }
    glass.customProgramCacheKey = () => 'glass-fresnel-v2'
    glass.name = 'GP_Clear_Glass (instanced)'
    return { geom: g, mat: glass }
  }, [gltf, env])
  const { runs, bends } = useMemo(() => glassInstances(pipes), [pipes])
  const runMesh = useMemo(() => {
    const im = new InstancedMesh(geom, mat, runs.length)
    runs.forEach((m, i) => im.setMatrixAt(i, m))
    im.instanceMatrix.needsUpdate = true
    im.computeBoundingSphere()
    im.renderOrder = 3
    im.name = 'glass pipe.glb × runs'
    return im
  }, [geom, mat, runs])
  const jointMesh = useMemo(() => {
    const g = bends.length ? mergeGeometries(bends, false)! : new BufferGeometry()
    const m = new Mesh(g, mat)
    g.computeBoundingSphere()
    m.renderOrder = 3
    m.name = 'glass pipe elbows (LR, swept)'
    return m
  }, [mat, bends])
  useEffect(() => { log('info', `Pipes: glass pipe.glb instanced on ${runs.length} straight runs + ${bends.length} long-radius elbows (${pipes.length} lines).`) }, [runs, bends, pipes])
  return (
    <group>
      <primitive object={runMesh} />
      <primitive object={jointMesh} />
    </group>
  )
}

/** Fallback when glass pipe.glb is missing / fails: plain steel shells (reported in the log). */
function SteelShells({ pipes }: { pipes: PipeRun[] }) {
  const built = useMemo(() => pipes.map((p) => ({ p, geom: pipeGeometry(p, p.radius).geom })), [pipes])
  const steel = useMemo(() => new MeshStandardMaterial({ color: '#8a9099', metalness: 0.55, roughness: 0.42 }), [])
  return <group>{built.map(({ p, geom }) => <mesh key={p.edgeId} geometry={geom} material={steel} />)}</group>
}

const flowVertex = /* glsl */ `
  attribute float aS; varying float vS; varying vec3 vN;
  void main() { vS = aS; vN = normalize(normalMatrix * normal); gl_Position = projectionMatrix * modelViewMatrix * vec4(position * 1.0, 1.0); }`
const flowFragment = /* glsl */ `
  uniform float uTime; uniform float uDir; uniform vec3 uColor; uniform float uLen; varying float vS; varying vec3 vN;
  void main() {
    float s = uDir > 0.0 ? vS : uLen - vS;
    float k = fract((s - uTime * 0.9) / 0.45);
    float stripe = smoothstep(0.0, 0.25, k) * (1.0 - smoothstep(0.55, 0.8, k));
    float light = 0.55 + 0.45 * max(dot(vN, normalize(vec3(0.3, 1.0, 0.5))), 0.0);
    gl_FragColor = vec4(mix(uColor * light, vec3(1.0), 0.35 * stripe), 0.25 + 0.6 * stripe);
  }`

function Pipes({ manager }: { manager: TrainingSequenceManager }) {
  const fuel = useTraining((s) => s.selection.fuel)
  const flowing = useTraining((s) => s.flow.flowingEdges)
  const wetted = useTraining((s) => s.flow.wettedEdges)
  const lineup = useTraining((s) => s.flow.lineupEdges)
  const sourceId = useTraining((s) => s.plan?.manifold.openEndId ?? '')
  const pipes = manager.layout.pipes
  // fuel core inside the glass bore (bore = 0.934 × OD radius for glass pipe.glb)
  const cores = useMemo(() => new Map(pipes.map((p) => {
    const core = pipeGeometry(p, p.radius * (GLASS.boreR / GLASS.outerR) * 0.92)
    const stripes = pipeGeometry(p, p.radius * (GLASS.boreR / GLASS.outerR) * 0.95)
    return [p.edgeId, { core: core.geom, stripes: stripes.geom, length: core.length }]
  })), [pipes])
  const colour = FUEL_INFO[fuel].liquid.surface // same liquid colour as the tank contents
  const wetMat = useMemo(() => new MeshStandardMaterial({ color: colour, metalness: 0.1, roughness: 0.35 }), [colour])
  const lineMat = useMemo(() => new MeshStandardMaterial({ color: colour, transparent: true, opacity: 0.22, depthWrite: false, roughness: 0.6 }), [colour])
  const flowSet = useMemo(() => new Set(flowing), [flowing])
  const wetSet = useMemo(() => new Set(wetted), [wetted])
  const lineSet = useMemo(() => new Set(lineup), [lineup])
  const has = (set: Set<string>, p: PipeRun) => set.has(p.edgeId) || !!p.joins?.some((j) => set.has(j))
  // flow direction per edge: from the source along the flowing sub-graph (BFS distance); tank branches flow away from the tee
  const dirs = useMemo(() => {
    const dist = new Map<string, number>([[sourceId, 0]])
    const q = [sourceId]
    while (q.length) {
      const id = q.shift()!
      for (const { edge, other } of manager.topo.adjacency.get(id) ?? []) if (flowSet.has(edge.id) && !dist.has(other)) { dist.set(other, dist.get(id)! + 1); q.push(other) }
    }
    const out = new Map<string, number>()
    for (const p of pipes) {
      if (p.joins) { if (p.joins.some((j) => flowSet.has(j))) out.set(p.edgeId, 1); continue }
      if (!flowSet.has(p.edgeId)) continue
      const e = manager.topo.edges.get(p.edgeId)
      if (e) out.set(p.edgeId, (dist.get(e.a) ?? 0) <= (dist.get(e.b) ?? 0) ? 1 : -1)
    }
    return out
  }, [flowSet, sourceId, manager, pipes])
  return (
    <group>
      {GLASS_URL ? (
        <AssetBoundary what="glass pipe.glb" fallback={<SteelShells pipes={pipes} />}>
          <Suspense fallback={<SteelShells pipes={pipes} />}><GlassShells pipes={pipes} /></Suspense>
        </AssetBoundary>
      ) : <SteelShells pipes={pipes} />}
      <Fittings fittings={manager.layout.fittings} />
      {pipes.map((p) => {
        const c = cores.get(p.edgeId)!
        const wet = has(wetSet, p)
        const lined = !wet && has(lineSet, p)
        if (!wet && !lined) return null
        return (
          <group key={p.edgeId}>
            <mesh geometry={c.core} material={wet ? wetMat : lineMat} renderOrder={1} />
            {dirs.has(p.edgeId) && <FlowOverlay geom={c.stripes} length={c.length} dir={dirs.get(p.edgeId)!} colour={colour} />}
          </group>
        )
      })}
    </group>
  )
}

/**
 * Joint hardware from layout.fittings (world geometry computed in layout.ts from the measured ports):
 * weld-neck flanges (lathe profile: face ring + hub onto the pipe) with a 3 mm gasket, studs and hex
 * nuts on the bolt circle, concentric reducers, port-size stubs, pipe caps and instrument nipples.
 * Static → merged into one steel mesh + one gasket mesh; studs and nuts are two InstancedMeshes.
 */
const GASKET_M = 0.003
function Fittings({ fittings }: { fittings: Fitting[] }) {
  const built = useMemo(() => {
    const steel: BufferGeometry[] = [], gasket: BufferGeometry[] = []
    const nuts: Matrix4[] = [], studs: Matrix4[] = []
    const Y = new Vector3(0, 1, 0)
    const frame = (at: Vector3, n: Vector3) => new Matrix4().compose(at, new Quaternion().setFromUnitVectors(Y, n.clone().normalize()), new Vector3(1, 1, 1))
    const between = (a: Vector3, b: Vector3, g: BufferGeometry) => {
      const d = b.clone().sub(a)
      g.applyMatrix4(new Matrix4().compose(a.clone().add(b).multiplyScalar(0.5), new Quaternion().setFromUnitVectors(Y, d.clone().normalize()), new Vector3(1, 1, 1)))
      return g
    }
    for (const f of fittings) {
      if (f.kind === 'FLANGE') {
        const t0 = GASKET_M, t1 = t0 + f.thickness, t2 = t1 + f.hubLen
        // lathe profile (radius, distance from the port face along the normal), closed ring
        const prof = [new Vector2(f.pipeR, t0), new Vector2(f.outerR, t0), new Vector2(f.outerR, t1), new Vector2(f.hubR, t1), new Vector2(f.pipeR * 1.03, t2), new Vector2(f.pipeR, t2), new Vector2(f.pipeR, t0)]
        const M = frame(f.at, f.normal)
        steel.push(new LatheGeometry(prof, 48).applyMatrix4(M))
        const gIn = f.pipeR * 0.99, gOut = Math.max(gIn + 0.01, f.boltCircleR - f.boltR * 1.3)
        gasket.push(new LatheGeometry([new Vector2(gIn, 0), new Vector2(gOut, 0), new Vector2(gOut, GASKET_M), new Vector2(gIn, GASKET_M), new Vector2(gIn, 0)], 48).applyMatrix4(M))
        const w = new Vector3().crossVectors(f.normal, f.up).normalize()
        const nutH = f.boltR * 1.6
        for (let i = 0; i < f.bolts; i++) {
          const th = ((i + 0.5) * 2 * Math.PI) / f.bolts
          const c = f.at.clone().addScaledVector(f.up, Math.cos(th) * f.boltCircleR).addScaledVector(w, Math.sin(th) * f.boltCircleR)
          const q = new Quaternion().setFromUnitVectors(Y, f.normal)
          nuts.push(new Matrix4().compose(c.clone().addScaledVector(f.normal, t1 + nutH / 2), q, new Vector3(f.boltR * 1.73, nutH, f.boltR * 1.73)))
          const s0 = -f.studFront, s1 = t1 + f.studBack - f.thickness
          studs.push(new Matrix4().compose(c.clone().addScaledVector(f.normal, (s0 + s1) / 2), q, new Vector3(f.boltR * 0.95, s1 - s0, f.boltR * 0.95)))
        }
      } else if (f.kind === 'REDUCER') {
        steel.push(between(f.a, f.b, new CylinderGeometry(f.rB, f.rA, f.a.distanceTo(f.b), 40, 1, true)))
      } else if (f.kind === 'STUB') {
        steel.push(between(f.a, f.b, new CylinderGeometry(f.r, f.r, f.a.distanceTo(f.b), f.r < 0.02 ? 16 : 40, 1, false)))
      } else if (f.kind === 'CAP') {
        steel.push(new CylinderGeometry(f.r, f.r, f.thickness, 40, 1, false).applyMatrix4(frame(f.at, f.normal)))
      }
    }
    const merge = (gs: BufferGeometry[]) => (gs.length ? mergeGeometries(gs.map((g) => { const n = g.toNonIndexed(); n.deleteAttribute('uv'); return n }), false) : null)
    return { steel: merge(steel), gasket: merge(gasket), nuts, studs }
  }, [fittings])
  const mats = useMemo(() => ({
    steel: new MeshStandardMaterial({ color: '#6f7781', metalness: 0.6, roughness: 0.36, side: DoubleSide }),
    gasket: new MeshStandardMaterial({ color: '#1f2226', metalness: 0, roughness: 0.9 }),
    bolt: new MeshStandardMaterial({ color: '#3a3f45', metalness: 0.7, roughness: 0.32 }),
  }), [])
  const inst = (geo: BufferGeometry, list: Matrix4[], name: string) => {
    const im = new InstancedMesh(geo, mats.bolt, list.length)
    list.forEach((m, i) => im.setMatrixAt(i, m))
    im.instanceMatrix.needsUpdate = true
    im.computeBoundingSphere()
    im.name = name
    im.raycast = () => {}
    return im
  }
  const nutMesh = useMemo(() => inst(new CylinderGeometry(1, 1, 1, 6), built.nuts, 'flange nuts'), [built]) // eslint-disable-line react-hooks/exhaustive-deps
  const studMesh = useMemo(() => inst(new CylinderGeometry(1, 1, 1, 10), built.studs, 'flange studs'), [built]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { log('info', `Joints: ${fittings.filter((f) => f.kind === 'FLANGE').length} flanges (${built.nuts.length} studs), ${fittings.filter((f) => f.kind === 'REDUCER').length} reducers, ${fittings.filter((f) => f.kind === 'CAP').length} caps.`) }, [fittings, built])
  return (
    <group name="pipe joints">
      {built.steel && <mesh geometry={built.steel} material={mats.steel} raycast={() => {}} castShadow={false} />}
      {built.gasket && <mesh geometry={built.gasket} material={mats.gasket} raycast={() => {}} />}
      <primitive object={nutMesh} />
      <primitive object={studMesh} />
    </group>
  )
}

function FlowOverlay({ geom, length, dir, colour }: { geom: BufferGeometry; length: number; dir: number; colour: string }) {
  const mat = useMemo(() => new ShaderMaterial({
    vertexShader: flowVertex, fragmentShader: flowFragment, transparent: true, depthWrite: false,
    uniforms: { uTime: { value: 0 }, uDir: { value: dir }, uColor: { value: new Color(colour) }, uLen: { value: length } },
  }), [dir, colour, length])
  useFrame((_, dt) => { mat.uniforms.uTime.value += dt * Math.max(0.25, get().timeScale) })
  return <mesh geometry={geom} material={mat} renderOrder={2} />
}

// ------------------------------------------------------------------------------ deck + stiles
const SHOW_GRID = false

function Deck({ manager }: { manager: TrainingSequenceManager }) {
  const showDiagram = useTraining((s) => s.showDiagram)
  const b = manager.layout.bounds
  const w = b.maxX - b.minX + 8, d = b.maxZ - b.minZ + 8
  const cx = (b.minX + b.maxX) / 2, cz = (b.minZ + b.maxZ) / 2
  return (
    <group>
      <mesh rotation-x={-Math.PI / 2} position={[cx, -0.001, cz]} receiveShadow>
        <planeGeometry args={[w, d]} />
        <meshStandardMaterial color="#c4c9cf" transparent opacity={0.42} roughness={0.95} side={DoubleSide} depthWrite={false} />
      </mesh>
      {/* workspace grid hidden on request (set SHOW_GRID = true to draw the 1 m grid again) */}
      {SHOW_GRID && <gridHelper args={[Math.ceil(Math.max(w, d)), Math.ceil(Math.max(w, d)), '#b3b8be', '#c2c6cb']} position={[cx, 0.001, cz]} />}
      {showDiagram && <TraceImage manager={manager} />}
    </group>
  )
}

function TraceImage({ manager }: { manager: TrainingSequenceManager }) {
  const trace = getDiagram()?.trace
  const tex = useMemo(() => {
    if (!trace?.dataUrl) return null
    const t = new TextureLoader().load(trace.dataUrl)
    t.colorSpace = SRGBColorSpace
    return t
  }, [trace])
  if (!trace || !tex) return null
  const a = manager.layout.toWorld({ x: trace.x, y: trace.y }), c = manager.layout.toWorld({ x: trace.x + trace.width, y: trace.y + trace.height })
  return (
    <mesh rotation-x={-Math.PI / 2} position={[(a.x + c.x) / 2, 0.004, (a.z + c.z) / 2]}>
      <planeGeometry args={[c.x - a.x, c.z - a.z]} />
      <meshBasicMaterial map={tex} transparent opacity={0.55} depthWrite={false} />
    </mesh>
  )
}

/** Crossover stiles (ladders over pipes) are hidden on request; navigation still uses them, so the
 *  engineer steps over pipes at the same places. Set true to draw them again. */
const SHOW_STILES = false

function Stiles({ manager }: { manager: TrainingSequenceManager }) {
  const S = SIM.stile
  const mat = useMemo(() => new MeshStandardMaterial({ color: '#d29a2a', metalness: 0.3, roughness: 0.6 }), [])
  const rail = useMemo(() => new MeshStandardMaterial({ color: '#5b6168', metalness: 0.5, roughness: 0.5 }), [])
  return (
    <group>
      {manager.nav.stiles.map((st) => {
        const yaw = Math.atan2(st.axis.x, st.axis.z)
        return (
          <group key={st.id} position={[st.centre.x, 0, st.centre.z]} rotation-y={yaw}>
            {S.treadOffsetsM.map((off, i) => (
              <mesh key={i} position={[0, S.treadHeightsM[i] - 0.015, off]} material={mat} receiveShadow>
                <boxGeometry args={[S.widthM, 0.03, S.treadDepthM]} />
              </mesh>
            ))}
            {[-1, 1].map((sd) => (
              <group key={sd} position={[(sd * S.widthM) / 2, 0, 0]}>
                {/* stringer under the treads, two posts and a handrail */}
                <mesh position={[0, 0.3, 0]} material={rail}><boxGeometry args={[0.02, 0.05, S.halfLengthM * 2]} /></mesh>
                {[-1, 1].map((e) => <mesh key={e} position={[0, 0.775, e * (S.halfLengthM - 0.05)]} material={rail}><cylinderGeometry args={[0.016, 0.016, 1.55, 8]} /></mesh>)}
                <mesh position={[0, 1.55, 0]} rotation-x={Math.PI / 2} material={rail}><cylinderGeometry args={[0.018, 0.018, S.halfLengthM * 2 - 0.1, 8]} /></mesh>
              </group>
            ))}
          </group>
        )
      })}
    </group>
  )
}

// ------------------------------------------------------------------------------ components
function Placeholder({ pc, note }: { pc: PlacedComponent; note: string }) {
  const h = pc.obb?.h ?? [0.12, 0.12, 0.12]
  const c = pc.obb?.c ?? pc.position.toArray()
  const geo = useMemo(() => new BoxGeometry(h[0] * 2, h[1] * 2, h[2] * 2), [h])
  return (
    <group name={`placeholder: ${note}`} position={c as [number, number, number]} onClick={inspect(pc.id)}>
      <mesh geometry={geo}><meshStandardMaterial color="#e3a43a" transparent opacity={0.45} /></mesh>
      <lineSegments geometry={useMemo(() => new EdgesGeometry(geo), [geo])}><lineBasicMaterial color="#9a5b00" /></lineSegments>
    </group>
  )
}

/**
 * A tank is being filled when the procedure's supply is running and the flow result reaches the
 * intended tank (the same condition that integrates tank volume). tankId null = any tank.
 */
function tankFilling(s: ReturnType<typeof get>, manager: TrainingSequenceManager, tankId: string | null) {
  const running = s.status === 'RUNNING' || s.status === 'WAITING'
  if (!running || s.flow.supply === 'STOPPED' || s.flow.rateM3h <= 0 || !manager.flowResult?.intendedReached) return false
  return tankId === null || s.plan?.tankId === tankId
}

function GlbComponent({ pc, manager }: { pc: PlacedComponent; manager: TrainingSequenceManager }) {
  const gltf = useGLTF(pc.rec.glbUrl!)
  const inst = useMemo(() => instantiate(prepareGlb(pc.rec.glbUrl!, gltf.scene, pc.rec.manifest!), gltf.scene), [gltf, pc])
  const scene = inst.root
  // tank contents (clear shell + fuel filled to the live level with waves) — before the glass scan
  const liquid = useMemo(() => {
    const m = pc.rec.manifest!
    if (m.mechanism.kind !== 'TANK') return null
    // inflow enters through the bottom nozzles a pipe is connected to (their blind flanges are hidden)
    const inlets = m.mounting.kind === 'TANK_ON_DECK'
      ? m.mounting.nozzles.filter((n) => n.blindNodes.some((b) => pc.hiddenNodes.includes(b))).map((n) => ({ x: n.port.pos[0], z: n.port.pos[2] }))
      : []
    return new TankLiquid(inst.root, inst.mechanismRoot, inlets)
  }, [inst, pc])
  useEffect(() => liquid?.attach(), [liquid])
  // A001 vent head: the GLB's steam was a Blender smoke sim (only its domain + controller exported)
  const steam = useMemo(() => ((pc.rec.manifest!.effectNodes ?? []).includes('Steam_Volume_Domain') ? new SteamPlume() : null), [pc])
  useEffect(() => { if (!steam) return; inst.root.add(steam.points); return () => { inst.root.remove(steam.points) } }, [steam, inst])
  const glass = useMemo(() => transmissiveMeshes(inst.root), [inst, liquid])
  const binding = useMemo(() => new MechanismBinding(inst.mechanismRoot, pc.rec.manifest!), [inst, pc])
  // per-instance hidden parts (blind flanges of tank nozzles that a pipe is connected to)
  useEffect(() => {
    for (const n of pc.hiddenNodes) {
      const o = inst.mechanismRoot.getObjectByName(n)
      if (o) o.visible = false
      else log('warn', `${pc.id}: node ${n} not found in ${pc.rec.glbId}.glb — cannot hide it for the pipe connection.`)
    }
  }, [inst, pc])
  // detail LOD: small fastener parts are not drawn when the camera is far away
  const centre = useMemo(() => new Vector3(...(pc.obb?.c ?? pc.position.toArray())), [pc])
  const showDetail = useRef<boolean | null>(null)
  useEffect(() => {
    if (binding.missing.length) log('error', `${pc.id} (${pc.rec.glbId}): mechanism nodes missing in GLB — ${binding.missing.join(', ')}. Valve verification falls back to logical state.`)
  }, [binding, pc])
  const t = useRef(0)
  const camPos = useMemo(() => new Vector3(), [])
  useFrame(({ camera, size }, dt) => {
    t.current += dt
    // world position: on the phone the camera sits in a rig group (WebXR)
    const cd = camera.getWorldPosition(camPos).distanceTo(centre)
    if (steam) {
      steam.setPixelScale(size.height, (camera as PerspectiveCamera).fov ?? 38)
      steam.step(dt, tankFilling(get(), manager, null), 40)
    }
    const near = cd < RENDER.detailDistanceM + (pc.obb ? Math.hypot(...pc.obb.h) : 0)
    if (near !== showDetail.current) {
      showDetail.current = near
      inst.detail.visible = near
      for (const g of glass) g.mesh.material = cd < RENDER.transmissionNearM ? g.authored : g.standIn
    }
    if (near) for (const g of glass) g.mesh.material = cd < RENDER.transmissionNearM ? g.authored : g.standIn
    const s = get()
    const mech = pc.rec.manifest!.mechanism
    if (pc.rec.cls === 'valve') {
      const v = s.valves[pc.id]
      if (v) {
        const shown = binding.setOpening(v.opening)
        if (shown !== null) manager.valves.reportMechanism(pc.id, shown)
      }
    } else if (mech.kind === 'GAUGE') {
      binding.setPressure(manager.flowResult?.wettedGauges.includes(pc.id) ? s.flow.pressureKgfCm2 : 0)
    } else if (mech.kind === 'TANK') {
      const lvl = (s.tankVolumes[pc.id] ?? 0) / SIM.process.visualTankVolumeM3
      const top = binding.setTank(lvl, s.flow.alarms.length > 0 && s.plan?.tankId === pc.id, t.current)
      if (liquid) liquid.setColours(FUEL_INFO[s.selection.fuel].liquid.body, FUEL_INFO[s.selection.fuel].liquid.surface)
      if (liquid && top !== null) liquid.update(dt, top, tankFilling(s, manager, pc.id), s.flow.alarms.length > 0 && s.plan?.tankId === pc.id, size.height, (camera as PerspectiveCamera).fov ?? 38)
    }
  })
  return (
    <group userData={{ glbId: pc.rec.glbId }} matrixAutoUpdate={false} matrix={pc.matrix} onClick={inspect(pc.id)}>
      <primitive object={scene} />
    </group>
  )
}

function Components({ manager }: { manager: TrainingSequenceManager }) {
  return (
    <group>
      {[...manager.layout.components.values()].map((pc) => {
        const m = placementManifest(pc.rec)
        if (!m || !pc.rec.glbUrl) {
          const note = pc.rec.cls === 'unknownInline' ? `${pc.rec.glbId} drawn as "${pc.rec.name}" — unidentified` : `glb_id ${pc.rec.glbId} — no asset`
          return <Placeholder key={pc.id} pc={pc} note={note} />
        }
        return (
          <AssetBoundary key={pc.id} what={`GLB ${pc.rec.glbId}.glb for ${pc.id}`} fallback={<Placeholder pc={pc} note={`${pc.rec.glbId}.glb failed to load`} />}>
            <Suspense fallback={null}><GlbComponent pc={pc} manager={manager} /></Suspense>
          </AssetBoundary>
        )
      })}
    </group>
  )
}

function Highlight({ manager }: { manager: TrainingSequenceManager }) {
  const active = useTraining((s) => s.activeComponentId)
  const inspected = useTraining((s) => s.inspectedComponentId)
  const focus = useTraining((s) => s.scenario.focusComponentId)
  return (
    <>
      {active && <HighlightBox manager={manager} id={active} colour={ACCENT} />}
      {inspected && inspected !== active && <HighlightBox manager={manager} id={inspected} colour="#2563eb" />}
      {focus && focus !== active && focus !== inspected && <HighlightBox manager={manager} id={focus} colour="#f59e0b" />}
      <HazardZone />
    </>
  )
}

/** Scenario: affected bunkering area while the H₂S emergency is active (restricted for personnel). */
function HazardZone() {
  const zone = useTraining((s) => s.scenario.hazardZone)
  const fill = useRef<MeshBasicMaterial>(null)
  useFrame(({ clock }) => { if (fill.current) fill.current.opacity = 0.16 + 0.1 * Math.sin(clock.elapsedTime * 5) })
  if (!zone) return null
  return (
    <group position={[zone.x, 0.012, zone.z]} rotation-x={-Math.PI / 2}>
      <mesh renderOrder={4}><circleGeometry args={[zone.r, 64]} /><meshBasicMaterial ref={fill} color="#dc2626" transparent opacity={0.2} depthWrite={false} /></mesh>
      <mesh renderOrder={4}><ringGeometry args={[zone.r - 0.08, zone.r, 96]} /><meshBasicMaterial color="#dc2626" transparent opacity={0.9} depthWrite={false} /></mesh>
    </group>
  )
}

function HighlightBox({ manager, id, colour }: { manager: TrainingSequenceManager; id: string; colour: string }) {
  const pc = manager.layout.components.get(id)
  const ring = useRef<Object3D>(null)
  const obb = pc?.obb
  const geo = useMemo(() => (obb ? new EdgesGeometry(new BoxGeometry(obb.h[0] * 2 + 0.06, obb.h[1] * 2 + 0.06, obb.h[2] * 2 + 0.06)) : null), [obb])
  const basis = useMemo(() => {
    if (!obb) return new Matrix4()
    const m = new Matrix4().makeBasis(new Vector3(...obb.u[0]), new Vector3(...obb.u[1]), new Vector3(...obb.u[2]))
    m.setPosition(obb.c[0], obb.c[1], obb.c[2])
    return m
  }, [obb])
  useFrame(({ clock }) => { if (ring.current) { const k = 1 + 0.12 * Math.sin(clock.elapsedTime * 4); ring.current.scale.set(k, k, k) } })
  if (!pc || !obb || !geo) return null
  const r = Math.max(0.35, Math.hypot(obb.h[0], obb.h[2]) + 0.2)
  const top = obb.c[1] + Math.abs(obb.u[0][1]) * obb.h[0] + Math.abs(obb.u[1][1]) * obb.h[1] + Math.abs(obb.u[2][1]) * obb.h[2]
  const portColour = (role: string) => (role === 'inlet' ? '#2563eb' : role === 'outlet' ? '#ea580c' : '#16a34a')
  return (
    <group>
      {pc.ports.filter((p) => p.world).map((p, i) => (
        <mesh key={i} position={p.world!} renderOrder={5}>
          <sphereGeometry args={[0.035, 16, 10]} />
          <meshBasicMaterial color={portColour(p.role)} depthTest={false} transparent opacity={0.95} />
        </mesh>
      ))}
      <lineSegments geometry={geo} matrixAutoUpdate={false} matrix={basis}><lineBasicMaterial color={colour} depthTest={false} transparent opacity={0.9} /></lineSegments>
      <mesh ref={ring} rotation-x={-Math.PI / 2} position={[obb.c[0], Math.max(0.006, top < 0.02 ? 0.006 : 0.006), obb.c[2]]}>
        <ringGeometry args={[r, r + 0.05, 48]} />
        <meshBasicMaterial color={colour} transparent opacity={0.75} depthWrite={false} />
      </mesh>
    </group>
  )
}

/** One DOM label (#scene-label in the viewport) projected onto the active / inspected component. */
function LabelProjector({ manager }: { manager: TrainingSequenceManager }) {
  const { camera, size } = useThree()
  const lastId = useRef<string | null>(null)
  const v = useMemo(() => new Vector3(), [])
  useFrame(() => {
    const el = document.getElementById('scene-label')
    if (!el) return
    const s = get()
    const id = s.activeComponentId ?? s.inspectedComponentId
    const pc = id ? manager.layout.components.get(id) : null
    if (!pc?.obb) { el.style.display = 'none'; lastId.current = null; return }
    if (lastId.current !== id) {
      lastId.current = id
      el.innerHTML = `<b>${pc.rec.glbId}</b> ${CLASS_LABEL[pc.rec.cls]}<br/><span>${pc.id}</span>`
      el.style.borderColor = id === s.activeComponentId ? ACCENT : '#2563eb'
    }
    const o = pc.obb
    const top = o.c[1] + Math.abs(o.u[0][1]) * o.h[0] + Math.abs(o.u[1][1]) * o.h[1] + Math.abs(o.u[2][1]) * o.h[2]
    v.set(o.c[0], Math.max(top, 0.2) + 0.3, o.c[2]).project(camera)
    if (v.z > 1) { el.style.display = 'none'; return }
    el.style.display = 'block'
    el.style.transform = `translate(-50%, -100%) translate(${((v.x + 1) / 2) * size.width}px, ${((1 - v.y) / 2) * size.height}px)`
  })
  return null
}

// ------------------------------------------------------------------------------ engineer
function Engineer({ manager }: { manager: TrainingSequenceManager }) {
  const url = GLB_FILES[ENGINEER_ASSET.file.replace('.glb', '')]?.url
  if (!url) { log('error', `Engineer GLB ${ENGINEER_ASSET.file} is missing from src/assets/GLB.`); return null }
  return (
    <AssetBoundary what="Engineer" fallback={<EngineerFallback manager={manager} />}>
      <Suspense fallback={null}><EngineerRig manager={manager} url={url} /></Suspense>
    </AssetBoundary>
  )
}

function EngineerRig({ manager, url }: { manager: TrainingSequenceManager; url: string }) {
  const gltf = useGLTF(url)
  const { root, anim } = useMemo(() => {
    const model = cloneSkinned(gltf.scene)
    const root = new Group()
    root.add(model)
    const anim = new HumanAnimationController(root, model)
    return { root, anim }
  }, [gltf])
  useEffect(() => {
    if (gltf.animations.length) log('info', `Engineer clips: ${gltf.animations.map((a) => `${a.name} (${a.tracks.length} tracks, ${a.duration.toFixed(2)} s)`).join(', ')} — rest-pose only; motion is procedural (IK + footstep planner).`)
    log('info', `Engineer rig bound: ${anim.bones.size} bones, height ${anim.heightM.toFixed(2)} m.`)
  }, [gltf, anim])
  useEffect(() => { manager.rig = anim; return () => { if (manager.rig === anim) manager.rig = null } }, [anim, manager])
  const t = useRef(0), auditT = useRef(0), epoch = useRef(-1), reported = useRef(new Set<string>())
  const camPos = useMemo(() => new Vector3(), [])
  useFrame(({ camera }, dt) => {
    // First-person / VR views: the engineer is hidden only while the camera is inside or right next to
    // him (he would block the view). FPP is camera-only: he is not re-posed (no skeletal / IK update).
    const s = get()
    if (s.fpp || s.vrCamera || RENDER.mobile) {
      const L = manager.loco, c = camera.getWorldPosition(camPos)
      root.visible = !(Math.hypot(c.x - L.pos.x, c.z - L.pos.z) < SIM.fpp.hideEngineerWithinM && c.y < anim.heightM + 0.3)
      if (s.fpp) return
    } else if (!root.visible) root.visible = true
    t.current += dt
    if (epoch.current !== manager.epoch) { epoch.current = manager.epoch; anim.resetAudit(); reported.current.clear() }
    const L = manager.loco, f = manager.frame
    anim.pose({
      dt, rootX: L.pos.x, rootZ: L.pos.z, yaw: L.yaw, speed: L.speed, feet: L.feet,
      crouch: f?.crouch ?? 0, lean: f?.lean ?? 0, lookAt: f?.lookAt ?? null, hands: f?.hands ?? { L: null, R: null }, time: t.current,
    })
    // foot-slide monitor: a planted foot must not move between frames
    if (anim.audit.lastDriftM > 0.005) {
      const key = `drift ${manager.interactionLabel ?? manager.loco.mode}`
      if (!reported.current.has(key)) { reported.current.add(key); log('warn', `Planted foot moved ${(anim.audit.lastDriftM * 1000).toFixed(0)} mm at ${manager.interactionLabel ?? 'locomotion'} (mode ${manager.loco.mode}, crouch ${(f?.crouch ?? 0).toFixed(2)}, lean ${(f?.lean ?? 0).toFixed(2)}).`) }
    }
    // reach monitor: while the hands hold an operating element the grip must be reached
    if (f?.handsOnElement) {
      const err = Math.max(anim.audit.lastReachErrorM.L, anim.audit.lastReachErrorM.R)
      const key = manager.interactionLabel ?? ''
      if (err > 0.05 && !reported.current.has(key)) { reported.current.add(key); log('warn', `Hand reach error ${(err * 1000).toFixed(0)} mm at ${key} — grip not fully reached.`) }
    }
    auditT.current += dt
    if (auditT.current > 0.5) {
      auditT.current = 0
      const a = anim.audit, cur = get().animationAudit
      if (a.maxPlantedDriftM !== cur.maxPlantedDriftM || a.maxReachErrorM !== cur.maxReachErrorM) trainingStore.setState({ animationAudit: { maxPlantedDriftM: a.maxPlantedDriftM, maxReachErrorM: a.maxReachErrorM } })
    }
  }, -1)
  return <primitive object={root} />
}

/** Shown only if the engineer GLB fails: a capsule at the engineer's position (error is logged). */
function EngineerFallback({ manager }: { manager: TrainingSequenceManager }) {
  const g = useRef<Group>(null)
  useFrame(() => { if (g.current) { g.current.position.set(manager.loco.pos.x, 0, manager.loco.pos.z); g.current.rotation.y = manager.loco.yaw } })
  return (
    <group ref={g}>
      <mesh position={[0, 0.9, 0]}><capsuleGeometry args={[0.22, 1.3, 6, 12]} /><meshStandardMaterial color="#ef4444" /></mesh>
    </group>
  )
}

// ------------------------------------------------------------------------------ sim + camera
function SimDriver({ manager }: { manager: TrainingSequenceManager }) {
  const gl = useThree((s) => s.gl)
  const scene = useThree((s) => s.scene)
  useEffect(() => { const w = window as unknown as { __training?: Record<string, unknown> }; if (w.__training) { w.__training.renderer = gl; w.__training.scene = scene } }, [gl, scene])
  useFrame((_, dt) => manager.update(dt), -2)
  return null
}

function CameraRig({ manager }: { manager: TrainingSequenceManager }) {
  const controls = useRef<OrbitControlsImpl>(null)
  const { camera } = useThree()
  const viewRequest = useTraining((s) => s.viewRequest)
  const viewAzimuth = useTraining((s) => s.viewAzimuth)
  const viewPreset = useTraining((s) => s.viewPreset)
  // FPP owns the camera: orbit controls and the follow / view logic stand down (see FppCamera)
  const fpp = useTraining((s) => s.fpp)
  const vrCamera = useTraining((s) => s.vrCamera)
  // debug handle (browser verification): camera + orbit controls
  useEffect(() => { const w = window as unknown as { __training?: Record<string, unknown> }; if (w.__training) { w.__training.camera = camera; w.__training.controls = controls.current } })
  const b = manager.layout.bounds
  const overview = useMemo(() => {
    const c = new Vector3((b.minX + b.maxX) / 2, 0, (b.minZ + b.maxZ) / 2)
    const span = Math.max(b.maxX - b.minX, b.maxZ - b.minZ)
    return { target: c, pos: c.clone().add(new Vector3(span * 0.15, span * 0.62, span * 0.72)) }
  }, [b])
  const first = useRef(true)
  // ---- trainer-entered view angle ----------------------------------------------------------
  // Horizontal orbit angle θ = atan2(x, z) of (camera − target), as OrbitControls measures it.
  // A request turns the view there smoothly (shortest way round), then locks OrbitControls'
  // azimuth range to that single value: the view stays at the angle, zoom / pan / tilt stay free.
  const lockRad = useRef<number | null>(null)
  const turn = useRef<{ from: number; delta: number; t: number; dur: number } | null>(null)
  const nowDeg = useRef<number>(NaN)
  const wrapPi = (a: number) => Math.atan2(Math.sin(a), Math.cos(a))
  const setLock = (rad: number | null) => {
    const c = controls.current
    lockRad.current = rad
    if (!c) return
    c.minAzimuthAngle = rad ?? -Infinity
    c.maxAzimuthAngle = rad ?? Infinity
  }
  /** Place the camera at azimuth θ around the current target, keeping distance and height angle. */
  const placeAt = (theta: number) => {
    const c = controls.current
    if (!c) return
    const off = camera.position.clone().sub(c.target)
    const sph = new Spherical().setFromVector3(off)
    sph.theta = theta
    camera.position.copy(c.target).add(new Vector3().setFromSpherical(sph))
  }
  useEffect(() => {
    const c = controls.current
    if (!c || viewAzimuth.seq === 0) return
    if (viewAzimuth.deg === null) {
      setLock(null); turn.current = null
      log('info', 'View angle unlocked: free 360° rotation.')
      return
    }
    fly.current = null
    const target = wrapPi((viewAzimuth.deg * Math.PI) / 180)
    // continue from where an unfinished turn currently is (spinner held down / fast typing)
    const from = lockRad.current ?? c.getAzimuthalAngle()
    setLock(null) // free while turning
    const delta = wrapPi(target - from)
    // small steps (▲▼ one degree at a time) turn quickly, a half turn takes 0.8 s
    turn.current = { from, delta, t: 0, dur: Math.min(0.8, Math.max(0.12, (Math.abs(delta) / Math.PI) * 0.8)) }

    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewAzimuth.seq])
  // ---- standard views (TOP / FRONT / SIDE) --------------------------------------------------
  // Fit the whole plant (layout bounds, equipment height ~4 m) into the camera frustum, fly there
  // (0.9 s eased), then hold the matching angle with the same azimuth lock as the angle input.
  const fly = useRef<{ p0: Vector3; t0: Vector3; p1: Vector3; t1: Vector3; t: number; az: number | null } | null>(null)
  useEffect(() => {
    const c = controls.current
    const kind = viewPreset.kind
    if (!c || viewPreset.seq === 0 || !kind) return
    const cam = camera as PerspectiveCamera
    const cx = (b.minX + b.maxX) / 2, cz = (b.minZ + b.maxZ) / 2, H = 4
    // the 8 corners of the plant box (deck to ~4 m equipment height)
    const corners: Vector3[] = []
    for (const x of [b.minX, b.maxX]) for (const y of [0, H]) for (const z of [b.minZ, b.maxZ]) corners.push(new Vector3(x, y, z))
    /** Smallest distance along dir (from t) at which every corner projects inside 90 % of the view. */
    const fitDistance = (t: Vector3, dir: Vector3) => {
      const probe = cam.clone()
      const inside = (d: number) => {
        probe.position.copy(t).addScaledVector(dir, d)
        if (Math.abs(dir.y) > 0.999) probe.up.set(0, 0, -1); else probe.up.set(0, 1, 0)
        probe.lookAt(t); probe.updateMatrixWorld(); probe.updateProjectionMatrix()
        return corners.every((p) => { const q = p.clone().project(probe); return q.z < 1 && Math.abs(q.x) <= 0.9 && Math.abs(q.y) <= 0.9 })
      }
      let lo = 1, hi = 600
      for (let i = 0; i < 40; i++) { const m = (lo + hi) / 2; if (inside(m)) hi = m; else lo = m }
      return hi
    }
    const elev = (15 * Math.PI) / 180
    const t1 = kind === 'TOP' ? new Vector3(cx, 0, cz) : new Vector3(cx, H / 3, cz)
    const dir = kind === 'TOP' ? new Vector3(0, 1, 0.001).normalize()
      : kind === 'FRONT' ? new Vector3(0, Math.sin(elev), Math.cos(elev))
      : new Vector3(Math.cos(elev), Math.sin(elev), 0)
    const p1 = t1.clone().addScaledVector(dir, fitDistance(t1, dir))
    turn.current = null
    setLock(null)
    fly.current = { p0: camera.position.clone(), t0: c.target.clone(), p1, t1, t: 0, az: wrapPi((VIEW_PRESET_AZIMUTH[kind] * Math.PI) / 180) }
    log('info', `View: ${kind.toLowerCase()} view of the whole plant (held at ${VIEW_PRESET_AZIMUTH[kind]}°${kind === 'TOP' ? ', looking straight down' : ''}).`)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewPreset.seq])
  // ---- map teleport (not FPP): fly to frame the teleported engineer and the component ---------
  const cameraFocus = useTraining((s) => s.cameraFocus)
  useEffect(() => {
    const c = controls.current
    if (!c || cameraFocus.seq === 0 || fpp || vrCamera) return
    const f = new Vector3(...cameraFocus.focus)
    const eng = new Vector3(cameraFocus.x, 1.1, cameraFocus.z)
    const t1 = eng.clone().lerp(f, 0.5)
    const d = f.clone().sub(eng).setY(0)
    if (d.lengthSq() < 1e-6) d.copy(Locomotion.facing(manager.loco.yaw))
    d.normalize()
    const right = new Vector3(-d.z, 0, d.x)
    const p1 = eng.clone().addScaledVector(d, -6.5).addScaledVector(right, 2.2).setY(eng.y + 3.6)
    turn.current = null
    setLock(null)
    trainingStore.setState({ cameraFollow: false })
    fly.current = { p0: camera.position.clone(), t0: c.target.clone(), p1, t1, t: 0, az: null }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cameraFocus.seq])
  useEffect(() => {
    camera.position.copy(overview.pos)
    controls.current?.target.copy(overview.target)
    if (lockRad.current !== null) placeAt(lockRad.current)
    controls.current?.update()
    if (!first.current) trainingStore.setState({ cameraFollow: false })
    first.current = false
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewRequest, overview, camera])
  // ---- follow camera -------------------------------------------------------------------------
  // Walking: chase view behind the engineer (slightly to his right, raised), turning smoothly with
  // his heading. At a component: side view (left or right, whichever has the clearer line of sight
  // past pipes and other bodies), chosen once per visit, then back to the chase view.
  const camYaw = useRef<number | null>(null)
  const work = useRef<{ id: string; side: Vector3; d: Vector3 } | null>(null)
  const prevStatus = useRef<string>('')
  const want = useMemo(() => ({ pos: new Vector3(), target: new Vector3() }), [])
  /** Obstacles (pipes, other components) on the segment a→b: count of sample points inside them. */
  const blocked = (a: Vector3, b: Vector3, skipId: string) => {
    let n = 0
    const p = new Vector3(), q = new Vector3(), ab = new Vector3()
    for (let i = 1; i <= 12; i++) {
      p.copy(a).lerp(b, i / 13)
      for (const pc of manager.layout.components.values()) {
        if (pc.id === skipId || !pc.obb) continue
        const r = Math.hypot(pc.obb.h[0], pc.obb.h[1], pc.obb.h[2])
        if (p.distanceTo(q.set(pc.obb.c[0], pc.obb.c[1], pc.obb.c[2])) < r) { n++; break }
      }
      for (const pipe of manager.layout.pipes) {
        const pts = pipe.points
        let hit = false
        for (let k = 1; k < pts.length && !hit; k++) {
          const s0 = q.copy(pts[k - 1])
          ab.copy(pts[k]).sub(s0)
          const t = Math.max(0, Math.min(1, p.clone().sub(s0).dot(ab) / Math.max(1e-9, ab.lengthSq())))
          if (p.distanceTo(s0.clone().addScaledVector(ab, t)) < pipe.radius + 0.12) hit = true
        }
        if (hit) { n++; break }
      }
    }
    return n
  }
  useFrame((_, dt) => {
    const s = get()
    const c = controls.current
    if (!c || s.fpp || s.vrCamera) return
    // live angle readout (toolbar)
    const deg = Math.round(((c.getAzimuthalAngle() * 180) / Math.PI + 360) % 360)
    if (deg !== nowDeg.current) { nowDeg.current = deg; const el = document.getElementById('cam-angle-now'); if (el) el.textContent = String(deg % 360) }
    // flying to a standard view, then lock its angle
    if (fly.current) {
      const f = fly.current
      f.t = Math.min(1, f.t + dt / 0.9)
      const e = f.t < 0.5 ? 2 * f.t * f.t : 1 - Math.pow(-2 * f.t + 2, 2) / 2
      camera.position.lerpVectors(f.p0, f.p1, e)
      c.target.lerpVectors(f.t0, f.t1, e)
      if (f.t >= 1) { fly.current = null; if (f.az !== null) setLock(f.az) }
      c.update()
      return
    }
    // turning to an entered angle (0.8 s, eased), then lock there
    if (turn.current) {
      const tr = turn.current
      tr.t = Math.min(1, tr.t + dt / tr.dur)
      const e = tr.t < 0.5 ? 2 * tr.t * tr.t : 1 - Math.pow(-2 * tr.t + 2, 2) / 2
      const theta = wrapPi(tr.from + tr.delta * e)
      if (!s.cameraFollow || s.status === 'READY' || s.status === 'LOADING') placeAt(theta)
      if (tr.t >= 1) { turn.current = null; setLock(wrapPi(tr.from + tr.delta)) } else lockRad.current = theta
      if (!s.cameraFollow || s.status === 'READY' || s.status === 'LOADING') { c.update(); return }
    }
    // a procedure start switches the follow camera on
    const running = s.status === 'RUNNING' || s.status === 'WAITING'
    if (running && prevStatus.current !== 'RUNNING' && prevStatus.current !== 'WAITING' && prevStatus.current !== 'PAUSED') {
      if (!s.cameraFollow) trainingStore.setState({ cameraFollow: true })
      camYaw.current = null
    }
    prevStatus.current = s.status
    if (!s.cameraFollow || s.status === 'READY' || s.status === 'LOADING') return
    const eng = manager.loco.pos
    const stage = s.engineer.stage
    const atComp = s.activeComponentId && stage !== 'WALKING' && stage !== 'PLANNING' && stage !== 'IDLE'
    const pc = atComp ? manager.layout.components.get(s.activeComponentId!) : null
    if (pc?.obb) {
      const vc = new Vector3(pc.obb.c[0], pc.obb.c[1], pc.obb.c[2])
      if (work.current?.id !== pc.id) {
        const d = vc.clone().setY(0).sub(new Vector3(eng.x, 0, eng.z))
        if (d.lengthSq() < 1e-6) d.copy(Locomotion.facing(manager.loco.yaw))
        d.normalize()
        const right = new Vector3(-d.z, 0, d.x)
        const mid = vc.clone().lerp(new Vector3(eng.x, 1.2, eng.z), 0.5)
        const cand = [right, right.clone().negate()].map((side) => {
          const cam = mid.clone().addScaledVector(side, 3.4).addScaledVector(d, 0.25).setY(mid.y + 1.3)
          return { side, n: blocked(mid, cam, pc.id) + blocked(new Vector3(eng.x, 1.2, eng.z), cam, pc.id) }
        })
        cand.sort((a, b) => a.n - b.n) // ties keep the right-hand side
        work.current = { id: pc.id, side: cand[0].side, d }
        log('info', `Camera: side view of ${pc.id} from the ${cand[0].side === right ? 'right' : 'left'} (line-of-sight obstructions ${cand[0].n} vs ${cand[1].n}).`)
      }
      const w = work.current!
      // look between the hands and the operating element, from the side (slightly ahead of the shoulders)
      want.target.copy(vc).lerp(new Vector3(eng.x, 1.2, eng.z), 0.3)
      want.pos.copy(want.target).addScaledVector(w.side, 3.4).addScaledVector(w.d, 0.25).setY(want.target.y + 1.3)
    } else {
      work.current = null
      // chase view: smoothed heading so turns do not whip the camera
      const yaw = manager.loco.yaw
      if (camYaw.current === null) camYaw.current = yaw
      const dy = Math.atan2(Math.sin(yaw - camYaw.current), Math.cos(yaw - camYaw.current))
      camYaw.current += dy * (1 - Math.exp(-dt * 1.6))
      const fwd = Locomotion.facing(camYaw.current), left = Locomotion.leftOf(camYaw.current)
      want.target.set(eng.x, 1.0, eng.z).addScaledVector(fwd, 1.2)
      want.pos.set(eng.x, 3.6, eng.z).addScaledVector(fwd, -5.6).addScaledVector(left, -1.6)
    }
    if (lockRad.current !== null) {
      // trainer-locked angle: keep following, but always from the entered direction
      const th = lockRad.current
      want.pos.copy(want.target).add(new Vector3(Math.sin(th) * 5.8, 2.6, Math.cos(th) * 5.8))
    }
    const k = 1 - Math.exp(-dt * 2.4)
    c.target.lerp(want.target, k)
    camera.position.lerp(want.pos, k)
    c.update()
  })
  return <OrbitControls ref={controls} makeDefault enabled={!fpp && !vrCamera} enableDamping dampingFactor={0.12} maxPolarAngle={Math.PI * 0.495} minDistance={0.8} maxDistance={140}
    onStart={() => trainingStore.setState((s) => ({ cameraFollow: false, viewPreset: { kind: null, seq: s.viewPreset.seq } }))} />
}

// ------------------------------------------------------------------------------ root
/**
 * The ship environment itself (lights, deck, pipes, components, engineer) — shared by the laptop
 * simulator and the phone VR page, so both render the same scene from the same assets.
 */
export function PlantWorld({ manager }: { manager: TrainingSequenceManager }) {
  return (
    <>
      <hemisphereLight args={['#ffffff', '#9aa1a8', 0.9]} />
      <directionalLight position={[18, 30, 14]} intensity={1.6} castShadow shadow-mapSize={[2048, 2048]}
        shadow-camera-left={-40} shadow-camera-right={40} shadow-camera-top={40} shadow-camera-bottom={-40} />
      <directionalLight position={[-20, 12, -18]} intensity={0.5} />
      <Deck manager={manager} />
      <Pipes manager={manager} />
      {SHOW_STILES && <Stiles manager={manager} />}
      <Components manager={manager} />
      <Highlight manager={manager} />
      <Engineer manager={manager} />
    </>
  )
}

/** Takes over rendering (priority 1): the frame loop keeps running — the simulation is driven from
 *  useFrame — but the scene is not drawn while the 3D view is hidden (PARAMETERS / SCENARIO tabs). */
function RenderGate({ visible }: { visible: boolean }) {
  useFrame(({ gl, scene, camera }) => { if (visible) gl.render(scene, camera) }, 1)
  return null
}

export function PlantScene({ manager, visible = true }: { manager: TrainingSequenceManager; visible?: boolean }) {
  return (
    <Canvas shadows="percentage" dpr={[1, 1.5]} gl={{ antialias: true, alpha: true }} camera={{ fov: 38, near: 0.05, far: 600, position: [20, 30, 30] }}
      onPointerMissed={() => trainingStore.setState({ inspectedComponentId: null })} style={{ background: 'transparent' }}>
      <SimDriver manager={manager} />
      <RenderGate visible={visible} />
      <PerfProbe />
      <PlantWorld manager={manager} />
      <LabelProjector manager={manager} />
      <CameraRig manager={manager} />
      <FppCamera manager={manager} />
      <HostCameraController manager={manager} />
    </Canvas>
  )
}

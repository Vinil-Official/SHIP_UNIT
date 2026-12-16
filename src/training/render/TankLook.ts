/**
 * Visible tank contents for T001 (rendering only; the GLB file and node names are unchanged).
 *
 * Measured from T001.glb: Transparent_Tank_Shell is a cylinder along native x (|x| ≤ 2.5, radius 1.2,
 * axis at y = 2.45) closed by Left/Right_End_Cover heads 0.5 deep. Both use the material
 * "Acrylic_Clear", which was exported with no colour, alpha or transmission, so three.js drew the
 * shell opaque grey and hid the fuel. Here:
 *  - the shell material becomes clear acrylic (alpha-blended, clear-coat), drawn after the fuel;
 *  - the fuel is the tank interior (lathe of the measured shell, 12 mm inside) filled up to the live
 *    level. The authored MGO_Fuel_Volume is hidden: scaling it vertically (the old method) leaves gaps
 *    at the walls above its authored height and pokes through the shell below it;
 *  - the authored Fuel_Surface (with its baked ripples) is clipped to the interior at every level and
 *    animated with travelling waves — gentle at rest, stronger while the tank is filling;
 *  - Fuel_Bubbles are clipped to the liquid.
 * Liquid colour is a visual choice (golden marine gas oil), not an engineering value.
 */
import { InflowPlume } from './Particles'
import {
  Color, DoubleSide, LatheGeometry, Matrix4, Mesh, MeshPhysicalMaterial, MeshStandardMaterial,
  type Material, type Object3D, type WebGLProgramParametersWithUniforms, Vector2,
} from 'three'

export const TANK_SHELL = { axisY: 2.45, radius: 1.2, halfLength: 2.5, headDepth: 0.5 } as const
const WALL = 0.012
const IN_R = TANK_SHELL.radius - WALL
const IN_HEAD = TANK_SHELL.headDepth - WALL

/** Shared clear acrylic replacing "Acrylic_Clear" (render order 3: after the liquid). */
let acrylic: MeshPhysicalMaterial | null = null
export function clearAcrylic() {
  if (!acrylic) {
    acrylic = new MeshPhysicalMaterial({
      color: new Color('#eef6fa'), metalness: 0, roughness: 0.03, transparent: true, opacity: 0.1,
      depthWrite: false, side: DoubleSide, clearcoat: 1, clearcoatRoughness: 0.03, specularIntensity: 1,
    })
    acrylic.name = 'Acrylic_Clear (clear tank shell)'
    acrylic.userData.renderOrder = 3
  }
  return acrylic
}

/** Swap the shell material on the source scene (once per GLB, before meshes are merged). */
export function applyClearShell(scene: Object3D) {
  let n = 0
  scene.traverse((o) => {
    const m = o as Mesh
    if (m.isMesh && !Array.isArray(m.material) && (m.material as Material).name === 'Acrylic_Clear') {
      m.material = clearAcrylic()
      m.renderOrder = 3
      n++
    }
  })
  return n
}

const GLSL_COMMON = /* glsl */ `
uniform mat4 uWorldToNative;
uniform float uTime;
uniform float uAmp;
uniform float uLevel;
float tankWave(vec2 p, float t) {
  return uAmp * (0.55 * sin(p.x * 2.6 + t * 1.7) + 0.30 * sin(p.y * 3.4 - t * 1.3 + p.x * 1.1)
               + 0.15 * sin((p.x + p.y) * 6.0 + t * 2.9));
}
vec2 tankWaveGrad(vec2 p, float t) {
  float dx = 0.55 * 2.6 * cos(p.x * 2.6 + t * 1.7) + 0.30 * 1.1 * cos(p.y * 3.4 - t * 1.3 + p.x * 1.1)
           + 0.15 * 6.0 * cos((p.x + p.y) * 6.0 + t * 2.9);
  float dz = 0.30 * 3.4 * cos(p.y * 3.4 - t * 1.3 + p.x * 1.1) + 0.15 * 6.0 * cos((p.x + p.y) * 6.0 + t * 2.9);
  return uAmp * vec2(dx, dz);
}
bool tankInside(vec3 n) {
  float dy = n.y - ${TANK_SHELL.axisY.toFixed(3)};
  float ax = max(0.0, abs(n.x) - ${TANK_SHELL.halfLength.toFixed(3)}) / ${IN_HEAD.toFixed(3)};
  return (dy * dy + n.z * n.z) / ${(IN_R * IN_R).toFixed(5)} + ax * ax <= 1.0;
}
varying vec3 vNative;
`

type Uniforms = { uWorldToNative: { value: Matrix4 }; uTime: { value: number }; uAmp: { value: number }; uLevel: { value: number } }

/**
 * mode 'surface': waves displace the mesh and tilt its normal; clipped to the interior.
 * mode 'below': fragments above the (waving) level are discarded; clipped to the interior.
 */
function liquidShader(mat: Material, u: Uniforms, mode: 'surface' | 'below') {
  mat.onBeforeCompile = (sh: WebGLProgramParametersWithUniforms) => {
    Object.assign(sh.uniforms, u)
    sh.vertexShader = GLSL_COMMON + sh.vertexShader
    if (mode === 'surface') {
      // the surface node has no rotation/scale inside the GLB: its local axes are the native axes
      sh.vertexShader = sh.vertexShader
        .replace('#include <beginnormal_vertex>', `#include <beginnormal_vertex>
          vec3 nat0 = (uWorldToNative * modelMatrix * vec4(position, 1.0)).xyz;
          vec2 g = tankWaveGrad(nat0.xz, uTime);
          objectNormal = normalize(objectNormal + vec3(-g.x, 0.0, -g.y));`)
        .replace('#include <begin_vertex>', `#include <begin_vertex>
          transformed.y += tankWave(nat0.xz, uTime);`)
    }
    sh.vertexShader = sh.vertexShader.replace('#include <project_vertex>', `#include <project_vertex>
      vNative = (uWorldToNative * modelMatrix * vec4(transformed, 1.0)).xyz;`)
    sh.fragmentShader = GLSL_COMMON + sh.fragmentShader.replace('#include <clipping_planes_fragment>', `#include <clipping_planes_fragment>
      if (!tankInside(vNative)) discard;
      ${mode === 'below' ? 'if (vNative.y > uLevel + tankWave(vNative.xz, uTime)) discard;' : ''}`)
  }
  mat.customProgramCacheKey = () => `tank-liquid-${mode}`
}

function interiorGeometry() {
  const pts: Vector2[] = []
  const end = TANK_SHELL.halfLength + IN_HEAD
  const N = 64
  for (let i = 0; i <= N; i++) {
    const x = -end + (2 * end * i) / N
    const ax = Math.max(0, Math.abs(x) - TANK_SHELL.halfLength) / IN_HEAD
    pts.push(new Vector2(IN_R * Math.sqrt(Math.max(0, 1 - ax * ax)), x))
  }
  const g = new LatheGeometry(pts, 64)
  g.rotateZ(-Math.PI / 2) // lathe axis y → native x
  g.translate(0, TANK_SHELL.axisY, 0)
  return g
}

/**
 * Fuel height for a volume fraction 0…1 of the measured interior: horizontal cylinder (radius IN_R,
 * length 2·halfLength) with two ellipsoidal heads (depth IN_HEAD). Segment volume:
 *   V(h) = L·[R²·acos((R−h)/R) − (R−h)·√(2Rh − h²)] + (a/R)·π·h²·(3R − h)/3
 * (cylinder segment + ellipsoid cap of both heads). Inverted by bisection; returns native y.
 */
const L_CYL = 2 * TANK_SHELL.halfLength
const segment = (h: number) => {
  const R = IN_R, x = Math.min(2 * R, Math.max(0, h))
  const cyl = R * R * Math.acos((R - x) / R) - (R - x) * Math.sqrt(Math.max(0, 2 * R * x - x * x))
  return L_CYL * cyl + (IN_HEAD / R) * Math.PI * x * x * (3 * R - x) / 3
}
export const TANK_INTERIOR_M3 = segment(2 * IN_R)
export function tankLevelY(fraction: number) {
  const f = Math.max(0, Math.min(1, fraction))
  let lo = 0, hi = 2 * IN_R
  for (let i = 0; i < 40; i++) { const mid = (lo + hi) / 2; if (segment(mid) / TANK_INTERIOR_M3 < f) lo = mid; else hi = mid }
  return TANK_SHELL.axisY - IN_R + (lo + hi) / 2
}
export const TANK_BOTTOM_Y = TANK_SHELL.axisY - IN_R

/** One per tank instance (uniforms carry that instance's world → native matrix). */
export class TankLiquid {
  readonly uniforms: Uniforms = { uWorldToNative: { value: new Matrix4() }, uTime: { value: 0 }, uAmp: { value: 0.01 }, uLevel: { value: 1.3 } }
  readonly volume: Mesh
  readonly found: string[] = []
  private agitation = 0
  /** Fuel entering through the connected bottom nozzle(s) while this tank is being filled. */
  readonly inflow: InflowPlume | null
  /** Red warning beacon on the alarm box: lens (exported without a material) + bulb, per instance. */
  private readonly lens: MeshStandardMaterial
  private readonly bulb: MeshStandardMaterial
  private blinkT = 0
  private readonly bodyMat: MeshStandardMaterial
  private readonly surfaceMat: MeshPhysicalMaterial

  constructor(private readonly nativeRoot: Object3D, mechanismRoot: Object3D, inlets: { x: number; z: number }[] = []) {
    const body = new MeshStandardMaterial({ color: new Color('#c98f12'), emissive: new Color('#5a3a00'), emissiveIntensity: 0.35, roughness: 0.28, metalness: 0, transparent: true, opacity: 0.74, side: DoubleSide, depthWrite: false })
    body.name = 'Tank fuel (interior volume)'
    liquidShader(body, this.uniforms, 'below')
    this.bodyMat = body
    this.volume = new Mesh(interiorGeometry(), body)
    this.volume.name = 'Tank_Fuel_Interior'
    this.volume.renderOrder = 1
    this.volume.raycast = () => {}

    const surface = new MeshPhysicalMaterial({ color: new Color('#e9b52c'), emissive: new Color('#5a3a00'), emissiveIntensity: 0.3, roughness: 0.1, metalness: 0, transparent: true, opacity: 0.88, side: DoubleSide, depthWrite: false, clearcoat: 0.6, clearcoatRoughness: 0.08 })
    surface.name = 'Tank fuel surface (waves)'
    liquidShader(surface, this.uniforms, 'surface')
    this.surfaceMat = surface
    const bubbles = new MeshStandardMaterial({ color: new Color('#fff6dc'), roughness: 0.1, metalness: 0, transparent: true, opacity: 0.45, depthWrite: false })
    bubbles.name = 'Tank fuel bubbles'
    liquidShader(bubbles, this.uniforms, 'below')

    for (const [name, mat, order] of [['Fuel_Surface', surface, 2], ['Fuel_Bubbles', bubbles, 2]] as const) {
      const o = mechanismRoot.getObjectByName(name)
      o?.traverse((c) => { const m = c as Mesh; if (m.isMesh) { m.material = mat; m.renderOrder = order } })
      if (o) this.found.push(name)
    }
    const vol = mechanismRoot.getObjectByName('MGO_Fuel_Volume')
    if (vol) { vol.visible = false; this.found.push('MGO_Fuel_Volume') }
    // inlet opening just inside the shell bottom, above each connected nozzle
    this.inflow = inlets.length ? new InflowPlume(inlets.map((n) => ({ x: n.x, y: TANK_SHELL.axisY - IN_R + 0.03, z: n.z }))) : null
    if (this.inflow) this.inflow.points.renderOrder = 1.5
    // "Beacon_Red_Lens" has no colour in the GLB (renders grey): red glass lens + emissive bulb
    this.lens = new MeshStandardMaterial({ color: new Color('#c4161c'), emissive: new Color('#ff1a12'), emissiveIntensity: 0, roughness: 0.15, metalness: 0, transparent: true, opacity: 0.85 })
    this.lens.name = 'Beacon red lens (blinking)'
    this.bulb = new MeshStandardMaterial({ color: new Color('#ff3319'), emissive: new Color('#ff2010'), emissiveIntensity: 0, roughness: 0.3, metalness: 0 })
    this.bulb.name = 'Beacon bulb (blinking)'
    for (const [name, mat] of [['Red_Warning_Beacon', this.lens], ['Beacon_Lamp', this.bulb]] as const) {
      const o = mechanismRoot.getObjectByName(name)
      o?.traverse((c) => { const m = c as Mesh; if (m.isMesh) m.material = mat })
      if (o) { o.visible = true; this.found.push(name) }
    }
  }

  /** Liquid colours of the selected fuel (FUEL_INFO.liquid). */
  setColours(body: string, surface: string) {
    if (this.bodyMat.color.getHexString() !== body.slice(1).toLowerCase()) this.bodyMat.color.set(body)
    if (this.surfaceMat.color.getHexString() !== surface.slice(1).toLowerCase()) this.surfaceMat.color.set(surface)
  }

  /** Add/remove the interior volume (from an effect, so React StrictMode cannot add it twice). */
  attach() {
    this.nativeRoot.add(this.volume)
    if (this.inflow) this.nativeRoot.add(this.inflow.points)
    return () => { this.nativeRoot.remove(this.volume); if (this.inflow) this.nativeRoot.remove(this.inflow.points) }
  }

  /**
   * level: native y of the fuel top (from MechanismBinding.setTank). filling: this tank is the one
   * receiving fuel right now (procedure plan + supply running + path to the tank open).
   */
  update(dt: number, levelY: number, filling: boolean, alarm: boolean, pxHeight: number, fovDeg: number) {
    // nothing in the tank at 0 %: hide the liquid entirely
    this.volume.visible = levelY > TANK_BOTTOM_Y + 0.004
    // beacon: slow blink (1 Hz) while this tank is filling, fast blink (3 Hz) on a level alarm, else off
    this.blinkT += dt
    const hz = alarm ? 3 : filling ? 1 : 0
    const on = hz > 0 && Math.sin(this.blinkT * Math.PI * 2 * hz) > 0
    this.lens.emissiveIntensity = on ? 3.2 : 0.05
    this.bulb.emissiveIntensity = on ? 6 : 0
    const u = this.uniforms
    u.uTime.value += dt
    u.uLevel.value = levelY
    this.nativeRoot.updateWorldMatrix(true, false)
    u.uWorldToNative.value.copy(this.nativeRoot.matrixWorld).invert()
    // the surface shakes while fuel is entering (the level itself rises too slowly to see in the
    // initial-flow stage, so the cue is the real filling state, not the level change)
    this.agitation += ((filling ? 1 : 0) - this.agitation) * Math.min(1, dt * 1.2)
    u.uAmp.value = 0.014 + 0.05 * this.agitation
    if (this.inflow) {
      this.inflow.level = levelY
      this.inflow.setPixelScale(pxHeight, fovDeg)
      this.inflow.step(dt, filling, 60)
    }
  }
}

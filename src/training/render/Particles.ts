/**
 * Small particle systems drawn as soft point sprites (rendering only).
 *
 * The GLBs carry no animation clips: A001's steam was a Blender smoke simulation (only the empty
 * "Steam_Controller" and the box "Steam_Volume_Domain" were exported) and T001 has no fuel motion
 * data. These systems recreate the effects at runtime, inside the authored volumes:
 *  - SteamPlume: vapour from the vent head, emitted at Steam_Controller (native 0, 1.25, 0) and kept
 *    inside Steam_Volume_Domain (|x|, |z| ≤ 0.64 m, y ≤ 1.56 m) — measured from A001.glb.
 *  - InflowPlume: fuel entering a tank through a bottom nozzle, rising to the surface.
 * Positions are in the native frame of the component (the Points object is a child of its root).
 */
import { AdditiveBlending, BufferAttribute, BufferGeometry, CanvasTexture, Color, NormalBlending, Points, ShaderMaterial, type Texture } from 'three'

let sprite: Texture | null = null
function softSprite() {
  if (sprite) return sprite
  const c = document.createElement('canvas')
  c.width = c.height = 64
  const g = c.getContext('2d')!
  const grd = g.createRadialGradient(32, 32, 0, 32, 32, 32)
  grd.addColorStop(0, 'rgba(255,255,255,1)')
  grd.addColorStop(0.45, 'rgba(255,255,255,0.55)')
  grd.addColorStop(1, 'rgba(255,255,255,0)')
  g.fillStyle = grd
  g.fillRect(0, 0, 64, 64)
  sprite = new CanvasTexture(c)
  return sprite
}

const VERT = /* glsl */ `
attribute float aSize; attribute float aAlpha; uniform float uPx; varying float vAlpha;
void main() {
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mv;
  gl_PointSize = aSize * uPx / max(0.05, -mv.z);
  vAlpha = aAlpha;
}`
const FRAG = /* glsl */ `
uniform sampler2D uMap; uniform vec3 uColor; varying float vAlpha;
void main() {
  vec4 t = texture2D(uMap, gl_PointCoord);
  if (t.a * vAlpha < 0.01) discard;
  gl_FragColor = vec4(uColor, t.a * vAlpha);
}`

abstract class Cloud {
  readonly points: Points
  protected readonly pos: Float32Array
  protected readonly size: Float32Array
  protected readonly alpha: Float32Array
  protected readonly vel: Float32Array
  protected readonly age: Float32Array
  protected readonly life: Float32Array
  protected readonly mat: ShaderMaterial
  /** 0 … 1: how strongly the effect is running (eases in/out). */
  intensity = 0

  constructor(readonly n: number, colour: string, additive: boolean, name: string) {
    this.pos = new Float32Array(n * 3)
    this.size = new Float32Array(n)
    this.alpha = new Float32Array(n)
    this.vel = new Float32Array(n * 3)
    this.age = new Float32Array(n).fill(1e9)
    this.life = new Float32Array(n).fill(1)
    const g = new BufferGeometry()
    g.setAttribute('position', new BufferAttribute(this.pos, 3))
    g.setAttribute('aSize', new BufferAttribute(this.size, 1))
    g.setAttribute('aAlpha', new BufferAttribute(this.alpha, 1))
    this.mat = new ShaderMaterial({
      uniforms: { uPx: { value: 600 }, uMap: { value: softSprite() }, uColor: { value: new Color(colour) } },
      vertexShader: VERT, fragmentShader: FRAG, transparent: true, depthWrite: false,
      blending: additive ? AdditiveBlending : NormalBlending,
    })
    this.points = new Points(g, this.mat)
    this.points.name = name
    this.points.frustumCulled = false
    this.points.raycast = () => {}
  }

  /** Pixels per metre at 1 m distance (canvas height / (2 tan(fov/2))). */
  setPixelScale(heightPx: number, fovDeg: number) {
    this.mat.uniforms.uPx.value = heightPx / (2 * Math.tan((fovDeg * Math.PI) / 360))
  }

  protected abstract spawn(i: number): void
  protected abstract shape(i: number, u: number): void
  protected alive(i: number): boolean { return this.age[i] < this.life[i] }

  step(dt: number, active: boolean, rate: number) {
    this.intensity += ((active ? 1 : 0) - this.intensity) * Math.min(1, dt * 1.2)
    let budget = active ? rate * dt : 0
    for (let i = 0; i < this.n; i++) {
      if (!this.alive(i)) {
        this.alpha[i] = 0
        if (budget >= 1 || (budget > 0 && Math.random() < budget)) { budget -= 1; this.age[i] = 0; this.spawn(i) }
        else continue
      }
      this.age[i] += dt
      const k = i * 3
      this.pos[k] += this.vel[k] * dt
      this.pos[k + 1] += this.vel[k + 1] * dt
      this.pos[k + 2] += this.vel[k + 2] * dt
      this.shape(i, Math.min(1, this.age[i] / this.life[i]))
    }
    const g = this.points.geometry
    g.attributes.position.needsUpdate = true
    g.attributes.aSize.needsUpdate = true
    g.attributes.aAlpha.needsUpdate = true
    this.points.visible = this.intensity > 0.01 || active
  }
}

/** A001 vent head: vapour plume inside the authored Steam_Volume_Domain. */
export const STEAM_EMITTER = { x: 0, y: 1.25, z: 0 }
export const STEAM_DOMAIN = { half: 0.64, top: 1.56 }

export class SteamPlume extends Cloud {
  constructor() { super(140, '#a9b3bc', false, 'A001 steam plume (runtime)') }
  protected spawn(i: number) {
    const k = i * 3, a = Math.random() * Math.PI * 2, r = Math.random() * 0.06
    this.pos[k] = STEAM_EMITTER.x + Math.cos(a) * r
    this.pos[k + 1] = STEAM_EMITTER.y - 0.04
    this.pos[k + 2] = STEAM_EMITTER.z + Math.sin(a) * r
    this.vel[k] = Math.cos(a) * (0.05 + Math.random() * 0.12)
    this.vel[k + 1] = 0.16 + Math.random() * 0.16
    this.vel[k + 2] = Math.sin(a) * (0.05 + Math.random() * 0.12)
    this.life[i] = 1.6 + Math.random() * 1.2
  }
  protected shape(i: number, u: number) {
    const k = i * 3
    // stay inside the authored domain: past the top or the sides the puff dissolves
    const out = this.pos[k + 1] > STEAM_DOMAIN.top || Math.abs(this.pos[k]) > STEAM_DOMAIN.half || Math.abs(this.pos[k + 2]) > STEAM_DOMAIN.half
    if (out) { this.age[i] = this.life[i]; this.alpha[i] = 0; return }
    this.vel[k] *= 0.995; this.vel[k + 2] *= 0.995
    this.size[i] = 0.14 + u * 0.5
    // grey-white vapour: readable against the light #D0D0D0/#DEDEDE background
    this.alpha[i] = Math.min(1, u * 5) * (1 - u * u) * 0.75 * this.intensity
  }
}

/** Fuel entering a tank through its bottom nozzle(s), rising to the free surface. */
export class InflowPlume extends Cloud {
  level = 1.3
  constructor(private readonly inlets: { x: number; y: number; z: number }[]) { super(180, '#fffaf0', false, 'tank inflow (runtime)') }
  protected spawn(i: number) {
    const s = this.inlets[i % this.inlets.length]
    const k = i * 3, a = Math.random() * Math.PI * 2, r = Math.random() * 0.06
    this.pos[k] = s.x + Math.cos(a) * r
    this.pos[k + 1] = s.y
    this.pos[k + 2] = s.z + Math.sin(a) * r
    this.vel[k] = Math.cos(a) * (0.04 + Math.random() * 0.18)
    this.vel[k + 1] = 0.45 + Math.random() * 0.5
    this.vel[k + 2] = Math.sin(a) * (0.04 + Math.random() * 0.18)
    this.life[i] = 6
  }
  protected shape(i: number, u: number) {
    const k = i * 3
    if (this.pos[k + 1] > this.level - 0.03) { this.age[i] = this.life[i]; this.alpha[i] = 0; return }
    this.size[i] = 0.07 + Math.min(1, u * 3) * 0.09
    this.alpha[i] = Math.min(1, u * 10) * 0.8 * this.intensity
  }
}

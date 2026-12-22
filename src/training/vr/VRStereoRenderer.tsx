/**
 * Cardboard-style stereo for phones without WebXR (inside the phone's Canvas, mounted only in headset
 * mode — it takes over rendering with a positive useFrame priority).
 *
 *  1. Left / right eye cameras from the head camera (three.js StereoCamera, eye separation = IPD).
 *  2. Both eyes rendered side by side into one render target (scissored halves).
 *  3. Lens pre-distortion: a full-screen pass applies barrel distortion per eye (r' = r·(1 + k1 r² + k2 r⁴),
 *     normalised so the eye's edge stays at the edge) around each lens centre, which is shifted toward
 *     the nose by `lensOffset` (fraction of the eye's width). Outside the lens field is black.
 * Defaults approximate a Cardboard v2 viewer (k1 0.34, k2 0.55, 64 mm IPD); all are adjustable.
 *
 * Sharpness: the pre-distortion magnifies the centre of each eye by (1 + k1 + k2) (up to 1.89×), so the
 * eye images are rendered larger than the screen by that factor (capped per quality level and by the
 * GPU's texture limit) — the centre of view keeps about one rendered pixel per screen pixel instead of
 * being upscaled into visible blocks.
 */
import { useEffect, useMemo } from 'react'
import { useFrame, useThree } from '@react-three/fiber'
import { HalfFloatType, LinearSRGBColorSpace, Material, Mesh, OrthographicCamera, PlaneGeometry, Scene, ShaderMaterial, StereoCamera, Vector2, WebGLRenderTarget } from 'three'

export interface StereoSettings { ipdMm: number; lensOffset: number; distortion: number }
export const DEFAULT_STEREO: StereoSettings = { ipdMm: 64, lensOffset: 0.04, distortion: 0 }

/** Supersampling of the eye images for a distortion strength (centre magnification, capped). */
export function stereoRenderScale(distortion: number, cap: number) {
  return Math.max(1, Math.min(cap, 1 + (0.34 + 0.55) * distortion))
}

const vert = /* glsl */ `varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`
const frag = /* glsl */ `
  uniform sampler2D tex; uniform float k1; uniform float k2; uniform float lensOffset; uniform float eyeAspect;
  varying vec2 vUv;
  void main() {
    float right = step(0.5, vUv.x);
    vec2 e = vec2(vUv.x * 2.0 - right, vUv.y);                       // 0..1 inside this eye
    vec2 c = vec2(0.5 + mix(lensOffset, -lensOffset, right), 0.5);   // lens centre (toward the nose)
    vec2 d = (e - c) * 2.0 * vec2(eyeAspect, 1.0);                   // y: -1..1 at the eye's top / bottom
    float r2 = dot(d, d);
    float f = (1.0 + k1 * r2 + k2 * r2 * r2) / (1.0 + k1 + k2);      // edge (r = 1) maps to itself
    vec2 s = c + d * f / (2.0 * vec2(eyeAspect, 1.0));
    if (s.x < 0.0 || s.x > 1.0 || s.y < 0.0 || s.y > 1.0) { gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0); return; }
    vec3 col = texture2D(tex, vec2((s.x + right) * 0.5, s.y)).rgb;
    // the eyes are already tone-mapped per fragment (like the normal view); guard invalid texels
    if (col.r != col.r || col.g != col.g || col.b != col.b) col = vec3(0.0);
    gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
    #include <colorspace_fragment>
  }`

export function VRStereoRenderer({ settings, maxScale = 1.5 }: { settings: StereoSettings; maxScale?: number }) {
  const gl = useThree((s) => s.gl)
  const scene = useThree((s) => s.scene)
  const camera = useThree((s) => s.camera)
  const size = useThree((s) => s.size)
  const stereo = useMemo(() => { const s = new StereoCamera(); s.aspect = 0.5; return s }, [])
  // Eye images exactly like the normal view: three.js tone-maps every material per fragment only when
  // drawing to the screen or to an XR target, so the target is flagged as one. Without that, glass
  // highlights blend as raw HDR values before tone mapping and leave black / white speckles on the
  // transparent tanks. Linear half-float storage (no colour space) keeps dark gradients smooth; the
  // lens pass then only converts to sRGB.
  const rt = useMemo(() => {
    const r = new WebGLRenderTarget(2, 2, { type: HalfFloatType })
    r.samples = 4
    r.texture.colorSpace = LinearSRGBColorSpace // materials write linear (tone-mapped) values
    ;(r as WebGLRenderTarget & { isXRRenderTarget: boolean }).isXRRenderTarget = true
    return r
  }, [])
  const buffer = useMemo(() => new Vector2(), [])
  const post = useMemo(() => {
    const mat = new ShaderMaterial({
      vertexShader: vert, fragmentShader: frag, depthTest: false, depthWrite: false, toneMapped: false,
      uniforms: { tex: { value: rt.texture }, k1: { value: 0.34 }, k2: { value: 0.55 }, lensOffset: { value: 0.04 }, eyeAspect: { value: 1 } },
    })
    const sc = new Scene()
    const quad = new Mesh(new PlaneGeometry(2, 2), mat)
    quad.frustumCulled = false
    sc.add(quad)
    return { sc, cam: new OrthographicCamera(-1, 1, 1, -1, 0, 1), mat, quad }
  }, [rt])
  useEffect(() => () => { rt.dispose(); post.mat.dispose(); post.quad.geometry.dispose() }, [rt, post])

  useFrame(() => {
    gl.getDrawingBufferSize(buffer)
    const maxTex = gl.capabilities.maxTextureSize || 4096
    const scale = Math.min(stereoRenderScale(settings.distortion, maxScale), maxTex / Math.max(2, buffer.x), maxTex / Math.max(2, buffer.y))
    const w = Math.max(2, Math.round(buffer.x * scale)), h = Math.max(2, Math.round(buffer.y * scale))
    if (rt.width !== w || rt.height !== h) rt.setSize(w, h)
    const half = Math.floor(w / 2)
    const u = post.mat.uniforms
    u.k1.value = 0.34 * settings.distortion
    u.k2.value = 0.55 * settings.distortion
    u.lensOffset.value = settings.lensOffset
    u.eyeAspect.value = half / h
    // include the rig (parent) moved this frame, so both eyes use this frame's head pose
    camera.updateWorldMatrix(true, false)
    stereo.eyeSep = settings.ipdMm / 1000
    stereo.update(camera as never)
    const autoClear = gl.autoClear
    gl.autoClear = true
    // Native framebuffer path preserves its MSAA and applies exactly the desktop tone mapping.
    // Distortion is optional: use it only after matching the viewer's lenses.
    if (settings.distortion === 0 || !gl.extensions.has('EXT_color_buffer_float')) {
      const halfCss = size.width / 2
      gl.setRenderTarget(null)
      gl.setScissorTest(true)
      gl.setViewport(0, 0, halfCss, size.height); gl.setScissor(0, 0, halfCss, size.height)
      gl.render(scene, stereo.cameraL)
      gl.setViewport(halfCss, 0, size.width - halfCss, size.height); gl.setScissor(halfCss, 0, size.width - halfCss, size.height)
      gl.render(scene, stereo.cameraR)
      gl.setScissorTest(false)
      gl.setViewport(0, 0, size.width, size.height)
      gl.autoClear = autoClear
      return
    }
    rt.scissorTest = true
    rt.viewport.set(0, 0, half, h); rt.scissor.set(0, 0, half, h)
    gl.setRenderTarget(rt)
    gl.render(scene, stereo.cameraL)
    rt.viewport.set(half, 0, w - half, h); rt.scissor.set(half, 0, w - half, h)
    gl.setRenderTarget(rt)
    gl.render(scene, stereo.cameraR)
    rt.scissorTest = false
    rt.viewport.set(0, 0, w, h); rt.scissor.set(0, 0, w, h)
    gl.setRenderTarget(null)
    gl.render(post.sc, post.cam)
    gl.autoClear = autoClear
  }, 1)
  return null
}

/**
 * Adaptive resolution: every 1.5 s the average frame time decides whether the pixel ratio steps down
 * (slower than ~28 fps), down to pixel ratio 1 (or the native ratio if lower). Stepping back up needs
 * three fast windows in a row (> 55 fps) and never happens within 6 s of a step down: a resolution
 * change resizes the canvas (one visible hitch), so it must not oscillate up / down.
 */
export function AdaptiveQuality({ max, adaptive }: { max: number; adaptive: boolean }) {
  const setDpr = useThree((s) => s.setDpr)
  const st = useMemo(() => ({ dpr: max, t: 0, n: 0, fast: 0, downAt: -1e9, clock: 0 }), [max])
  useEffect(() => { st.dpr = max; setDpr(max) }, [max, adaptive, setDpr, st])
  useFrame((_, dt) => {
    if (!adaptive) return
    st.t += dt; st.n++; st.clock += dt
    if (st.t < 1.5) return
    const avg = st.t / st.n
    st.t = 0; st.n = 0
    let next = st.dpr
    st.fast = avg < 1 / 55 ? st.fast + 1 : 0
    if (avg > 1 / 28 && st.dpr > Math.min(1, max)) { next = Math.max(Math.min(1, max), st.dpr - 0.25); st.downAt = st.clock }
    else if (st.fast >= 3 && st.clock - st.downAt > 6 && st.dpr < max) { next = Math.min(max, st.dpr + 0.1); st.fast = 0 }
    if (next !== st.dpr) { st.dpr = next; setDpr(next) }
  })
  return null
}

/** Opt-in diagnostics: ?vrdebug=1, logged every five seconds without a permanent overlay. */
export function VRDiagnostics({ quality }: { quality: string }) {
  const gl = useThree((s) => s.gl)
  const scene = useThree((s) => s.scene)
  const enabled = useMemo(() => new URLSearchParams(location.search).get('vrdebug') === '1', [])
  const st = useMemo(() => ({ time: 0, frames: 0, size: new Vector2() }), [])
  useFrame((_, dt) => {
    if (!enabled) return
    st.time += dt; st.frames++
    if (st.time < 5) return
    gl.getDrawingBufferSize(st.size)
    const textures = new Set<string>()
    scene.traverse((object) => {
      const mesh = object as Mesh
      if (!mesh.isMesh) return
      const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
      for (const material of materials as Material[]) {
        for (const value of Object.values(material)) {
          if (!value?.isTexture) continue
          const image = value.image as { width?: number; height?: number } | undefined
          if (image?.width && image.height) textures.add(`${image.width}x${image.height}`)
        }
      }
    })
    console.info('[VR diagnostics]', { quality, fps: Math.round(st.frames / st.time), devicePixelRatio: window.devicePixelRatio,
      renderPixelRatio: gl.getPixelRatio(), drawingBuffer: [st.size.x, st.size.y],
      eyes: [[Math.floor(st.size.x / 2), st.size.y], [Math.ceil(st.size.x / 2), st.size.y]],
      textureSizes: [...textures], toneMapping: gl.toneMapping, exposure: gl.toneMappingExposure, outputColorSpace: gl.outputColorSpace })
    st.time = 0; st.frames = 0
  })
  return null
}

/**
 * Compile the scene's shaders in the background before they are first drawn (three.js compileAsync →
 * KHR_parallel_shader_compile on phones). Otherwise the first frame with a new material links its
 * program synchronously: several seconds of a frozen page on a phone, during which it cannot answer the
 * VR link either. While loading, whenever the number of meshes changes (models streaming in) the render
 * loop pauses, the new programs compile off the main thread, and rendering resumes. Stops watching once
 * the scene has been stable for ~2 s (at most 30 s). The loop is never paused for more than 2.5 s per
 * change, and only on the menu screen (`enabled`): never while a VR view is running.
 */
export function ShaderWarmup({ enabled }: { enabled: boolean }) {
  const gl = useThree((s) => s.gl)
  const scene = useThree((s) => s.scene)
  const camera = useThree((s) => s.camera)
  const setFrameloop = useThree((s) => s.setFrameloop)
  useEffect(() => {
    if (!enabled) return
    let busy = false, stop = false, last = -1, stable = 0
    const born = performance.now()
    const dbg = { runs: 0, ms: 0, state: () => ({ busy, stop, last, stable }) }
    const w = window as unknown as { __vrMobile?: Record<string, unknown> }
    if (w.__vrMobile) w.__vrMobile.warmup = dbg
    const tick = async () => {
      if (busy || stop) return
      // loading phase only: a live scene (flow particles etc.) changes its mesh count all the time
      if (performance.now() - born > 30000) { stop = true; clearInterval(iv); return }
      let n = 0
      scene.traverse((o) => { if ((o as Mesh).isMesh) n++ })
      if (n === last) { if (n > 0 && ++stable >= 5) { stop = true; clearInterval(iv) } return }
      last = n; stable = 0; busy = true
      setFrameloop('never')
      const t0 = performance.now()
      // never hold the render loop for long: compileAsync can wait forever on a program that will
      // never report ready (e.g. one disposed meanwhile); whatever is left compiles on first draw
      try { await Promise.race([gl.compileAsync(scene, camera), new Promise((r) => setTimeout(r, 2500))]) } catch { /* compiled on first draw instead */ }
      dbg.runs++; dbg.ms += performance.now() - t0
      if (!stop) setFrameloop('always')
      busy = false
    }
    const iv = setInterval(tick, 400)
    void tick()
    return () => { stop = true; clearInterval(iv); setFrameloop('always') }
  }, [enabled, gl, scene, camera, setFrameloop])
  return null
}

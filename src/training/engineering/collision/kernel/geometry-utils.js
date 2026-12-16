// Vendored unchanged from skill universal-3d-engineering-collision/scripts/geometry-utils.js
// (zero-dependency geometry kernel: OBB/SAT, exact distances). Do not edit here; update from the skill.
// Pure geometry kernel: no dependencies, runs identically in Node and the browser.
// Conventions (override per project, see references/coordinate-systems.md):
//   right-handed, +Y up by default, metres; quaternions are [x, y, z, w] (three.js / glTF order);
//   4x4 matrices are column-major 16-arrays (three.js Matrix4.elements / glTF node.matrix).
// A Pose is { position:[3], quaternion?:[4] | rotY?:rad | rotation_deg?:[x,y,z] (XYZ order), scale?: number | [3] }
// and maps a native (model-space) point p to world:  position + R * (S * p).
//
// Provenance: functions marked [VERIFIED] generalise code from the source project's geometry kernel;
// [NEW] functions are additions (see references/source-analysis.md).

export const EPS = 1e-9

// ---------- vectors ----------
export const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
export const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
export const scale = (a, s) => [a[0] * s, a[1] * s, a[2] * s]
export const mul = (a, b) => [a[0] * b[0], a[1] * b[1], a[2] * b[2]]
export const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
export const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
export const len = (a) => Math.hypot(a[0], a[1], a[2])
export const norm = (a) => { const l = len(a); return l > 0 ? scale(a, 1 / l) : [0, 0, 0] }
export const dist = (a, b) => len(sub(a, b))
export const lerp = (a, b, t) => add(a, scale(sub(b, a), t))
export const AXES = { x: 0, y: 1, z: 2 }
/** Parse '+x' | '-Z' | 'y' | [x,y,z] into a unit vector. */
export function axisVector(a) {
  if (Array.isArray(a)) return norm(a)
  const m = /^([+-]?)([xyz])$/i.exec(String(a).trim())
  if (!m) throw new Error(`bad axis '${a}'`)
  const v = [0, 0, 0]; v[AXES[m[2].toLowerCase()]] = m[1] === '-' ? -1 : 1
  return v
}
/** Two unit vectors completing an orthonormal frame with n. */
export function frameAround(n) {
  const a = norm(n)
  const ref = Math.abs(a[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0]
  const u = norm(cross(ref, a)); const v = cross(a, u)
  return [u, v, a]
}

// ---------- quaternions ----------
export const quatIdentity = () => [0, 0, 0, 1]
export function quatFromAxisAngle(axis, ang) { const a = norm(axis), s = Math.sin(ang / 2); return [a[0] * s, a[1] * s, a[2] * s, Math.cos(ang / 2)] }
export function quatMul(a, b) {
  const [ax, ay, az, aw] = a, [bx, by, bz, bw] = b
  return [aw * bx + ax * bw + ay * bz - az * by, aw * by - ax * bz + ay * bw + az * bx, aw * bz + ax * by - ay * bx + az * bw, aw * bw - ax * bx - ay * by - az * bz]
}
/** three.js Euler order 'XYZ' (intrinsic): q = qx * qy * qz. */
export function quatFromEulerXYZ(rx, ry, rz) {
  return quatMul(quatMul(quatFromAxisAngle([1, 0, 0], rx), quatFromAxisAngle([0, 1, 0], ry)), quatFromAxisAngle([0, 0, 1], rz))
}
export function quatRotate(q, v) {
  const [x, y, z, w] = q
  const t = scale(cross([x, y, z], v), 2)
  return add(add(v, scale(t, w)), cross([x, y, z], t))
}
export function quatNormalize(q) { const l = Math.hypot(...q) || 1; return q.map((c) => c / l) }

// ---------- matrices (column-major 4x4) ----------
export const mat4Identity = () => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
export function mat4Mul(a, b) {
  const r = new Array(16).fill(0)
  for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) for (let k = 0; k < 4; k++) r[j * 4 + i] += a[k * 4 + i] * b[j * 4 + k]
  return r
}
/** [VERIFIED] glTF node TRS -> matrix (same formula as the source GLB inspector). */
export function mat4Compose(t = [0, 0, 0], q = [0, 0, 0, 1], s = [1, 1, 1]) {
  const [x, y, z, w] = q, [sx, sy, sz] = s
  return [
    (1 - 2 * (y * y + z * z)) * sx, 2 * (x * y + z * w) * sx, 2 * (x * z - y * w) * sx, 0,
    2 * (x * y - z * w) * sy, (1 - 2 * (x * x + z * z)) * sy, 2 * (y * z + x * w) * sy, 0,
    2 * (x * z + y * w) * sz, 2 * (y * z - x * w) * sz, (1 - 2 * (x * x + y * y)) * sz, 0,
    t[0], t[1], t[2], 1,
  ]
}
export const mat4Apply = (M, p) => [M[0] * p[0] + M[4] * p[1] + M[8] * p[2] + M[12], M[1] * p[0] + M[5] * p[1] + M[9] * p[2] + M[13], M[2] * p[0] + M[6] * p[1] + M[10] * p[2] + M[14]]
export const mat4ApplyDir = (M, d) => [M[0] * d[0] + M[4] * d[1] + M[8] * d[2], M[1] * d[0] + M[5] * d[1] + M[9] * d[2], M[2] * d[0] + M[6] * d[1] + M[10] * d[2]]
export const mat4Columns = (M) => [[M[0], M[1], M[2]], [M[4], M[5], M[6]], [M[8], M[9], M[10]]]
/** Normal transform (inverse-transpose of the 3x3 part), returned normalised. */
export function mat4ApplyNormal(M, n) {
  const [a, b, c] = mat4Columns(M)
  const det = dot(a, cross(b, c))
  if (Math.abs(det) < 1e-300) return norm(mat4ApplyDir(M, n))
  // inverse-transpose rows are cross products of columns / det
  const r0 = scale(cross(b, c), 1 / det), r1 = scale(cross(c, a), 1 / det), r2 = scale(cross(a, b), 1 / det)
  return norm(add(add(scale(r0, n[0]), scale(r1, n[1])), scale(r2, n[2])))
}

/** General 4x4 inverse (column-major). */
export function mat4Invert(m) {
  const [a00, a01, a02, a03, a10, a11, a12, a13, a20, a21, a22, a23, a30, a31, a32, a33] = m
  const b00 = a00 * a11 - a01 * a10, b01 = a00 * a12 - a02 * a10, b02 = a00 * a13 - a03 * a10, b03 = a01 * a12 - a02 * a11
  const b04 = a01 * a13 - a03 * a11, b05 = a02 * a13 - a03 * a12, b06 = a20 * a31 - a21 * a30, b07 = a20 * a32 - a22 * a30
  const b08 = a20 * a33 - a23 * a30, b09 = a21 * a32 - a22 * a31, b10 = a21 * a33 - a23 * a31, b11 = a22 * a33 - a23 * a32
  const det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06
  if (!det) throw new Error('singular matrix')
  const d = 1 / det
  return [
    (a11 * b11 - a12 * b10 + a13 * b09) * d, (a02 * b10 - a01 * b11 - a03 * b09) * d, (a31 * b05 - a32 * b04 + a33 * b03) * d, (a22 * b04 - a21 * b05 - a23 * b03) * d,
    (a12 * b08 - a10 * b11 - a13 * b07) * d, (a00 * b11 - a02 * b08 + a03 * b07) * d, (a32 * b02 - a30 * b05 - a33 * b01) * d, (a20 * b05 - a22 * b02 + a23 * b01) * d,
    (a10 * b10 - a11 * b08 + a13 * b06) * d, (a01 * b08 - a00 * b10 - a03 * b06) * d, (a30 * b04 - a31 * b02 + a33 * b00) * d, (a21 * b02 - a20 * b04 - a23 * b00) * d,
    (a11 * b07 - a10 * b09 - a12 * b06) * d, (a00 * b09 - a01 * b07 + a02 * b06) * d, (a31 * b01 - a30 * b03 - a32 * b00) * d, (a20 * b03 - a21 * b01 + a22 * b00) * d,
  ]
}

/** [NEW] Decompose an affine matrix into { t, q, s, sheared }. Shear (nested non-uniform scale) is reported, not hidden. */
export function mat4Decompose(M) {
  const cols = mat4Columns(M)
  const s = cols.map(len)
  if (dot(cols[0], cross(cols[1], cols[2])) < 0) s[0] = -s[0]
  const r = cols.map((c, k) => scale(c, 1 / s[k]))
  const sheared = Math.abs(dot(r[0], r[1])) > 1e-6 || Math.abs(dot(r[0], r[2])) > 1e-6 || Math.abs(dot(r[1], r[2])) > 1e-6
  // rotation matrix entries m_ij (row i, column j) = r[j][i]
  const m = (i, j) => r[j][i]
  const tr = m(0, 0) + m(1, 1) + m(2, 2)
  let q
  if (tr > 0) { const S = Math.sqrt(tr + 1) * 2; q = [(m(2, 1) - m(1, 2)) / S, (m(0, 2) - m(2, 0)) / S, (m(1, 0) - m(0, 1)) / S, 0.25 * S] }
  else if (m(0, 0) > m(1, 1) && m(0, 0) > m(2, 2)) { const S = Math.sqrt(1 + m(0, 0) - m(1, 1) - m(2, 2)) * 2; q = [0.25 * S, (m(0, 1) + m(1, 0)) / S, (m(0, 2) + m(2, 0)) / S, (m(2, 1) - m(1, 2)) / S] }
  else if (m(1, 1) > m(2, 2)) { const S = Math.sqrt(1 + m(1, 1) - m(0, 0) - m(2, 2)) * 2; q = [(m(0, 1) + m(1, 0)) / S, 0.25 * S, (m(1, 2) + m(2, 1)) / S, (m(0, 2) - m(2, 0)) / S] }
  else { const S = Math.sqrt(1 + m(2, 2) - m(0, 0) - m(1, 1)) * 2; q = [(m(0, 2) + m(2, 0)) / S, (m(1, 2) + m(2, 1)) / S, 0.25 * S, (m(1, 0) - m(0, 1)) / S] }
  return { t: [M[12], M[13], M[14]], q: quatNormalize(q), s, sheared }
}
/** Uniform-equivalent scale (cube root of |det|) of a matrix; used to scale radii given in native units. */
export function mat4UniformScale(M) { const [a, b, c] = mat4Columns(M); return Math.cbrt(Math.abs(dot(a, cross(b, c)))) }

// ---------- pose ----------
/** Normalise the supported pose spellings into { t, q, s:[3] }. */
export function normalizePose(pose = {}) {
  if (pose.matrix) { const d = mat4Decompose(pose.matrix); return { t: d.t, q: d.q, s: d.s } }
  const t = pose.t || pose.position || [0, 0, 0]
  let q
  if (pose.q || pose.quaternion) q = quatNormalize(pose.q || pose.quaternion)
  else if (pose.rotation_deg) q = quatFromEulerXYZ(...pose.rotation_deg.map((d) => (d * Math.PI) / 180))
  else if (pose.rotation) q = quatFromEulerXYZ(...pose.rotation)
  else q = quatFromAxisAngle([0, 1, 0], pose.rotY || 0)
  const sc = pose.s ?? pose.scale ?? pose.k ?? 1
  const s = Array.isArray(sc) ? [...sc] : [sc, sc, sc]
  return { t: [...t], q, s }
}
export const poseMatrix = (pose) => { if (pose?.matrix) return [...pose.matrix]; const p = normalizePose(pose); return mat4Compose(p.t, p.q, p.s) }
export const poseApply = (pose, p) => mat4Apply(poseMatrix(pose), p)
export const poseNormal = (pose, n) => mat4ApplyNormal(poseMatrix(pose), n)
/** [VERIFIED] Y-only rotation (three.js Object3D.rotation.y): rotating +X by +90 deg yields -Z. */
export function rotY(v, th) { const c = Math.cos(th), s = Math.sin(th); return [c * v[0] + s * v[2], v[1], -s * v[0] + c * v[2]] }
/** Rotate point p about an axis line (origin o, direction a) by angle. */
export const rotateAbout = (p, o, a, ang) => add(o, quatRotate(quatFromAxisAngle(a, ang), sub(p, o)))

// ---------- AABB ----------
export const aabb = (min, max) => ({ min: [...min], max: [...max] })
export function aabbFromPoints(pts) {
  const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity]
  for (const p of pts) for (let k = 0; k < 3; k++) { if (p[k] < mn[k]) mn[k] = p[k]; if (p[k] > mx[k]) mx[k] = p[k] }
  return { min: mn, max: mx }
}
export function aabbUnion(boxes) {
  const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity]
  for (const b of boxes) for (let k = 0; k < 3; k++) { mn[k] = Math.min(mn[k], b.min[k]); mx[k] = Math.max(mx[k], b.max[k]) }
  return { min: mn, max: mx }
}
export const aabbExpand = (b, e) => { const ev = Array.isArray(e) ? e : [e, e, e]; return { min: b.min.map((v, k) => v - ev[k]), max: b.max.map((v, k) => v + ev[k]) } }
export const aabbTranslate = (b, v) => ({ min: add(b.min, v), max: add(b.max, v) })
export const aabbCenter = (b) => scale(add(b.min, b.max), 0.5)
export const aabbSize = (b) => sub(b.max, b.min)
export const aabbCorners = (b) => [0, 1, 2, 3, 4, 5, 6, 7].map((i) => [i & 1 ? b.max[0] : b.min[0], i & 2 ? b.max[1] : b.min[1], i & 4 ? b.max[2] : b.min[2]])
/** [VERIFIED] Euclidean gap between boxes; 0 when touching or overlapping. */
export function aabbDistance(a, b) {
  let s = 0
  for (let k = 0; k < 3; k++) { const d = Math.max(0, a.min[k] - b.max[k], b.min[k] - a.max[k]); s += d * d }
  return Math.sqrt(s)
}
/** [VERIFIED] Interior penetration depth (minimum axis overlap); <= 0 means no interior overlap. */
export function aabbPenetration(a, b) {
  let p = Infinity
  for (let k = 0; k < 3; k++) p = Math.min(p, Math.min(a.max[k], b.max[k]) - Math.max(a.min[k], b.min[k]))
  return p
}
/** [NEW] Overlap volume (m^3) of two AABBs; 0 when disjoint. */
export function aabbOverlapVolume(a, b) {
  let v = 1
  for (let k = 0; k < 3; k++) { const o = Math.min(a.max[k], b.max[k]) - Math.max(a.min[k], b.min[k]); if (o <= 0) return 0; v *= o }
  return v
}
/** [NEW] Minimum translation vector that moves b out of a (shortest axis), or null when disjoint. */
export function aabbMTV(a, b) {
  let best = null
  for (let k = 0; k < 3; k++) {
    const o = Math.min(a.max[k], b.max[k]) - Math.max(a.min[k], b.min[k])
    if (o <= 0) return null
    const sign = (b.min[k] + b.max[k]) >= (a.min[k] + a.max[k]) ? 1 : -1
    if (!best || o < best.depth) { const v = [0, 0, 0]; v[k] = sign * o; best = { axis: k, depth: o, vector: v } }
  }
  return best
}
export function aabbContains(outer, inner, tol = 1e-9) {
  for (let k = 0; k < 3; k++) if (inner.min[k] < outer.min[k] - tol || inner.max[k] > outer.max[k] + tol) return false
  return true
}

// ---------- OBB { c, h:[3], u:[ax,ay,az] } ----------
/**
 * [VERIFIED + generalised] OBB of a local box under any affine matrix. Rotation + (non-uniform) scale stays a box.
 * Shear (possible with nested non-uniform scales) cannot be a box: the result is then the conservative
 * world AABB of the 8 transformed corners, flagged sheared:true.
 */
export function obbFromMatrix(M, box) {
  const cols = mat4Columns(M)
  const L = cols.map(len)
  const mid = scale(add(box.min, box.max), 0.5), half = scale(sub(box.max, box.min), 0.5).map(Math.abs)
  const ortho = Math.abs(dot(cols[0], cols[1])) <= 1e-9 * L[0] * L[1] && Math.abs(dot(cols[0], cols[2])) <= 1e-9 * L[0] * L[2] && Math.abs(dot(cols[1], cols[2])) <= 1e-9 * L[1] * L[2]
  if (ortho && L.every((l) => l > 0)) return { c: mat4Apply(M, mid), h: half.map((v, k) => v * L[k]), u: cols.map((c, k) => scale(c, 1 / L[k])) }
  const w = aabbFromPoints(aabbCorners(box).map((p) => mat4Apply(M, p)))
  return { c: aabbCenter(w), h: scale(aabbSize(w), 0.5), u: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], sheared: true }
}
export const obbFromPose = (pose, box) => obbFromMatrix(poseMatrix(pose), box)
export const obbFromAabb = (b) => ({ c: aabbCenter(b), h: scale(aabbSize(b), 0.5), u: [[1, 0, 0], [0, 1, 0], [0, 0, 1]] })
export function obbCorners(o) {
  const out = []
  for (let i = 0; i < 8; i++) {
    let p = o.c
    for (let k = 0; k < 3; k++) p = add(p, scale(o.u[k], (i >> k) & 1 ? o.h[k] : -o.h[k]))
    out.push(p)
  }
  return out
}
/** [VERIFIED] world AABB of an OBB: e_k = sum_i |u_i[k]| h_i */
export function obbToAabb(o) {
  const e = [0, 1, 2].map((k) => Math.abs(o.u[0][k]) * o.h[0] + Math.abs(o.u[1][k]) * o.h[1] + Math.abs(o.u[2][k]) * o.h[2])
  return { min: sub(o.c, e), max: add(o.c, e) }
}
export const obbInflate = (o, e) => ({ ...o, h: o.h.map((v) => v + e) })
export const obbTranslate = (o, v) => ({ ...o, c: add(o.c, v) })
export const obbVolume = (o) => 8 * o.h[0] * o.h[1] * o.h[2]
/** Rotate an OBB rigidly about an axis line. */
export function obbRotateAbout(o, origin, axis, ang) {
  const q = quatFromAxisAngle(axis, ang)
  return { ...o, c: add(origin, quatRotate(q, sub(o.c, origin))), u: o.u.map((x) => quatRotate(q, x)) }
}

/**
 * [VERIFIED + axis output] Separating-axis test over 15 axes.
 * Returns { penetration, axis } where penetration > 0 means the interiors overlap (minimum overlap over all
 * axes = penetration depth), <= 0 separated or touching. axis points from a to b (MTV direction for b).
 */
export function obbSAT(a, b) {
  const axes = [...a.u, ...b.u]
  for (const x of a.u) for (const y of b.u) { const c = cross(x, y); if (len(c) > 1e-9) axes.push(norm(c)) }
  const T = sub(b.c, a.c)
  let minPen = Infinity, minAxis = null
  for (const L of axes) {
    const ra = a.h[0] * Math.abs(dot(a.u[0], L)) + a.h[1] * Math.abs(dot(a.u[1], L)) + a.h[2] * Math.abs(dot(a.u[2], L))
    const rb = b.h[0] * Math.abs(dot(b.u[0], L)) + b.h[1] * Math.abs(dot(b.u[1], L)) + b.h[2] * Math.abs(dot(b.u[2], L))
    const tl = dot(T, L)
    const pen = ra + rb - Math.abs(tl)
    if (pen < minPen) { minPen = pen; minAxis = tl < 0 ? scale(L, -1) : L }
    if (minPen <= 0) return { penetration: minPen, axis: minAxis }
  }
  return { penetration: minPen, axis: minAxis }
}
export const obbPenetration = (a, b) => obbSAT(a, b).penetration
/** [NEW] MTV for b out of a: { vector, depth } or null. */
export function obbMTV(a, b) { const r = obbSAT(a, b); return r.penetration > 0 ? { vector: scale(r.axis, r.penetration), depth: r.penetration, axis: r.axis } : null }

/** [VERIFIED] closest distance from a point to an OBB (0 inside). */
export function pointObbDistance(p, o) {
  const d = sub(p, o.c); let s = 0
  for (let k = 0; k < 3; k++) { const q = dot(d, o.u[k]); const e = Math.max(0, Math.abs(q) - o.h[k]); s += e * e }
  return Math.sqrt(s)
}
/**
 * [VERIFIED] min distance from segment [p,q] to an OBB. Exact closed form when the segment is parallel to an
 * OBB axis (all orthogonal pipe legs against aligned boxes); otherwise ternary search on the convex function
 * t -> dist(p + t(q-p), OBB) (80 iterations: interval shrinks by (2/3)^80 ~ 1e-14).
 */
export function segmentObbDistance(p, q, o) {
  const d = sub(q, p), L = len(d)
  if (L > 0) {
    const dl = [dot(d, o.u[0]) / L, dot(d, o.u[1]) / L, dot(d, o.u[2]) / L]
    const a = dl.findIndex((c) => Math.abs(Math.abs(c) - 1) < 1e-12)
    if (a >= 0) {
      const lp = sub(p, o.c), lq = sub(q, o.c)
      const pl = [dot(lp, o.u[0]), dot(lp, o.u[1]), dot(lp, o.u[2])], ql = [dot(lq, o.u[0]), dot(lq, o.u[1]), dot(lq, o.u[2])]
      let s = 0
      for (let k = 0; k < 3; k++) {
        const lo = Math.min(pl[k], ql[k]), hi = Math.max(pl[k], ql[k])
        const e = k === a ? Math.max(0, lo - o.h[k], -o.h[k] - hi) : Math.max(0, Math.abs((pl[k] + ql[k]) / 2) - o.h[k])
        s += e * e
      }
      return Math.sqrt(s)
    }
  }
  let lo = 0, hi = 1
  const f = (t) => pointObbDistance(add(p, scale(d, t)), o)
  for (let i = 0; i < 80; i++) { const m1 = lo + (hi - lo) / 3, m2 = hi - (hi - lo) / 3; if (f(m1) < f(m2)) hi = m2; else lo = m1 }
  return Math.min(f((lo + hi) / 2), f(0), f(1))
}
/** [VERIFIED] exact closest distance between segments (Ericson, Real-Time Collision Detection 5.1.9). */
export function segmentSegmentDistance(p1, q1, p2, q2) {
  const d1 = sub(q1, p1), d2 = sub(q2, p2), r = sub(p1, p2)
  const a = dot(d1, d1), e = dot(d2, d2), f = dot(d2, r)
  let s, t
  if (a <= 1e-12 && e <= 1e-12) return len(r)
  if (a <= 1e-12) { s = 0; t = Math.min(1, Math.max(0, f / e)) } else {
    const c = dot(d1, r)
    if (e <= 1e-12) { t = 0; s = Math.min(1, Math.max(0, -c / a)) } else {
      const b = dot(d1, d2), den = a * e - b * b
      s = den !== 0 ? Math.min(1, Math.max(0, (b * f - c * e) / den)) : 0
      t = (b * s + f) / e
      if (t < 0) { t = 0; s = Math.min(1, Math.max(0, -c / a)) } else if (t > 1) { t = 1; s = Math.min(1, Math.max(0, (b - c) / a)) }
    }
  }
  return len(sub(add(p1, scale(d1, s)), add(p2, scale(d2, t))))
}
const OBB_EDGES = [[0, 1], [2, 3], [4, 5], [6, 7], [0, 2], [1, 3], [4, 6], [5, 7], [0, 4], [1, 5], [2, 6], [3, 7]]
/**
 * [VERIFIED for aligned boxes, NEW for arbitrary orientation] edge-to-edge distance between OBBs.
 * Aligned pairs: exact, by expressing both boxes in a's frame (source behaviour).
 * Non-aligned pairs: the source returned null and fell back to a conservative inflated SAT. Here: if SAT
 * overlaps -> 0; else min over the 24 box edges of segmentObbDistance to the other box. This is exact for
 * disjoint convex boxes because a closest pair always has one point on an edge of one box.
 * Returns { d, exact, overlap }.
 */
export function obbDistance(a, b) {
  const aligned = a.u.every((ax) => b.u.some((bx) => Math.abs(Math.abs(dot(ax, bx)) - 1) < 1e-9))
  if (aligned) {
    const toA = (o) => {
      const c = sub(o.c, a.c); const cc = [dot(c, a.u[0]), dot(c, a.u[1]), dot(c, a.u[2])]
      const h = [0, 1, 2].map((k) => Math.abs(dot(o.u[0], a.u[k])) * o.h[0] + Math.abs(dot(o.u[1], a.u[k])) * o.h[1] + Math.abs(dot(o.u[2], a.u[k])) * o.h[2])
      return { min: sub(cc, h), max: add(cc, h) }
    }
    const A = toA(a), B = toA(b)
    return { d: aabbDistance(A, B), exact: true, overlap: aabbPenetration(A, B) > 0 }
  }
  if (obbPenetration(a, b) > 0) return { d: 0, exact: true, overlap: true }
  const ca = obbCorners(a), cb = obbCorners(b)
  let best = Infinity
  for (const [i, j] of OBB_EDGES) { best = Math.min(best, segmentObbDistance(ca[i], ca[j], b), segmentObbDistance(cb[i], cb[j], a)) }
  return { d: best, exact: true, overlap: false, method: 'edge-sweep' }
}
/** [VERIFIED] exact AABB of a flat-ended cylinder p->q of radius r (no inflation along its own axis). */
export function segmentAabb(p, q, r) {
  const d = norm(sub(q, p))
  const e = d.map((c) => r * Math.sqrt(Math.max(0, 1 - c * c)))
  return { min: [0, 1, 2].map((k) => Math.min(p[k], q[k]) - e[k]), max: [0, 1, 2].map((k) => Math.max(p[k], q[k]) + e[k]) }
}
/** OBB tightly enclosing a cylinder p->q of radius r. */
export function cylinderObb(p, q, r) {
  const n = norm(sub(q, p)); const [u, v] = frameAround(n)
  return { c: lerp(p, q, 0.5), h: [r, r, dist(p, q) / 2], u: [u, v, n] }
}

// ---------- spatial hash broad phase ----------
/** [VERIFIED + remove/update] Uniform grid hash keyed by integer cell; ids may be any primitive. */
export class SpatialHash {
  constructor(cell) { if (!(cell > 0)) throw new Error('cell size must be > 0'); this.cell = cell; this.map = new Map(); this.boxes = new Map() }
  _keys(b) {
    const c = this.cell, out = []
    const i0 = Math.floor(b.min[0] / c), i1 = Math.floor(b.max[0] / c)
    const j0 = Math.floor(b.min[1] / c), j1 = Math.floor(b.max[1] / c)
    const k0 = Math.floor(b.min[2] / c), k1 = Math.floor(b.max[2] / c)
    for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) for (let k = k0; k <= k1; k++) out.push(`${i},${j},${k}`)
    return out
  }
  insert(id, b) { this.boxes.set(id, b); for (const key of this._keys(b)) { let s = this.map.get(key); if (!s) this.map.set(key, (s = new Set())); s.add(id) } }
  remove(id) { const b = this.boxes.get(id); if (!b) return; for (const key of this._keys(b)) this.map.get(key)?.delete(id); this.boxes.delete(id) }
  update(id, b) { this.remove(id); this.insert(id, b) }
  query(b) { const out = new Set(); for (const key of this._keys(b)) for (const id of this.map.get(key) || []) out.add(id); return out }
  /** All unordered candidate pairs whose cells coincide. */
  pairs() {
    const seen = new Set(), out = []
    for (const ids of this.map.values()) {
      const arr = [...ids]
      for (let i = 0; i < arr.length; i++) for (let j = i + 1; j < arr.length; j++) {
        const [a, b] = String(arr[i]) < String(arr[j]) ? [arr[i], arr[j]] : [arr[j], arr[i]]
        const key = a + '|' + b
        if (!seen.has(key)) { seen.add(key); out.push([a, b]) }
      }
    }
    return out
  }
}

/** [VERIFIED] distance to move union `ub` along axis k with sign s so it clears `ua` by `gap`; Infinity if b is behind. */
export function separationAlong(ua, ub, gap, k, s, tol = 1e-6) {
  const ca = (ua.min[k] + ua.max[k]) / 2, cb = (ub.min[k] + ub.max[k]) / 2
  if (s > 0) { if (cb < ca - tol) return Infinity; return Math.max(0, ua.max[k] + gap - ub.min[k]) }
  if (cb > ca + tol) return Infinity
  return Math.max(0, ub.max[k] - (ua.min[k] - gap))
}

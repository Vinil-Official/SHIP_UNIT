/**
 * HumanAnimationController — procedural pose solver for mechanical_engineer.glb.
 *
 * Measured asset facts: Mixamo rig (`mixamorig1:*`), bind pose = T-pose, one clip "mixamo.com"
 * containing only 2 rest keys → there are no walk / idle / operate clips to play, so every pose is
 * built here each frame from the bind pose:
 *   locomotion feet → leg two-bone IK (knee plane controlled) → foot orientation
 *   pelvis height from planted feet (+ crouch, bob)   → spine flex / twist
 *   hand targets (+ palm/finger frames) → arm two-bone IK (elbow plane controlled) → finger curl
 *   look target → neck / head
 * Single writer: only this class writes bone transforms.
 */
import { Bone, Matrix4, Object3D, Quaternion, Vector3 } from 'three'
import type { FootId, FootState } from './Locomotion'

export interface HandTarget {
  /** Palm / grip contact point (world). */
  grip: Vector3
  /** Direction the fingers point (world, unit). */
  fingerDir: Vector3
  /** Direction the palm faces (world, unit). */
  palmNormal: Vector3
  /** 0 = open hand, 1 = closed grip. */
  curl: number
  /** 0 = ignore target (relaxed arm), 1 = full IK. */
  weight: number
}

export interface PoseInput {
  dt: number
  rootX: number
  rootZ: number
  yaw: number
  speed: number
  feet: Record<FootId, FootState>
  /** Pelvis drop (m) and forward spine flex (rad) for low work. */
  crouch: number
  lean: number
  lookAt: Vector3 | null
  hands: { L: HandTarget | null; R: HandTarget | null }
  /** 0..1 breathing / idle phase driver */
  time: number
}

interface BoneRec { bone: Bone; bindQ: Quaternion; bindP: Vector3 }

/** Bone key. three's GLTFLoader sanitises node names (PropertyBinding.sanitizeNodeName removes ':'),
 *  so "mixamorig1:Hips" in the GLB arrives as "mixamorig1Hips"; keys are normalised the same way. */
const boneKey = (name: string) => name.replace(/[:.[\]/]/g, '')
const B = (n: string) => `mixamorig1${n}`
const tmpV = new Vector3(), tmpV2 = new Vector3(), tmpQ = new Quaternion(), tmpQ2 = new Quaternion(), tmpM = new Matrix4()

function worldQuat(o: Object3D, out = new Quaternion()) { o.updateWorldMatrix(true, false); return o.getWorldQuaternion(out) }
function worldPos(o: Object3D, out = new Vector3()) { o.updateWorldMatrix(true, false); return o.getWorldPosition(out) }

/** Rotate bone so that its world orientation is pre-multiplied by `delta` (world space). */
function rotateWorld(bone: Bone, delta: Quaternion) {
  const parentQ = worldQuat(bone.parent!, new Quaternion())
  const cur = worldQuat(bone, new Quaternion())
  const next = delta.clone().multiply(cur)
  bone.quaternion.copy(parentQ.invert().multiply(next))
  bone.updateMatrixWorld(true)
}

/** Set a bone's world orientation. */
function setWorldQuat(bone: Bone, q: Quaternion) {
  const parentQ = worldQuat(bone.parent!, new Quaternion())
  bone.quaternion.copy(parentQ.invert().multiply(q))
  bone.updateMatrixWorld(true)
}

export class HumanAnimationController {
  readonly bones = new Map<string, BoneRec>()
  readonly missingBones: string[] = []
  /** Model yaw so that character "forward" maps to +Z at yaw 0. */
  private modelYawOffset = 0
  readonly heightM: number
  private hipRestY = 0
  private ankleRestY = 0
  private legLen = { L: 0, R: 0 }
  private armLen = { L: [0, 0], R: [0, 0] }
  /** Bend axes in each bone's local frame (knee / elbow hinge). */
  private hingeLocal = new Map<string, Vector3>()
  /** Rest orientations relative to the character frame (model yaw = 0). */
  private restCharQ = new Map<string, Quaternion>()
  /** Hand frame at bind in character space: finger direction and palm normal. */
  private handBind: Record<'L' | 'R', { finger: Vector3; palm: Vector3 }> = { L: { finger: new Vector3(), palm: new Vector3() }, R: { finger: new Vector3(), palm: new Vector3() } }
  private fingerCurlAxis = new Map<string, Vector3>()
  // audit
  readonly audit = { maxPlantedDriftM: 0, lastDriftM: 0, lastReachErrorM: { L: 0, R: 0 }, maxReachErrorM: 0, frames: 0 }
  private lastPlanted: Record<FootId, Vector3 | null> = { L: null, R: null }

  constructor(readonly root: Object3D, readonly model: Object3D) {
    const need = ['Hips', 'Spine', 'Spine1', 'Spine2', 'Neck', 'Head', 'HeadTop_End',
      'LeftUpLeg', 'LeftLeg', 'LeftFoot', 'LeftToeBase', 'RightUpLeg', 'RightLeg', 'RightFoot', 'RightToeBase',
      'LeftShoulder', 'LeftArm', 'LeftForeArm', 'LeftHand', 'RightShoulder', 'RightArm', 'RightForeArm', 'RightHand',
      'LeftHandMiddle1', 'RightHandMiddle1', 'LeftHandIndex1', 'RightHandIndex1', 'LeftHandPinky1', 'RightHandPinky1']
    const all = new Map<string, Bone>()
    model.traverse((o) => { if ((o as Bone).isBone) all.set(boneKey(o.name), o as Bone) })
    for (const [k, b] of all) this.bones.set(k, { bone: b, bindQ: b.quaternion.clone(), bindP: b.position.clone() })
    for (const n of need) if (!all.has(B(n))) this.missingBones.push(B(n))
    if (this.missingBones.length) throw new Error(`Engineer GLB is missing bones: ${this.missingBones.join(', ')}`)

    root.position.set(0, 0, 0)
    root.rotation.set(0, 0, 0)
    model.rotation.set(0, 0, 0)
    root.updateMatrixWorld(true)
    // character facing from the bind skeleton
    const lHip = worldPos(this.b('LeftUpLeg')), rHip = worldPos(this.b('RightUpLeg'))
    const left = lHip.clone().sub(rHip).setY(0).normalize()
    const fwd = new Vector3().crossVectors(left, new Vector3(0, 1, 0)).normalize()
    this.modelYawOffset = Math.atan2(fwd.x, fwd.z)
    model.rotation.y = -this.modelYawOffset
    root.updateMatrixWorld(true)

    const footL = worldPos(this.b('LeftFoot')), footR = worldPos(this.b('RightFoot'))
    const toeL = worldPos(this.b('LeftToeBase'))
    const groundY = Math.min(footL.y, footR.y, toeL.y) - 0.0 // toe base ~ on ground
    this.heightM = worldPos(this.b('HeadTop_End')).y - groundY
    // keep the soles on y = 0
    model.position.y -= groundY
    root.updateMatrixWorld(true)
    this.hipRestY = worldPos(this.b('Hips')).y
    this.ankleRestY = worldPos(this.b('LeftFoot')).y
    for (const s of ['L', 'R'] as const) {
      const p = s === 'L' ? 'Left' : 'Right'
      const a = worldPos(this.b(`${p}UpLeg`)), k = worldPos(this.b(`${p}Leg`)), f = worldPos(this.b(`${p}Foot`))
      this.legLen[s] = a.distanceTo(k) + k.distanceTo(f)
      const sh = worldPos(this.b(`${p}Arm`)), el = worldPos(this.b(`${p}ForeArm`)), wr = worldPos(this.b(`${p}Hand`))
      this.armLen[s] = [sh.distanceTo(el), el.distanceTo(wr)]
      // hinge axes (character frame at bind: forward=+Z, left=+X, up=+Y)
      const kneeAxisChar = new Vector3(1, 0, 0) // knee flexes shin backwards
      this.hingeLocal.set(`${p}UpLeg`, kneeAxisChar.clone().applyQuaternion(worldQuat(this.b(`${p}UpLeg`)).invert()))
      const elbowAxisChar = s === 'L' ? new Vector3(0, -1, 0) : new Vector3(0, 1, 0) // forearm flexes forwards
      this.hingeLocal.set(`${p}Arm`, elbowAxisChar.clone().applyQuaternion(worldQuat(this.b(`${p}Arm`)).invert()))
      // hand bind frame
      const mid = worldPos(this.b(`${p}HandMiddle1`)), idx = worldPos(this.b(`${p}HandIndex1`)), pin = worldPos(this.b(`${p}HandPinky1`))
      const finger = mid.clone().sub(wr).normalize()
      const across = idx.clone().sub(pin).normalize() // pinky → index
      // palm normal: for the left hand in T-pose palm faces down; derive from the knuckle line handedness
      let palm = new Vector3().crossVectors(finger, across).normalize()
      if (palm.y > 0) palm.negate()
      this.handBind[s] = { finger, palm }
      for (const fName of ['Thumb', 'Index', 'Middle', 'Ring', 'Pinky']) for (let j = 1; j <= 3; j++) {
        const bn = B(`${p}Hand${fName}${j}`)
        const rec = this.bones.get(bn)
        if (!rec) continue
        // curl axis: knuckle line; rotating about (finger × palm) moves the finger tip towards the palm
        const axisWorld = new Vector3().crossVectors(finger, palm).normalize()
        if (fName === 'Thumb') axisWorld.copy(finger).multiplyScalar(-1).add(palm.clone().multiplyScalar(0.3)).normalize()
        this.fingerCurlAxis.set(bn, axisWorld.applyQuaternion(worldQuat(rec.bone).invert()).normalize())
      }
    }
    for (const n of ['Hips', 'Spine', 'Spine1', 'Spine2', 'Neck', 'Head', 'LeftFoot', 'RightFoot', 'LeftHand', 'RightHand']) this.restCharQ.set(n, worldQuat(this.b(n)))
    model.traverse((o) => { if ((o as any).isSkinnedMesh) { (o as any).frustumCulled = false; o.castShadow = true } })
  }

  private b(n: string) { return this.bones.get(B(n))!.bone }

  get restHipHeight() { return this.hipRestY }

  /** Shoulder world position (after the current pose). */
  shoulder(side: 'L' | 'R') { return worldPos(this.b(side === 'L' ? 'LeftArm' : 'RightArm')) }
  reachLength(side: 'L' | 'R') { return this.armLen[side][0] + this.armLen[side][1] }

  pose(inp: PoseInput) {
    this.audit.frames++
    for (const r of this.bones.values()) { r.bone.quaternion.copy(r.bindQ); r.bone.position.copy(r.bindP) }
    const fwd = new Vector3(Math.sin(inp.yaw), 0, Math.cos(inp.yaw))
    const left = new Vector3(Math.cos(inp.yaw), 0, -Math.sin(inp.yaw))
    const up = new Vector3(0, 1, 0)

    // ---------------------------------------------------------------- pelvis placement
    const fL = inp.feet.L, fR = inp.feet.R
    const swingU = fL.swinging ? fL.u : fR.swinging ? fR.u : 0
    const moving = inp.speed > 0.05
    const bob = moving ? 0.022 * Math.sin(Math.PI * swingU) - 0.012 : 0.004 * Math.sin(inp.time * 2.1)
    // support height: planted feet carry the body
    const planted = [fL, fR].filter((f) => !f.swinging)
    const supportY = planted.length ? planted.reduce((a, f) => a + f.pos.y, 0) / planted.length : (fL.pos.y + fR.pos.y) / 2
    const stanceFoot = fL.swinging ? fR : fR.swinging ? fL : null
    const sway = stanceFoot ? stanceFoot.pos.clone().sub(new Vector3(inp.rootX, stanceFoot.pos.y, inp.rootZ)).dot(left) * 0.18 : 0
    let pelvisY = supportY + this.hipRestY - 0.035 - inp.crouch + bob

    this.root.position.set(inp.rootX + left.x * sway, 0, inp.rootZ + left.z * sway)
    this.root.rotation.set(0, inp.yaw, 0)
    this.root.position.y = pelvisY - this.hipRestY
    this.root.updateMatrixWorld(true)

    // avoid hyper-extension: lower the pelvis until both ankle targets are reachable
    for (let it = 0; it < 2; it++) {
      let excess = 0
      for (const [s, f] of [['L', fL], ['R', fR]] as const) {
        const hip = worldPos(this.b(s === 'L' ? 'LeftUpLeg' : 'RightUpLeg'))
        const ankle = this.ankleTarget(f)
        excess = Math.max(excess, hip.distanceTo(ankle) - this.legLen[s] * 0.985)
      }
      if (excess <= 0) break
      pelvisY -= excess + 0.002
      this.root.position.y = pelvisY - this.hipRestY
      this.root.updateMatrixWorld(true)
    }

    // ---------------------------------------------------------------- hips & spine
    const legPhase = fL.pos.clone().sub(fR.pos).dot(fwd) // >0: left foot ahead
    const twist = moving ? Math.max(-0.12, Math.min(0.12, legPhase * 0.25)) : 0
    rotateWorld(this.b('Hips'), tmpQ.setFromAxisAngle(up, twist * 0.6))
    const walkLean = Math.min(0.06, inp.speed * 0.05)
    const lean = inp.lean + walkLean
    const breath = 0.012 * Math.sin(inp.time * 1.6)
    const flexAxis = left.clone() // rotating about +left bends the torso forwards
    const shares = [['Spine', 0.4, -0.35], ['Spine1', 0.32, -0.35], ['Spine2', 0.28, -0.3]] as const
    for (const [n, w, tw] of shares) {
      rotateWorld(this.b(n), tmpQ.setFromAxisAngle(flexAxis, lean * w + breath * w))
      rotateWorld(this.b(n), tmpQ.setFromAxisAngle(up, twist * tw))
    }

    // ---------------------------------------------------------------- legs
    for (const [s, f] of [['L', fL], ['R', fR]] as const) {
      const p = s === 'L' ? 'Left' : 'Right'
      const ankle = this.ankleTarget(f)
      const kneeDir = new Vector3(Math.sin(f.yaw), 0, Math.cos(f.yaw)).multiplyScalar(1).add(left.clone().multiplyScalar(s === 'L' ? 0.08 : -0.08))
      const hip = worldPos(this.b(`${p}UpLeg`))
      const pole = hip.clone().add(kneeDir.multiplyScalar(2)).setY((hip.y + ankle.y) / 2)
      this.twoBoneIK(this.b(`${p}UpLeg`), this.b(`${p}Leg`), this.b(`${p}Foot`), ankle, pole, `${p}UpLeg`)
      // foot orientation: rest orientation rotated to foot yaw and pitch
      const footYawQ = new Quaternion().setFromAxisAngle(up, f.yaw)
      const pitchAxis = new Vector3(Math.cos(f.yaw), 0, -Math.sin(f.yaw))
      const pitchQ = new Quaternion().setFromAxisAngle(pitchAxis, -f.pitch)
      const q = pitchQ.multiply(footYawQ).multiply(this.restCharQ.get(`${p}Foot`)!.clone())
      setWorldQuat(this.b(`${p}Foot`), q)
    }

    // ---------------------------------------------------------------- arms
    for (const s of ['L', 'R'] as const) {
      const p = s === 'L' ? 'Left' : 'Right'
      const sideSign = s === 'L' ? 1 : -1
      const shoulder = worldPos(this.b(`${p}Arm`))
      // relaxed target: hanging hand, swinging opposite to the same-side leg
      const sameFoot = s === 'L' ? fL : fR
      const swing = moving ? -sameFoot.pos.clone().sub(new Vector3(inp.rootX, sameFoot.pos.y, inp.rootZ)).dot(fwd) * 0.55 : 0.02 * Math.sin(inp.time * 1.6)
      const relaxedWrist = shoulder.clone()
        .addScaledVector(up, -(this.armLen[s][0] + this.armLen[s][1]) * 0.93)
        .addScaledVector(fwd, 0.06 + swing)
        .addScaledVector(left, sideSign * 0.035)
      const relaxedFinger = up.clone().multiplyScalar(-1).addScaledVector(fwd, 0.15).normalize()
      const relaxedPalm = left.clone().multiplyScalar(-sideSign)
      const t = inp.hands[s]
      const w = t ? Math.max(0, Math.min(1, t.weight)) : 0
      let wrist = relaxedWrist, fingerDir = relaxedFinger, palm = relaxedPalm
      if (t && w > 0) {
        const grippedWrist = t.grip.clone().addScaledVector(t.fingerDir, -0.075).addScaledVector(t.palmNormal, -0.03)
        wrist = relaxedWrist.clone().lerp(grippedWrist, w)
        fingerDir = relaxedFinger.clone().lerp(t.fingerDir, w).normalize()
        palm = relaxedPalm.clone().lerp(t.palmNormal, w).normalize()
      }
      const elbowPole = shoulder.clone().addScaledVector(fwd, -0.35).addScaledVector(left, sideSign * 0.45).addScaledVector(up, -0.5)
      this.twoBoneIK(this.b(`${p}Arm`), this.b(`${p}ForeArm`), this.b(`${p}Hand`), wrist, elbowPole, `${p}Arm`)
      this.orientHand(s, fingerDir, palm)
      const curl = t ? 0.12 + (t.curl - 0.12) * w : 0.18
      this.curlFingers(p, curl)
      const err = worldPos(this.b(`${p}Hand`)).distanceTo(wrist)
      this.audit.lastReachErrorM[s] = t && w > 0.95 ? err : 0
      if (t && w > 0.95) this.audit.maxReachErrorM = Math.max(this.audit.maxReachErrorM, err)
    }

    // ---------------------------------------------------------------- head look
    if (inp.lookAt) {
      for (const [n, share] of [['Neck', 0.35], ['Head', 1]] as const) {
        const bone = this.b(n)
        const headPos = worldPos(bone)
        const faceRest = fwd.clone().applyQuaternion(worldQuat(bone).multiply(this.restCharWithModel(n).invert()))
        const desired = inp.lookAt.clone().sub(headPos).normalize()
        // clamp yaw/pitch relative to the body
        const yawRel = Math.atan2(desired.dot(left), desired.dot(fwd))
        const pitch = Math.asin(Math.max(-1, Math.min(1, desired.y)))
        const cy = Math.max(-1.2, Math.min(1.2, yawRel)), cp = Math.max(-0.9, Math.min(0.6, pitch))
        const clamped = fwd.clone().multiplyScalar(Math.cos(cy)).addScaledVector(left, Math.sin(cy)).multiplyScalar(Math.cos(cp)).setY(Math.sin(cp)).normalize()
        const full = new Quaternion().setFromUnitVectors(faceRest.normalize(), clamped)
        rotateWorld(bone, new Quaternion().slerp(full, share))
      }
    }

    // ---------------------------------------------------------------- audit: planted feet must not slide
    this.audit.lastDriftM = 0
    for (const s of ['L', 'R'] as const) {
      const f = inp.feet[s]
      const pos = worldPos(this.b(s === 'L' ? 'LeftFoot' : 'RightFoot'))
      if (!f.swinging) {
        if (this.lastPlanted[s]) {
          const d = Math.hypot(pos.x - this.lastPlanted[s]!.x, pos.z - this.lastPlanted[s]!.z)
          this.audit.lastDriftM = Math.max(this.audit.lastDriftM, d)
          this.audit.maxPlantedDriftM = Math.max(this.audit.maxPlantedDriftM, d)
        }
        this.lastPlanted[s] = pos
      } else this.lastPlanted[s] = null
    }
  }

  resetAudit() { Object.assign(this.audit, { maxPlantedDriftM: 0, maxReachErrorM: 0, frames: 0 }); this.lastPlanted = { L: null, R: null } }

  private restCharWithModel(n: string) {
    // rest orientation as seen through the current root yaw
    const rootQ = worldQuat(this.root)
    return rootQ.multiply(this.restCharQ.get(n)!.clone())
  }

  private ankleTarget(f: FootState) {
    // ankle sits above the sole; when the toe is down the ankle rises slightly
    return new Vector3(f.pos.x, f.pos.y + this.ankleRestY + Math.max(0, -f.pitch) * 0.06, f.pos.z)
  }

  /** Analytic two-bone IK with hinge-plane alignment. */
  private twoBoneIK(a: Bone, b: Bone, c: Bone, target: Vector3, pole: Vector3, hingeKey: string) {
    const A = worldPos(a), Bp = worldPos(b), C = worldPos(c)
    const l1 = A.distanceTo(Bp), l2 = Bp.distanceTo(C)
    const toT = target.clone().sub(A)
    const d = Math.max(1e-4, Math.min(toT.length(), l1 + l2 - 1e-4))
    const u = toT.normalize()
    const cosA = Math.max(-1, Math.min(1, (l1 * l1 + d * d - l2 * l2) / (2 * l1 * d)))
    const pv = pole.clone().sub(A)
    pv.addScaledVector(u, -pv.dot(u))
    if (pv.lengthSq() < 1e-8) pv.set(0, 0, 1).addScaledVector(u, -u.z)
    pv.normalize()
    const elbow = A.clone().addScaledVector(u, l1 * cosA).addScaledVector(pv, l1 * Math.sqrt(1 - cosA * cosA))
    // upper bone: aim at elbow
    const curDir = Bp.clone().sub(A).normalize()
    rotateWorld(a, tmpQ.setFromUnitVectors(curDir, elbow.clone().sub(A).normalize()))
    // twist the upper bone so its hinge axis matches the bend plane normal
    const hingeL = this.hingeLocal.get(hingeKey)
    const finalTarget = A.clone().addScaledVector(u, d)
    const n = new Vector3().crossVectors(elbow.clone().sub(A), finalTarget.clone().sub(elbow))
    if (hingeL && n.lengthSq() > 1e-10) {
      n.normalize()
      const boneDir = worldPos(b).sub(A).normalize()
      const hingeW = hingeL.clone().applyQuaternion(worldQuat(a))
      hingeW.addScaledVector(boneDir, -hingeW.dot(boneDir)).normalize()
      const nProj = n.clone().addScaledVector(boneDir, -n.dot(boneDir)).normalize()
      let ang = Math.acos(Math.max(-1, Math.min(1, hingeW.dot(nProj))))
      if (new Vector3().crossVectors(hingeW, nProj).dot(boneDir) < 0) ang = -ang
      rotateWorld(a, tmpQ2.setFromAxisAngle(boneDir, ang))
    }
    // lower bone: aim at target
    const B2 = worldPos(b), C2 = worldPos(c)
    rotateWorld(b, tmpQ.setFromUnitVectors(C2.sub(B2).normalize(), target.clone().sub(B2).normalize()))
  }

  private orientHand(s: 'L' | 'R', finger: Vector3, palm: Vector3) {
    const p = s === 'L' ? 'Left' : 'Right'
    const hand = this.b(`${p}Hand`)
    const bind = this.handBind[s]
    const rootQ = worldQuat(this.root)
    // bind frame through current root yaw
    const f0 = bind.finger.clone().applyQuaternion(rootQ), p0 = bind.palm.clone().applyQuaternion(rootQ)
    const f1 = finger.clone().normalize()
    const p1 = palm.clone().addScaledVector(f1, -palm.dot(f1)).normalize()
    const m0 = new Matrix4().makeBasis(f0, p0, new Vector3().crossVectors(f0, p0))
    const m1 = new Matrix4().makeBasis(f1, p1, new Vector3().crossVectors(f1, p1))
    const R = new Quaternion().setFromRotationMatrix(m1.multiply(m0.invert()))
    const bindWorld = rootQ.clone().multiply(this.restCharQ.get(`${p}Hand`)!)
    const desired = R.multiply(bindWorld)
    // limit wrist bend relative to the forearm (avoid broken wrists)
    const fore = worldQuat(this.b(`${p}ForeArm`))
    const rel = fore.clone().invert().multiply(desired)
    const ang = 2 * Math.acos(Math.min(1, Math.abs(rel.w)))
    const maxAng = 1.25
    if (ang > maxAng) rel.slerp(new Quaternion(), 1 - maxAng / ang)
    setWorldQuat(hand, fore.multiply(rel))
  }

  private curlFingers(p: string, curl: number) {
    for (const fName of ['Thumb', 'Index', 'Middle', 'Ring', 'Pinky']) for (let j = 1; j <= 3; j++) {
      const bn = B(`${p}Hand${fName}${j}`)
      const rec = this.bones.get(bn)
      const axis = this.fingerCurlAxis.get(bn)
      if (!rec || !axis) continue
      const amt = fName === 'Thumb' ? curl * 0.45 : curl * (j === 1 ? 1.15 : j === 2 ? 1.45 : 0.9)
      rec.bone.quaternion.copy(rec.bindQ).multiply(tmpQ.setFromAxisAngle(axis, amt))
    }
    this.b(`${p}Hand`).updateMatrixWorld(true)
  }
}

void tmpV; void tmpV2; void tmpM

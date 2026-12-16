/**
 * Binds the moving GLB nodes of one component instance to runtime state.
 *
 * Node names, pivots and axes come from the asset manifest (measured from the GLBs):
 *  - HANDWHEEL_RISING_STEM (V001, V003): the handwheel is a child of the stem node, so the stem
 *    rises and rotates and the wheel follows (rising rotating stem).
 *  - GEARBOX_BUTTERFLY (V005, V006): discs/shafts are authored CLOSED (disc across the z flow axis);
 *    open = 90° about the shaft. The gearbox handwheel turns about its own axis.
 *  - QUARTER_TURN_LEVER (V004): authored OPEN (lever along the bore); closed = +90°.
 *  - GAUGE (P001): pointer authored straight up = mid-scale (ASSUMPTION, dial not machine-readable).
 *  - TANK (T001): fuel volume/surface follow the level; red beacon blinks while an alarm is active.
 * Each node's rest transform is kept; poses are always computed from rest (no drift).
 */
import { Object3D, Quaternion, Vector3 } from 'three'
import type { AssetManifest } from '../config/assetCatalog'
import { SIM } from '../config/simConfig'
import { TANK_BOTTOM_Y, tankLevelY } from './TankLook'

interface NodeRest { node: Object3D; pos: Vector3; quat: Quaternion; scale: Vector3 }
const v3 = (a: readonly number[]) => new Vector3(a[0], a[1], a[2])

export class MechanismBinding {
  readonly missing: string[] = []
  private nodes = new Map<string, NodeRest>()
  readonly bound: boolean

  constructor(root: Object3D, readonly manifest: AssetManifest) {
    const names: string[] = []
    const m = manifest.mechanism
    switch (m.kind) {
      case 'HANDWHEEL_RISING_STEM': names.push(m.stemNode, m.wheelNode); break
      case 'GEARBOX_BUTTERFLY': names.push(...m.discNodes, m.wheelNode); break
      case 'QUARTER_TURN_LEVER': names.push(...m.leverNodes); break
      case 'GAUGE': names.push(m.pointerNode); break
      case 'TANK': names.push(...m.fuelNodes, ...m.beaconNodes); break
      case 'STATIC': break
    }
    for (const n of names) {
      const node = root.getObjectByName(n) ?? root.getObjectByName(n.replace(/[.\s]/g, '_'))
      if (!node) { this.missing.push(n); continue }
      this.nodes.set(n, { node, pos: node.position.clone(), quat: node.quaternion.clone(), scale: node.scale.clone() })
    }
    for (const e of manifest.effectNodes ?? []) { const n = root.getObjectByName(e); if (n) n.visible = false }
    this.bound = names.length > 0 && this.missing.length === 0
  }

  /** Rotate a top-level node about an axis through a pivot (native GLB space), from its rest pose. */
  private rotateAbout(name: string, pivot: Vector3, axis: Vector3, angle: number, lift?: Vector3) {
    const r = this.nodes.get(name)
    if (!r) return
    const q = new Quaternion().setFromAxisAngle(axis, angle)
    r.node.position.copy(r.pos).sub(pivot).applyQuaternion(q).add(pivot)
    if (lift) r.node.position.add(lift)
    r.node.quaternion.copy(q).multiply(r.quat)
  }

  /** Apply a valve opening (0 closed … 1 open). Returns the opening actually shown. */
  setOpening(o: number): number | null {
    const m = this.manifest.mechanism
    if (!this.bound) return null
    o = Math.max(0, Math.min(1, o))
    switch (m.kind) {
      case 'HANDWHEEL_RISING_STEM': {
        const axis = v3(m.wheelAxis).normalize()
        // stem rotates about its own axis (x = z = 0) and rises; the wheel is its child
        this.rotateAbout(m.stemNode, new Vector3(0, 0, 0), axis, o * m.turnsPerStroke * Math.PI * 2, axis.clone().multiplyScalar(m.stemTravelM * o))
        return o
      }
      case 'GEARBOX_BUTTERFLY': {
        for (const d of m.discNodes) this.rotateAbout(d, new Vector3(0, 0, 0), v3(m.discAxis).normalize(), o * Math.PI / 2)
        this.rotateAbout(m.wheelNode, v3(m.wheelCentre), v3(m.wheelAxis).normalize(), o * m.turnsPerStroke * Math.PI * 2)
        return o
      }
      case 'QUARTER_TURN_LEVER': {
        for (const n of m.leverNodes) this.rotateAbout(n, v3(m.pivot), v3(m.axis).normalize(), m.closedAngleRad * (1 - o))
        return o
      }
      default:
        return null
    }
  }

  setPressure(p: number) {
    const m = this.manifest.mechanism
    if (m.kind !== 'GAUGE' || !this.bound) return
    const fs = SIM.process.gaugeFullScaleKgfCm2
    const u = Math.max(0, Math.min(1, p / fs))
    this.rotateAbout(m.pointerNode, v3(m.pivot), v3(m.axis).normalize(), -(u - 0.5) * SIM.process.gaugeSweepRad)
  }

  /** Tank level 0..1 of the visual volume; alarm → red beacon blinks. Returns the native y of the fuel top. */
  setTank(level: number, alarm: boolean, t: number): number | null {
    const m = this.manifest.mechanism
    if (m.kind !== 'TANK') return null
    const vol = this.nodes.get('MGO_Fuel_Volume'), surf = this.nodes.get('Fuel_Surface'), bub = this.nodes.get('Fuel_Bubbles')
    // true height for this volume fraction of the horizontal tank (not a linear map)
    const bottom = TANK_BOTTOM_Y
    const restTop = 2.505 // measured top of MGO_Fuel_Volume
    const top = tankLevelY(level)
    const s = (top - bottom) / (restTop - bottom)
    for (const r of [vol, bub]) {
      if (r) r.node.visible = r !== vol && level > 0.004
      if (!r) continue
      r.node.scale.set(r.scale.x, r.scale.y * s, r.scale.z)
      r.node.position.set(r.pos.x, bottom + s * (r.pos.y - bottom), r.pos.z)
    }
    if (surf) { surf.node.position.set(surf.pos.x, surf.pos.y + (top - restTop), surf.pos.z); surf.node.visible = level > 0.004 }
    void alarm; void t // beacon blinking: TankLiquid.update (filling / alarm)
    return top
  }
}

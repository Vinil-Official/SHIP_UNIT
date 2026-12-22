/**
 * T001 storage-tank interior geometry (pure; shared by the 3D tank contents and the tank monitoring
 * parameters, so sounding / ullage always match the level drawn in 3D).
 *
 * Measured from T001.glb: Transparent_Tank_Shell is a cylinder along native x (|x| ≤ 2.5, radius 1.2,
 * axis at y = 2.45) closed by Left/Right_End_Cover heads 0.5 deep; the interior is 12 mm inside.
 */
export const TANK_SHELL = { axisY: 2.45, radius: 1.2, halfLength: 2.5, headDepth: 0.5 } as const
export const TANK_WALL = 0.012
export const TANK_IN_R = TANK_SHELL.radius - TANK_WALL
export const TANK_IN_HEAD = TANK_SHELL.headDepth - TANK_WALL
/** interior height (m): bottom of the shell to its top, inside */
export const TANK_INTERIOR_HEIGHT_M = 2 * TANK_IN_R

/**
 * Liquid volume below height h (m above the interior bottom): horizontal cylinder (radius R, length
 * 2·halfLength) with two ellipsoidal heads (depth a):
 *   V(h) = L·[R²·acos((R−h)/R) − (R−h)·√(2Rh − h²)] + (a/R)·π·h²·(3R − h)/3
 */
const L_CYL = 2 * TANK_SHELL.halfLength
export function interiorVolumeBelow(h: number) {
  const R = TANK_IN_R, x = Math.min(2 * R, Math.max(0, h))
  const cyl = R * R * Math.acos((R - x) / R) - (R - x) * Math.sqrt(Math.max(0, 2 * R * x - x * x))
  return L_CYL * cyl + (TANK_IN_HEAD / R) * Math.PI * x * x * (3 * R - x) / 3
}
export const TANK_INTERIOR_M3 = interiorVolumeBelow(TANK_INTERIOR_HEIGHT_M)

/** Liquid height (m above the interior bottom) for a volume fraction 0…1 of the interior (bisection). */
export function liquidHeightForFraction(fraction: number) {
  const f = Math.max(0, Math.min(1, fraction))
  let lo = 0, hi = TANK_INTERIOR_HEIGHT_M
  for (let i = 0; i < 40; i++) { const mid = (lo + hi) / 2; if (interiorVolumeBelow(mid) / TANK_INTERIOR_M3 < f) lo = mid; else hi = mid }
  return (lo + hi) / 2
}
export const TANK_BOTTOM_Y = TANK_SHELL.axisY - TANK_IN_R
/** native y of the fuel surface for a volume fraction (3D tank contents) */
export function tankLevelY(fraction: number) { return TANK_BOTTOM_Y + liquidHeightForFraction(fraction) }

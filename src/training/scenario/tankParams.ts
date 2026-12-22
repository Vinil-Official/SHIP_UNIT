/**
 * Live fuel-oil tank monitoring parameters (pure).
 *
 *  - Fuel level (%)      = volume / capacity × 100
 *  - Available capacity  = capacity − volume
 *  - Fuel quantity (MT)  = volume × density / 1000
 *  - Sounding (mm)       = liquid height from the T001 interior geometry (horizontal cylinder with
 *                          ellipsoidal heads) for the volume fraction — the same mapping the 3D tank
 *                          level uses; no linear height approximation
 *  - Ullage (mm)         = interior height − sounding
 * Volume is clamped to 0 … capacity (no negative volume, no overfill beyond capacity).
 */
import { liquidHeightForFraction, TANK_INTERIOR_HEIGHT_M } from '../engineering/tankGeometry'

export interface TankParams {
  levelPct: number
  soundingMm: number
  ullageMm: number
  capacityM3: number
  volumeM3: number
  availableM3: number
  temperatureC: number | null
  densityKgM3: number | null
  quantityMt: number | null
  inletM3h: number
  outletM3h: number
}

export function tankParameters(i: {
  volumeM3: number; capacityM3: number; inletM3h: number; outletM3h: number
  fuel: { densityKgM3: number; temperatureC: number } | null
}): TankParams {
  const cap = Math.max(1e-9, i.capacityM3)
  const vol = Math.min(cap, Math.max(0, Number.isFinite(i.volumeM3) ? i.volumeM3 : 0))
  const frac = vol / cap
  const sounding = liquidHeightForFraction(frac) * 1000
  const has = vol > 1e-6 && i.fuel
  return {
    levelPct: frac * 100,
    soundingMm: sounding,
    ullageMm: TANK_INTERIOR_HEIGHT_M * 1000 - sounding,
    capacityM3: cap,
    volumeM3: vol,
    availableM3: cap - vol,
    temperatureC: has ? i.fuel!.temperatureC : null,
    densityKgM3: has ? i.fuel!.densityKgM3 : null,
    quantityMt: has ? (vol * i.fuel!.densityKgM3) / 1000 : null,
    inletM3h: Math.max(0, i.inletM3h),
    outletM3h: Math.max(0, i.outletM3h),
  }
}

/** Change in fuel volume over dtH hours (inlet − outlet), kept within 0 … capacity. */
export function advanceVolume(volumeM3: number, inletM3h: number, outletM3h: number, dtH: number, capacityM3: number) {
  return Math.min(capacityM3, Math.max(0, volumeM3 + (inletM3h - outletM3h) * dtH))
}

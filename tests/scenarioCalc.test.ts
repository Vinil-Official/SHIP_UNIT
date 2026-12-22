import { describe, expect, it } from 'vitest'
import { tankParameters, advanceVolume } from '../src/training/scenario/tankParams'
import { GasExposure, releaseReading } from '../src/training/scenario/gasExposure'
import { interiorVolumeBelow, TANK_INTERIOR_M3, TANK_INTERIOR_HEIGHT_M, liquidHeightForFraction } from '../src/training/engineering/tankGeometry'
import { H2S } from '../src/training/config/scenarioConfig'

const HFO = { densityKgM3: 960, temperatureC: 45 }

describe('tank parameters', () => {
  it('level, available capacity and MT follow the formulas', () => {
    const p = tankParameters({ volumeM3: 75, capacityM3: 300, inletM3h: 100, outletM3h: 0, fuel: HFO })
    expect(p.levelPct).toBeCloseTo(25)
    expect(p.availableM3).toBeCloseTo(225)
    expect(p.quantityMt!).toBeCloseTo(72) // 75 × 960 / 1000
    expect(p.soundingMm + p.ullageMm).toBeCloseTo(TANK_INTERIOR_HEIGHT_M * 1000)
  })

  it('sounding comes from the tank geometry (non-linear), not level × height', () => {
    for (const f of [0.1, 0.25, 0.5, 0.75, 0.9]) {
      const h = liquidHeightForFraction(f)
      expect(interiorVolumeBelow(h) / TANK_INTERIOR_M3).toBeCloseTo(f, 3)
    }
    const p = tankParameters({ volumeM3: 30, capacityM3: 300, inletM3h: 0, outletM3h: 0, fuel: HFO })
    expect(Math.abs(p.soundingMm - 0.1 * TANK_INTERIOR_HEIGHT_M * 1000)).toBeGreaterThan(20)
    expect(tankParameters({ volumeM3: 150, capacityM3: 300, inletM3h: 0, outletM3h: 0, fuel: HFO }).soundingMm).toBeCloseTo(TANK_INTERIOR_HEIGHT_M * 500, 0)
  })

  it('no negative volume, no overfill; empty tank has no fuel properties', () => {
    const lo = tankParameters({ volumeM3: -5, capacityM3: 300, inletM3h: 0, outletM3h: 0, fuel: HFO })
    expect(lo.volumeM3).toBe(0); expect(lo.quantityMt).toBeNull(); expect(lo.densityKgM3).toBeNull()
    const hi = tankParameters({ volumeM3: 400, capacityM3: 300, inletM3h: 0, outletM3h: 0, fuel: HFO })
    expect(hi.volumeM3).toBe(300); expect(hi.availableM3).toBe(0); expect(hi.levelPct).toBe(100)
    expect(advanceVolume(10, 100, 0, 0.5, 300)).toBeCloseTo(60) // ΔV = (in − out) × h
    expect(advanceVolume(10, 0, 100, 1, 300)).toBe(0)
    expect(advanceVolume(290, 100, 0, 1, 300)).toBe(300)
  })
})

describe('H₂S exposure', () => {
  it('TWA / STEL come from history, never from the instantaneous reading', () => {
    const g = new GasExposure(8 * 3600, 15 * 60)
    g.add(0, 0); g.add(60, 0)
    g.add(61, 6.2) // sudden step: the averages must not jump to 6.2
    expect(g.stel().ppm).toBeLessThan(1)
    expect(g.twa().ppm).toBeLessThan(0.01)
    expect(g.peak).toBe(6.2)
  })

  it('constant reading over a full window gives that value with full coverage', () => {
    const g = new GasExposure(8 * 3600, 15 * 60)
    for (let t = 0; t <= 9 * 3600; t += 30) g.add(t, 4)
    expect(g.stel().ppm).toBeCloseTo(4, 3); expect(g.stel().coverage).toBe(1)
    expect(g.twa().ppm).toBeCloseTo(4, 2); expect(g.twa().coverage).toBe(1)
  })

  it('incomplete windows are flagged', () => {
    const g = new GasExposure(8 * 3600, 15 * 60)
    for (let t = 0; t <= 300; t += 10) g.add(t, 2)
    expect(g.stel().coverage).toBeCloseTo(300 / 900, 2)
    expect(g.stel().ppm).toBeCloseTo(2, 3) // mean of the monitored part
    expect(g.twa().coverage).toBeLessThan(0.02)
    expect(g.twa().ppm).toBeCloseTo((2 * 300) / (8 * 3600), 4)
  })

  it('example release profile is deterministic: 0 → 1.2 → 3.4 → 4.8 → 6.2 ppm', () => {
    expect(H2S.releaseProfile.map((p) => p.ppm)).toEqual([0, 1.2, 3.4, 4.8, 6.2])
    for (const p of H2S.releaseProfile) expect(releaseReading(H2S.releaseProfile, p.atS)).toBeCloseTo(p.ppm)
    expect(releaseReading(H2S.releaseProfile, 999)).toBe(6.2)
  })
})

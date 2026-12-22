/**
 * Atmospheric H₂S exposure from the reading history (pure).
 *
 * The reading is integrated over simulation time (trapezoid rule, stored in 10 s buckets):
 *  - TWA  = ∫ c dt over the last 8 h / 8 h. Time before monitoring started counts as no data:
 *           `twaCoverage` < 1 marks an incomplete window (the value is the 8-h-normalised exposure
 *           so far, i.e. the standard TWA with unmonitored time contributing nothing).
 *  - STEL = mean over the last 15 min; while less than 15 min has been monitored it is the mean of
 *           the monitored part and `stelCoverage` < 1 marks the window incomplete.
 * The instantaneous reading is never copied into either average.
 */
const BUCKET_S = 10

export class GasExposure {
  /** [bucket start (sim s), ∫c dt in that bucket (ppm·s), covered seconds] */
  private buckets: [number, number, number][] = []
  private lastT: number | null = null
  private lastC = 0
  peak = 0
  startedAt: number | null = null

  constructor(private twaWindowS: number, private stelWindowS: number) {}

  reset() { this.buckets = []; this.lastT = null; this.lastC = 0; this.peak = 0; this.startedAt = null }

  /** Add a reading `ppm` at simulation time `t` (seconds, increasing). */
  add(t: number, ppm: number) {
    const c = Math.max(0, ppm)
    this.peak = Math.max(this.peak, c)
    if (this.lastT === null) { this.lastT = t; this.lastC = c; this.startedAt = t; return }
    let t0 = this.lastT
    const c0 = this.lastC
    const dt = t - t0
    if (dt <= 0) { this.lastC = c; return }
    // split the segment at bucket boundaries
    while (t0 < t) {
      const b = Math.floor(t0 / BUCKET_S) * BUCKET_S
      const t1 = Math.min(t, b + BUCKET_S)
      const ca = c0 + ((c - c0) * (t0 - this.lastT)) / dt, cb = c0 + ((c - c0) * (t1 - this.lastT)) / dt
      const last = this.buckets[this.buckets.length - 1]
      const area = ((ca + cb) / 2) * (t1 - t0)
      if (last && last[0] === b) { last[1] += area; last[2] += t1 - t0 } else this.buckets.push([b, area, t1 - t0])
      t0 = t1
    }
    this.lastT = t; this.lastC = c
    // drop what no window needs any more
    const keepFrom = t - Math.max(this.twaWindowS, this.stelWindowS) - BUCKET_S
    while (this.buckets.length && this.buckets[0][0] + BUCKET_S < keepFrom) this.buckets.shift()
  }

  private integral(windowS: number) {
    if (this.lastT === null) return { area: 0, covered: 0 }
    const from = this.lastT - windowS
    let area = 0, covered = 0
    for (const [b, a, cov] of this.buckets) {
      if (b + BUCKET_S <= from) continue
      // a bucket straddling the window start counts in proportion
      const f = b >= from ? 1 : (b + BUCKET_S - from) / BUCKET_S
      area += a * f; covered += cov * f
    }
    return { area, covered }
  }

  twa() {
    const { area, covered } = this.integral(this.twaWindowS)
    return { ppm: area / this.twaWindowS, coverage: Math.min(1, covered / this.twaWindowS) }
  }

  stel() {
    const { area, covered } = this.integral(this.stelWindowS)
    return { ppm: covered > 0 ? area / covered : 0, coverage: Math.min(1, covered / this.stelWindowS) }
  }
}

/** Reading of the example release profile at `s` real seconds after it started (linear, then hold). */
export function releaseReading(profile: readonly { atS: number; ppm: number }[], s: number) {
  if (s <= profile[0].atS) return profile[0].ppm
  for (let i = 1; i < profile.length; i++) {
    const a = profile[i - 1], b = profile[i]
    if (s <= b.atS) return a.ppm + ((b.ppm - a.ppm) * (s - a.atS)) / (b.atS - a.atS)
  }
  return profile[profile.length - 1].ppm
}

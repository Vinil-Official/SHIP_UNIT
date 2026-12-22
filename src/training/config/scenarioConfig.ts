/**
 * Scenario-based troubleshooting configuration (training values).
 *
 * Every number here is a configurable TRAINING EXAMPLE, not vessel data and not a gas-dispersion
 * model. Fuel properties are not given in the supplied PDF / Diagram_json, so typical values are used
 * and flagged as assumptions (listed on the Parameter page footnote via `basis`).
 */
import type { Fuel } from './plantConfig'

/** ASSUMPTION: fuel properties (not in the PDF). Typical heated HFO storage and ambient MGO. */
export const FUEL_PROPS: Record<Fuel, { densityKgM3: number; temperatureC: number; basis: string }> = {
  HFO: { densityKgM3: 960, temperatureC: 45, basis: 'Training assumption: typical heated HFO storage (PDF gives no fuel temperature or density).' },
  MGO: { densityKgM3: 860, temperatureC: 25, basis: 'Training assumption: typical MGO at ambient (PDF gives no fuel temperature or density).' },
}

export const H2S = {
  /** Instantaneous emergency-stop condition: bunkering stops above this reading. */
  stopPpm: 5,
  /** Example exposure limits (scenario configuration). */
  twaLimitPpm: 5,
  twaWindowH: 8,
  stelLimitPpm: 10,
  stelWindowMin: 15,
  /**
   * Exposure averaging runs on SIMULATION time: real seconds × this factor (the same compression as
   * the initial-flow stage of the transfer, SIM.process.initialFlowTimeCompression), so the 15-min
   * and 8-h windows fill within a training session. Shown with the readings.
   */
  simSecondsPerRealSecond: 60,
  /** Fuel transfer must be confirmed (flow into the intended tank) this long before the release. */
  normalBunkeringConfirmS: 6,
  /** Normal atmosphere (0.0 ppm, sensor healthy) observed this long before the release. */
  normalAtmosphereS: 4,
  /** EXAMPLE release readings (real seconds after the release starts → ppm), linear between points. */
  releaseProfile: [
    { atS: 0, ppm: 0 },
    { atS: 4, ppm: 1.2 },
    { atS: 8, ppm: 3.4 },
    { atS: 12, ppm: 4.8 },
    { atS: 16, ppm: 6.2 },
  ],
  /** EXAMPLE: after the transfer is stopped, the reading decays toward 0 (time constant, real s). */
  decayTauS: 60,
  /** EXAMPLE clearance: an independent measurement must report below this for safe conditions. */
  clearancePpm: 1,
  /** Simulated durations (real s). */
  notificationAckS: 2,
  measurementS: 5,
  measurementCooldownS: 6,
  authorizationS: 4,
  restartConfirmS: 4,
  /** Area restricted around the bunker manifold while the emergency is active (m radius). */
  restrictedRadiusM: 6,
} as const

/** Scenario fuel-transfer selection: the project's configured default bunkering lineup. */
export const SCENARIO_TRANSFER = { fuel: 'HFO' as Fuel, manifoldId: 'FO-UPPER', tankId: 'symbol-gr7c9x' }

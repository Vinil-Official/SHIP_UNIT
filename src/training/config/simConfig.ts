/**
 * Simulation / layout tuning.
 *
 * Every value is either SOURCED (with its source) or an ASSUMPTION. Assumptions are
 * listed in the UI "Engineering data" panel so a trainer can see which numbers are not
 * backed by the PDF, the Diagram_json or the GLB files.
 */
export const SIM = {
  layout: {
    /**
     * ASSUMPTION: Diagram_json is a 2D P&ID in drawing units with no scale. 1 unit = 3 mm
     * keeps the true-size GLBs (valves 0.2–0.47 m, tanks 6.6 m) from overlapping each other
     * while keeping walking distances practical. Plan coordinates are never altered; this
     * single factor maps them to metres.
     */
    metresPerUnit: 0.003,
    /** ASSUMPTION: deck piping centre-line height above deck (m). */
    pipeCentreHeightM: 0.4,
    /**
     * ASSUMPTION (line size): DN200 Sch 40 — OD 219.1 mm, wall 8.18 mm (ASME B36.10), bore 202.7 mm.
     * Diagram_json says "DN100" for every pipe and the PDF gives the header as 150A; the trainer asked
     * for heavier lines (visual choice, not a PDF value). DN200 is the largest size the drawing allows:
     * some parallel runs are 240 mm apart centre-to-centre, so DN250/DN300 would overlap them. Every GLB that sits in the line is scaled uniformly so its measured port bore equals
     * this bore; smaller fixed ports (tank DN100 nozzle, relief/hose outlets) get a concentric reducer.
     */
    line: {
      nominal: 'DN200',
      outerDiameterM: 0.2191,
      wallM: 0.00818,
      /** Mating flange for WAFER / LUG bodies: EN 1092-1 DN200 PN16 (OD 340, PCD 295, 12 × M20, 24 mm). */
      flange: { outerDiameterM: 0.34, boltCircleDiameterM: 0.295, bolts: 12, boltDiameterM: 0.02, thicknessM: 0.024 },
      /** Concentric reducer length (ASME B16.9 DN200 × DN100: 152 mm). */
      reducerLengthM: 0.152,
      /** 90° long-radius elbow bend radius (ASME B16.9 LR, 1.5 × NPS: DN200 = 305 mm). Rendering only:
       *  the glass tube follows this arc at each bend; the diagram centreline points are unchanged.
       *  Where a leg is too short for the full radius the bend is tightened (see PlantScene roundCorners). */
      elbowRadiusM: 0.305,
      /**
       * ASSUMPTION (uniform valve size): largest overall dimension of a flanged valve (m). The valve
       * GLBs were modelled at different nominal sizes (V001 DN50 … V003 DN150), so scaling every
       * port bore up to the line bore made V001/V002 1.3–1.6 m tall while the butterfly valves
       * stayed 0.6 m. A flanged valve is scaled to the line bore but never past this envelope; if
       * the cap applies, its smaller bore is joined to the line by concentric reducers. WAFER / LUG
       * bodies are never capped (they must stay clamped between standard line flanges).
       */
      valveEnvelopeM: 0.85,
      /** Gap between the two pipe ends inside a sleeve coupling (pipe-stop). */
      sleeveEndGapM: 0.01,
      /** ½" instrument nipple OD (ASME B36.10). */
      instrumentNippleOdM: 0.0213,
    },
    /** Vertical lift of a pipe where it crosses another pipe (diagram shows a crossover hop). */
    crossoverLiftM: 0.22,
    /** Tolerances for deriving connectivity from geometry (drawing units). */
    pipeEndSnapUnits: 30,
    symbolSnapUnits: 45,
  },
  engineer: {
    /** ASSUMPTION: normal walking speed. */
    walkSpeedMps: 1.05,
    stileSpeedMps: 0.42,
    accelMps2: 0.9,
    /** ASSUMPTION: nominal step length (one foot) at walking speed. */
    stepLengthM: 0.68,
    /** Lateral half-distance between foot centres. */
    footHalfWidthM: 0.1,
    /** ASSUMPTION: body clearance radius used to inflate obstacles for navigation. */
    bodyRadiusM: 0.24,
    /** Horizontal distance from operator's chest line to a top-mounted handwheel centre. */
    standOffTopWheelM: 0.48,
    standOffSideWheelM: 0.46,
    standOffLeverM: 0.5,
    standOffInspectM: 0.75,
    turnStepRad: 0.55,
    turnStepSeconds: 0.42,
  },
  nav: {
    cellM: 0.1,
    marginM: 3,
    /** ASSUMPTION: crossover stile spacing along long pipe runs. */
    stileSpacingM: 7,
    stileClearFromComponentsM: 1.4,
    stileCost: 6,
  },
  stile: {
    /** ASSUMPTION: crossover stile geometry: tread centres (m from pipe axis) and heights. */
    treadOffsetsM: [-0.5, -0.3, 0, 0.3, 0.5],
    treadHeightsM: [0.185, 0.37, 0.555, 0.37, 0.185],
    treadDepthM: 0.2,
    halfLengthM: 0.6,
    widthM: 0.72,
  },
  /**
   * First-person (FPP) free-fly inspection camera. Camera only: the engineer is never moved or
   * re-posed by it. Viewing comfort values, not engineering data.
   */
  fpp: {
    /** Eye height below the top of the engineer's head (HeadTop_End) at entry. */
    eyeBelowHeadTopM: 0.11,
    /** Fallback entry eye height when the rig has not loaded. */
    defaultEyeM: 1.62,
    /** Horizontal speed while an arrow key is held. */
    moveSpeedMps: 2.4,
    /** Horizontal acceleration smoothing (1/s, exponential). */
    moveResponse: 9,
    /** Vertical (H / L) rate of the height target. */
    liftSpeedMps: 1.6,
    /** Height interpolation smoothing (1/s, exponential) toward the target height. */
    liftResponse: 7,
    /** Height limits of the camera centre above deck. */
    minHeightM: 0.35,
    maxHeightM: 14,
    /** Look sensitivity (rad per pixel of mouse drag) and pitch limit. */
    lookRadPerPx: 0.0032,
    lookResponse: 22,
    /** ← / → turn rate (rad/s, 90°/s) and how quickly the turn eases in / out (1/s). */
    turnRateRadPs: Math.PI / 2,
    turnResponse: 8,
    maxPitchRad: (85 * Math.PI) / 180,
    /** Collision sphere radius of the camera (kept clear of pipes, valves, tanks, equipment). */
    collisionRadiusM: 0.22,
    /** The camera may leave the layout bounds by this much (deck edge, SIM.nav.marginM). */
    boundsMarginM: 3,
    /** Hide the engineer while the camera is this close to him horizontally (and not far above). */
    hideEngineerWithinM: 0.75,
  },
  process: {
    /** SOURCED: PDF p.02 "F.O./D.O. utility pressure 3 kgf/cm²" (specified fluid condition). */
    nominalPressureKgfCm2: 3,
    /** SOURCED: PDF p.02 "Ship pipe test pressure 4.5 kgf/cm² – test only". Used as abnormal threshold display only. */
    testPressureKgfCm2: 4.5,
    /** EXAMPLE ONLY: PDF p.07 "300 m³ at 100 m³/h" illustrative calculation. */
    exampleTransferRateM3h: 100,
    exampleInitialRateM3h: 25,
    /** Tank capacity is NOT specified in the PDF (p.01). Visual level uses this placeholder volume. */
    tankCapacityM3: null as number | null,
    visualTankVolumeM3: 300,
    /** PDF p.05/06: topping-off and LAHH percentages are NOT given → trainer-configurable, flagged. */
    toppingOffPercent: 85,
    lahhPercent: 95,
    /** TRAINING ASSUMPTION: initial level of every tank and the trainer's target quantity (no ullage data in the PDF). */
    initialLevelPercent: 0,
    targetPercent: 90,
    /** Simulation time compression during transfer (training only). During initial-flow checks the
     *  engineer walks to the gauge and tank, so the initial phase is compressed far less. */
    transferTimeCompression: 240,
    initialFlowTimeCompression: 60,
    /** ASSUMPTION: P001 dial range – dial graphic not machine-readable. */
    gaugeFullScaleKgfCm2: 10,
    gaugeSweepRad: (270 * Math.PI) / 180,
  },
} as const

export type Assumption = { key: string; value: string; reason: string }

export const ASSUMPTIONS: Assumption[] = [
  { key: 'Line size', value: `${SIM.layout.line.nominal} Sch 40 (OD ${SIM.layout.line.outerDiameterM * 1000} mm)`, reason: 'Diagram_json says DN100 for every pipe; PDF header is 150A. Raised to DN200 on request for heavier lines (largest that fits the drawn spacing). GLBs are scaled to the line bore.' },
  { key: 'Angle valves', value: 'on a riser above the line', reason: 'Bottom inlet: the line rises into it; outlet drops back to the line. No elevation data in the drawing.' },
  { key: 'Drawing scale', value: `${SIM.layout.metresPerUnit * 1000} mm / drawing unit`, reason: 'Diagram_json has no scale; chosen so true-size GLBs do not overlap.' },
  { key: 'Pipe elevation', value: `${SIM.layout.pipeCentreHeightM} m centre-line`, reason: 'No elevation data in Diagram_json or PDF.' },
  { key: 'Tank location', value: 'on deck (foundation at deck level), fill pipe into bottom nozzle A', reason: 'Neither the drawing nor the PDF gives tank elevation or nozzle assignment; T001.glb bottom nozzles are the only pipe nozzles in the model.' },
  { key: 'Angle-valve inlet side', value: 'upstream = side reached first from the bunker manifolds', reason: 'Diagram_json symbols have no flow-direction attribute; V001/V002/V003 GLBs are angle bodies (inlet bottom, outlet side).' },
  { key: 'Instrument stubs', value: 'gauge 300 mm (pipe cap + ½" nipple), vent head 350 mm vertical stub', reason: 'No elevation data for instrument or vent connections.' },
  { key: 'Valve operating turns', value: 'per asset catalog', reason: 'Turns-per-stroke and stem travel are not in the PDF or GLB.' },
  { key: 'Gauge range', value: `0–${SIM.process.gaugeFullScaleKgfCm2} kgf/cm²`, reason: 'P001 dial scale is a mesh, not readable data.' },
  { key: 'Tank capacity', value: 'not specified', reason: 'PDF p.01: "No tank volume … is stated". Level shown against a visual placeholder volume.' },
  { key: 'Topping-off / LAHH %', value: `${SIM.process.toppingOffPercent}% / ${SIM.process.lahhPercent}%`, reason: 'PDF p.06: exact alarm percentages not given; trainer-configurable.' },
  { key: 'Initial level / target', value: `${SIM.process.initialLevelPercent}% / ${SIM.process.targetPercent}% of placeholder volume`, reason: 'Ullage and required quantity are operation-specific; not in the PDF.' },
  { key: 'Line pressure model', value: 'proportional to rate, nominal at agreed rate', reason: 'Training indication only — not a hydraulic calculation.' },
  { key: 'Transfer rate', value: `${SIM.process.exampleTransferRateM3h} m³/h (example)`, reason: 'PDF p.07 illustrative example only.' },
  { key: 'Crossover stiles', value: `every ~${SIM.nav.stileSpacingM} m`, reason: 'Walkway crossings over deck piping are not drawn.' },
  { key: 'Initial valve state', value: 'all closed', reason: 'No initial lineup is documented.' },
]

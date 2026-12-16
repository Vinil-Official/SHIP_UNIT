/**
 * Asset catalog: one manifest per Diagram_json `glb_id`.
 *
 * Facts here were measured from the GLB files (node names, node translations, mesh bounds;
 * see docs/TRAINING_SYSTEM.md §2). Voice texts are transcriptions of src/assets/Voices/*.mp3.
 * Values marked ASSUMPTION are not available in any supplied source.
 */
export type Vec3 = [number, number, number]

export type Mechanism =
  | {
      kind: 'HANDWHEEL_RISING_STEM'
      stemNode: string
      wheelNode: string
      wheelCentre: Vec3
      wheelAxis: Vec3
      gripRadius: number
      /** ASSUMPTION */ turnsPerStroke: number
      /** ASSUMPTION */ stemTravelM: number
    }
  | {
      kind: 'GEARBOX_BUTTERFLY'
      discNodes: string[]
      discAxis: Vec3
      wheelNode: string
      wheelCentre: Vec3
      /** Wheel axis pointing out of the wheel face towards the operator. */
      wheelAxis: Vec3
      gripRadius: number
      /** ASSUMPTION (gear ratio unknown; reduced for training) */ turnsPerStroke: number
    }
  | {
      kind: 'QUARTER_TURN_LEVER'
      leverNodes: string[]
      pivot: Vec3
      axis: Vec3
      grip: Vec3
      /** The GLB is authored with the lever parallel to the bore (= OPEN). Closed = +90°. */
      closedAngleRad: number
    }
  | { kind: 'GAUGE'; pointerNode: string; pivot: Vec3; axis: Vec3; dialNormal: Vec3; dialCentre: Vec3 }
  | {
      kind: 'TANK'; fuelNodes: string[]; beaconNodes: string[]; fuelMinY: number; fuelMaxY: number
      /** Where the engineer looks when checking the tank (shell side, native) and the outward face normal. */
      inspectPoint: Vec3; inspectFace: Vec3
    }
  | { kind: 'STATIC'; inspectPoint: Vec3 }

/**
 * How a pipe is joined to a port (measured from the GLB geometry):
 *  FLANGED — raised flange face on the body; a mating weld-neck flange is bolted to it.
 *  WAFER   — body clamped between two pipe flanges by through-studs (V005).
 *  LUG     — body with tapped lugs; each pipe flange is bolted to the lugs (V006).
 *  SLEEVE  — sleeve coupling: plain pipe ends are inserted into the sleeve (J001).
 *  SOCKET  — small threaded instrument socket: pipe end capped, ½" nipple into the socket (P001).
 */
export type EndType = 'FLANGED' | 'WAFER' | 'LUG' | 'SLEEVE' | 'SOCKET'

/** Measured end of a port, native GLB metres. */
export interface EndSpec {
  end: EndType
  /** Inner (flow) radius at the port face; null = not measurable (instrument socket). */
  boreR: number | null
  /** Outer radius of the port's flange / face (mating flange is made the same size). */
  faceR: number | null
}

/** A measured connection port: face centre and outward normal in native GLB space. */
export interface Port { pos: Vec3; normal: Vec3; spec: EndSpec }

export type Mounting =
  /** Straight-through body; native flow axis is aligned with the pipe run. Ports = centre ± flowAxis·halfLength. */
  | { kind: 'INLINE'; flowAxis: Vec3; upAxis: Vec3; centre: Vec3; halfLength: number; spec: EndSpec }
  /**
   * Angle-pattern body: inlet port facing down (−y), outlet port facing +x (measured port faces).
   * The body stands on a short riser above the line: the upstream pipe rises vertically into the
   * inlet port, the outlet pipe leaves horizontally and drops back to the line (see layout.ts).
   */
  | { kind: 'ANGLE'; inlet: Port; outlet: Port }
  /** Instrument / fitting on a pipe end: its bottom port sits on a vertical stub of `stubM` (ASSUMPTION). */
  | { kind: 'ON_PIPE_END'; port: Port; stubM: number; faceAxis?: Vec3 }
  /**
   * Tank standing on deck (foundation at deck level). Pipes connect to the downward bottom nozzles;
   * a nozzle's blind flange is hidden only when a pipe is connected to it.
   */
  | { kind: 'TANK_ON_DECK'; nozzles: { name: string; port: Port; blindNodes: string[] }[] }

export type OperationKind = 'OPERATE_VALVE' | 'INSPECT' | 'NONE'

export interface AssetManifest {
  glbId: string
  file: string
  /** Measured native bounding box (glTF scene space, metres) — glb-inspector. */
  nativeBox: { min: Vec3; max: Vec3 }
  displayName: string
  /** What the GLB part-name prefix identifies (e.g. FHV-*, LBV-*). */
  partPrefix: string
  category: 'valve' | 'relief-valve' | 'gauge' | 'coupling' | 'vent' | 'tank'
  /**
   * Size the GLB to the line: uniform scale = line bore / measured bore of the sizing port
   * (SLEEVE: line outer radius / sleeve bore). false = true size (gauge, tank).
   */
  sizeToLine: boolean
  /** Uniform display scale for parts not sized to the line (ASSUMPTION: visibility, not a measured size). */
  displayScale?: number
  operable: boolean
  mechanism: Mechanism
  mounting: Mounting
  /** Transcription of the voice file with the same id (null when no voice file exists). */
  voiceTranscript: string | null
  /** Non-physical effect nodes in the GLB (excluded from collision, hidden in the scene). */
  effectNodes?: string[]
}

const UP: Vec3 = [0, 1, 0]
/** T001 bottom nozzles: bore Ø102 (DN100), weld neck OD Ø114, flange Ø250 — measured on nozzle A. */
const NOZZLE: EndSpec = { end: 'FLANGED', boreR: 0.051, faceR: 0.125 }

/** The port whose bore sizes the GLB to the line (inlet / either end / bottom port). */
export function sizingSpec(m: Mounting): EndSpec | null {
  switch (m.kind) {
    case 'INLINE': return m.spec
    case 'ANGLE': return m.inlet.spec
    case 'ON_PIPE_END': return m.port.spec
    default: return null
  }
}

export const ASSET_MANIFESTS: Record<string, AssetManifest> = {
  V001: {
    glbId: 'V001', file: 'V001.glb', nativeBox: { min: [-0.076, 0, -0.076], max: [0.134, 0.3185, 0.076] }, displayName: 'Hose valve (handwheel)', partPrefix: 'FHV',
    category: 'valve', sizeToLine: true, operable: true,
    mechanism: {
      kind: 'HANDWHEEL_RISING_STEM', stemNode: 'FHV-11_Valve_Stem', wheelNode: 'FHV-14_Handwheel',
      wheelCentre: [0, 0.293, 0], wheelAxis: UP, gripRadius: 0.07, turnsPerStroke: 1.5, stemTravelM: 0.012,
    },
    // inlet: -y face at origin, bore Ø50, face Ø124; outlet: FHV-16 hose coupling face x 0.1185, centre y 0.112, bore Ø45, face Ø99
    mounting: { kind: 'ANGLE', inlet: { pos: [0, 0, 0], normal: [0, -1, 0], spec: { end: 'FLANGED', boreR: 0.025, faceR: 0.062 } }, outlet: { pos: [0.1185, 0.112, 0], normal: [1, 0, 0], spec: { end: 'FLANGED', boreR: 0.0225, faceR: 0.0495 } } },
    voiceTranscript: 'Used to control the flow of liquid through a flexible hose, it helps start, stop, or regulate fluid transfer.',
  },
  V002: {
    glbId: 'V002', file: 'V002.glb', nativeBox: { min: [-0.151, 0, -0.151], max: [0.193, 0.62, 0.151] }, displayName: 'Safety relief valve', partPrefix: 'SRV',
    category: 'relief-valve', sizeToLine: true, operable: false,
    mechanism: { kind: 'STATIC', inspectPoint: [0, 0.5785, 0] },
    // inlet bore Ø80 face Ø228; outlet bore Ø136 face Ø210 (relief outlet larger than inlet)
    mounting: { kind: 'ANGLE', inlet: { pos: [0, 0, 0], normal: [0, -1, 0], spec: { end: 'FLANGED', boreR: 0.04, faceR: 0.114 } }, outlet: { pos: [0.193, 0.24, 0], normal: [1, 0, 0], spec: { end: 'FLANGED', boreR: 0.068, faceR: 0.105 } } },
    voiceTranscript: 'Automatically releases excess pressure when it exceeds a safe limit. It protects pipelines, tanks, and equipment from over pressure.',
  },
  V003: {
    glbId: 'V003', file: 'V003.glb', nativeBox: { min: [-0.157, 0, -0.157], max: [0.2504, 0.696, 0.157] }, displayName: 'Isolation valve (handwheel)', partPrefix: 'ASV',
    category: 'valve', sizeToLine: true, operable: true,
    mechanism: {
      kind: 'HANDWHEEL_RISING_STEM', stemNode: 'ASV-22_Threaded_Stem', wheelNode: 'ASV-23_Handwheel',
      wheelCentre: [0, 0.651, 0], wheelAxis: UP, gripRadius: 0.12, turnsPerStroke: 2, stemTravelM: 0.025,
    },
    // inlet bore Ø140 face Ø244; outlet bore Ø140 face Ø278
    mounting: { kind: 'ANGLE', inlet: { pos: [0, 0, 0], normal: [0, -1, 0], spec: { end: 'FLANGED', boreR: 0.07, faceR: 0.122 } }, outlet: { pos: [0.2504, 0.24, 0], normal: [1, 0, 0], spec: { end: 'FLANGED', boreR: 0.07, faceR: 0.139 } } },
    voiceTranscript: 'Used to completely start or stop the flow of fluid in a pipeline, it is mainly used for isolation during maintenance.',
  },
  V004: {
    glbId: 'V004', file: 'V004.glb', nativeBox: { min: [-0.09, -0.0825, -0.0825], max: [0.278, 0.14575, 0.0825] }, displayName: 'Ball valve (lever)', partPrefix: 'BV',
    category: 'valve', sizeToLine: true, operable: true,
    mechanism: {
      kind: 'QUARTER_TURN_LEVER',
      leverNodes: ['BV-11_Lever_Handle', 'BV-12_Lever_Grip_Blue', 'BV-06_Stem', 'BV-05_Ball', 'BV-07_Gland_Nut', 'BV-08_Stem_Lock_Nut', 'BV-09_Lock_Washer'],
      pivot: [0, 0, 0], axis: UP, grip: [0.214, 0.141, 0], closedAngleRad: Math.PI / 2,
    },
    mounting: { kind: 'INLINE', flowAxis: [1, 0, 0], upAxis: UP, centre: [0, 0, 0], halfLength: 0.09, spec: { end: 'FLANGED', boreR: 0.051, faceR: 0.0825 } }, // BV-02 / BV-01 end faces: bore Ø102, face Ø165
    voiceTranscript: 'Used to completely start or stop the flow of fluid in a pipeline, it is mainly used for isolation during maintenance.',
  },
  V005: {
    glbId: 'V005', file: 'V005.glb', nativeBox: { min: [-0.112, -0.1345, -0.1582], max: [0.1565, 0.3345, 0.046] }, displayName: 'Wafer butterfly valve (gearbox)', partPrefix: 'WBV',
    category: 'valve', sizeToLine: true, operable: true,
    mechanism: {
      kind: 'GEARBOX_BUTTERFLY', discNodes: ['WBV-03_Butterfly_Disc', 'WBV-04_Upper_Shaft', 'WBV-05_Lower_Shaft'], discAxis: UP,
      wheelNode: 'WBV-17_Handwheel', wheelCentre: [0.06, 0.238, -0.138], wheelAxis: [0, 0, -1], gripRadius: 0.09, turnsPerStroke: 2,
    },
    mounting: { kind: 'INLINE', flowAxis: [0, 0, 1], upAxis: UP, centre: [0, 0, 0], halfLength: 0.046, spec: { end: 'WAFER', boreR: 0.0779, faceR: 0.0995 } }, // WBV-02 liner bore Ø156, Ø199
    voiceTranscript: 'Uses a rotating disk to control or stop fluid flow. It is commonly used in large-diameter ship pipelines.',
  },
  V006: {
    glbId: 'V006', file: 'V006.glb', nativeBox: { min: [-0.138767, -0.138767, -0.0815], max: [0.2178, 0.3355, 0.1175] }, displayName: 'Lug butterfly valve (gearbox)', partPrefix: 'LBV',
    category: 'valve', sizeToLine: true, operable: true,
    mechanism: {
      kind: 'GEARBOX_BUTTERFLY', discNodes: ['LBV-03_Butterfly_Disc', 'LBV-04_Upper_Stem_Shaft', 'LBV-05_Lower_Trunnion_Shaft'], discAxis: UP,
      wheelNode: 'LBV-18_Handwheel', wheelCentre: [0.198, 0.236, 0.018], wheelAxis: [1, 0, 0], gripRadius: 0.092, turnsPerStroke: 2,
    },
    mounting: { kind: 'INLINE', flowAxis: [0, 0, 1], upAxis: UP, centre: [0, 0, 0], halfLength: 0.04, spec: { end: 'LUG', boreR: 0.0749, faceR: 0.096 } }, // LBV-02 seat bore Ø150, Ø192; lugs to r 0.139
    voiceTranscript: 'Uses a rotating disk to control or stop fluid flow. It is commonly used in large-diameter ship pipelines.',
  },
  P001: {
    glbId: 'P001', file: 'P001.glb', nativeBox: { min: [-0.0547, 0, -0.0333], max: [0.0547, 0.1407, 0.005] }, displayName: 'Pressure gauge', partPrefix: 'PG',
    category: 'gauge', sizeToLine: false, displayScale: 3, operable: false,
    mechanism: { kind: 'GAUGE', pointerNode: 'PG-11_Indicator_Pointer', pivot: [0, 0.086, -0.004], axis: [0, 0, 1], dialNormal: [0, 0, 1], dialCentre: [0, 0.086, 0] },
    // PG-14 brass socket: bottom port at (0, 0, -0.02) facing -y
    // ASSUMPTION stub 0.3 m (room for the pipe cap and the ½" nipple under the Ø36 socket)
    mounting: { kind: 'ON_PIPE_END', port: { pos: [0, 0, -0.02], normal: [0, -1, 0], spec: { end: 'SOCKET', boreR: null, faceR: 0.0179 } }, stubM: 0.3, faceAxis: [0, 0, 1] },
    voiceTranscript: 'Measures the pressure of liquid or gas inside a pipeline. It helps monitor system pressure and identify abnormal pressure changes.',
  },
  J001: {
    glbId: 'J001', file: 'J001.glb', nativeBox: { min: [-0.2025, -0.032, -0.2], max: [0.2025, 0.332, 0.2] }, displayName: 'Pipe coupling (expansion joint)', partPrefix: 'DEJ',
    category: 'coupling', sizeToLine: true, operable: false,
    mechanism: { kind: 'STATIC', inspectPoint: [0, 0.15, 0] },
    mounting: { kind: 'INLINE', flowAxis: [0, 1, 0], upAxis: [0, 0, 1], centre: [0, 0.15, 0], halfLength: 0.182, spec: { end: 'SLEEVE', boreR: 0.1365, faceR: 0.2 } }, // DEJ-04 wedge gasket bore Ø273 (sleeve for pipe OD), follower ring Ø400
    voiceTranscript: 'Connects two pipes or pipeline components together. It provides a secure connection and helps prevent fluid leakage.',
  },
  A001: {
    glbId: 'A001', file: 'A001.glb',
    // Physical parts VH-01…VH-31 only. The GLB also holds "Steam_Volume_Domain" (±0.64 m effect volume,
    // not hardware) — excluded from collision and hidden in the scene.
    nativeBox: { min: [-0.2813, -0.006, -0.277], max: [0.2813, 1.1765, 0.277] }, effectNodes: ['Steam_Volume_Domain', 'Steam_Controller'], displayName: 'Air vent head', partPrefix: 'VH',
    category: 'vent', sizeToLine: true, operable: false,
    mechanism: { kind: 'STATIC', inspectPoint: [0, 1.0, 0] },
    // VH-01 bottom mounting flange: bore Ø203, flange Ø356
    mounting: { kind: 'ON_PIPE_END', port: { pos: [0, 0, 0], normal: [0, -1, 0], spec: { end: 'FLANGED', boreR: 0.1015, faceR: 0.178 } }, stubM: 0.35 },
    voiceTranscript: null,
  },
  T001: {
    glbId: 'T001', file: 'T001.glb', nativeBox: { min: [-3.3, 0, -1.5], max: [3.3, 4.041, 1.5] }, displayName: 'Storage tank', partPrefix: 'T',
    category: 'tank', sizeToLine: false, operable: false,
    mechanism: {
      kind: 'TANK', fuelNodes: ['Fuel_Surface', 'MGO_Fuel_Volume', 'Fuel_Bubbles'], beaconNodes: ['Beacon_Lamp', 'Red_Warning_Beacon'], fuelMinY: 1.3, fuelMaxY: 3.55,
      inspectPoint: [0.2, 1.7, 1.25], inspectFace: [0, 0, 1],
    },
    // Bottom nozzles measured from the GLB (flange face below the gasket, facing down).
    mounting: {
      kind: 'TANK_ON_DECK',
      nozzles: [
        { name: 'Bottom_Outlet_A', port: { pos: [1.2, 1.105, 0], normal: [0, -1, 0], spec: NOZZLE }, blindNodes: ['Bottom_Outlet_A_Blind_Flange'] },
        { name: 'Bottom_Outlet_B', port: { pos: [-0.9, 1.195, 0.45], normal: [0, -1, 0], spec: NOZZLE }, blindNodes: ['Bottom_Outlet_B_Blind_Flange'] },
      ],
    },
    voiceTranscript: null,
  },
}

/** Engineer GLB facts (measured): Mixamo rig `mixamorig1:*`, one 2-key T-pose clip "mixamo.com". */
export const ENGINEER_ASSET = {
  file: 'mechanical_engineer.glb',
  boneCount: 65,
  clips: ['mixamo.com'],
  /** The only clip is a 2-keyframe T-pose → all motion is procedural (IK + footstep planner). */
  clipIsRestPoseOnly: true,
}

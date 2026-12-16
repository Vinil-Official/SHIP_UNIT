# Autonomous Engineer — Fuel Oil Bunkering Training System

Developer reference for the training system in `src/training/`. It covers the sources it is built from, the architecture, the module responsibilities, the data mappings, the assumptions, and how it is verified.

## 1. Sources of truth

| Source | Used for |
|---|---|
| `src/assets/Document/Fuel_Oil_Bunkering_System_Final_Procedure.pdf` (drawing 1A000T001) | Procedure steps 01–13 (p.05–06), state machine (p.07), pressures (p.02), fuel colours (p.07), manifold tags (p.03) |
| `src/assets/Diagram_json/bunker-testing.marinecad (2).json` | 83 pipes and 54 symbols. Component IDs (`symbol-*`) and line numbers are kept unchanged |
| `src/assets/GLB/*.glb` | Component geometry and mechanism nodes, measured with the `universal-3d-engineering-collision` GLB inspector |
| `src/assets/Voices/*.mp3` | One voice per `glb_id`, transcribed. The mapping is by file name only |

The PDF states: *"Do not derive a valve switching order from this drawing alone."* The valve lineup is therefore derived from the drawing's topology. The trainee must confirm it as the approved lineup before any valve is operated.

## 2. Architecture

```
Diagram_json ─► diagram.ts ─► topology.ts ─► EngineeringComponentMapper ─► layout.ts
                                   │                  │                        │
                               lineup.ts ◄────────────┘          EngineeringCollisionValidator
                                   │                                           │
                            ProcedureEngine (S01–S13)              EngineerNavigationController
                                   │                                           │
                         TrainingSequenceManager ◄── Locomotion · EngineerInteractionController
                          │       │        │
        ValveOperationController  │  VoiceAutomationManager      FlowSimulation
                          │       ▼        │
                          └──► trainingStore (zustand — single source of truth) ◄─┘
                                   │
               TrainingUIController ─► TrainingApp (UI)   PlantScene (R3F) ─► MechanismBinding
                                                                         └─► HumanAnimationController
```

The manager has no rendering dependency, so the whole procedure also runs headless in `tests/sequence.test.ts`.

| Module | Responsibility |
|---|---|
| `EngineeringComponentMapper` | Maps each `glb_id` to its asset manifest and classifies the component (valve / relief / gauge / coupling / vent / tank / unidentified). Assigns a voice only when `<glb_id>.mp3` exists |
| `EngineeringCollisionValidator` | Static OBB/SAT screening (component overlap, pipe-through-component, pipe–pipe, lever sweep), body clearance for stand points, and route clearance. Uses the vendored kernel `collision/kernel/geometry-utils.js` |
| `EngineerNavigationController` | 0.1 m occupancy grid inflated by the body radius. Crossover stiles over long pipe runs, plus extra stiles that connect deck areas enclosed by piping. A* with a clearance cost, then string pulling |
| `Locomotion` | Distance-driven footstep planner and turn-in-place steps. A planted foot never moves (audited) |
| `HumanAnimationController` | Procedural pose of the Mixamo rig: two-bone IK for legs and arms, hand frame, finger curl, crouch, lean and head look |
| `EngineerInteractionController` | Operating geometry from the manifest, a reach-checked stand point, and interaction scripts (EXPLAIN, OPERATE, CHECK, INSPECT) with a closed-loop posture correction |
| `ValveOperationController` | The only writer of valve state. The opening changes only inside an interaction session, while the hands are on the element. Verification compares the logical state with the rendered mechanism pose |
| `VoiceAutomationManager` | A single audio channel, so two voices never overlap. Statuses: idle, loading, playing, paused, ended, missing, error, blocked |
| `ProcedureEngine` | Turns the PDF steps into executable steps with tasks and confirmations |
| `TrainingSequenceManager` | The orchestrator: steps, the per-component pipeline, flow, faults, and the pause / resume / stop / reset / skip / replay commands |
| `TrainingUIController` / `TrainingApp` | The UI, laid out after the supplied reference. Commands are the only way the UI changes anything |

### Per-component pipeline

`PLANNING → WALKING → TURNING → EXPLAINING (voice) → REACHING → OPERATING / CHECKING / INSPECTING → RELEASING → VALIDATING`

Any failure stops the sequence with FAULT and is logged. Failures include: no stand point, no route, failed route clearance, failed verification, an unexpected flow path, high pressure and LAHH. Nothing fails silently.

## 3. Mappings

### Voices (by `glb_id`)

| glb_id | Voice file | Component |
|---|---|---|
| V001 | V001.mp3 | Hose valve (handwheel, rising stem) |
| V002 | V002.mp3 | Safety relief valve. Inspected only, never operated |
| V003 | V003.mp3 | Isolation valve (handwheel) |
| V004 | V004.mp3 | Ball valve (lever). The audio file is byte-identical to V003.mp3 |
| V005 | V005.mp3 | Wafer butterfly valve (gearbox) |
| V006 | V006.mp3 | Lug butterfly valve (gearbox). The audio file is byte-identical to V005.mp3 |
| P001 | P001.mp3 | Pressure gauge |
| J001 | J001.mp3 | Pipe coupling (expansion joint) |
| A001, T001 | none (unknown) | The explanation is shown as text only |
| CUS | no asset | Shown as a placeholder. Unidentified |

### Mechanisms (measured from the GLBs)

| GLB | Moving nodes | Authored state |
|---|---|---|
| V001 / V003 | Stem (`FHV-11_Valve_Stem` / `ASV-22_Threaded_Stem`), with the handwheel as its child | Closed |
| V004 | `BV-11`, `BV-12`, `BV-05`, `BV-06`, `BV-07`, `BV-08`, `BV-09` | OPEN (lever along the bore). Closed = +90° |
| V005 / V006 | Disc and shafts, plus the gearbox handwheel | CLOSED (disc across the z flow axis) |
| P001 | `PG-11_Indicator_Pointer` | Pointer straight up = mid-scale (ASSUMPTION) |
| T001 | `MGO_Fuel_Volume`, `Fuel_Surface`, `Fuel_Bubbles`, beacons | About 53 % level |
| A001 | — | `Steam_Volume_Domain` is an effect volume (±0.64 m). It is excluded from collision and hidden |

## 4. Data issues (reported, not changed)

- **symbol-4fta4f** is named "Valve" but has glb_id T001 and sits inline. **symbol-w1b80n** is named "Valve" but has glb_id A001 and sits inline. Both are shown as unidentified placeholders. On HFO routes, isolation of the branch through 4fta4f cannot be verified, so a logged trainer override is required.
- **symbol-vwsu3t** has glb_id "CUS", for which no GLB exists.
- Duplicate line numbers: 020, 067, 068, 082 and 083.
- Every pipe is DN100 in Diagram_json, while the PDF gives the HFO header as 150A. The GLBs are a mix of sizes: V004 and the tank nozzles are DN100; V005/V006 are DN150; V003 has a 140 mm bore; V001 has a 50 mm inlet; V002 has an 80 mm inlet and a 136 mm outlet; the A001 flange is DN200; and the J001 sleeve fits a 273 mm pipe. The line is rendered as DN200 (see §5).
- Every pipe has `startPort` and `endPort` set to null, so connectivity is derived geometrically (snap tolerance 30 / 45 units).

## 5. Assumptions

These are listed in `simConfig.ts` (`ASSUMPTIONS`) and shown in the PARAMETERS tab:

- Drawing scale: 3 mm per drawing unit.
- Pipe elevation: 0.4 m.
- Tanks stand on the deck. Fuel enters through bottom nozzle A. The tank is moved the smallest distance from its drawn point that gives clearance; see §7.
- Line size: DN200 Sch 40 (OD 219.1 mm, wall 8.18 mm, bore 202.7 mm), in `SIM.layout.line`. The line was first DN150, based on the PDF 150A header and the V005/V006 bores; it was raised one size at the trainer's request for heavier lines. Both sizes conflict with the Diagram_json DN100. DN200 is the largest size that fits the drawing: some parallel runs are 240 mm apart centre to centre, so DN250 or DN300 would overlap them (tested: 15 pipe intersections at DN300).
- Uniform valve size: flanged valves (V001–V004) are scaled to the line bore but capped at 0.85 m on their largest side (`SIM.layout.line.valveEnvelopeM`). A capped valve with a smaller bore than the line is joined by concentric reducers. Wafer/lug valves (V005/V006) are never capped. 0.85 m is the largest cap that keeps the layout collision-free (0.9 m gives one pipe clash at V002).
- Gauge P001 has a display scale of ×3 (`displayScale`), for visibility only; its nipple scales with it.
- Glass pipes have a steel-blue tint, denser at the edges, so they show against the grey deck in the whole-plant view.
- Angle valves (V001/V002/V003): the inlet is the bottom (−y) port. The body stands on a 0.32 m riser above the line, the line rises vertically into the inlet, and the outlet pipe leaves horizontally and drops back to the line. If the drawn outlet pipe turns too soon, the body moves back along its own inlet line by the shortfall (V002 xkfdem); the move is recorded.
- Instrument stubs: gauge 300 mm (pipe cap + ½" nipple into the socket), vent 350 mm.
- Inlet/outlet: decided by flow direction from the bunker manifolds (Diagram_json topology). Where no direction can be derived, drawing port P1 is treated as the inlet.
- Valve turns per stroke.
- Gauge range: 0–10 kgf/cm².
- Tank capacity is not specified. Levels are shown against a 300 m³ placeholder.
- Topping-off 85 %, LAHH 95 %, initial level 20 %, target 90 %.
- Example transfer rates.
- Time compression: 20× during initial flow, 240× during transfer.
- All valves start closed.
- S11 isolation closes the lineup in reverse order. The approved isolation sequence is not supplied in the PDF.

## 6. Rendering performance (rendering only; assets unchanged)

- Static GLB parts are merged per material once per `glb_id` and shared by every instance. Mechanism nodes remain real nodes.
- Fastener-type parts are hidden beyond 9 m.
- Materials using transmission (P001 glass, T001 fuel) are shown as authored within 6 m. Farther away they use a cached transparent stand-in, because transmission doubles the render cost.
- Only the engineer casts shadows.
- Measured on an Intel UHD 620 at the overview camera: p50 29 ms / p95 39 ms per frame and 866 draw calls. Before these measures it was about 130 ms.

## 7. Connections, glass pipes, manual control, tanks

**Connection model** (`engineering/layout.ts`)
- Every placed component carries world-space ports (inlet/outlet/end/nozzle) computed from native GLB port faces in `assetCatalog.ts` (`Mounting`: INLINE / ANGLE / ON_PIPE_END / TANK_ON_DECK).
- Pipe ends terminate exactly on the port, and bodies are snapped to the pipe centre-line.
- `layout.connections` records the gap (mm), angle (°) and status for every port. Tolerance: 2 mm / 1.5°.
- Current result: 90 OK, 0 FAIL, 5 UNVERIFIED (the unidentified items in §4). This is visible in PARAMETERS → "Pipe ↔ component connection validation" and in each component's control panel.

**Glass pipes** (`render/PlantScene.tsx`)
- Every pipe run uses `glass pipe.glb` (GP-01, 0.55 m segment along +x). It is drawn as one InstancedMesh, with each segment scaled along its run.
- Bends are long-radius elbows (ASME B16.9 LR, R = 1.5 × NPS = 305 mm for DN200; `SIM.layout.line.elbowRadiusM`), swept along an arc tangent to both legs. A leg too short for the full radius gets a tighter bend. Before this, each bend was a full glass sphere, which showed as a ball. The fuel core inside follows the same arc. This is rendering only: the diagram centreline, collision checks and flow graph are unchanged.
- The instanced copy of the glass GLB has its flat end rims removed, so no ring shows where a straight meets an elbow. The GLB file itself is not modified.
- The material is the GLB's authored glass, using roughness and IOR, with a view-angle (Fresnel) alpha. This keeps the pipes visible on #D0D0D0/#DEDEDE without screen-space transmission.
- Pipe contents:
  - a fuel core inside the bore when wetted;
  - moving flow stripes in the BFS flow direction when flowing;
  - a faint lineup tint when the open valves form a path from the manifold.

**Manual valve control**
- Open/Close in the component panel calls `TrainingSequenceManager.manualOperate`.
- The valve moves through the same mechanism adapter as the engineer: lever 2 s; handwheel/gearbox max(2 s, turns × 1.2 s).
- States: OPEN / CLOSED / TRANSITIONING / ERROR (mechanism pose ≠ command) / UNKNOWN.
- Manual control is refused while a procedure is running/paused/waiting, while another operation is in progress on that valve, and for non-operable assets (V002 relief valve).

**Tanks**
- Root cause of tanks below the workspace: an earlier assumption (tanks under the deck, `tankTopBelowDeckM`). It came neither from the GLB origin nor from the camera, and has been removed.
- T001's origin is its foundation bottom, so every tank now has position.y = 0.
- The tank keeps its yaw on a 4-way search, moved by the smallest offset that clears walkways. The fill line runs under the shell into nozzle A, and that nozzle's blind flange is hidden.
- Where two drawn lines end at one tank, they meet at a tee and one branch feeds nozzle A.
- Offsets: gr7c9x 2.7 m, et0uzd 2.2 m, 5a3cga 2.0 m, mleex4 2.5 m, wit87y 3.0 m, 5yjy7x 3.5 m, j6lxq1 6.5 m (one crossover hop).

### Line size, component sizing and joints

- **Component scale.** Every GLB in the line has `sizeToLine: true` and is scaled uniformly (`PlacedComponent.scale`), so the measured bore of its sizing port equals the line bore. For J001 the sleeve bore is matched to the pipe OD instead. Shape, bolt pattern and hole positions are unchanged.

  | GLB | Measured bore (mm) | Scale |
  |---|---|---|
  | V001 | inlet 50 | ×4.054 |
  | V002 | inlet 80 | ×2.534 |
  | V003 | 140 | ×1.448 |
  | V004 | 102 | ×1.988 |
  | V005 | 156 | ×1.301 |
  | V006 | 150 | ×1.353 |
  | J001 | sleeve 273 | ×0.794 |
  | A001 | 203 | ×0.999 |
  | P001 | — | true size |
  | T001 | — | true size |

  The engineer's grip radius and stem travel scale with the component.
- **Joints.** Each joint is built from the measured end type in `assetCatalog.ts` and listed in `layout.fittings`:
  - **FLANGED:** mating weld-neck flange the size of the body flange, a 3 mm gasket, and 8 studs (4 below Ø200) with nuts.
  - **WAFER:** two EN 1092-1 DN200 PN16 flanges (Ø340, PCD 295, 12 × M20, 24 mm) with through-studs.
  - **LUG:** the same flanges, with studs into the lugs.
  - **SLEEVE:** plain pipe ends inserted to the pipe-stop, with a 10 mm end gap.
  - **SOCKET:** pipe cap with a ½" nipple.
  - **Reducer:** a concentric reducer (140 mm) is added wherever the port bore differs from the line bore by more than 3 %. This applies to the V001 hose outlet, the V002 relief outlet and the T001 DN100 nozzle.
  - The glass pipe stops where a reducer or cap starts (`trimStart` / `trimEnd`).
- **Check.** Each connection reports gap, angle, port bore, pipe bore and joint type, both in PARAMETERS and in the component panel. The straight pipe at each port must also be long enough for its joint hardware.
- **Current result:** 90 OK, 0 FAIL, 5 UNVERIFIED (the unidentified items); 66 flanges (624 studs), 17 reducers and 4 caps; 0 collision errors; no deck area enclosed.

### Tank transparency and fuel waves (T001)

- `T001.glb` gives the shell and end covers the material `Acrylic_Clear`, but the export has no colour, alpha or transmission in it, so it rendered opaque grey. The loader (`render/TankLook.ts`, called from `GlbPrep.prepareGlb`) replaces it with clear acrylic (opacity 0.10, clear-coat), drawn after the fuel. The GLB file is unchanged.
- The fuel is the tank interior: a lathe of the measured shell (radius 1.2 m, |x| ≤ 2.5 m, heads 0.5 m), 12 mm inside, filled to the live level from `MechanismBinding.setTank`. The authored `MGO_Fuel_Volume` is hidden: scaling it vertically left gaps at the walls above its authored height and poked through the shell below it.
- `Fuel_Surface` keeps its baked ripples, is clipped to the interior at every level, and is animated with travelling waves (normals follow the waves). The waves are about 14 mm at rest and up to 40 mm while the level is rising. `Fuel_Bubbles` are clipped to the liquid.
- The fuel colour (golden) is a visual choice, not an engineering value.
- Neither T001.glb nor A001.glb has animation clips (0 in each). A001's steam was a Blender smoke simulation: only its empty `Steam_Controller` (native y 1.25 m) and the box `Steam_Volume_Domain` (|x|, |z| ≤ 0.64 m, y 0.84–1.56 m) were exported. `render/Particles.ts` recreates both effects at runtime:
  - **A001 steam:** a grey-white vapour plume emitted at `Steam_Controller` and kept inside the domain box. The drawing does not say which tank each vent serves, so every vent breathes while any tank is filling.
  - **Tank filling:** while a tank is the one being filled (supply running and the flow reaching it, the same condition that adds volume), fuel particles rise from its connected bottom nozzle to the surface and the surface waves grow from about 14 mm to 64 mm. The level itself follows the simulated volume; it rises slowly in the initial-flow stage by design.

## 8. Verification

```
npm run typecheck     # tsc --noEmit
npm test              # vitest: topology, lineup, reachability/collision, full headless procedure
npm run build
npm run dev           # app at http://localhost:5173 (?view=starter shows the original Vite page)
```

A full browser run was done in headless Chrome with the real GPU, driven through the UI (Start, checklists, confirmations, trainer override):

- MGO DO-LOWER → mleex4: COMPLETE.
- HFO FO-UPPER → gr7c9x: COMPLETE.

After the connection rework, a browser run (MGO DO-LOWER → mleex4, 4×) showed:
- fuel in the glass pipes at step S07: 14 flowing and 24 wetted edges;
- 0 page errors;
- p50 33 ms per frame.

Manual Open/Close was clicked on V004, V005 and V003. Each went TRANSITIONING → OPEN (verified) → CLOSED (verified).

In both runs, valves were verified as "mechanism pose confirmed" and the real voice files played. The engineer monitors (planted-foot drift and hand reach) write warnings to the event log.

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

These are listed in `simConfig.ts` (`ASSUMPTIONS`). The PARAMETERS tab now shows only the live tank and H₂S monitoring cards (see "Scenario-based troubleshooting"); the earlier lineup, voice, connection and collision tables were removed from it, and the same data stays in the component panels and the event log:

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
- Current result: 90 OK, 0 FAIL, 5 UNVERIFIED (the unidentified items in §4). This is visible in each component's control panel.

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
- **Check.** Each connection reports gap, angle, port bore, pipe bore and joint type, in the component panel. The straight pipe at each port must also be long enough for its joint hardware.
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

## Performance monitor (`src/training/perf/`, enable with `?perf=1`)

- **Enabling it:** open the page with `?perf=1`, e.g. `http://<PC-IP>:5173/?perf=1` from a phone on the same Wi-Fi. Vite listens on all interfaces (`server.host: true`). Without the parameter, nothing is installed.
- **Frame timing** comes from the existing React Three Fiber loop. `addEffect` runs before the roots update and `addAfterEffect` runs after, so no second loop is created.
  - Frame interval: the difference between consecutive rAF timestamps.
  - CPU frame work: the time from the before-effect to the after-effect, i.e. `useFrame` plus render submission.
  - Each frame writes three numbers into ring buffers. Everything else (statistics, `renderer.info`, memory, resources, UI) is computed once per second.
  - The monitor measures its own cost and shows it as "monitor overhead". It is about 1–2 ms per second on the test PC.
- **Definitions** (`stats.ts`, unit-tested in `tests/perfStats.test.ts`):
  - Average FPS: frames ÷ measured time.
  - 1 % low: 1000 ÷ the mean of the slowest 1 % of frame intervals.
  - Minimum FPS: the lowest complete one-second bucket.
  - P95 / P99: nearest-rank percentiles.
  - Stall: a frame interval over 50 ms. Severe stall: over 100 ms.
- **Sources** (a metric that is not supported shows N/A and is never estimated):

  | Metric | Source |
  |---|---|
  | JS heap | `performance.memory` (Chromium only) |
  | Long tasks | Long Tasks API (Chromium) |
  | Interaction duration | Event Timing API |
  | Input → next paint | Measured on every browser |
  | Network | Resource Timing |
  | Device | Standard navigator / screen / WebGL APIs |
  | CPU %, GPU %, temperature, total RAM | Not exposed by browsers; always N/A |

- **GLB timing:** `glbInstrumentation.ts` wraps `FileLoader.load`, `GLTFLoader.load` and `GLTFLoader.parse` (three-stdlib, which drei's `useGLTF` uses) to read timestamps only. The arguments and the loaded models are unchanged.
- **System switching latency:** measured for controls tagged `data-perf-switch` (the tabs, the fuel / manifold / tank selects, the TOP / FRONT / SIDE views). It is the time from the event to after the next paint. Tag any new system switch the same way.
- **Benchmarks:**
  - Lengths: 30, 60, 120 or 300 s of active time. Start, Pause, Resume, Stop (saves a partial result) and Reset are available.
  - A run auto-pauses while the tab is hidden.
  - Results are stored in localStorage (`perf.benchmarks.v1`, newest 100) with the device, scene, rendering mode and duration. They can be exported as JSON or CSV.
  - The History tab compares any two runs (A = baseline, B = compared run) as % change per metric, taking into account whether higher or lower is better.

## First-person camera (FPP)

Camera only. The FPP button in the SIMULATION toolbar switches to a free-fly inspection camera. The engineer is never moved, turned or re-posed by it.

- **Entry:** the camera is placed once at the engineer's eye: his position and heading, at the rig's measured height minus 0.11 m (`SIM.fpp.eyeBelowHeadTopM`). After that it moves on its own. It is not attached to the skeleton and does not follow him. The orbit view is saved on entry and restored on exit, and `OrbitControls` is disabled in between.
- **Controls** (held keys act continuously, with eased acceleration):

  | Input | Action |
  |---|---|
  | ↑ / ↓ | forward / back, level along the heading |
  | ← / → | turn left / right (90°/s, eased) |
  | H / L | raise / lower; the height target moves and the camera glides to it |
  | Mouse drag on the 3D view | look (pitch limited to ±85°) |
  | Esc, or the FPP button again | leave FPP |

  Keys typed into form fields are ignored. A click that ends a look-drag does not open the inspect card.
- **Limits** (`SIM.fpp`): height 0.35–14 m above deck. Horizontally the camera stays within the layout bounds plus 3 m.
- **Collision** (`camera/FreeFlyCamera.ts`): the camera is a 0.22 m sphere. It is checked against existing geometry: every component OBB (valves, relief valve, gauges, couplings, vents, tanks, placeholders), using the kernel's `pointObbDistance`, and every pipe-run centreline with its outside radius. A blocked move slides along the obstacle one axis at a time, and a move never increases penetration. The drawing has no walls or room structure, so the deck and the plant boundary are the room limits.
- **Engineer:**
  - Entering FPP during a run uses the existing Pause. The engineer, voice and timeline hold still, and the procedure resumes on exit if FPP paused it.
  - While FPP is on, `EngineerRig` skips its pose (no IK or skeletal update).
  - Commands that would move the engineer are disabled and refused: Start, Resume, Reset, Skip, answering a dialog, changing the selection, and Troubleshoot.
  - The engineer is hidden only while the camera is within 0.75 m of him horizontally (inside his head at entry).
- **Mini-map** (`ui/MiniMap.tsx`): top-down, using world X/Z, oriented like the TOP view (X to the right, Z down).
  - It shows the deck boundary, pipe routes, valves, relief valves, tanks, gauges, other equipment, the engineer, and the camera dot with a view cone of the horizontal field of view.
  - The plant is drawn once to an off-screen layer. The camera pose is published from the frame loop (`camera/fppPose.ts`), and only the markers are redrawn. Nothing triggers a React re-render while flying.
- **Verification:**
  - `tests/fpp.test.ts`: kinematics, height limits, approach of every component from four sides, a pipe stop, a seeded random flight, and the engineer frozen through a pause and resume in a running procedure.
  - Browser run in headless Chrome, using real key and mouse events: every control passed. The camera update with collision costs about 41 µs per frame.

## Mobile VR (360° / Cardboard) with laptop camera sync

A phone on the same Wi-Fi views the same ship scene in 360° or Cardboard stereo, and the laptop's camera follows the phone. Only small JSON messages cross the network (WebSocket); no video is streamed.

- **Server** (`vr-server/`, a Vite plugin active in `npm run dev` and `npm run preview`):
  - WebSocket hub on `/__vr` and `GET /__vr/info`, which returns the port, the LAN IPv4 addresses (detected at request time, Wi-Fi first, virtual adapters last) and the server status. Nothing is hard-coded.
  - An HTTPS mirror of the dev server on port 5443 (the next free port if taken), with a self-signed certificate made for this PC's addresses and cached in `node_modules/.cache/ship-vr/`. Phone browsers only give gyroscope and WebXR access to secure pages. The phone shows a certificate warning once (Advanced → Proceed).
  - Sessions: the laptop creates a session (6-character id plus a 128-bit pairing token carried in the QR link). Only one phone is allowed per session, and a second phone is refused with a message. A phone that reconnects with the same client id takes its place again. The host has a 60 s grace period to reload or reconnect. Hello timeout 60 s (a phone busy loading the scene sends its hello late), ping every 5 s.
  - Connection reliability:
    - The phone's client id is kept in `localStorage`, so every tab of the same phone browser is the same phone. A re-scanned QR code (new tab) takes over the session at once. The older tab is closed with code 4001 ("replaced") and stops for good, with the message "VR continued in another tab". It never reconnects, so two tabs cannot keep taking the session from each other. A laptop tab replaced the same way also stops.
    - Client heartbeat: ping every 3 s, dead after 12 s of silence. A late timer (the page's own main thread was blocked by model loading or shader compiling) is not counted as silence. The connect timeout re-arms for the same reason.
    - Reconnect backoff 0.5 → 3 s. It retries immediately when the page becomes visible again or the network comes back (`visibilitychange`, `online`).
    - The phone keeps a screen wake lock for the whole VR page, the menu included, and re-acquires it after the page was hidden. A sleeping screen suspends the page and drops the link.
  - Phone page load (HTTPS port only; the laptop port is untouched):
    - Chrome keeps no HTTP cache for a page with a certificate error, so every scan downloaded everything again. Responses are now gzipped, and the compressed bytes are cached in memory (`vr-server/gzip.js`).
    - The diagram JSON is served without its embedded raster images, which the app never uses: 13 MB → 130 KB gzipped.
    - One cold load went from 50.7 MB to about 11–17 MB.
    - `ShaderWarmup` compiles new shaders with `compileAsync` (KHR_parallel_shader_compile) while the scene loads. It pauses rendering for at most 2.5 s per change, instead of freezing the first frame.
- **Laptop** (`vr/VRConnectionPopup.tsx`, `vr/VRSessionManager.ts`): the VR button in the SIMULATION toolbar opens the popup.
  - The popup shows the server status, an IP picker, the ports, a QR code, the link and a Copy button, an HTTPS/HTTP choice, the session, the connected phone (model, browser, screen, address, gyro, WebXR, mode), the live state, troubleshooting tips, and End VR session.
  - States: Waiting for mobile → Mobile connected → VR active; also Mobile lost (auto-reconnect), Session ended, and Server error (Retry).
- **Phone** (`/vr?s=…&k=…`, `vr/MobileVRApp.tsx`):
  - Renders the same `PlantWorld` and preserves desktop detail and near-field material thresholds. Mobile shadows are disabled. HIGH and ULTRA use fixed resolution; ADAPTIVE uses frame time to adjust resolution.
  - Menu: 360° view, VR headset (WebXR `immersive-vr` when available, otherwise Cardboard stereo with adjustable IPD, lens offset and barrel distortion), and Exit VR. The view goes full screen and locks to landscape. Both views need working motion sensors; there is no touch-look fallback.
- **Head tracking** (`vr/DeviceOrientationController.ts`, `vr/MobileVRCameraController.tsx`):
  - Before a view: motion permission (iOS `requestPermission` for orientation and motion; on Android none is needed), then the sensors are listened to and verified (orientation samples must arrive within 1.5 s). After that tracking is active, the forward direction is calibrated, and the view starts.
  - The menu's sensor panel shows only measured values: Gyroscope and Accelerometer (from `devicemotion`), Orientation tracking (with event rate), Permission (the real result), Calibration (Complete / Required) and VR status. With no sensor data, on an http page or with permission denied, the view is refused and the reason is shown.
  - Orientation: `deviceorientation` (the game rotation vector on Android) is converted to a quaternion (three.js DeviceOrientationControls mapping plus screen-rotation compensation, re-read every frame). Yaw, pitch and roll are applied 1:1 with no smoothing. The gyroscope's `rotationRate` (alpha = device x, beta = y, gamma = z, as Chrome maps it) extrapolates the last sample to the frame time (≤ 40 ms) to cut latency.
  - Calibration: one offset about the vertical, so the wearer's current heading becomes "forward" (the laptop's view). It is set on entering 360°, by Recenter in the menu, or in the headset 3 s after tapping VR headset (a "Look straight ahead" countdown in both eyes, so the phone can be inserted first). The laptop's Recenter view does the same.
  - In a view, only head movement turns the camera: canvas pointer events are off and there is no touch, mouse or keyboard look.
- **Stereo sharpness:** the lens pre-distortion magnifies the centre of each eye by `1 + k1 + k2` (up to 1.89×). The eye images are therefore rendered larger by that factor, capped at 1.5× (HIGH), 2× (ULTRA) or 1.25× (ADAPTIVE) and by the GPU texture limit. The eye target is drawn like the screen (tone mapping per fragment), so glass tanks show no HDR speckles.
- **Camera ownership (no feedback loop):**
  - The phone owns the view direction and sends a quaternion (including roll) plus yaw, pitch and height (≤ 60 Hz, only when changed).
  - The laptop owns the viewpoint position. When VR starts from FPP it continues from the FPP camera; otherwise it starts at the engineer's eye, facing what the laptop camera was showing. The start heading is calibrated once so the phone's current heading equals that view.
  - The laptop camera follows the phone's quaternion. The laptop can move the shared viewpoint with ↑/↓ (along the phone's heading) and H/L (height), with the FPP collision rules. It never sends orientation back.
- **Simulation sync:** the laptop stays authoritative. `HostSimSync` sends store patches (status, phase, selection, valves, flow, tank volumes, active component, step) at most every 50 ms, plus the engineer pose (≤ 20 Hz, only when changed). Every message carries `seq` and `ts`, and the phone applies them in order. The phone runs no simulation of its own.
- **Exit:** the phone's ✕ returns to its menu and gives the camera back to the laptop. Exit VR, End VR session, or a lost phone restores the laptop's exact previous camera (orbit, follow or FPP pose), section and simulation state, with no reload.
- **Verification:**
  - `tests/vrHub.test.ts`: pairing and relay, bad token, unknown session, busy, reconnect, lost phone replaced by a new phone, bye and end, host resume, LAN address ranking, certificate SAN.
  - `tests/vrOrientation.test.ts`: heading, pitch and roll mapping, screen-rotation compensation, landscape headset poses (left, right, up, down, behind, tilt), gyroscope-rate prediction per device axis, and stereo supersampling.
  - Browser run in headless Chrome with an emulated Pixel 7 (landscape, emulated orientation plus virtual gyroscope and accelerometer, touch) over the real HTTPS LAN link: 64 checks passed. They cover refusal with a reason when there is no orientation data, real sensor panel values, calibration required → complete, the headset countdown (tracking live, then recentred), touch drags not moving the camera, head tilt → roll on the laptop, pairing, device info, the same scene, 360 and Cardboard modes, yaw and pitch following, no roll, laptop ↑/H moving the shared viewpoint, valve, flow, status and walking-engineer sync, lost-phone detection and auto-reconnect, refusal of a second phone, Exit VR and Join again, End VR, and exact restore of the FPP and orbit views.
- **On a real network:** Windows Firewall must allow Node.js on Private networks, and the Wi-Fi must not isolate clients. Vite DevTools is disabled because its LAN badge showed "Unauthorized" on the phone. Use `?vrdebug=1` on the paired phone URL for periodic renderer diagnostics in the browser console.

## Scenario-based troubleshooting (H₂S Emergency Alarm)

The tabs are now **SIMULATION · PARAMETERS · SCENARIO TROUBLESHOOTING**. SCENARIO TROUBLESHOOTING replaces the DISMANTLE placeholder.

### Files

| File | Role |
|---|---|
| `src/training/engineering/tankGeometry.ts` | T001 interior geometry: a horizontal cylinder with ellipsoidal heads. Gives the volume below a height and the liquid height for a fill fraction. The 3D tank level (`TankLook`) and the sounding values both use it. |
| `src/training/scenario/tankParams.ts` | Calculates the 11 tank parameters. Volume is clamped between 0 and capacity. |
| `src/training/scenario/gasExposure.ts` | Calculates the 8-h TWA and 15-min STEL from the reading history, in 10 s buckets. Each value carries a coverage figure, so an incomplete window is flagged. Also tracks the peak and holds the release profile. |
| `src/training/config/scenarioConfig.ts` | Configuration: H₂S limits, the example release profile, decay, timings and the fuel property assumptions. |
| `src/training/scenario/H2SScenarioController.ts` | The scenario's state machine. It holds the `SCENARIO_CARDS` registry, which makes the scenario cards reusable, and the WebAudio alarm horn. |
| `src/training/scenario/types.ts` | The scenario and gas state types. This state lives in the single training store as `scenario` and `gas`. |
| `src/training/ui/ScenarioPages.tsx` | The Parameter page, the Scenario page, the live flowchart, the E-stop button and the emergency banner. |
| `TrainingSequenceManager` | Gains the scenario transfer API: `scenarioLock`, `startScenarioTransfer`, `emergencyStop`, `acknowledgeLineupOverrides`, `routeSinks`, `walkEngineerTo` and `restrictedZone`. |

### Parameter page

The page has 8 cards: the 7 T001 tanks and 1 H₂S monitor.

**Tank values**
- Level = V / Cap × 100.
- Available capacity = Cap − V.
- Quantity (MT) = V × ρ / 1000.
- Sounding comes from the tank geometry, not a linear height. Ullage = interior height (2376 mm) − sounding.
- Inlet flow is the live supply rate, but only for the tank that is actually receiving fuel. Outlet flow is 0 because no tank outlet is modelled.

**Flagged assumptions**
- Capacity of 300 m³ is the existing placeholder; the PDF gives no capacity.
- Fuel properties (HFO 960 kg/m³ at 45 °C, MGO 860 kg/m³ at 25 °C) are training values.
- `symbol-4fta4f` is a T001 symbol named "Valve" in the drawing. It is not counted as a tank, which matches §4.

### Scenario flow

The flow runs on the real simulation. Every flowchart node turns green only from validated simulation state, never from a button click.

1. **Simulate.** The scenario does the following, in order:
   - Takes the transfer lock.
   - Selects the configured transfer: HFO, FO-UPPER, `symbol-gr7c9x`.
   - Strokes the 4 lineup valves through `manualOperate`, using the same valve sessions as the procedure.
   - Logs the same acknowledgement the procedure requires for the unidentified inline item `symbol-4fta4f`.
   - Checks that the route, with supply running, reaches only the receiving tank.
   - Starts the INITIAL supply and confirms the tank volume is rising.
   - Observes a normal atmosphere: 0.0 ppm with the sensor healthy.
2. **Release.** The example readings are 0 → 1.2 → 3.4 → 4.8 → 6.2 ppm over 16 s.
3. **Alarm.** Above 5 ppm the scenario raises:
   - a latched EMERGENCY alarm;
   - the audible horn;
   - the red banner on every tab;
   - the red hazard disc in 3D;
   - restart lock-out.

   Silencing the horn does not clear the alarm.
4. **Stop.** The E-stop is validated when:
   - supply is STOPPED;
   - the inlet flow is 0;
   - no edges are flowing;
   - the tank volume holds.
5. **Notifications.** Sent to simulated recipients; the event is recorded.
6. **Personnel.** The engineer walks to the safe area: the free deck corner farthest from the manifold. Teleporting into the restricted zone is refused.
7. **Independent measurement.** A simulated qualified person reports after 5 s. A report of 1 ppm or more is **NOT SAFE**: the shutdown is kept and the trainee can measure again. A falling sensor reading alone never clears the alarm.
8. **Authorization.** Only available after a SAFE report. The authorized person checks the blockers before granting it.
9. **Manual restart.** Only available after authorization, with the lineup intact and the route reaching the receiving tank only. Fuel flow into the tank must be confirmed before the scenario is **Completed**. It never restarts automatically, and monitoring continues afterwards.

### Interlocks

- Simulate is ignored while a scenario is running.
- The procedure's Start, Reset, selection and troubleshoot controls are refused while the scenario owns the transfer.
- If the condition returns (`injectRelease`), the alarm re-latches and the authorization is withdrawn.
- Reset scenario is separate from acknowledging the alarm.
- Switching tabs does not interrupt the scenario, because the simulation keeps running in the store.

### Verification

- **Unit tests.** `tests/scenarioCalc.test.ts` covers the formulas, the geometry, clamping, TWA/STEL from history and incomplete windows. `tests/h2sScenario.test.ts` runs the full flow on the real diagram: reactivation, early E-stop failure, and no unauthorized or automatic restart.
- **Browser test.** Run in headless Chrome. The page has 8 cards with 11 values each. The scenario was driven through every step via the UI, including switching tabs during initialisation, the restart refusal, an UNSAFE first measurement, completion with every node green, and reset.

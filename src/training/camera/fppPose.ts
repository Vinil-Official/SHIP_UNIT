/**
 * Live FPP camera pose, shared between the R3F frame loop (writer: render/FppCamera.tsx) and DOM
 * overlays (reader: ui/MiniMap.tsx) without React state — the mini-map redraws itself from the
 * camera frame, so moving the camera never re-renders a React component.
 */
export interface FppPose {
  x: number; y: number; z: number
  /** Heading: looking along (−sin yaw, −cos yaw) in X/Z. */
  yaw: number
  pitch: number
  /** Horizontal field of view (rad), for the view cone. */
  hfov: number
}

export const fppPose: FppPose = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0, hfov: 1 }

const subs = new Set<(p: FppPose) => void>()
export function onFppPose(f: (p: FppPose) => void) { subs.add(f); return () => { subs.delete(f) } }
export function publishFppPose() { for (const f of subs) f(fppPose) }

/**
 * Rendering context of this page. The laptop simulator keeps the defaults; the phone VR page
 * (MobileVRApp) lowers them before its scene mounts. Rendering LOD only — assets are unchanged.
 */
export const RENDER = {
  /** Phone VR page: hides the engineer when the camera is inside him, etc. */
  mobile: false,
  /** Fastener-type parts are hidden beyond this camera distance (m). */
  detailDistanceM: 9,
  /** Transmissive materials (gauge glass, tank fuel) shown as authored within this distance (m);
   *  farther away a cached transparent stand-in is used. 0 = always the stand-in. */
  transmissionNearM: 6,
}

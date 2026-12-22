/**
 * Imported first by App.jsx so that, with ?perf=1, the collector (and the GLB loader timing) is
 * installed before any model starts loading. Without ?perf=1 this does nothing.
 */
import { perf } from './collector'
import { isPerfEnabled } from './perfConfig'

if (isPerfEnabled()) {
  perf.install()
  // console / test handle
  ;(window as unknown as { __perf?: unknown }).__perf = perf
}

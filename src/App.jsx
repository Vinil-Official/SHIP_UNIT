// must run before any GLB starts loading (does nothing without ?perf=1)
import './training/perf/boot'
import { lazy, Suspense } from 'react'
import TrainingApp from './training/ui/TrainingApp'
import TemplateStarter from './TemplateStarter.jsx'
import { isPerfEnabled } from './training/perf/perfConfig'

// Performance monitor UI (?perf=1): loaded only when enabled
const PerfOverlay = isPerfEnabled() ? lazy(() => import('./training/perf/PerfOverlay')) : null
// Phone VR page (/vr, opened from the simulator's QR code): loaded only on that route
const MobileVRApp = lazy(() => import('./training/vr/MobileVRApp'))
const isVrRoute = () => /^\/vr\/?$/.test(window.location.pathname)

/**
 * Root component. The project's original Vite starter page is preserved unchanged in
 * TemplateStarter.jsx and remains reachable with ?view=starter. /vr is the phone VR page.
 */
function App() {
  const view = new URLSearchParams(window.location.search).get('view')
  if (view === 'starter') return <TemplateStarter />
  if (isVrRoute()) return <Suspense fallback={null}><MobileVRApp /></Suspense>
  return (
    <>
      <TrainingApp />
      {PerfOverlay && <Suspense fallback={null}><PerfOverlay /></Suspense>}
    </>
  )
}

export default App

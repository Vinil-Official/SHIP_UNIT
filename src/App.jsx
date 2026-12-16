import TrainingApp from './training/ui/TrainingApp'
import TemplateStarter from './TemplateStarter.jsx'

/**
 * Root component. The project's original Vite starter page is preserved unchanged in
 * TemplateStarter.jsx and remains reachable with ?view=starter.
 */
function App() {
  const view = new URLSearchParams(window.location.search).get('view')
  if (view === 'starter') return <TemplateStarter />
  return <TrainingApp />
}

export default App

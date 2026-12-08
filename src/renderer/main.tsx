import { createRoot } from 'react-dom/client'
import { reportMainLoadFailure } from './mainLoadFailure'
import { resolveRendererRoute } from './rendererRoute'
import './styles/globals.css'

const root = document.getElementById('root')
if (root) {
  const route = resolveRendererRoute(location.hash, location.search)
  if (route !== 'app') document.documentElement.dataset.view = route
  if (route === 'reminder') document.title = 'Codex 重置券提醒'
  // Each window role loads only its own bundle: the tray card and the reminder
  // card must not download the dashboard, the settings dialog or the pricing dialogs.
  const reactRoot = createRoot(root)
  const logFailure = (error: unknown) => console.error('无法加载界面', error)
  if (route === 'tray') {
    void import('./components/TrayPanel')
      .then(({ TrayPanel }) => reactRoot.render(<TrayPanel />))
      .catch(logFailure)
  } else if (route === 'reminder') {
    void import('./components/CreditReminderPanel')
      .then(({ CreditReminderPanel }) => reactRoot.render(<CreditReminderPanel />))
      .catch(logFailure)
  } else {
    void import('./App')
      .then(({ App }) => reactRoot.render(<App />))
      .catch((error) => {
        logFailure(error)
        // A dashboard chunk that never arrives leaves this window blank for good:
        // let the main process drop it and build a fresh one on the next request.
        reportMainLoadFailure()
      })
  }
}

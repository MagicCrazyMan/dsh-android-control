/** Injects the generated stylesheet once per document. */

import PANEL_CSS from '../styles/panel.css'

/** Inject/update the shared stylesheet once per document. */
export function ensurePanelStyles() {
  if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return
  let style = document.getElementById('dsh-android-panel-styles')
  if (style === null) {
    style = document.createElement('style')
    style.id = 'dsh-android-panel-styles'
    document.head.appendChild(style)
  }
  if (style.textContent !== PANEL_CSS) style.textContent = PANEL_CSS
}

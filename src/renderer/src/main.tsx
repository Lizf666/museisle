/**
 * Renderer entry point mounting the root React application inside AppErrorBoundary.
 */

import '@fontsource-variable/inter'
import './styles/globals.css'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { AppErrorBoundary } from './components/common/ErrorBoundary'
import { applyThemeToDocument } from './store/useAppStore'

applyThemeToDocument('light')

const rootElement = document.getElementById('root')
if (rootElement) {
  createRoot(rootElement).render(
    <StrictMode>
      <AppErrorBoundary>
        <App />
      </AppErrorBoundary>
    </StrictMode>
  )
}

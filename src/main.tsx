import ReactDOM from 'react-dom/client'
import App from './App'
import { AppThemeProvider } from './components/AppThemeContext'
import { LoadingScreenThemeProvider } from './components/LoadingScreenThemeContext'
import { applyAppThemeToDocument, readPersistedAppTheme } from './themes/appThemes'
import './index.css'
import './auth.css'
import './typography.css'
import './real-chat.css'
import './amoled.css'
import './responsive.css'
import './loading-screen.css'
import './themes/themeTokens.css'

// Apply persisted application theme synchronously before first React paint to prevent flicker.
applyAppThemeToDocument(readPersistedAppTheme())

ReactDOM.createRoot(document.getElementById('root')!).render(
  <AppThemeProvider>
    <LoadingScreenThemeProvider>
      <App />
    </LoadingScreenThemeProvider>
  </AppThemeProvider>,
)

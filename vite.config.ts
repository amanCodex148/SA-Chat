import { defineConfig } from 'vite'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

const projectRequire = createRequire(import.meta.url)
const matrixSdkRequire = createRequire(projectRequire.resolve('matrix-js-sdk'))
const matrixCryptoWasmEntry = matrixSdkRequire.resolve('@matrix-org/matrix-sdk-crypto-wasm')
const matrixCryptoWasmBrowserEntry = join(dirname(matrixCryptoWasmEntry), 'index.mjs')

// Resolve @ui-sdk subpath exports via Node so Vite/Rollup production builds
// do not intermittently fail to resolve them through pnpm's isolated symlinks.
const uiSdkReactButtonEntry = projectRequire.resolve('@ui-sdk/react/button')
const uiSdkReactPopoverEntry = projectRequire.resolve('@ui-sdk/react/popover')
const uiSdkCoreButtonEntry = projectRequire.resolve('@ui-sdk/core/button')
const uiSdkCorePopoverEntry = projectRequire.resolve('@ui-sdk/core/popover')
const uiSdkCoreRendererEntry = projectRequire.resolve('@ui-sdk/core/renderer')

export default defineConfig({
  plugins: [react(), tailwindcss()],
  optimizeDeps: {
    exclude: ['@matrix-org/matrix-sdk-crypto-wasm'],
  },
  resolve: {
    alias: {
      '@matrix-org/matrix-sdk-crypto-wasm': matrixCryptoWasmBrowserEntry,
      '@ui-sdk/react/button': uiSdkReactButtonEntry,
      '@ui-sdk/react/popover': uiSdkReactPopoverEntry,
      '@ui-sdk/core/button': uiSdkCoreButtonEntry,
      '@ui-sdk/core/popover': uiSdkCorePopoverEntry,
      '@ui-sdk/core/renderer': uiSdkCoreRendererEntry,
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  server: {
    proxy: {
      '/api': 'http://localhost:8000',
      '/ws': { target: 'ws://localhost:8000', ws: true },
      '/_matrix': 'http://localhost:8008',
      '/_synapse': 'http://localhost:8008',

      // Serve Sygnal's runtime VAPID configuration through Vite.
      '/push-config': {
        target: 'https://127.0.0.1:8443',
        changeOrigin: true,
        secure: false,
      },
    },
    allowedHosts: (process.env.VITE_ALLOWED_HOSTS ?? '')
      .split(',')
      .map((host) => host.trim())
      .filter(Boolean),
  },
})

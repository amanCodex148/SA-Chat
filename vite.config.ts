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

export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: {
    rollupOptions: {
      // Keep parallel file operations conservative for constrained CI microVMs (ulimit -n 1024).
      maxParallelFileOps: 2,
    },
  },
  optimizeDeps: {
    exclude: ['@matrix-org/matrix-sdk-crypto-wasm'],
  },
  resolve: {
    alias: {
      '@matrix-org/matrix-sdk-crypto-wasm': matrixCryptoWasmBrowserEntry,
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

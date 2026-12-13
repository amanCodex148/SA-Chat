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
    },
  },
})

import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  // The CSP allows only same-origin files, so nothing may be inlined as a data: URL.
  build: { outDir: '../dist/ui', emptyOutDir: true, assetsInlineLimit: 0 },
})

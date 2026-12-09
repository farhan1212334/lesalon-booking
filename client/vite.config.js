import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      // Keep the browser's Host header so the API's same-origin check (which
      // blocks cross-site requests) accepts requests during local development.
      '/api': { target: 'http://localhost:5000', changeOrigin: false },
    },
  },
})

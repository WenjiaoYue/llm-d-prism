import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), tailwindcss()],
  envPrefix: ['VITE_', 'REACT_APP_'],
  server: {
    host: process.env.VITE_HOST || '0.0.0.0',
    port: Number(process.env.VITE_PORT) || 5173,
    strictPort: true,
    watch: {
      ignored: ['**/.venv/**', '**/node_modules/**', '**/dist/**', '**/.git/**', '**/server/results/**'],
    },
    proxy: {
      '/api/auth': {
        target: process.env.VITE_AUTH_PROXY_TARGET || 'http://localhost:3000',
        changeOrigin: true,
        secure: false,
      },
      '/api/cluster-overview': {
        target: process.env.VITE_AUTH_PROXY_TARGET || 'http://localhost:3000',
        changeOrigin: true,
        secure: false,
      },
      '/api': {
        target: process.env.VITE_API_PROXY_TARGET || 'http://localhost:3000',
        changeOrigin: true,
        secure: false,
      }
    }
  }
})

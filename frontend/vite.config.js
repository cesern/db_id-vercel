import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],

  build: {
    rollupOptions: {
      output: {
        manualChunks: {
          charts: ['recharts'],
          maps: ['react-simple-maps', 'd3-scale'],
          export: ['html-to-image'],
          vendor: ['react', 'react-dom', 'react-router-dom', 'axios', 'sonner']
        }
      }
    }
  },

  server: {
    host: '0.0.0.0'
  },

  preview: {
    host: '0.0.0.0',
    allowedHosts: true
  }
})

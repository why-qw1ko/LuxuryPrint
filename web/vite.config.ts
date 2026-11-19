import vue from '@vitejs/plugin-vue'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [vue()],
  server: {
    host: '127.0.0.1',
    strictPort: true,
    proxy: {
      '/api': { target: process.env.PRINT_WEB_API_TARGET || 'http://127.0.0.1:9100' },
      '/download': { target: process.env.PRINT_WEB_API_TARGET || 'http://127.0.0.1:9100' },
      '/ws': { target: process.env.PRINT_WEB_API_TARGET || 'http://127.0.0.1:9100', ws: true },
    },
  },
})

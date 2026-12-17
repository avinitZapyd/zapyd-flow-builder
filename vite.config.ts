import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  // The Rates page's lead form posts to /api/rates, a Vercel function: in dev it goes to production (real codes, real
  // sheet rows), or to RATES_API, for example http://localhost:3000 under `vercel dev`
  server: { port: 5180, proxy: { '/api': { target: process.env.RATES_API ?? 'https://zapyd-flow-builder.vercel.app', changeOrigin: true } } },
})

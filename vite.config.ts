import react from '@vitejs/plugin-react'
import { defineConfig } from 'vitest/config'

const server = `http://127.0.0.1:${process.env.ENSEMBLE_PORT || 4600}`

export default defineConfig({
  plugins: [react()],
  build: {
    outDir: 'dist/web',
    // Everything is served from our own origin: no inlined data, no CDNs.
    assetsInlineLimit: 0,
  },
  server: {
    port: 4601,
    proxy: Object.fromEntries(['/api', '/avatars', '/oauth', '/join', '/mcp', '/guide'].map((path) => [path, server])),
  },
  // Hashing passwords takes its time on a busy computer.
  test: { include: ['tests/**/*.test.ts'], testTimeout: 20_000 },
})

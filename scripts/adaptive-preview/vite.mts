import path from 'node:path'
import { fileURLToPath } from 'node:url'

import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

const previewRoot = fileURLToPath(new URL('.', import.meta.url))
const projectRoot = path.resolve(previewRoot, '../..')
const fixture = (name: string) => path.join(previewRoot, name)

export default defineConfig({
  root: previewRoot,
  plugins: [react()],
  server: { host: '127.0.0.1', port: 15387, strictPort: true },
  preview: { host: '127.0.0.1', port: 15387, strictPort: true },
  build: {
    outDir: path.join(projectRoot, 'target/adaptive-preview'),
    emptyOutDir: true,
    target: 'edge109',
  },
  resolve: {
    alias: [
      {
        find: '@/hooks/use-profiles',
        replacement: fixture('data-fixture.ts'),
      },
      {
        find: '@/hooks/use-clash',
        replacement: fixture('clash-fixture.ts'),
      },
      {
        find: '@/providers/app-data-context',
        replacement: fixture('data-fixture.ts'),
      },
      {
        find: '@/services/cmds',
        replacement: fixture('commands-fixture.ts'),
      },
      {
        find: 'tauri-plugin-mihomo-api',
        replacement: fixture('mihomo-fixture.ts'),
      },
      { find: '@', replacement: path.join(projectRoot, 'src') },
      { find: '@root', replacement: projectRoot },
    ],
  },
  define: { OS_PLATFORM: JSON.stringify('windows') },
})

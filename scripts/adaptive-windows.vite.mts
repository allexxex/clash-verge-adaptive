import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'

import { defineConfig, type Plugin } from 'vite'

import config from '../vite.config.mts'

// Avoid loading thousands of unused icon modules on memory-constrained Windows
// builders. Each named export is the default export of the same icon module.
const directIcons: Plugin = {
  name: 'direct-mui-icon-imports',
  enforce: 'pre',
  transform(code, id) {
    if (!/\.[jt]sx?$/.test(id) || !code.includes('@mui/icons-material')) {
      return
    }
    const imports =
      /import\s*\{([^{}]+)\}\s*from\s*['"]@mui\/icons-material['"];?/g
    return code.replace(imports, (_, list: string) =>
      list
        .split(',')
        .map((name) => name.trim())
        .filter(Boolean)
        .map((name) => {
          const [icon, local] = name.split(/\s+as\s+/)
          if (!/^\w+$/.test(icon)) throw new Error('Invalid icon ' + icon)
          return (
            'import ' +
            (local || icon) +
            " from '@mui/icons-material/" +
            icon +
            "'"
          )
        })
        .join('\n'),
    )
  },
}

// Monaco publishes standalone workers for this exact editor version. Keep
// them intact instead of compiling the TypeScript language server twice.
const workerAssets: Plugin = {
  name: 'packaged-monaco-workers',
  enforce: 'pre',
  resolveId(id) {
    const match = /^monaco-editor\/.*\/(editor|css|ts)\.worker\?worker$/.exec(
      id,
    )
    if (match) return '\0monaco-standalone-' + match[1]
  },
  load(id) {
    if (!id.startsWith('\0monaco-standalone-')) return
    const worker = id.slice('\0monaco-standalone-'.length)
    const folder = path.resolve('node_modules/monaco-editor/min/vs/assets')
    const file = readdirSync(folder).find(
      (name) => name.startsWith(worker + '.worker-') && name.endsWith('.js'),
    )
    if (!file) throw new Error('Missing packaged Monaco worker ' + worker)
    const ref = this.emitFile({
      type: 'asset',
      name: file,
      source: readFileSync(path.join(folder, file)),
    })
    return (
      'export default function(options){return new Worker(import.meta.ROLLUP_FILE_URL_' +
      ref +
      ',options)}'
    )
  },
}

export default defineConfig({
  ...config,
  plugins: [directIcons, workerAssets, ...(config.plugins ?? [])],
  build: { ...config.build, reportCompressedSize: false },
})

import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, dirname, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { transform } from 'lightningcss'
import type { UserConfig } from 'tsdown'

const PACKAGE_DIR = dirname(fileURLToPath(import.meta.url))
const PLUGIN_ID: string = createRequire(import.meta.url)('./package.json').name

/**
 * Browser platform modules exposed by the DSH 0.4 web shell frozen module table.
 * These remain external so the loader's injected require answers them at runtime.
 */
const PLATFORM_MODULES = [
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
  'zod',
  '@tanstack/react-virtual',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-dockkit',
] as const

const CSS_VIRTUAL_PREFIX = '\0dsh-workspace-hub-css:'
const CSS_VIRTUAL_SUFFIX = '.mjs'

interface CompiledStylesheet {
  readonly path: string
  readonly tagId: string
  readonly css: string
}

const compiledStyles = new Map<string, CompiledStylesheet>()

export default {
  name: `${PLUGIN_ID}/client`,
  entry: { client: 'src/client/index.ts' },
  outDir: 'lib',
  format: 'cjs',
  platform: 'browser',
  dts: false,
  sourcemap: true,
  clean: false,
  deps: {
    neverBundle: [...PLATFORM_MODULES],
    alwaysBundle: (id: string) => ((PLATFORM_MODULES as readonly string[]).includes(id) ? undefined : true),
  },
  define: {
    'process.env.NODE_ENV': JSON.stringify(process.env.NODE_ENV ?? 'production'),
    'import.meta.env.MODE': JSON.stringify(process.env.NODE_ENV ?? 'production'),
    'import.meta.env': JSON.stringify({ MODE: process.env.NODE_ENV ?? 'production' }),
  },
  plugins: [{
    name: 'dsh-css-modules-inline',
    resolveId(source: string, importer: string | undefined) {
      if (!source.endsWith('.module.css')) return null
      const abs = importer !== undefined ? resolve(dirname(importer), source) : source
      return CSS_VIRTUAL_PREFIX + abs + CSS_VIRTUAL_SUFFIX
    },
    async load(virtualId: string) {
      if (!virtualId.startsWith(CSS_VIRTUAL_PREFIX)) return null
      const fileId = virtualId.slice(CSS_VIRTUAL_PREFIX.length, -CSS_VIRTUAL_SUFFIX.length)
      this.addWatchFile(fileId)
      const source = await readFile(fileId)
      const { code, exports: cssExports } = transform({
        filename: fileId,
        code: source,
        cssModules: { pattern: '[hash]_[local]' },
        minify: true,
      })
      const classMap: Record<string, string> = {}
      for (const [local, exp] of Object.entries(cssExports ?? {})
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
        classMap[local] = exp.name
      }
      const relPath = relative(PACKAGE_DIR, fileId).replace(/\\/g, '/')
      const tagId = `${PLUGIN_ID}/${basename(fileId)}`
      compiledStyles.set(virtualId, {
        path: relPath,
        tagId,
        css: Buffer.from(code).toString('utf8'),
      })
      return {
        code: `export default ${JSON.stringify(classMap)};`,
        moduleSideEffects: 'no-treeshake' as const,
      }
    },
  }],
  outputOptions: {
    entryFileNames: 'client.js',
    banner: `window.__ModuleLoader__.load((() => { const __dsh_id = ${JSON.stringify(PLUGIN_ID)}; const __dsh_factory = (require) => {`,
    footer(chunk: { modules: Record<string, unknown> }) {
      const entries: CompiledStylesheet[] = []
      for (const moduleId of Object.keys(chunk.modules)) {
        const sheet = compiledStyles.get(moduleId)
        if (sheet !== undefined) entries.push(sheet)
      }
      entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
      const serialized = JSON.stringify(entries.map(entry => [entry.path, entry.css]))
      return `return module.exports; }; const __dsh_sheets = ${serialized}; return { id: __dsh_id, meta: () => { const stylesheets = {}; for (const [path, css] of __dsh_sheets) stylesheets[path] = { text: () => css }; return { stylesheets }; }, factory: __dsh_factory }; })());`
    },
    intro: 'var module = { exports: {} }; var exports = module.exports;',
  },
} satisfies UserConfig

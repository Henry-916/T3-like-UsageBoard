import { resolve } from 'node:path'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'electron-vite'

// Some Electron-based IDE terminals set this for their Node subprocesses.
delete process.env.ELECTRON_RUN_AS_NODE

/**
 * The renderer never executes zod schemas at runtime, yet it imports pure
 * constants/helpers (`totalTokens`, `modelPriceKey`, `accountProviderOrder`)
 * from shared files that also define top-level schemas. This tiny build-only
 * stub keeps schema declarations constructible without bundling zod and fails
 * loudly if renderer code ever tries to parse a schema.
 */
const zodStubId = '\0renderer-zod-stub'
const zodStubSource = `
const unsupported = () => { throw new Error('zod schemas must not be parsed in renderer') }
const stub = new Proxy(() => {}, {
  apply() { return stub },
  get(_target, prop) {
    if (prop === 'then') return undefined
    if (prop === 'parse' || prop === 'safeParse' || prop === 'parseAsync' || prop === 'safeParseAsync') return unsupported
    return stub
  }
})
export const z = stub
export default stub
`

export default defineConfig({
  main: {
    build: {
      rollupOptions: {
        // The usage scanner still uses electron-vite's `?nodeWorker` import.
        // The OpenCode reader is a named main entry instead, so it is bundled
        // once to a stable `out/main/opencodeDbWorker.js` in dev and packaged
        // builds; the client resolves that file beside its own emitted chunk.
        input: {
          index: resolve(__dirname, 'src/main/index.ts'),
          opencodeDbWorker: resolve(__dirname, 'src/main/usage/opencodeDbWorker.ts'),
        },
        output: {
          // Keep the default index entry name and give the worker a fixed path.
          // Chunks stay beside the entries so the client's `__dirname` is
          // always `out/main`, not `out/main/chunks`.
          entryFileNames: '[name].js',
          chunkFileNames: '[name]-[hash].js',
        },
      },
    },
  },
  preload: {},
  renderer: {
    build: {
      minify: 'esbuild',
      rollupOptions: {
        treeshake: {
          moduleSideEffects(id) {
            return !/shared[\\/](?:types|channelTypes|limitsTypes|automationTypes)\.ts$/.test(id)
          }
        }
      }
    },
    plugins: [
      {
        name: 'renderer-zod-stub',
        apply: 'build',
        enforce: 'pre',
        resolveId(source: string) {
          if (source === 'zod') return zodStubId
          return null
        },
        load(id: string) {
          if (id === zodStubId) return zodStubSource
          return null
        }
      },
      react(),
      tailwindcss(),
      {
        name: 'renderer-content-security-policy',
        apply: 'build',
        transformIndexHtml: {
          order: 'post',
          handler: () => [{
            tag: 'meta',
            attrs: {
              'http-equiv': 'Content-Security-Policy',
              content: "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'"
            },
            injectTo: 'head-prepend'
          }]
        }
      }
    ]
  }
})

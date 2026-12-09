import { resolve } from 'node:path'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'electron-vite'

// Some Electron-based IDE terminals set this for their Node subprocesses.
delete process.env.ELECTRON_RUN_AS_NODE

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
    plugins: [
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

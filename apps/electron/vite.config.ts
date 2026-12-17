import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { resolve } from 'path'
import { officeXlsxWorkerPlugin } from './vite.office-xlsx-plugin'
import { devtoolsCspPlugin } from './vite.devtools-csp-plugin'

// NOTE: Source map upload to Sentry is intentionally disabled.
// To re-enable, uncomment the sentryVitePlugin below and add SENTRY_AUTH_TOKEN,
// SENTRY_ORG, SENTRY_PROJECT to CI secrets. See CLAUDE.md "Sentry Error Tracking" section.
// import { sentryVitePlugin } from '@sentry/vite-plugin'

export default defineConfig(({ command }) => ({
  plugins: [
    react({
      babel: {
        plugins:
          command === 'serve'
            ? [
                // Jotai HMR support (dev only, POO-414 R3): caches atom instances
                // in globalThis.jotaiAtomCache so that HMR module re-execution
                // returns stable atom references instead of creating new (empty)
                // atoms that orphan existing data. Keeping these out of
                // `vite build` avoids the babel pass (and its atom-name
                // bookkeeping) in the shipped bundle.
                'jotai/babel/plugin-debug-label',
                ['jotai/babel/plugin-react-refresh', { customAtomNames: ['atomFamily'] }],
              ]
            : [],
      },
    }),
    tailwindcss(),
    // POO-304 (D8): point @extend-ai/react-xlsx at the page-provided worker
    // Blob URL and emit the self-contained `assets/xlsx-worker.js` (see the
    // plugin header for the verified office-spike wiring).
    officeXlsxWorkerPlugin(),
    // POO-414 (R2): dev-server-only CSP entry for the React DevTools script —
    // the source index.html (and therefore the built artifact) must not carry
    // http://localhost:8097.
    devtoolsCspPlugin(),
    // Sentry source map upload — intentionally disabled. See CLAUDE.md for re-enabling instructions.
    // sentryVitePlugin({
    //   org: process.env.SENTRY_ORG,
    //   project: process.env.SENTRY_PROJECT,
    //   authToken: process.env.SENTRY_AUTH_TOKEN,
    //   disable: !process.env.SENTRY_AUTH_TOKEN,
    //   sourcemaps: {
    //     filesToDeleteAfterUpload: ['**/*.map'],
    //   },
    // }),
  ],
  root: resolve(__dirname, 'src/renderer'),
  base: './',
  build: {
    outDir: resolve(__dirname, 'dist/renderer'),
    emptyDirBeforeWrite: true,
    sourcemap: true,  // Source maps generated for debugging. Not uploaded to Sentry (see CLAUDE.md).
    // Emit .vite/manifest.json so tests can pin assertions to the exact
    // manifest-selected renderer CSS asset (Review R32 minor finding).
    manifest: true,
    rollupOptions: {
      input: {
        main: resolve(__dirname, 'src/renderer/index.html'),
        playground: resolve(__dirname, 'src/renderer/playground.html'),
        'browser-toolbar': resolve(__dirname, 'src/renderer/browser-toolbar.html'),
        'browser-empty-state': resolve(__dirname, 'src/renderer/browser-empty-state.html'),
        'poloai-protocol-test': resolve(__dirname, 'src/renderer/poloai-protocol-test.html'),
        'canvas-popout': resolve(__dirname, 'src/renderer/canvas-popout.html'),
        // POO-265 U6: the standalone-window carrier for a popped-out area.
        'browser-area': resolve(__dirname, 'src/renderer/browser-area.html'),
      }
    }
  },
  resolve: {
    alias: {
      '@': resolve(__dirname, 'src/renderer'),
      '@config': resolve(__dirname, '../../packages/shared/src/config'),
      // POO-108: the product-spaces export map routes `browser` builds to
      // dist/ artifacts that are not part of this repo; resolve the sources
      // directly, like every other src-backed @polo-ai/shared subpath here.
      '@polo-ai/shared/product-spaces': resolve(__dirname, '../../packages/shared/src/product-spaces/index.ts'),
      // Force all React imports to use the root node_modules React
      // Bun hoists deps to root. This prevents "multiple React copies" error from @polo-ai/ui
      'react': resolve(__dirname, '../../node_modules/react'),
      'react-dom': resolve(__dirname, '../../node_modules/react-dom'),
    },
    dedupe: ['react', 'react-dom']
  },
  optimizeDeps: {
    include: ['react', 'react-dom', 'jotai', 'pdfjs-dist'],
    // POO-304 (D8): keep react-xlsx OUT of dep pre-bundling so the worker
    // URL rewrite (the plugin's load hook) also applies in dev mode.
    exclude: ['@polo-ai/ui', '@extend-ai/react-xlsx'],
    esbuildOptions: {
      supported: { 'top-level-await': true },
      target: 'esnext'
    }
  },
  server: {
    port: 5173,
    open: false,
    headers: {
      // Cross-origin isolation is required so SharedArrayBuffer is available
      // in the renderer (used by some preload dependencies). The packaged app
      // gets this via its custom protocol, but the Vite dev server on
      // http://localhost:5173 must set these headers explicitly.
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'credentialless',
    },
  }
}))

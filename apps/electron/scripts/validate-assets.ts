import { existsSync } from 'fs'
import { join } from 'path'

const required = [
  'dist/main.cjs',
  // POO-413: the bootstrap entry — Electron's `main` (package.json AND the
  // packaged extraMetadata.main) points at it; it enables the V8 compile
  // cache, then requires main.cjs from the same directory. Same esbuild:main
  // pipeline as main.cjs.
  'dist/entry.cjs',
  // POO-318: the document-text conversion worker chunk (same esbuild:main
  // pipeline as main.cjs; the extract-document-text handler refuses
  // in-process conversion when it is missing).
  'dist/document-text-worker.cjs',
  'dist/bootstrap-preload.cjs',
  'dist/app-sdk-preload.cjs',
  'dist/browser-toolbar-preload.cjs',
  // POO-265 U3b: native agent overlay capsule preload (browser-overlay.ts).
  'dist/browser-overlay-preload.cjs',
  // POO-265 U8: file-tab trusted-click preload (browser-file-tab.ts).
  'dist/browser-file-tab-preload.cjs',
  'dist/interceptor.cjs',
  'dist/renderer/index.html',
  'dist/renderer/browser-toolbar.html',
  'dist/renderer/browser-empty-state.html',
  // POO-265 U6: the standalone-window carrier entry for a popped-out area.
  'dist/renderer/browser-area.html',
  'dist/resources',
]

const missing = required.filter((path) => !existsSync(join(process.cwd(), path)))

if (missing.length > 0) {
  console.error(`Missing build assets:\n${missing.map((path) => `- ${path}`).join('\n')}`)
  process.exit(1)
}

console.log('✓ Build assets validated')

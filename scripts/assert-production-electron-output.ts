#!/usr/bin/env bun
/**
 * POO-304 — production output guards for the Electron build/dist pipeline.
 *
 * 1. (POO_AI_CLI_ARTIFACT_OUTPUT_DIR, pre-existing) the CLI artifact output
 *    override is test-only; production electron:build/electron:dist fail
 *    closed instead of writing artifacts to a redirected directory.
 * 2. (POO-304 D8, `--require-output`) the BUILT renderer chunks carry the two
 *    Office patch markers (Plan: 「产物断言进发布脚本」). The libraries are
 *    patched in `node_modules` by `scripts/apply-dependency-patches.ts`
 *    (postinstall) and guarded there by a unit test — this is the LAST gate:
 *    the chunks actually being packaged must contain the escaping /
 *    `onOpenLink` code, otherwise a hostile document could run script
 *    (FP-21). Fail closed: run AFTER the renderer build
 *    (`electron:build` tail / `electron:dist`), never before it.
 */

import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

if (process.env.POLO_AI_CLI_ARTIFACT_OUTPUT_DIR) {
  throw new Error(
    'POLO_AI_CLI_ARTIFACT_OUTPUT_DIR is test-only; production electron:build/electron:dist fail closed.',
  )
}

/** The renderer output the renderer build writes (vite.config.ts outDir). */
export const RENDERER_DIST_DIR = 'apps/electron/dist/renderer'

/**
 * One marker per patch, mirroring `scripts/apply-dependency-patches.ts`
 * PATCH_TARGETS (kept literal here so this file stays dependency-free of the
 * install-time module).
 */
const OFFICE_PATCH_MARKERS: readonly { label: string; marker: string }[] = [
  {
    label: '@aiden0z/pptx-renderer tooltip escape (patches/@aiden0z__pptx-renderer@1.2.4.patch)',
    marker: 'text(k.seriesName)',
  },
  {
    label: '@extend-ai/react-xlsx onOpenLink (patches/@extend-ai__react-xlsx@0.16.0.patch)',
    marker: 'onOpenLink',
  },
]

/** Every built JS chunk under the renderer output (assets/**, sourcemaps excluded). */
export function collectRendererChunkFiles(rendererDistDir: string): string[] {
  const files: string[] = []
  const visit = (dir: string): void => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) visit(path)
      else if (entry.isFile() && entry.name.endsWith('.js')) files.push(path)
    }
  }
  visit(rendererDistDir)
  return files.sort()
}

/**
 * Assert every Office patch marker appears in the built renderer chunks.
 * Throws (fail closed) when no chunks exist or a marker is missing.
 */
export function assertOfficePatchMarkersInRendererOutput(
  rendererDistDir: string,
  chunkFiles: string[] = collectRendererChunkFiles(rendererDistDir),
  readFile: (path: string) => string = (path) => readFileSync(path, 'utf8'),
): { chunks: number } {
  if (chunkFiles.length === 0) {
    throw new Error(
      `Office patch marker assertion found no renderer chunks under ${rendererDistDir} — run the renderer build first.`,
    )
  }
  const contents = chunkFiles.map((file) => readFile(file))
  const missing = OFFICE_PATCH_MARKERS.filter(
    ({ marker }) => !contents.some((content) => content.includes(marker)),
  )
  if (missing.length > 0) {
    throw new Error(
      `Office patch markers missing from the built renderer output (${chunkFiles.length} chunks under ${rendererDistDir}): `
        + missing.map(({ label }) => label).join('; ')
        + ' — the node_modules patches did not reach the build (see scripts/apply-dependency-patches.ts).',
    )
  }
  return { chunks: chunkFiles.length }
}

function main(): number {
  const requireOutput = process.argv.includes('--require-output')
  if (!requireOutput) {
    // Default (pre-build) invocation: only the env guard above runs — the
    // renderer output about to be REPLACED carries no verdict.
    return 0
  }
  const rendererDistDir = join(import.meta.dir, '..', RENDERER_DIST_DIR)
  const { chunks } = assertOfficePatchMarkersInRendererOutput(rendererDistDir)
  console.log(
    `[assert-production-electron-output] Office patch markers present in ${chunks} renderer chunk(s).`,
  )
  return 0
}

if (import.meta.main) {
  process.exitCode = main()
}

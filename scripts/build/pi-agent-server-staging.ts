/**
 * Pi agent server bundle build + staging — testable core.
 *
 * Extracted from scripts/electron-build-main.ts so the REAL build+stage path
 * can be driven by automated tests (temp layouts) instead of only shipping in
 * the packaging entry. The production build arguments come from the single
 * source `piAgentServerBuildArgs` (node-target ESM — the production host is a
 * Node 22 subprocess spawned with ELECTRON_RUN_AS_NODE=1).
 *
 * Failure semantics: these entries THROW on failure (testable); the
 * packaging entry translates throws into process.exit.
 */

import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { spawn } from 'bun'
import { piAgentServerBuildArgs } from './pi-build-args.ts'

/**
 * POO-399 — the photon image-library wasm that must sit NEXT to the staged
 * bundle: the dependency patch (patches/@mariozechner__pi-coding-agent@0.73.1.patch)
 * prepends "the directory of this module itself" to the library's wasm
 * fallback list, and in the packaged bundle that directory is exactly the
 * staged resource dir. Without this file the image library is unavailable in
 * a packaged app: image reads skip decode/resize — images within the inline
 * byte budget are still sent as-is, and only images over that budget are
 * omitted with the honest "component unavailable" message.
 */
export const PI_AGENT_IMAGE_WASM_FILE = 'photon_rs_bg.wasm'

export interface PiAgentServerStagingLayout {
  /** The package's TypeScript entry (e.g. <pkg>/src/index.ts). */
  sourceEntry: string
  /** The package dist directory the bundle is emitted into. */
  distDir: string
  /** Where the staged bundle is copied to (e.g. electron resources).
   *  Required for staging; build-only callers may omit it. */
  resourceDir?: string
  /**
   * The koffi native module copied next to the staged bundle. Optional only
   * for layouts that do not stage the runtime copy.
   */
  koffiSource?: string
  /**
   * POO-399: the photon image-library wasm copied as
   * `<resourceDir>/photon_rs_bg.wasm` next to the staged bundle. Optional
   * only for layouts that do not stage the runtime copy.
   */
  photonWasmSource?: string
}

/** The build OUTPUT path inside a layout (package dist, pre-staging). */
export function bundleOutputPath(layout: PiAgentServerStagingLayout): string {
  return join(layout.distDir, 'index.js')
}

/**
 * The STAGED RESOURCE bundle path inside a layout (the copy that production
 * actually executes — e.g. electron resources). This is the only path whose
 * runtime shape and host behavior constitute the product contract.
 */
export function stagedResourceBundlePath(layout: PiAgentServerStagingLayout): string {
  if (!layout.resourceDir) {
    throw new Error('staging requires a resourceDir in the layout')
  }
  return join(layout.resourceDir, 'index.js')
}

/**
 * Build the bundle through the SHARED production args
 * (`piAgentServerBuildArgs`, node-target ESM). Throws when the bundler
 * fails or the output does not exist.
 */
export async function buildPiAgentServerBundle(
  layout: PiAgentServerStagingLayout,
  cwd: string,
): Promise<void> {
  mkdirSync(layout.distDir, { recursive: true })
  const proc = spawn({
    cmd: [process.execPath, ...piAgentServerBuildArgs(layout.sourceEntry, layout.distDir)],
    cwd,
    stdout: 'inherit',
    stderr: 'inherit',
  })
  const exitCode = await proc.exited
  if (exitCode !== 0) {
    throw new Error(`pi-agent-server bundle build failed with exit code ${exitCode}`)
  }
  if (!existsSync(bundleOutputPath(layout))) {
    throw new Error(`pi-agent-server bundle output not found at ${bundleOutputPath(layout)}`)
  }
}

/**
 * Stage the built bundle (+ koffi runtime copy when configured): resource
 * dir is RECREATED (never accumulate stale files), then the fresh bundle is
 * copied in.
 */
export function stagePiAgentServerBundleResource(layout: PiAgentServerStagingLayout): void {
  if (!layout.resourceDir) {
    throw new Error('staging requires a resourceDir in the layout')
  }
  if (!existsSync(bundleOutputPath(layout))) {
    throw new Error(`pi-agent-server bundle output not found at ${bundleOutputPath(layout)}`)
  }
  if (layout.koffiSource && !existsSync(layout.koffiSource)) {
    throw new Error(`koffi dependency not found at ${layout.koffiSource}`)
  }
  if (layout.photonWasmSource && !existsSync(layout.photonWasmSource)) {
    throw new Error(
      `photon image-library wasm not found at ${layout.photonWasmSource} — assistant image reads would fail in the packaged app (POO-399)`,
    )
  }

  rmSync(layout.resourceDir, { recursive: true, force: true })
  mkdirSync(layout.resourceDir, { recursive: true })
  cpSync(bundleOutputPath(layout), stagedResourceBundlePath(layout))
  if (layout.koffiSource) {
    cpSync(layout.koffiSource, join(layout.resourceDir, 'node_modules/koffi'), {
      recursive: true,
      force: true,
    })
  }
  if (layout.photonWasmSource) {
    cpSync(layout.photonWasmSource, join(layout.resourceDir, PI_AGENT_IMAGE_WASM_FILE))
  }
}

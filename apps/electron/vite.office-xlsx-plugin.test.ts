/**
 * POO-304 (U4 修复批 P3-17) — the office-xlsx Vite plugin:
 *
 * - the load hook rewrites the library's worker URL expression, and
 *   `generateBundle` FAILS THE BUILD when the rewrite never happened (an
 *   entry rename used to skip silently and ship a viewer whose worker URL
 *   still pointed at `import.meta.url`);
 * - the emitted worker asset is SELF-CONTAINED — the real esbuild bundling of
 *   the REAL installed worker must leave zero bare imports, including the
 *   side-effect `import "…"` form the old pattern missed;
 * - `BARE_IMPORT_PATTERN` catches dynamic, side-effect and `from` imports and
 *   leaves non-import code alone.
 *
 * Run per-file: `bun test apps/electron/vite.office-xlsx-plugin.test.ts`
 */

import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { BARE_IMPORT_PATTERN, OFFICE_XLSX_WORKER_ASSET, officeXlsxWorkerPlugin } from './vite.office-xlsx-plugin'

/** The repo root — this test lives at apps/electron/, two levels down. */
const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url))

/** Run a plugin method with a stub Vite `this` and capture emitFile calls. */
async function runGenerateBundle(plugin: ReturnType<typeof officeXlsxWorkerPlugin>): Promise<{ fileName: string; source: string }[]> {
  const emitted: { fileName: string; source: string }[] = []
  const fakeThis = {
    emitFile: (asset: { type: string; fileName: string; source: string }) => emitted.push({ fileName: asset.fileName, source: asset.source }),
  }
  await (plugin.generateBundle as (this: unknown) => Promise<void>).call(fakeThis)
  return emitted
}

describe('vite.office-xlsx-plugin', () => {
  it('BARE_IMPORT_PATTERN catches dynamic, side-effect and from imports', () => {
    const catches = (code: string) => [...code.matchAll(BARE_IMPORT_PATTERN)].length
    expect(catches('import("./late.js")')).toBe(1)
    expect(catches('import "side-effect-polyfill";')).toBe(1)
    expect(catches('import { a } from "mod";')).toBe(1)
    expect(catches('import def from "mod";')).toBe(1)
    expect(catches(';import x, { y as z } from "mod"')).toBe(1)
    // U4b 随批改进 4: the three shapes the statement-start anchor missed.
    expect(catches('const mod = await import("./late.js");')).toBe(1)
    expect(catches('const load = () => import("./late.js")')).toBe(1)
    expect(catches('export * from "mod";')).toBe(1)
    expect(catches('export { named } from "mod";')).toBe(1)
    // Non-imports stay clean.
    expect(catches('const imports = 1; export function importish() {}')).toBe(0)
    expect(catches('await importShim("x")')).toBe(0)
    // import.meta (legit in the worker bundle) is not a bare import.
    expect(catches('const here = import.meta.url')).toBe(0)
  })

  it('the load hook rewrites the REAL library entry; generateBundle emits the self-contained worker', async () => {
    const plugin = officeXlsxWorkerPlugin()
    const configResolved = plugin.configResolved as unknown as (config: { root: string }) => void
    configResolved({ root: REPO_ROOT })

    // A non-library module passes through untouched.
    expect(plugin.load?.call(null, `${REPO_ROOT}src/renderer/main.tsx`)).toBeNull()

    // The REAL installed entry: the needle is replaced by the runtime global.
    const entryPath = `${REPO_ROOT}node_modules/@extend-ai/react-xlsx/dist/index.js`
    const rewritten = plugin.load?.call(null, entryPath) as string
    expect(rewritten).toBeTruthy()
    expect(rewritten).toContain('globalThis.__officeXlsxWorkerUrl')
    expect(rewritten).not.toContain('new URL("./xlsx-worker.js", import.meta.url)')

    // The emitted asset IS the bundled worker — no bare imports survive.
    const emitted = await runGenerateBundle(plugin)
    expect(emitted).toHaveLength(1)
    expect(emitted[0].fileName).toBe(OFFICE_XLSX_WORKER_ASSET)
    expect(emitted[0].source.length).toBeGreaterThan(10_000)
    expect([...emitted[0].source.matchAll(BARE_IMPORT_PATTERN)]).toEqual([])
  })

  it('generateBundle FAILS when the rewrite never happened (entry renamed → no silent skip)', async () => {
    const plugin = officeXlsxWorkerPlugin()
    const configResolved = plugin.configResolved as unknown as (config: { root: string }) => void
    configResolved({ root: REPO_ROOT })
    // The library resolved, but its entry never went through `load` — the
    // renamed-entry shape the review called out.
    await expect(runGenerateBundle(plugin)).rejects.toThrow(/never rewritten/)
  })

  it('the needle occurs exactly once in the installed dist — the split/join rewrite is total', () => {
    const source = readFileSync(`${REPO_ROOT}node_modules/@extend-ai/react-xlsx/dist/index.js`, 'utf8')
    expect(source.split('new URL("./xlsx-worker.js", import.meta.url)').length - 1).toBe(1)
  })
})

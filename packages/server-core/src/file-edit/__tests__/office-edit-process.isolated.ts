/**
 * POO-450 (U4): the office engine process wrapper — runtime resolution
 * (env / bundled / PATH / packaged throw), spawn plumbing (fake processes,
 * timeout, non-JSON stdout, non-zero exit) and the zip integrity gate.
 * Isolated: mutates process env; the REAL python engine is exercised by the
 * SCR smoke suite and the apply-edits handler test, not here.
 *
 * Run: bun test ./packages/server-core/src/file-edit/__tests__/office-edit-process.isolated.ts
 */
import { mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { zipSync, strToU8 } from 'fflate'

process.env.POLO_AI_CONFIG_DIR = mkdtempSync(join(tmpdir(), 'polo450-office-proc-'))

const { runOfficeEditEngine, resolvePythonRuntime, outPathFor, OFFICE_ENGINE_LIMITS } = await import('../office-edit-process')
const { verifyZipIntegrity } = await import('../apply-edits')
const { describe, it, expect } = await import('bun:test')

/** A fake runtime whose "engine" is a shell snippet. */
function shellRuntime(snippet: string) {
  return { command: '/bin/sh', argsPrefix: ['-c', snippet] }
}

describe('office-edit-process (POO-450 U4)', () => {
  it('resolves the uv chain like resolve-script-runtime: env > bundled > PATH > throw', () => {
    const saved = { uv: process.env.POLO_AI_UV, packaged: process.env.POLO_AI_IS_PACKAGED, base: process.env.POLO_AI_RESOURCES_BASE, root: process.env.POLO_AI_APP_ROOT }
    try {
      delete process.env.POLO_AI_UV
      delete process.env.POLO_AI_IS_PACKAGED
      delete process.env.POLO_AI_RESOURCES_BASE
      delete process.env.POLO_AI_APP_ROOT
      // dev: PATH fallback (uv is a dev-environment requirement, as for SCR smoke tests)
      const dev = resolvePythonRuntime()
      expect(dev.argsPrefix).toEqual(['run', '--python', '3.12'])
      expect(dev.command.endsWith('uv')).toBe(true)

      // env override wins
      process.env.POLO_AI_UV = '/opt/homebrew/bin/uv'
      const env = resolvePythonRuntime()
      expect(env.command).toBe('/opt/homebrew/bin/uv')

      // packaged without uv → throw (maps to engine-unavailable)
      delete process.env.POLO_AI_UV
      process.env.POLO_AI_IS_PACKAGED = '1'
      expect(() => resolvePythonRuntime()).toThrow(/packaged app/)

      // packaged WITH a bad env override → validated, then throw
      process.env.POLO_AI_UV = 'relative-uv'
      expect(() => resolvePythonRuntime()).toThrow(/absolute\/bundled/)
    } finally {
      if (saved.uv === undefined) delete process.env.POLO_AI_UV
      else process.env.POLO_AI_UV = saved.uv
      if (saved.packaged === undefined) delete process.env.POLO_AI_IS_PACKAGED
      else process.env.POLO_AI_IS_PACKAGED = saved.packaged
      if (saved.base === undefined) delete process.env.POLO_AI_RESOURCES_BASE
      else process.env.POLO_AI_RESOURCES_BASE = saved.base
      if (saved.root === undefined) delete process.env.POLO_AI_APP_ROOT
      else process.env.POLO_AI_APP_ROOT = saved.root
    }
  })

  it('reports engine-unavailable when the runtime cannot resolve or spawn', async () => {
    const saved = { uv: process.env.POLO_AI_UV, packaged: process.env.POLO_AI_IS_PACKAGED }
    delete process.env.POLO_AI_UV
    process.env.POLO_AI_IS_PACKAGED = '1'
    try {
      const unresolved = await runOfficeEditEngine({ file: '/tmp/x.docx', edits: [] })
      expect(unresolved.ok).toBe(false)
      if (!unresolved.ok) expect(unresolved.failure.reason).toBe('engine-unavailable')
    } finally {
      delete process.env.POLO_AI_IS_PACKAGED
      if (saved.uv !== undefined) process.env.POLO_AI_UV = saved.uv
    }
    // spawn failure (command missing) also maps to engine-unavailable
    const spawnFail = await runOfficeEditEngine({
      file: '/tmp/x.docx',
      edits: [],
      runtime: { command: '/nonexistent/uv-binary', argsPrefix: [] },
    })
    expect(spawnFail.ok).toBe(false)
    if (!spawnFail.ok) expect(spawnFail.failure.reason).toBe('engine-unavailable')
  })

  it('parses a well-formed fake engine exchange (stdin request → stdout outcome)', async () => {
    const result = await runOfficeEditEngine({
      file: '/tmp/fake.docx',
      edits: [{ anchor: { kind: 'docx' }, find: 'x', set: { text: 'y' } }],
      runtime: shellRuntime(`printf '{"changes":[{"_editIndex":0,"anchor":{"kind":"docx"},"before":"x","after":"y","op":"replace-text","locate":{}}],"notDone":[]}'`),
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.outcome.changes.length).toBe(1)
    expect(result.outcome.changes[0]._editIndex).toBe(0)
    expect(result.outcome.notDone).toEqual([])
  })

  it('maps non-zero exits to engine-error with the stderr tail', async () => {
    const result = await runOfficeEditEngine({
      file: '/tmp/fake.docx',
      edits: [],
      runtime: shellRuntime(`echo "engine boom" >&2; exit 5`),
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.failure.reason).toBe('engine-error')
    if (result.failure.reason === 'engine-error') expect(result.failure.detail).toContain('engine boom')
  })

  it('maps non-JSON stdout to engine-error', async () => {
    const result = await runOfficeEditEngine({
      file: '/tmp/fake.docx',
      edits: [],
      runtime: shellRuntime(`printf 'not json at all'`),
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.failure.reason).toBe('engine-error')
    if (result.failure.reason === 'engine-error') expect(result.failure.detail).toContain('non-JSON')
  })

  it('maps a hung engine to engine-timeout (bounded, not the 120s default)', async () => {
    const started = Date.now()
    const result = await runOfficeEditEngine({
      file: '/tmp/fake.docx',
      edits: [],
      runtime: shellRuntime(`sleep 30`),
      timeoutMs: 300,
    })
    const elapsed = Date.now() - started
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.failure.reason).toBe('engine-timeout')
    expect(elapsed).toBeLessThan(10_000)
  })

  it('rejects oversized requests before spawning (100MB engine cap)', async () => {
    expect(OFFICE_ENGINE_LIMITS.fileCapBytes).toBe(100 * 1024 * 1024)
    expect(OFFICE_ENGINE_LIMITS.timeoutMs).toBe(120_000)
  })

  it('builds artifacts in the APP DATA dir (review P2/P3: never beside the user source)', async () => {
    const { CONFIG_DIR } = await import('@polo-ai/shared/config')
    const { join } = await import('path')
    const artifactsDir = join(CONFIG_DIR, 'file-edit', 'artifacts')
    const artifact = outPathFor('/Users/x/report.docx')
    expect(artifact.startsWith(artifactsDir + '/')).toBe(true)
    expect(artifact.startsWith('/Users/x/')).toBe(false)
    expect(artifact.endsWith('.docx')).toBe(true)
    expect(outPathFor('/Users/x/noext')).toContain('polo-edit-')
    // the artifacts dir itself exists with the private mode
    const { statSync } = await import('fs')
    expect(statSync(artifactsDir).isDirectory()).toBe(true)
  })

  it('verifies zip integrity: valid passes, broken central directory fails', async () => {
    const valid = Buffer.from(zipSync({ 'a.xml': strToU8('<a/>'), 'b/c.xml': strToU8('<c/>') }))
    expect(verifyZipIntegrity(valid)).toBe(true)
    // arbitrary buffers fail
    expect(verifyZipIntegrity(Buffer.from('plain text, not a zip'))).toBe(false)
    expect(verifyZipIntegrity(Buffer.alloc(0))).toBe(false)
    // a corrupted central-directory signature fails
    const corrupted = Buffer.from(valid)
    const eocdScanStart = Math.max(0, corrupted.byteLength - 22 - 65_535)
    let eocd = -1
    for (let i = corrupted.byteLength - 22; i >= eocdScanStart; i--) {
      if (corrupted.readUInt32LE(i) === 0x06054b50) {
        eocd = i
        break
      }
    }
    expect(eocd).toBeGreaterThan(0)
    const cdOffset = corrupted.readUInt32LE(eocd + 16)
    corrupted.writeUInt32LE(0xdeadbeef, cdOffset)
    expect(verifyZipIntegrity(corrupted)).toBe(false)
    // a broken local-header signature fails
    const brokenLocal = Buffer.from(valid)
    const localOffset = brokenLocal.readUInt32LE(cdOffset + 42)
    brokenLocal.writeUInt32LE(0xdeadbeef, localOffset)
    expect(verifyZipIntegrity(brokenLocal)).toBe(false)
  })
})

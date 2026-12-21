/**
 * POO-438 review pin P3 (kills mutation M12): the interceptor module, when
 * its auto-install side effect runs, ALSO installs the warm-adopt session-dir
 * bridge global (`__poloInterceptorSetSessionDir`). The init handshake of an
 * adopted warm subprocess (session-server handleInit) redirects the bundle's
 * session dir exclusively through this global — without it, an adopted child
 * keeps its placeholder session dir forever.
 *
 * The pin runs a FRESH `bun` subprocess with its cwd OUTSIDE the repository,
 * so bunfig.toml's preload does not pre-load the module: the assertion
 * observes the module's own top-level side effect, not the preload's.
 */
import { describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const INTERCEPTOR_ENTRY = new URL('../unified-network-interceptor.ts', import.meta.url).pathname

describe('POO-438: the interceptor bundle installs the warm-adopt bridge at load', () => {
  it('importing the interceptor (auto-install on) exposes __poloInterceptorSetSessionDir as a function', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'warm-adopt-bridge-'))
    try {
      const probe = Bun.spawn({
        cmd: [
          process.execPath,
          '-e',
          [
            `const mod = await import(${JSON.stringify(INTERCEPTOR_ENTRY)});`,
            'const bridge = (globalThis).__poloInterceptorSetSessionDir;',
            'console.log(JSON.stringify({ hasModule: !!mod, bridgeType: typeof bridge }));',
          ].join('\n'),
        ],
        cwd, // outside the repo: no bunfig preload interference
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
        env: { ...process.env, POLO_AI_INTERCEPTOR_DISABLE_AUTO_INSTALL: '' },
      })
      const stdout = await new Response(probe.stdout).text()
      const stderr = await new Response(probe.stderr).text()
      const exitCode = await probe.exited
      if (exitCode !== 0) {
        throw new Error(`probe subprocess exited ${exitCode}. stderr: ${stderr.slice(0, 600)}`)
      }
      expect(exitCode).toBe(0)
      const result = JSON.parse(stdout.trim()) as { hasModule: boolean; bridgeType: string }
      expect(result.hasModule).toBe(true)
      // The bridge MUST be installed by the module load itself.
      expect(result.bridgeType).toBe('function')
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })
})

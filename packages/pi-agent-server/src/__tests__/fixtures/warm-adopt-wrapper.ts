/**
 * Test-only entry for init-warm-adopt.test.ts (POO-438).
 *
 * Instruments the REAL pi-agent-server startup before it loads:
 *   - records every process.chdir call into POLO_WARM_ADOPT_PROBE_LOG —
 *     the observable stand-in for "the subprocess cwd was switched";
 *   - installs the interceptor-side session-dir bridge global, exactly the
 *     way packages/shared/src/unified-network-interceptor.ts installs it at
 *     preload time, recording calls into the same log.
 *
 * No production code imports this file.
 */
import { appendFileSync } from 'node:fs'

const probeLog = process.env.POLO_WARM_ADOPT_PROBE_LOG
if (!probeLog) throw new Error('POLO_WARM_ADOPT_PROBE_LOG is required')

const originalChdir = process.chdir.bind(process)
process.chdir = (dir: string): never => {
  appendFileSync(probeLog, JSON.stringify({ chdir: dir }) + '\n')
  return originalChdir(dir) as never
}

;(globalThis as unknown as Record<string, unknown>).__poloInterceptorSetSessionDir = (dir: string) => {
  appendFileSync(probeLog, JSON.stringify({ sessionDir: dir }) + '\n')
}

await import('../../index.ts')

/**
 * POO-438: the single-slot warm Pi subprocess pool. Each case drives REAL
 * child processes (a trivial node script standing in for the pi server) and
 * pins:
 *   - fingerprint match → the child is handed over exactly once and the slot
 *     is cleared (a second acquire gets null);
 *   - fingerprint mismatch → null and the warm child is KEPT (by design —
 *     the prewarmed profile may still claim it; the TTL collects it);
 *   - an exited warm child → null and the slot is freed;
 *   - TTL expiry → the child is disposed;
 *   - disposeWarmPiSubprocess() kills the child;
 *   - a prewarmed child is indistinguishable from a fresh spawn for the
 *     adopter: it is alive, has no readers on its stdio yet, and an `init`
 *     written to its stdin is answered (the JSONL handshake still works on
 *     the adopted child).
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { tmpdir } from 'node:os'
import {
  WARM_PI_PROFILE_MANAGED_DESKTOP,
  acquirePiSubprocess,
  computeWarmPiFingerprint,
  disposeWarmPiSubprocess,
  hasWarmPiSubprocess,
  prewarmPiSubprocess,
  type WarmPiSpawnSpec,
} from '../pi-warm-process'

const BASE_SPEC: WarmPiSpawnSpec = {
  nodePath: process.execPath,
  args: ['-e', 'process.stdin.resume()'],
  cwd: tmpdir(),
  env: { POLO_AI_DEBUG: '0', POLO_PROXY: 'http://unit' },
  profile: WARM_PI_PROFILE_MANAGED_DESKTOP,
}

function specWith(overrides: Partial<WarmPiSpawnSpec>): WarmPiSpawnSpec {
  return { ...BASE_SPEC, ...overrides }
}

async function waitForCondition(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

/** A terminated child reports EITHER an exit code (natural exit) or a signal
 *  code (killed) — the pool treats both as dead. */
function isExited(child: { exitCode: number | null; signalCode: string | null }): boolean {
  return child.exitCode !== null || child.signalCode !== null
}

beforeEach(() => {
  disposeWarmPiSubprocess()
})

afterEach(() => {
  disposeWarmPiSubprocess()
})

describe('POO-438 warm Pi subprocess pool', () => {
  it('a matching fingerprint hands the child over exactly once and clears the slot', async () => {
    const child = prewarmPiSubprocess(BASE_SPEC)
    expect(child).not.toBeNull()
    expect(hasWarmPiSubprocess(BASE_SPEC)).toBe(true)

    const adopted = acquirePiSubprocess(BASE_SPEC)
    expect(adopted).toBe(child)
    // Exactly-once: the slot is empty after the handover.
    expect(acquirePiSubprocess(BASE_SPEC)).toBeNull()
    expect(hasWarmPiSubprocess(BASE_SPEC)).toBe(false)

    adopted!.kill()
    await waitForCondition(() => isExited(adopted!), 'adopted child exit')
  })

  it('a fingerprint mismatch returns null and KEEPS the warm child for its own profile', async () => {
    const child = prewarmPiSubprocess(BASE_SPEC)
    expect(child).not.toBeNull()

    // Different env → different fingerprint → no handover.
    expect(acquirePiSubprocess(specWith({ env: { POLO_AI_DEBUG: '0', POLO_PROXY: 'http://other' } }))).toBeNull()
    // Different profile → different fingerprint → no handover.
    expect(acquirePiSubprocess(specWith({ profile: 'custom-endpoint' }))).toBeNull()
    // Different args → different fingerprint → no handover.
    expect(acquirePiSubprocess(specWith({ args: ['-e', 'process.stdin.resume(); //other'] }))).toBeNull()

    // The warm child is still in the slot and claimable by its own shape.
    expect(hasWarmPiSubprocess(BASE_SPEC)).toBe(true)
    expect(acquirePiSubprocess(BASE_SPEC)).toBe(child)
    child!.kill()
  })

  it('a session-specific env entry (POLO_AI_SESSION_DIR) never splits the fingerprint', () => {
    const withSessionDir = specWith({ env: { ...BASE_SPEC.env, POLO_AI_SESSION_DIR: '/tmp/session-a' } })
    expect(computeWarmPiFingerprint(withSessionDir)).toBe(computeWarmPiFingerprint(BASE_SPEC))
    expect(computeWarmPiFingerprint(specWith({ env: { ...BASE_SPEC.env, POLO_PROXY: 'http://changed' } })))
      .not.toBe(computeWarmPiFingerprint(BASE_SPEC))
  })

  it('an exited warm child returns null and frees the slot', async () => {
    const dying = prewarmPiSubprocess(specWith({ args: ['-e', 'process.exit(0)'] }))
    expect(dying).not.toBeNull()
    await waitForCondition(() => isExited(dying!), 'warm child self-exit')

    expect(acquirePiSubprocess(specWith({ args: ['-e', 'process.exit(0)'] }))).toBeNull()
    // The slot was freed by the dead child, so a fresh prewarm is possible.
    const replacement = prewarmPiSubprocess(BASE_SPEC)
    expect(replacement).not.toBeNull()
    replacement!.kill()
  })

  it('TTL expiry disposes the warm child', async () => {
    const child = prewarmPiSubprocess(BASE_SPEC, { ttlMs: 50 })
    expect(child).not.toBeNull()
    await waitForCondition(() => isExited(child!), 'TTL-disposed child exit')
    expect(hasWarmPiSubprocess(BASE_SPEC)).toBe(false)
    expect(acquirePiSubprocess(BASE_SPEC)).toBeNull()
  })

  it('disposeWarmPiSubprocess() kills the warm child', async () => {
    const child = prewarmPiSubprocess(BASE_SPEC)
    expect(child).not.toBeNull()
    disposeWarmPiSubprocess()
    await waitForCondition(() => isExited(child!), 'disposed child exit')
    expect(isExited(child!)).toBe(true)
    // Idempotent.
    expect(() => disposeWarmPiSubprocess()).not.toThrow()
  })

  it('an adopted child still speaks the JSONL handshake: a trivial init over stdin is answered on stdout', async () => {
    // The adopter contract: the prewarmed child behaves like a fresh spawn —
    // alive, stdio pipes unowned, and it responds to a line on stdin. A
    // trivial echo script stands in for the pi server's init→ready reply so
    // this stays a real subprocess round trip without booting the full
    // agent server.
    const echoSpec = specWith({
      args: ['-e', [
        'const rl = require("node:readline").createInterface({ input: process.stdin });',
        'rl.on("line", (line) => {',
        '  const msg = JSON.parse(line);',
        '  if (msg.type === "init") {',
        '    process.stdout.write(JSON.stringify({ type: "ready", sessionId: msg.sessionId }) + "\\n");',
        '  }',
        '});',
      ].join('')],
    })
    const child = prewarmPiSubprocess(echoSpec)
    expect(child).not.toBeNull()

    const adopted = acquirePiSubprocess(echoSpec)
    expect(adopted).toBe(child)

    const readyLine = new Promise<string>((resolve, reject) => {
      adopted!.stdout!.setEncoding('utf8')
      adopted!.stdout!.on('data', (chunk: string) => {
        for (const line of chunk.split('\n')) {
          if (line.trim()) resolve(line)
        }
      })
      adopted!.once('exit', code => reject(new Error(`adopted child exited early (${code})`)))
    })
    adopted!.stdin!.write(JSON.stringify({ type: 'init', sessionId: 'warm-unit' }) + '\n')

    const reply = JSON.parse(await readyLine) as { type: string; sessionId: string }
    expect(reply.type).toBe('ready')
    expect(reply.sessionId).toBe('warm-unit')
    adopted!.kill()
  })
})
